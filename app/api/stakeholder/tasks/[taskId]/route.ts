import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { z } from 'zod'
import { FIELD_LIMITS } from '@/lib/field-limits'
import { zOptionalText, firstIssue, readJsonBody, BODY_TOO_LARGE, INVALID_REQUEST } from '@/lib/field-validation'
import { isUuid } from '@/lib/review-schemas'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { confirmEquipmentTask } from '@/lib/stakeholder-confirm'

const TaskBody = z.strictObject({
  note: zOptionalText('Note', FIELD_LIMITS.note, { multiline: true }),
})

// A stakeholder confirms one of their own tasks. The rules, the confirmation, the audit entry and
// HR's email all live in lib/stakeholder-confirm.ts (shared with the HR Equipment page).
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
) {
  const auth = await requireRole('stakeholder')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const limit = await rateLimit(await rateLimitKey('stakeholder:task-confirm', user.id), 60, 15 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many changes in a short time. Please wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    )
  }

  // Optional completion note, up to 1000 characters (an empty body is fine)
  const read = await readJsonBody(request)
  if (!read.ok) return NextResponse.json({ error: read.status === 413 ? BODY_TOO_LARGE : INVALID_REQUEST }, { status: read.status })
  const parsed = TaskBody.safeParse(read.data ?? {})
  if (!parsed.success) {
    const { field, message } = firstIssue(parsed.error)
    return NextResponse.json({ error: message, field }, { status: 400 })
  }

  const { taskId } = await params
  if (!isUuid(taskId)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const result = await confirmEquipmentTask(createServiceClient(), {
    taskId, actorId: user.id, via: 'stakeholder', note: parsed.data.note ?? '',
  })
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })
  return NextResponse.json({ ok: true })
}
