import { hmacHex, hmacVerifyHex } from './auth-secrets'
import { RECOGNITION_UNLOCK_SECONDS } from './recognition-hires'

// The recognition unlock: after a correct emailed reveal code, an HttpOnly cookie that lets the
// "New hires" detail route return mailing addresses and birthdays for RECOGNITION_UNLOCK_MINUTES.
//
//   v1.{expiresAtEpochSeconds}.{signature}
//
// The signature is an HMAC in the 'recognition-unlock' domain over the user id, the signature of
// the otp_session it was issued in, and the expiry. So it works only for that user, only in that
// sign-in session (signing out or signing in again ends it), and only until it expires. It carries
// no personal data. Web Crypto only; no Next.js imports, so the test scripts use it directly.

export const RECOGNITION_UNLOCK_COOKIE = 'recognition_unlock'
// Sent only to the recognition API routes
export const RECOGNITION_UNLOCK_PATH   = '/api/recognition'

const DOMAIN = 'recognition-unlock'

// The session's own signature (the last part of an otp_session value), or null if it has none
export function sessionBinding(otpSessionValue: string | null | undefined): string | null {
  const last = (otpSessionValue ?? '').split('.').pop() ?? ''
  return /^[0-9a-f]{64}$/.test(last) ? last : null
}

export async function signUnlock(userId: string, binding: string, nowMs = Date.now()): Promise<{ value: string; expiresAt: number }> {
  const expiresAt = Math.floor(nowMs / 1000) + RECOGNITION_UNLOCK_SECONDS
  const signature = await hmacHex(DOMAIN, `${userId}.${binding}.${expiresAt}`)
  return { value: `v1.${expiresAt}.${signature}`, expiresAt }
}

export type Unlock = { valid: false } | { valid: true; expiresAt: number }

// Format, expiry (never longer than one unlock from now), user and session binding, signature.
export async function readUnlock(
  value: string | null | undefined, userId: string, binding: string | null, nowMs = Date.now(),
): Promise<Unlock> {
  if (!value || value.length > 100 || !binding) return { valid: false }
  const parts = value.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return { valid: false }
  const [, expRaw, signature] = parts
  if (!/^\d{1,12}$/.test(expRaw) || !/^[0-9a-f]{64}$/.test(signature)) return { valid: false }
  const expiresAt = Number(expRaw)
  const now = Math.floor(nowMs / 1000)
  if (expiresAt <= now || expiresAt > now + RECOGNITION_UNLOCK_SECONDS) return { valid: false }
  try {
    const ok = await hmacVerifyHex(DOMAIN, `${userId}.${binding}.${expiresAt}`, signature)
    return ok ? { valid: true, expiresAt } : { valid: false }
  } catch {
    return { valid: false }   // missing or malformed secret: fail closed
  }
}

export function unlockCookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'strict' as const,
    path:     RECOGNITION_UNLOCK_PATH,
    maxAge:   maxAgeSeconds,
  }
}
