import { randomInt } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types'
import { decrypt, isEncrypted } from '@/lib/encrypt'
import { hmacHex } from '@/lib/auth-secrets'
import { esc } from '@/lib/safe-html'
import { deliverCode, codeDeliveryPossible, devOtpEnabled } from '@/lib/code-delivery'
import { formatPhone } from '@/lib/field-limits'
import type { RevealGroup } from '@/lib/reveal'

// Server only. The code that gates reveals of a hire's SIN, banking numbers, personal details
// (date of birth, personal phone) and clearance details.
// The code is never stored (only its HMAC), never logged, never queued in notification_outbox.

type Admin = SupabaseClient<Database>

export const REVEAL_TTL_SECONDS = 300

// The hash binds the code to the HR user, the hire, the group and the 'reveal' purpose
function revealHashInput(hrUserId: string, hireId: string, group: RevealGroup, code: string): string {
  return `reveal:${hrUserId}:${hireId}:${group}:${code}`
}

export function hashRevealCode(hrUserId: string, hireId: string, group: RevealGroup, code: string): Promise<string> {
  return hmacHex('reveal-code', revealHashInput(hrUserId, hireId, group, code))
}

// ── Delivery ──
// The code is emailed at issue time (lib/code-delivery.ts → lib/mailer.ts) to the requester's own
// address, or shown by the development echo (ALLOW_DEV_OTP=true, never in production). With no
// way to deliver it no code is created; when the email fails the code is invalidated.

// Names the kind of record in the email, never whose or any value
const RECORD_TYPE: Record<RevealGroup, string> = {
  banking:   'banking details',
  sin:       'Social Insurance Number',
  personal:  'personal details',
  clearance: 'clearance details',
  recognition: 'mailing addresses and birthdays',
}

export type IssueResult =
  | { ok: true; devCode?: string }
  | { ok: false; reason: 'unavailable' | 'error' | 'send_failed' }

export async function issueRevealCode(
  admin: Admin, hrUserId: string, hrEmail: string | null | undefined, hireId: string, group: RevealGroup,
): Promise<IssueResult> {
  const dev = devOtpEnabled()
  // Fail closed before a code exists when there is no way to deliver it
  if (!codeDeliveryPossible() || (!hrEmail && !dev)) return { ok: false, reason: 'unavailable' }

  const code = randomInt(0, 1_000_000).toString().padStart(6, '0')
  const { data: issued, error } = await admin.rpc('issue_reveal_code', {
    p_hr_user_id:  hrUserId,
    p_hire_id:     hireId,
    p_group:       group,
    p_code_hash:   await hashRevealCode(hrUserId, hireId, group, code),
    p_ttl_seconds: REVEAL_TTL_SECONDS,
  })
  if (error || issued !== true) {
    console.error(`[reveal] issue failed (code ${error?.code ?? 'rejected'})`)
    return { ok: false, reason: 'error' }
  }

  const delivered = hrEmail
    ? await deliverCode(admin, hrUserId, hrEmail, { kind: 'reveal', code, ttlSeconds: REVEAL_TTL_SECONDS, recordType: RECORD_TYPE[group] })
    : dev
  if (!delivered) {
    // Never leave a usable code behind when it could not be delivered
    const { error: invalidateError } = await admin.from('reveal_codes').update({ used: true })
      .eq('hr_user_id', hrUserId).eq('hire_id', hireId).eq('grp', group).eq('used', false)
    if (invalidateError) console.error(`[reveal] invalidation after failed send failed (code ${invalidateError.code})`)
    return { ok: false, reason: 'send_failed' }
  }
  return dev ? { ok: true, devCode: code } : { ok: true }
}

// ── Values ──

export type RevealValues =
  | { group: 'banking'; institution_number: string; transit_number: string; account_number: string }
  | { group: 'sin'; sin: string }
  | { group: 'personal'; date_of_birth: string | null; personal_phone: string | null }
  | { group: 'clearance'; legal_name: string | null; place_of_birth: string | null; dcn: string | null; date_of_birth: string | null }

