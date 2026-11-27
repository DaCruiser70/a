import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { isUuid } from '@/lib/review-schemas'
import { FIELD_LIMITS } from '@/lib/field-limits'
import { zText, firstIssue, readJsonBody, BODY_TOO_LARGE, INVALID_REQUEST } from '@/lib/field-validation'
import { deleteNewHire } from '@/lib/delete-hire-server'

// Phase 6: HR permanently deletes a new hire and everything tied to them (lib/delete-hire-server.ts).
// HR only, 5 per 15 minutes, the typed full name is re-checked in the database. Anything that is not
// exactly a new-hire account, and a hire already deleted, gets the same 404.
const Body = z.strictObject({
  confirmName: zText('The full name', FIELD_LIMITS.personName * 2 + 1),
})

const NOT_FOUND = () => NextResponse.json({ error: 'Not found' }, { status: 404 })

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole('hr')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const limit = await rateLimit(await rateLimitKey('hr:delete-hire', user.id), 5, 15 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many delete attempts. Please wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    )
  }

  const { id } = await params
  if (!isUuid(id)) return NOT_FOUND()
  const read = await readJsonBody(request)
  if (!read.ok) return NextResponse.json({ error: read.status === 413 ? BODY_TOO_LARGE : INVALID_REQUEST }, { status: read.status })
  const parsed = Body.safeParse(read.data)
  if (!parsed.success) {
    const { field, message } = firstIssue(parsed.error)
    return NextResponse.json({ error: message, field }, { status: 400 })
  }

  const result = await deleteNewHire(createServiceClient(), id, user.id, parsed.data.confirmName)
  if (!result.ok) {
    switch (result.reason) {
      case 'not_found':
      case 'refused':       return NOT_FOUND()
      case 'name_mismatch': return NextResponse.json({ error: 'The name you typed does not match this hire’s full name. Nothing was deleted.', field: 'confirmName' }, { status: 400 })
      case 'blocked':       return NextResponse.json({ error: 'This hire cannot be deleted: other records still point at them. Nothing was deleted.', blockers: result.blockers }, { status: 409 })
      case 'not_ready':     return NextResponse.json({ error: 'Deleting a hire is not set up yet. Nothing was deleted.' }, { status: 503 })
      default:              return NextResponse.json({ error: 'The hire could not be deleted. Nothing was deleted. Please try again.' }, { status: 500 })
    }
  }

  const storageOk = result.files.failed === 0
  return NextResponse.json({
    ok:        true,
    counts:    result.counts,
    files:     result.files,
    leftovers: result.leftovers,
    // Never hidden: the record is gone either way, but HR is told plainly if files or rows remain
    warning:   !storageOk
      ? `The hire’s records were deleted, but ${result.files.failed} stored file(s) could not be removed. Ask an administrator to run scripts/purge-orphan-hire-files.ts.`
      : result.leftovers.length
        ? 'The hire was deleted, but the check found something still pointing at them. Ask an administrator to look at it.'
        : null,
  })
}
