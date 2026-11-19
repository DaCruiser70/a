import { NextResponse } from 'next/server'
import { z } from 'zod'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { recognitionGate, auditRecognition } from '@/lib/getting-to-know-you-server'
import { listVisibleHires } from '@/lib/recognition-hires-server'
import { NAME_SEARCH_MAX, NAME_SEARCH_PATTERN } from '@/lib/recognition-hires'

const QuerySchema = z.strictObject({
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  limit:  z.coerce.number().int().min(1).max(100).default(25),
  // Name search: letters, spaces, apostrophes, hyphens and periods only; matched against names only
  q:      z.string().max(NAME_SEARCH_MAX).regex(NAME_SEARCH_PATTERN).optional(),
})

// The recognition role's new hires list: name, start date, whether the questionnaire was sent and the
// address stage (HR approval of Personal Info). Never the address, birthday or an answer. Every new
// hire, for as long as their profile exists; upcoming starts soonest first, then past starts most
// recent first, then hires with no start date newest first. Optional name search (?q=). Opening it is
// audited on the reader's own record, at most once a minute; the search text is never audited.
export async function GET(request: Request) {
  const gate = await recognitionGate('hires-list', 240)
  if (gate instanceof NextResponse) return gate
  const { admin, userId } = gate

  const parsed = QuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request.' }, { status: 400 })
  const { offset, limit, q } = parsed.data

  const result = await listVisibleHires(admin, new Date(), offset, limit, q)
  if (!result) return NextResponse.json({ error: 'Could not load the new hires. Please try again.' }, { status: 500 })

  const once = await rateLimit(await rateLimitKey('recognition:hires-list-opened', userId), 1, 60)
  if (once.allowed) await auditRecognition(admin, userId, userId, 'opened the new hires list')

  const { rows, total } = result
  return NextResponse.json(
    { rows, total, hasMore: offset + rows.length < total, nextOffset: offset + rows.length },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
