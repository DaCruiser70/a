import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { z } from 'zod'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { RECOGNITION_REVEAL_GROUP } from '@/lib/reveal'
import { hashRevealCode } from '@/lib/reveal-server'
import { readJsonBody } from '@/lib/field-validation'
import { recognitionGate, auditRecognition } from '@/lib/getting-to-know-you-server'
import { currentSessionBinding } from '@/lib/recognition-hires-server'
import { RECOGNITION_UNLOCK_MINUTES, RECOGNITION_UNLOCK_SECONDS } from '@/lib/recognition-hires'
import { RECOGNITION_UNLOCK_COOKIE, signUnlock, unlockCookieOptions } from '@/lib/recognition-unlock'

const BodySchema = z.strictObject({
  group: z.literal(RECOGNITION_REVEAL_GROUP),
  code:  z.string().regex(/^\d{6}$/),
})
const NO_STORE = { 'Cache-Control': 'no-store' }
const WHAT = 'mailing addresses and birthdays'

// Checks the code atomically (verify_reveal_code: single use, 5 attempts, 5-minute expiry). On
// success sets the unlock cookie for RECOGNITION_UNLOCK_MINUTES, bound to this user and this
// sign-in session. Returns only the unlock's end time: no address, no birthday. Every outcome is
// audited on the reader's own record (no code, no values).
export async function POST(request: Request) {
  const gate = await recognitionGate('unlock-verify', 60)
  if (gate instanceof NextResponse) return gate
  const { admin, userId } = gate

  const limit = await rateLimit(await rateLimitKey('recognition:unlock-verify', userId), 20, 600)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many attempts. Please wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    )
  }

  const read = await readJsonBody(request, 1024)
  const parsed = read.ok ? BodySchema.safeParse(read.data) : null
  if (!parsed?.success) return NextResponse.json({ error: 'Enter the 6-digit code from your email.' }, { status: 400 })

  const binding = await currentSessionBinding()
  if (!binding) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE })

  const { data: result, error } = await admin.rpc('verify_reveal_code', {
    p_hr_user_id: userId,
    p_hire_id:    userId,
    p_group:      RECOGNITION_REVEAL_GROUP,
    p_code_hash:  await hashRevealCode(userId, userId, RECOGNITION_REVEAL_GROUP, parsed.data.code),
  })
  if (error) {
    console.error(`[recognition/unlock] verify failed (code ${error.code})`)
    return NextResponse.json({ error: 'Could not check the code. Please try again.' }, { status: 500 })
  }

  if (result === 'bad') {
    await auditRecognition(admin, userId, userId, `entered a wrong reveal code for ${WHAT}`, 'red')
    return NextResponse.json({ error: 'That code is not right. Check your email and try again.' }, { status: 400 })
  }
  if (result === 'locked') {
    await auditRecognition(admin, userId, userId, `used up the attempts on a reveal code for ${WHAT}`, 'red')
    return NextResponse.json({ error: 'Too many wrong codes. Request a new code.', expired: true }, { status: 400 })
  }
  if (result !== 'ok') {
    await auditRecognition(admin, userId, userId, `tried an expired or used reveal code for ${WHAT}`, 'red')
    return NextResponse.json({ error: 'That code has expired. Request a new code.', expired: true }, { status: 400 })
  }

  const unlock = await signUnlock(userId, binding)
  ;(await cookies()).set(RECOGNITION_UNLOCK_COOKIE, unlock.value, unlockCookieOptions(RECOGNITION_UNLOCK_SECONDS))
  await auditRecognition(admin, userId, userId, `unlocked ${WHAT} for ${RECOGNITION_UNLOCK_MINUTES} minutes`, 'amber')

  return NextResponse.json(
    { values: { unlocked_until: new Date(unlock.expiresAt * 1000).toISOString() } },
    { headers: NO_STORE },
  )
}
