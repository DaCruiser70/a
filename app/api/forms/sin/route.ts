import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { afterHireFormSaved, afterResubmit, sentBackVersion } from '@/lib/submission-server'
import { encrypt, decrypt } from '@/lib/encrypt'
import { workPermitHires } from '@/lib/hire-status'
import { recomputeProfileStatus } from '@/lib/hire-status-server'
import { sinNeedsWorkPermit } from '@/lib/required-documents'
import { z } from 'zod'
import { zSin, firstIssue, readJsonBody, BODY_TOO_LARGE, INVALID_REQUEST } from '@/lib/field-validation'

// 9 digits (spaces and dashes removed) with the standard SIN checksum. Encrypted exactly as before;
// the value is never logged, echoed or written to the audit log.
const BodySchema = z.strictObject({ sin: zSin() })

export async function POST(request: Request) {
  const auth = await requireRole('newhire')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const limit = await rateLimit(await rateLimitKey('forms:sin', user.id), 20, 15 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many saves in a short time. Please wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    )
  }

  const read = await readJsonBody(request)
  if (!read.ok) return NextResponse.json({ error: read.status === 413 ? BODY_TOO_LARGE : INVALID_REQUEST }, { status: read.status })
  const parsed = BodySchema.safeParse(read.data)
  if (!parsed.success) return NextResponse.json({ error: firstIssue(parsed.error).message, field: 'sin' }, { status: 400 })
  const sinDigits = parsed.data.sin

  const admin = createServiceClient()
  // Was this form sent back by HR? (one "resubmitted" email to HR if so)
  const sentBack = await sentBackVersion(admin, user.id, 'sin')
  // Work permit: decided from the digits here, at the moment the SIN is saved, and stored as a flag
  // only. The SIN is never decrypted later for this, and neither the digits nor the first digit is
  // logged, audited or returned.
  const needsWorkPermit = sinNeedsWorkPermit(sinDigits)
  const hadWorkPermitFlag = (await workPermitHires(admin, [user.id])).has(user.id)

  const row = {
    user_id:      user.id,
    sin_enc:      encrypt(sinDigits),
    form_status:  'review' as const,
    flag_reason:  null,
    submitted_at: new Date().toISOString(),
  }
  // The flag is written in the same statement as the SIN, so the two can never disagree. Until the
  // Phase 3 SQL adds the column, the SIN is saved without it (PGRST204: unknown column).
  let { error } = await admin.from('sin_info').upsert({ ...row, needs_work_permit: needsWorkPermit }, { onConflict: 'user_id' })
  if (error?.code === 'PGRST204') {
    console.warn('[sin] needs_work_permit column missing: run the Phase 3 SQL')
    ;({ error } = await admin.from('sin_info').upsert(row, { onConflict: 'user_id' }))
  }

  if (error) {
    console.error(`sin_info upsert failed (code ${error.code})`)
    return NextResponse.json({ error: 'Failed to save. Please try again.' }, { status: 500 })
  }

  await recomputeProfileStatus(admin, user.id)

  await admin.from('audit_log').insert({
    user_id:      user.id,
    action_type:  'navy',
    message:      '<strong>New hire</strong> submitted Social Insurance Number',
    performed_by: user.id,
  })
  await afterResubmit(admin, user.id, 'sin', sentBack)
  // The requirement appeared or went away: one audit entry, no digits
  if (needsWorkPermit !== hadWorkPermitFlag) {
    await admin.from('audit_log').insert({
      user_id:      user.id,
      action_type:  'navy',
      message:      needsWorkPermit
        ? 'A work permit is now required (temporary resident SIN): added to the hire’s required documents'
        : 'A work permit is no longer required: removed from the hire’s required documents',
      performed_by: user.id,
    })
  }

  // Sent to HR on save; the save that completes every required form queues HR's notice once
  const { complete, justCompleted } = await afterHireFormSaved(admin, user.id)

  return NextResponse.json({ ok: true, complete, justCompleted, needsWorkPermit })
}

export async function GET() {
  const auth = await requireRole('newhire')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const admin = createServiceClient()
  const { data } = await admin
    .from('sin_info')
    .select('sin_enc, form_status, flag_reason')
    .eq('user_id', user.id)
    .maybeSingle()

  if (!data) return NextResponse.json({ existing: null })

  let sin = ''
  try { sin = decrypt(data.sin_enc) } catch { /* key mismatch or corrupted data */ }

  return NextResponse.json({
    existing: {
      sin, formStatus: data.form_status, flagReason: data.flag_reason ?? null,
      needsWorkPermit: (await workPermitHires(admin, [user.id])).has(user.id),
    },
  })
}
