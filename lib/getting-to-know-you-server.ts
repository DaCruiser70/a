// Server only. The "Getting to know you" questionnaire: storage, the recognition gate, the PDF.
//
// Stored in public.getting_to_know_you (service role only), one row per hire, removed with the
// hire's profile (ON DELETE CASCADE). Question 3 (people and pets in the hire's life) is encrypted
// with the same AES-256-GCM helper as banking and SIN; everything else is stored as plain text.
// Answers are never logged, audited, emailed or queued: audit entries carry counts only.

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { encrypt, decrypt, isEncrypted } from '@/lib/encrypt'
import { esc } from '@/lib/safe-html'
import { buildPdf, type PdfBlock } from '@/lib/simple-pdf'
import {
  GTKY_CHOICES, GTKY_CHOICE_KEYS, GTKY_ENCRYPTED_KEY, GTKY_SECTIONS, GTKY_TEXT, GTKY_TEXT_KEYS,
  emptyAnswers, type GtkyAnswers, type GtkyState,
} from '@/lib/getting-to-know-you'

type Admin = SupabaseClient<Database>

export const GTKY_TABLE = 'getting_to_know_you'

// Raised by the table's trigger when a submitted row would be changed (see the migration)
export const GTKY_LOCKED_CODE = '55000'

export type GtkyRow = Database['public']['Tables']['getting_to_know_you']['Row']

// ── Storage ──

// The row's columns for these answers: Question 3 encrypted, the rest as JSON
export function toStored(answers: GtkyAnswers): { answers: Record<string, unknown>; important_people_enc: string | null } {
  const plain: Record<string, unknown> = {}
  for (const k of GTKY_TEXT_KEYS) if (k !== GTKY_ENCRYPTED_KEY && answers[k]) plain[k] = answers[k]
  for (const k of GTKY_CHOICE_KEYS) if (answers[k].length) plain[k] = answers[k]
  const secret = answers[GTKY_ENCRYPTED_KEY]
  return { answers: plain, important_people_enc: secret ? encrypt(secret) : null }
}

// Back to answers. Anything stored that is not a known key, a string or a listed choice is dropped.
// A Question 3 that fails to decrypt becomes null (only the field name is logged).
export function fromStored(row: Pick<GtkyRow, 'answers' | 'important_people_enc'>): GtkyAnswers {
  const out = emptyAnswers()
  const raw = (row.answers && typeof row.answers === 'object' ? row.answers : {}) as Record<string, unknown>
  for (const k of GTKY_TEXT_KEYS) {
    if (k !== GTKY_ENCRYPTED_KEY && typeof raw[k] === 'string') out[k] = raw[k] as string
  }
  for (const k of GTKY_CHOICE_KEYS) {
    const v = raw[k]
    if (Array.isArray(v)) out[k] = GTKY_CHOICES[k].filter(c => v.includes(c))
  }
  if (isEncrypted(row.important_people_enc)) {
    try { out[GTKY_ENCRYPTED_KEY] = decrypt(row.important_people_enc) } catch {
      console.error(`[gtky] failed to decrypt field "${GTKY_ENCRYPTED_KEY}"`)
    }
  }
  return out
}

// The hire's state for the checklist, the welcome page and HR (status only, never answers).
// Before the table exists (migration not run yet) this reads as not started.
export async function loadGtkyState(admin: Admin, userId: string): Promise<{ state: GtkyState; submittedAt: string | null }> {
  const { data, error } = await admin.from(GTKY_TABLE).select('status, submitted_at').eq('user_id', userId).maybeSingle()
  if (error || !data) return { state: 'not_started', submittedAt: null }
  return { state: data.status === 'submitted' ? 'submitted' : 'draft', submittedAt: data.submitted_at }
}

// ── The recognition portal ──

export const NOT_FOUND = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } })

export type RecognitionContext = { admin: Admin; userId: string }

// Every /api/recognition route: the 'recognition' role (HR and everyone else: 403), then a rate limit
export async function recognitionGate(scope: string, max: number): Promise<RecognitionContext | NextResponse> {
  const auth = await requireRole('recognition')
  if (auth instanceof NextResponse) return auth
  const limit = await rateLimit(await rateLimitKey(`recognition:${scope}`, auth.user.id), max, 10 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests. Please wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    )
  }
  return { admin: createServiceClient(), userId: auth.user.id }
}

// One submitted questionnaire, or null (unknown id, a draft or no row: the same 404 for all)
export async function loadSubmitted(
  admin: Admin, rawId: string,
): Promise<{ row: Pick<GtkyRow, 'answers' | 'important_people_enc' | 'submitted_at'>; name: string } | null> {
  if (!z.uuid().safeParse(rawId).success) return null
  const { data: row } = await admin.from(GTKY_TABLE).select('answers, important_people_enc, submitted_at').eq('user_id', rawId).eq('status', 'submitted').maybeSingle()
  if (!row) return null
  const { data: hire } = await admin.from('profiles').select('full_name').eq('id', rawId).maybeSingle()
  return { row, name: hire?.full_name?.trim() || 'New hire' }
}

// "<strong>Name</strong> (recognition) …" on the hire's audit log. Fixed wording only: never an answer.
export async function auditRecognition(
  admin: Admin, hireId: string, userId: string, text: string, tone: 'navy' | 'amber' | 'red' = 'navy',
): Promise<void> {
  const { data } = await admin.from('profiles').select('full_name').eq('id', userId).maybeSingle()
  await admin.from('audit_log').insert({
    user_id:      hireId,
    action_type:  tone,
    message:      `<strong>${esc(data?.full_name ?? 'Recognition')}</strong> (recognition) ${text}`,
    performed_by: userId,
  })
}

// ── PDF (made on request, never stored) ──

export function questionnairePdf(name: string, submittedAt: string | null, answers: GtkyAnswers): Buffer {
  const sent = submittedAt
    ? new Date(submittedAt).toLocaleDateString('en-CA', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Toronto' })
    : null
  const blocks: PdfBlock[] = [
    { text: GTKY_TEXT.heading, size: 20, bold: true, color: 'navy' },
    { text: GTKY_TEXT.subheading, size: 12, color: 'muted', before: 2 },
    { text: name, size: 14, bold: true, before: 14 },
    ...(sent ? [{ text: `Submitted ${sent}`, size: 10, color: 'muted' as const, before: 2 }] : []),
    { text: `Confidential. ${GTKY_TEXT.privacy}`, size: 8.5, color: 'muted', before: 10 },
  ]
  for (const section of GTKY_SECTIONS) {
    blocks.push({ text: section.title, size: 13, bold: true, color: 'navy', before: 18 })
    for (const item of section.items) {
      blocks.push({ text: item.label, size: 10, bold: true, before: 10 })
      if (item.kind === 'heading') continue
      const value = item.kind === 'choices' ? answers[item.key].join(', ') : answers[item.key]
      blocks.push(value
        ? { text: value, size: 10.5, before: 3, indent: 10 }
        : { text: 'No answer', size: 10, color: 'muted', before: 3, indent: 10 })
    }
  }
  blocks.push({ text: GTKY_TEXT.thanks, size: 11, bold: true, color: 'navy', before: 20 })
  return buildPdf(blocks, 'Confidential · Getting to know you')
}

// "Getting-to-know-you-Firstname-Lastname.pdf": letters, digits and hyphens only
export function questionnaireFileName(name: string): string {
  const slug = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)
  return `Getting-to-know-you${slug ? `-${slug}` : ''}.pdf`
}
