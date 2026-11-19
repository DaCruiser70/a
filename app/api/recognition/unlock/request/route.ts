import { NextResponse } from 'next/server'
import { z } from 'zod'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { RECOGNITION_REVEAL_GROUP } from '@/lib/reveal'
import { issueRevealCode } from '@/lib/reveal-server'
import { CODE_SEND_FAILED } from '@/lib/code-delivery'
import { readJsonBody } from '@/lib/field-validation'
import { recognitionGate, auditRecognition } from '@/lib/getting-to-know-you-server'
import { anyApprovedHire } from '@/lib/recognition-hires-server'

const BodySchema = z.strictObject({ group: z.literal(RECOGNITION_REVEAL_GROUP) })

// Emails the recognition user a 6-digit code to her own AEM address. The same reveal-code store,
// hashing, 5-minute expiry, single use and attempt limit as HR's SIN and banking reveal. The code is
// bound to her own record (not to a hire): one code unlocks every visible hire (verify route).
// Refused, with no email, while no new hire has HR-approved Personal Info: the code could not show
// anything.
export async function POST(request: Request) {
  const gate = await recognitionGate('unlock-request', 30)
  if (gate instanceof NextResponse) return gate
  const { admin, userId } = gate

  // 3 per 10 minutes and 10 per hour, as for HR
  for (const [scope, max, window] of [['recognition:unlock-request:10m', 3, 600], ['recognition:unlock-request:1h', 10, 3600]] as const) {
    const limit = await rateLimit(await rateLimitKey(scope, userId), max, window)
    if (!limit.allowed) {
      return NextResponse.json(
        { error: 'Too many codes requested. Please wait a few minutes and try again.' },
        { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
      )
    }
  }

  const read = await readJsonBody(request, 1024)
  if (!read.ok || !BodySchema.safeParse(read.data).success) {
    return NextResponse.json({ error: 'Invalid request.' }, { status: read.ok ? 400 : read.status })
  }

  const approved = await anyApprovedHire(admin)
  if (approved === null) return NextResponse.json({ error: 'Could not send a code. Please try again.' }, { status: 500 })
  if (!approved) {
    await auditRecognition(admin, userId, userId, 'asked for a reveal code while no new hire has approved Personal Info (no code sent)')
    return NextResponse.json(
      { error: 'There is nothing to reveal yet. Mailing addresses and birthdays appear once HR approves a new hire’s Personal Info.' },
      { status: 409, headers: { 'Cache-Control': 'no-store' } },
    )
  }

  const { data: me } = await admin.from('profiles').select('aem_email').eq('id', userId).maybeSingle()
  const issued = await issueRevealCode(admin, userId, me?.aem_email, userId, RECOGNITION_REVEAL_GROUP)
  if (!issued.ok) {
    if (issued.reason === 'unavailable') return NextResponse.json({ error: 'Reveal is unavailable right now. Please try again later.' }, { status: 503 })
    if (issued.reason === 'send_failed') return NextResponse.json({ error: CODE_SEND_FAILED }, { status: 502 })
    return NextResponse.json({ error: 'Could not send a code. Please try again.' }, { status: 500 })
  }

  await auditRecognition(admin, userId, userId, 'requested a reveal code for mailing addresses and birthdays', 'amber')
  return NextResponse.json(
    issued.devCode ? { ok: true, devCode: issued.devCode } : { ok: true },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
