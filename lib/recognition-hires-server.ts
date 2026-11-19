// Server only. The recognition role's "New hires" list and each hire's page: the few details needed
// to send a welcome package, the sent questionnaire, and nothing else. Every new hire stays listed for
// as long as their profile exists (no time window).
//
// ALLOW-LIST. These are the only columns this feature ever reads:
//   profiles             id, full_name, start_date, created_at   (role = 'newhire' only)
//   getting_to_know_you  user_id, answers, important_people_enc, submitted_at (submitted rows only)
//   personal_info        user_id, form_status, submitted_at (the HR approval stage only, never
//                        flag_reason) and street, city, province, postal_code, date_of_birth
// Nothing else from personal_info (phone, personal phone, email, emergency contact) and nothing from
// banking, SIN, documents, notes, clearance or status tables. No "select *".
//
// The address and birthday are read only once HR has approved the hire's Personal Info (checked on
// every request), and decrypted only for a session holding a valid unlock (lib/recognition-unlock.ts).
// The birthday leaves this file as month and day only.

import { cookies } from 'next/headers'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types'
import { decrypt, isEncrypted } from '@/lib/encrypt'
import { OTP_SESSION_COOKIE } from '@/lib/otp-session'
import { torontoDate } from '@/lib/business-days'
import { GTKY_TABLE, fromStored } from '@/lib/getting-to-know-you-server'
import type { GtkyAnswers } from '@/lib/getting-to-know-you'
import {
  addressComplete, birthdayMonthDay, personalInfoStage,
  type AddressStage, type MailingAddress, type RecognitionHireRow,
} from '@/lib/recognition-hires'
import { RECOGNITION_UNLOCK_COOKIE, readUnlock, sessionBinding, type Unlock } from '@/lib/recognition-unlock'

type Admin = SupabaseClient<Database>

const HIRE_COLUMNS   = 'id, full_name, start_date, created_at' as const
const STAGE_COLUMNS  = 'user_id, form_status, submitted_at' as const
const DETAIL_COLUMNS = 'form_status, submitted_at, street, city, province, postal_code, date_of_birth' as const
const GTKY_COLUMNS   = 'answers, important_people_enc, submitted_at' as const

type HireBase = { id: string; full_name: string; start_date: string | null; created_at: string }

const nameOf  = (h: { full_name: string | null }) => h.full_name?.trim() || 'New hire'
const present = (v: string | null | undefined) => typeof v === 'string' && v.trim().length > 0

// ── Unlock state for the signed-in recognition user ──

export async function currentUnlock(userId: string): Promise<Unlock> {
  const jar = await cookies()
  return readUnlock(jar.get(RECOGNITION_UNLOCK_COOKIE)?.value, userId, sessionBinding(jar.get(OTP_SESSION_COOKIE)?.value))
}

export async function currentSessionBinding(): Promise<string | null> {
  return sessionBinding((await cookies()).get(OTP_SESSION_COOKIE)?.value)
}

// ── The list ──
//
// Three segments, read in order and paged across as one list:
//   0. start date today or later   soonest first
//   1. start date before today      most recent first
//   2. no start date                newest created first
// Each is a plain database query with its own count, so a page never loads the whole list.

type Segment = 0 | 1 | 2
const SEGMENTS: Segment[] = [0, 1, 2]

type Filterable<T> = { filter(column: string, operator: string, value: unknown): T }

// The segment's filter, plus the name search (an already validated pattern) when there is one
function scoped<T extends Filterable<T>>(b: T, seg: Segment, today: string, pattern: string | null): T {
  const s = seg === 0 ? b.filter('start_date', 'gte', today)
          : seg === 1 ? b.filter('start_date', 'lt', today)
          :             b.filter('start_date', 'is', null)
  return pattern ? s.filter('full_name', 'ilike', pattern) : s
}

// "%term%" for ILIKE. The term already matched NAME_SEARCH_PATTERN (no %, _, *, \ or commas), so it
// cannot widen the match or add a filter; it only ever matches against full_name.
function namePattern(q: string | null | undefined): string | null {
  const term = q?.trim().replace(/\s+/g, ' ')
  return term ? `%${term}%` : null
}

