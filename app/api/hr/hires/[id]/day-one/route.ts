import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { isUuid } from '@/lib/review-schemas'
import { firstIssue, readJsonBody, BODY_TOO_LARGE, INVALID_REQUEST } from '@/lib/field-validation'
import { DayOneSubmitSchema } from '@/lib/day-one'
import { DayOneNotReady, loadDayOne, saveDayOne } from '@/lib/day-one-server'

// Day One on the hire's HR page (Phase 5). HR only: HR writes it; the manager reads it and adds notes
// through /api/manager/hires/[id]/day-one. Never logged or audited with its text.
const NOT_FOUND   = () => NextResponse.json({ error: 'Not found' }, { status: 404 })
const NOT_READY   = () => NextResponse.json({ error: 'Day One is not set up yet. Please try again later.' }, { status: 503 })

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole('hr')
  if (auth instanceof NextResponse) return auth

  const { id } = await params
  if (!isUuid(id)) return NOT_FOUND()
  const admin = createServiceClient()
  const { data: hire } = await admin.from('profiles').select('id, roles').eq('id', id).maybeSingle()
  if (!hire || !(hire.roles ?? []).includes('newhire')) return NOT_FOUND()

  const { data: plan } = await admin.from('manager_plans').select('manager_id').eq('newhire_id', id).maybeSingle()
  try {
    const view = await loadDayOne(admin, id)
    return NextResponse.json({ ...view, has_manager: !!plan?.manager_id })
  } catch (e) {
    if (e instanceof DayOneNotReady) return NOT_READY()
    return NextResponse.json({ error: 'Could not load Day One. Please try again.' }, { status: 500 })
  }
}

// Submit, or change after submitting. The same text again changes nothing and sends nothing.
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole('hr')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const limit = await rateLimit(await rateLimitKey('hr:day-one', user.id), 30, 15 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many changes in a short time. Please wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    )
  }

  const { id } = await params
  if (!isUuid(id)) return NOT_FOUND()
  const read = await readJsonBody(request)
  if (!read.ok) return NextResponse.json({ error: read.status === 413 ? BODY_TOO_LARGE : INVALID_REQUEST }, { status: read.status })
  const parsed = DayOneSubmitSchema.safeParse(read.data)
  if (!parsed.success) {
    const { field, message } = firstIssue(parsed.error)
    return NextResponse.json({ error: message, field }, { status: 400 })
  }

  const admin = createServiceClient()
  const result = await saveDayOne(admin, id, user.id, parsed.data)
  if (!result.ok) {
    if (result.status === 404) return NOT_FOUND()
    if (result.status === 503) return NOT_READY()
    return NextResponse.json({ error: 'Could not save Day One. Please try again.' }, { status: 500 })
  }
  return NextResponse.json({ ok: true, outcome: result.outcome, version: result.version, emailed: result.emailed })
}