// Decrypts one group for one hire. null when there is nothing on file or it cannot be decrypted.
export async function decryptRevealGroup(admin: Admin, hireId: string, group: RevealGroup): Promise<RevealValues | null> {
  // The recognition unlock reveals nothing by itself (its values come from lib/recognition-hires-server.ts)
  if (group === 'recognition') return null
  try {
    if (group === 'banking') {
      const { data } = await admin
        .from('banking_info')
        .select('institution_number_enc, transit_number_enc, account_number_enc')
        .eq('user_id', hireId).maybeSingle()
      if (!data?.account_number_enc) return null
      return {
        group:              'banking',
        institution_number: decrypt(data.institution_number_enc),
        transit_number:     decrypt(data.transit_number_enc),
        account_number:     decrypt(data.account_number_enc),
      }
    }
    if (group === 'personal') {
      const personal = await personalReveal(admin, hireId)
      if (!personal.date_of_birth && !personal.personal_phone) return null
      return { group: 'personal', ...personal }
    }
    if (group === 'clearance') {
      // The date of birth lives in Personal Information; the clearance form does not ask for it
      const [{ data }, personal] = await Promise.all([
        admin.from('clearance_info')
          .select('legal_name_enc, place_of_birth_enc, dcn_enc')
          .eq('user_id', hireId).maybeSingle(),
        personalReveal(admin, hireId),
      ])
      if (!data) return null
      const d = (v: string | null) => (v ? decrypt(v) : null)
      return {
        group: 'clearance', legal_name: d(data.legal_name_enc), place_of_birth: d(data.place_of_birth_enc), dcn: d(data.dcn_enc),
        date_of_birth: personal.date_of_birth,
      }
    }
    const { data } = await admin.from('sin_info').select('sin_enc').eq('user_id', hireId).maybeSingle()
    if (!data?.sin_enc) return null
    return { group: 'sin', sin: decrypt(data.sin_enc) }
  } catch {
    return null   // bad key or corrupted data; never log the cause
  }
}

// Date of birth and personal phone from personal_info. Rows written before encryption hold plain
// values (decryptFields passes those through too).
async function personalReveal(admin: Admin, hireId: string): Promise<{ date_of_birth: string | null; personal_phone: string | null }> {
  const { data } = await admin
    .from('personal_info')
    .select('date_of_birth, personal_phone')
    .eq('user_id', hireId).maybeSingle()
  const d = (v: string | null | undefined) => (!v ? null : isEncrypted(v) ? decrypt(v) : v)
  const phone = d(data?.personal_phone)
  return { date_of_birth: d(data?.date_of_birth), personal_phone: phone ? formatPhone(phone) : phone }
}

// ── Audit (no values, no codes) ──

export async function auditReveal(
  admin: Admin, hireId: string, actorId: string, actorLabel: string,
  event: 'requested' | 'revealed' | 'wrong' | 'locked' | 'expired', group: RevealGroup, roleLabel?: string,
  // false: the entry names only who and which field, never the hire (it is filed under the hire's id).
  // Payroll uses this; HR and the clearance reviewer keep their wording.
  options: { hireName?: boolean } = {},
): Promise<void> {
  const withHire = options.hireName !== false
  const [{ data: actor }, { data: hire }] = await Promise.all([
    admin.from('profiles').select('full_name').eq('id', actorId).maybeSingle(),
    withHire ? admin.from('profiles').select('full_name').eq('id', hireId).maybeSingle() : Promise.resolve({ data: null }),
  ])
  const who  = `<strong>${esc(actor?.full_name ?? actorLabel)}</strong>${roleLabel ? ` (${esc(roleLabel)})` : ''}`
  const what = group === 'recognition' ? 'mailing addresses and birthdays' : group === 'sin' ? 'the SIN' : group === 'clearance' ? 'the clearance details' : group === 'personal' ? 'the personal details' : 'the banking numbers'
  const of   = withHire ? `<strong>${esc(hire?.full_name ?? 'this hire')}</strong>` : 'this hire'
  const message = {
    requested: `${who} requested a reveal code for ${what} of ${of}`,
    revealed:  `${who} revealed ${what} of ${of}`,
    wrong:     `${who} entered a wrong reveal code for ${what} of ${of}`,
    locked:    `${who} used up the attempts on a reveal code for ${what} of ${of}`,
    expired:   `${who} tried an expired or used reveal code for ${what} of ${of}`,
  }[event]
  await admin.from('audit_log').insert({
    user_id:      hireId,
    action_type:  event === 'revealed' || event === 'requested' ? 'amber' : 'red',
    message,
    performed_by: actorId,
  })
}
