import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { ownedPlan } from '@/lib/manager-access'
import { firstIssue, readJsonBody, BODY_TOO_LARGE, INVALID_REQUEST } from '@/lib/field-validation'
import { DayOneNoteSchema } from '@/lib/day-one'
import { DayOneNotReady, addDayOneNote, loadDayOne } from '@/lib/day-one-server'

// The manager's Day 1 box (Phase 5): HR's Day One, read only, and the manager's own notes. Only the
// manager the hire's plan belongs to; anyone else gets the same 404. There is no PUT: the manager can
// never change HR's text, only append a note.
const NOT_FOUND = () => NextResponse.json({ error: 'Not found' }, { status: 404 })
const NOT_READY = () => NextResponse.json({ error: 'Day One is not set up yet. Please try again later.' }, { status: 503 })

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole('manager')
  if (auth instanceof NextResponse) return auth

  const { id } = await params
  const admin = createServiceClient()
  if (!await ownedPlan(admin, auth.user.id, id)) return NOT_FOUND()
  try {
    return NextResponse.json(await loadDayOne(admin, id))
  } catch (e) {
    if (e instanceof DayOneNotReady) return NOT_READY()
    return NextResponse.json({ error: 'Could not load Day One. Please try again.' }, { status: 500 })
  }
}

// Add a note (appended; never edits HR's text or an earlier note)
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole('manager')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const limit = await rateLimit(await rateLimitKey('manager:day-one-note', user.id), 30, 15 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many notes in a short time. Please wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    )
  }

  const read = await readJsonBody(request)
  if (!read.ok) return NextResponse.json({ error: read.status === 413 ? BODY_TOO_LARGE : INVALID_REQUEST }, { status: read.status })
  const parsed = DayOneNoteSchema.safeParse(read.data)
  if (!parsed.success) {
    const { field, message } = firstIssue(parsed.error)
    return NextResponse.json({ error: message, field }, { status: 400 })
  }

  const { id } = await params
  const admin = createServiceClient()
  if (!await ownedPlan(admin, user.id, id)) return NOT_FOUND()

  const result = await addDayOneNote(admin, id, user.id, parsed.data.note)
  if (!result.ok) {
    if (result.status === 409) return NextResponse.json({ error: 'HR has not shared Day One yet. You can add notes once it is shared.' }, { status: 409 })
    if (result.status === 503) return NOT_READY()
    return NextResponse.json({ error: 'Could not save your note. Please try again.' }, { status: 500 })
  }
  return NextResponse.json({ ok: true, id: result.id })
}
