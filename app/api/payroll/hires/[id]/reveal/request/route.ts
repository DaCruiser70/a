import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { inPayrollQueue, PAYROLL_REVEAL_GROUPS } from '@/lib/payroll-access'
import { auditReveal, issueRevealCode } from '@/lib/reveal-server'
import { CODE_SEND_FAILED } from '@/lib/code-delivery'

const BodySchema = z.strictObject({ group: z.enum(PAYROLL_REVEAL_GROUPS) })

const NOT_FOUND   = () => NextResponse.json({ error: 'Not found' }, { status: 404 })
const UNAVAILABLE = () => NextResponse.json({ error: 'Reveal is unavailable right now. Please try again later.' }, { status: 503 })

// Step 1 of payroll's reveal, the same emailed-code flow as HR (lib/reveal-server.ts): a random
// 6-digit code, valid 5 minutes and once, stored only as an HMAC, emailed to the payroll user's own
// address. The email names the kind of record only (never the hire or a value). Only hires in the
// payroll queue. Audited: who and which field (no hire name, no code, no value).
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole('payroll')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  // 3 per 10 minutes and 10 per hour, per payroll user (as HR)
  for (const [scope, max, window] of [['payroll:reveal-request:10m', 3, 600], ['payroll:reveal-request:1h', 10, 3600]] as const) {
    const limit = await rateLimit(await rateLimitKey(scope, user.id), max, window)
    if (!limit.allowed) {
      return NextResponse.json(
        { error: 'Too many codes requested. Please wait a few minutes and try again.' },
        { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
      )
    }
  }

  const { id } = await params
  if (!z.uuid().safeParse(id).success) return NOT_FOUND()

  let raw: unknown
  try { raw = await request.json() } catch { raw = null }
  const parsed = BodySchema.safeParse(raw)
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request.' }, { status: 400 })
  const { group } = parsed.data

  const admin = createServiceClient()
  const { data: hire } = await admin.from('profiles').select('status, entered_payroll_queue_at').eq('id', id).eq('role', 'newhire').maybeSingle()
  if (!inPayrollQueue(hire)) return NOT_FOUND()

  const issued = await issueRevealCode(admin, user.id, user.email, id, group)
  if (!issued.ok) {
    if (issued.reason === 'unavailable') return UNAVAILABLE()
    if (issued.reason === 'send_failed') return NextResponse.json({ error: CODE_SEND_FAILED }, { status: 502 })
    return NextResponse.json({ error: 'Could not send a code. Please try again.' }, { status: 500 })
  }

  await auditReveal(admin, id, user.id, 'Payroll', 'requested', group, 'payroll', { hireName: false })

  return NextResponse.json(
    issued.devCode ? { ok: true, devCode: issued.devCode } : { ok: true },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
