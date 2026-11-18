import { NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { portalsFor } from '@/lib/portals'

// The portals the signed-in user may open (labels and links only), for the header's portal switcher.
// Kept apart from /api/me so that one returns names only.
export async function GET() {
  const auth = await requireRole(...ROLES)
  if (auth instanceof NextResponse) return auth
  const { user, roles } = auth

  const limit = await rateLimit(await rateLimitKey('me:portals', user.id), 240, 5 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests. Please wait a moment.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds), 'Cache-Control': 'no-store' } },
    )
  }

  return NextResponse.json(
    { portals: portalsFor(roles).map(p => ({ label: p.label, href: p.href })) },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
