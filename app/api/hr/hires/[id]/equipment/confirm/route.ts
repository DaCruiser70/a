import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { FIELD_LIMITS } from '@/lib/field-limits'
import { zOptionalText, firstIssue, readJsonBody, BODY_TOO_LARGE, INVALID_REQUEST } from '@/lib/field-validation'
import { isUuid } from '@/lib/review-schemas'
import { confirmEquipmentTask } from '@/lib/stakeholder-confirm'

// A named HR confirmer (Kavi or Charmaine) confirms an HR-confirmed equipment item for this hire,
// from the hire's HR Equipment page. The same function as the stakeholder portal
// (lib/stakeholder-confirm.ts): same rules, completion, audit entry and HR email. Any other HR user,
// including the shared hr@ account, is refused (403).
const Body = z.strictObject({
  taskId: z.uuid(),
  note:   zOptionalText('Note', FIELD_LIMITS.note, { multiline: true }),
})

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole('hr')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const limit = await rateLimit(await rateLimitKey('hr:equipment-confirm', user.id), 60, 15 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many changes in a short time. Please wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    )
  }

  const { id: hireId } = await params
  if (!isUuid(hireId)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const read = await readJsonBody(request)
  if (!read.ok) return NextResponse.json({ error: read.status === 413 ? BODY_TOO_LARGE : INVALID_REQUEST }, { status: read.status })
  const parsed = Body.safeParse(read.data)
  if (!parsed.success) {
    const { field, message } = firstIssue(parsed.error)
    return NextResponse.json({ error: message, field }, { status: 400 })
  }

  const result = await confirmEquipmentTask(createServiceClient(), {
    taskId: parsed.data.taskId, actorId: user.id, via: 'hr', note: parsed.data.note ?? '', hireId,
  })
  if (!result.ok) {
    // Generic messages only: never whether a task or hire exists for someone not allowed to confirm
    const error = result.status === 403 ? 'Only the named HR confirmers can confirm this item.'
      : result.status === 404 ? 'Not found' : result.error
    return NextResponse.json({ error }, { status: result.status })
  }
  return NextResponse.json({ ok: true })
}
