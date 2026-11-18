import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole, ROLES } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'

// The signed-in user's own name, and nothing else (no email, no roles). On a shared
// project-management account, the team member who signed in. The portal list is /api/me/portals.
export async function GET() {
  const auth = await requireRole(...ROLES)
  if (auth instanceof NextResponse) return auth
  const { user, member } = auth

  const limit = await rateLimit(await rateLimitKey('me:read', user.id), 240, 5 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests. Please wait a moment.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds), 'Cache-Control': 'no-store' } },
    )
  }

  const { data: profile, error } = await createServiceClient()
    .from('profiles')
    .select('full_name, preferred_name')
    .eq('id', user.id)
    .maybeSingle()
  if (error) console.error(`[me] profile lookup failed (code ${error.code})`)

  const fullName  = (member?.member_name || profile?.full_name || '').trim()
  const firstName = (member ? '' : profile?.preferred_name?.trim()) || fullName.split(/\s+/)[0] || ''
  return NextResponse.json({ firstName, fullName }, { headers: { 'Cache-Control': 'no-store' } })
}
