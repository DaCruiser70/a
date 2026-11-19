import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { queueNotification } from '@/lib/notify'
import { firstIssue, readJsonBody, BODY_TOO_LARGE, INVALID_REQUEST } from '@/lib/field-validation'
import { GtkyBodySchema, submitError } from '@/lib/getting-to-know-you-schema'
import { answeredCount } from '@/lib/getting-to-know-you'
import { GTKY_TABLE, GTKY_LOCKED_CODE, fromStored, toStored } from '@/lib/getting-to-know-you-server'

// The optional "Getting to know you" questionnaire, for the signed-in hire only (own row). It is not
// one of the five onboarding items: nothing here touches completion, HR notices or reminders.

const LOCKED = 'Your answers have already been sent and can no longer be changed.'

function tooMany(retryAfter: number) {
  return NextResponse.json(
    { error: 'Too many requests. Please wait a moment and try again.' },
    { status: 429, headers: { 'Retry-After': String(retryAfter), 'Cache-Control': 'no-store' } },
  )
}

// The hire's own state. Answers come back only while it is a draft (so the hire can carry on);
// once sent, only the date: from then on only the recognition role can read them.
export async function GET() {
  const auth = await requireRole('newhire')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const limit = await rateLimit(await rateLimitKey('forms:gtky-read', user.id), 120, 5 * 60)
  if (!limit.allowed) return tooMany(limit.retryAfterSeconds)

  const admin = createServiceClient()
  const { data, error } = await admin.from(GTKY_TABLE)
    .select('status, answers, important_people_enc, submitted_at').eq('user_id', user.id).maybeSingle()
  if (error) {
    console.error(`[gtky] read failed (code ${error.code})`)
    return NextResponse.json({ error: 'Could not load your answers. Please try again.' }, { status: 500, headers: { 'Cache-Control': 'no-store' } })
  }

  const body = !data ? { state: 'not_started', submittedAt: null, answers: null }
    : data.status === 'submitted' ? { state: 'submitted', submittedAt: data.submitted_at, answers: null }
    : { state: 'draft', submittedAt: null, answers: fromStored(data) }
  return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } })
}

// { action: 'save' | 'submit', answers }. Save keeps a draft; submit sends it and locks it (the
// table's trigger refuses any change to a sent row, so a second submit or a later save is a 409).
export async function POST(request: Request) {
  const auth = await requireRole('newhire')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const limit = await rateLimit(await rateLimitKey('forms:gtky', user.id), 30, 15 * 60)
  if (!limit.allowed) return tooMany(limit.retryAfterSeconds)

  const read = await readJsonBody(request)
  if (!read.ok) return NextResponse.json({ error: read.status === 413 ? BODY_TOO_LARGE : INVALID_REQUEST }, { status: read.status })
  const parsed = GtkyBodySchema.safeParse(read.data)
  if (!parsed.success) {
    const issue = firstIssue(parsed.error)
    // The path is ['answers', key]: name the answer, never echo the value
    const key = parsed.error.issues[0]?.path?.[1]
    return NextResponse.json({ error: issue.message, field: typeof key === 'string' ? key : null }, { status: 400 })
  }
  const { action, answers } = parsed.data
  if (action === 'submit') {
    const empty = submitError(answers)
    if (empty) return NextResponse.json({ error: empty, field: null }, { status: 400 })
  }

  const admin = createServiceClient()
  const { data: current } = await admin.from(GTKY_TABLE).select('status').eq('user_id', user.id).maybeSingle()
  if (current?.status === 'submitted') return NextResponse.json({ error: LOCKED }, { status: 409 })

  const now = new Date().toISOString()
  const { error } = await admin.from(GTKY_TABLE).upsert({
    user_id:      user.id,
    ...toStored(answers),
    status:       action === 'submit' ? 'submitted' : 'draft',
    submitted_at: action === 'submit' ? now : null,
    updated_at:   now,
  }, { onConflict: 'user_id' })

  if (error) {
    if (error.code === GTKY_LOCKED_CODE) return NextResponse.json({ error: LOCKED }, { status: 409 })
    console.error(`[gtky] save failed (code ${error.code})`)
    return NextResponse.json({ error: 'Failed to save. Please try again.' }, { status: 500 })
  }

  // Counts only: never an answer
  const count = answeredCount(answers)
  await admin.from('audit_log').insert({
    user_id:      user.id,
    action_type:  action === 'submit' ? 'green' : 'navy',
    message:      action === 'submit'
      ? `<strong>New hire</strong> submitted the getting to know you questionnaire (${count} answered)`
      : `<strong>New hire</strong> saved the getting to know you questionnaire to finish later (${count} answered)`,
    performed_by: user.id,
  })

  if (action === 'submit') {
    await queueNotification({ template: 'recognition_questionnaire_submitted', hireId: user.id, payload: {} })
  }

  return NextResponse.json({ ok: true, state: action === 'submit' ? 'submitted' : 'draft' })
}