export async function listVisibleHires(
  admin: Admin, now: Date, offset: number, limit: number, q?: string | null,
): Promise<{ rows: RecognitionHireRow[]; total: number } | null> {
  const today = torontoDate(now)
  const pattern = namePattern(q)

  const counts: number[] = []
  for (const seg of SEGMENTS) {
    const { count, error } = await scoped(
      admin.from('profiles').select('id', { count: 'exact', head: true }).eq('role', 'newhire'), seg, today, pattern)
    if (error) { console.error(`[recognition/hires] count failed (code ${error.code})`); return null }
    counts.push(count ?? 0)
  }

  const hires: HireBase[] = []
  let skip = offset, want = limit
  for (const seg of SEGMENTS) {
    if (want <= 0) break
    if (skip >= counts[seg]) { skip -= counts[seg]; continue }
    const base = scoped(admin.from('profiles').select(HIRE_COLUMNS).eq('role', 'newhire'), seg, today, pattern)
    const ordered = seg === 2
      ? base.order('created_at', { ascending: false })
      : base.order('start_date', { ascending: seg === 0 }).order('created_at', { ascending: false })
    const { data, error } = await ordered.order('id').range(skip, skip + Math.min(want, counts[seg] - skip) - 1)
    if (error) { console.error(`[recognition/hires] list failed (code ${error.code})`); return null }
    hires.push(...((data ?? []) as HireBase[]))
    want -= data?.length ?? 0
    skip = 0
  }

  // Questionnaire sent and the approval stage, for this page's hires only (nothing is decrypted)
  const ids = hires.map(h => h.id)
  const [sent, stages] = ids.length
    ? await Promise.all([
        admin.from(GTKY_TABLE).select('user_id').eq('status', 'submitted').in('user_id', ids),
        admin.from('personal_info').select(STAGE_COLUMNS).in('user_id', ids),
      ])
    : [{ data: [], error: null }, { data: [], error: null }]
  if (sent.error || stages.error) {
    console.error(`[recognition/hires] labels failed (code ${(sent.error ?? stages.error)?.code})`)
    return null
  }
  const sentIds = new Set((sent.data ?? []).map(r => r.user_id))
  const stageOf = new Map((stages.data ?? []).map(r => [r.user_id, personalInfoStage(r)]))

  return {
    rows: hires.map(h => ({
      hire_id:       h.id,
      name:          nameOf(h),
      start_date:    h.start_date,
      questionnaire: sentIds.has(h.id) ? 'sent' : 'not_sent',
      address:       stageOf.get(h.id) ?? 'waiting_hire',
    })),
    total: counts.reduce((a, b) => a + b, 0),
  }
}

// Whether any new hire has HR-approved Personal Info (the unlock request sends a code only when there
// is something it could show)
export async function anyApprovedHire(admin: Admin): Promise<boolean | null> {
  const PAGE = 500
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await admin.from('personal_info').select(STAGE_COLUMNS)
      .eq('form_status', 'approved').not('submitted_at', 'is', null).order('user_id').range(from, from + PAGE - 1)
    if (error) { console.error(`[recognition/hires] approved check failed (code ${error.code})`); return null }
    const ids = (data ?? []).filter(r => personalInfoStage(r) === 'ready').map(r => r.user_id)
    if (ids.length) {
      const { count, error: e2 } = await admin.from('profiles').select('id', { count: 'exact', head: true }).eq('role', 'newhire').in('id', ids)
      if (e2) { console.error(`[recognition/hires] approved check failed (code ${e2.code})`); return null }
      if ((count ?? 0) > 0) return true
    }
    if ((data?.length ?? 0) < PAGE) return false
  }
}

// ── One hire ──

export type SentQuestionnaire = { submitted_at: string | null; answers: GtkyAnswers }

export type RecognitionHire = HireBase & { questionnaire: SentQuestionnaire | null }

// A new hire, or null (bad id, unknown, or not a new hire: the same 404). Question 3 is decrypted
// here, for the recognition role only.
export async function loadVisibleHire(admin: Admin, rawId: string): Promise<RecognitionHire | null> {
  if (!z.uuid().safeParse(rawId).success) return null
  const { data } = await admin.from('profiles').select(HIRE_COLUMNS).eq('id', rawId).eq('role', 'newhire').maybeSingle()
  const hire = data as HireBase | null
  if (!hire) return null
  const { data: row } = await admin.from(GTKY_TABLE).select(GTKY_COLUMNS).eq('user_id', hire.id).eq('status', 'submitted').maybeSingle()
  return {
    ...hire, full_name: nameOf(hire),
    questionnaire: row ? { submitted_at: row.submitted_at, answers: fromStored(row) } : null,
  }
}

export type PackageDetails = {
  stage:         AddressStage
  addressReady:  boolean
  birthdayReady: boolean
  // Filled only when the stage is 'ready' and decrypt is true
  address:       MailingAddress | null
  birthday:      string | null
}

const NOTHING = { addressReady: false, birthdayReady: false, address: null, birthday: null } as const

// Address and birthday for one hire. Before HR approves Personal Info (or once it is flagged again)
// nothing is read past the stage. Without decrypt, only whether each is on file.
export async function packageDetails(admin: Admin, hireId: string, decryptValues: boolean): Promise<PackageDetails> {
  const { data } = await admin.from('personal_info').select(DETAIL_COLUMNS).eq('user_id', hireId).maybeSingle()
  const stage = personalInfoStage(data)
  if (stage !== 'ready' || !data) return { stage, ...NOTHING }

  const addressReady  = addressComplete(data)
  const birthdayReady = present(data.date_of_birth)
  if (!decryptValues) return { stage, addressReady, birthdayReady, address: null, birthday: null }

  const d = (v: string | null | undefined): string | null => {
    if (!present(v)) return null
    try { return isEncrypted(v) ? decrypt(v) : v! } catch { return null }   // never log the cause
  }
  const street = d(data.street), city = d(data.city), postal = d(data.postal_code)
  const province = present(data.province) ? data.province.trim() : null
  const address = street && city && province && postal
    ? { street, city, province, postal_code: postal.toUpperCase() }
    : null
  return { stage, addressReady: !!address, birthdayReady, address, birthday: birthdayMonthDay(d(data.date_of_birth)) }
}
