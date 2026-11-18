import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types'
import { hmacHex, hmacVerifyHex } from '@/lib/auth-secrets'
import {
  allowedTypes, bucketFor, buildUploadPath, maxBytes, parseIssuedPath, type UploadPurpose,
} from '@/lib/uploads'

// Server only. Signed upload URLs for one exact path, tickets that prove the server issued that path to
// that user, and the check of what actually landed in storage. Paths, tokens and tickets are never
// logged; only the path and ticket go back to the browser that asked.

type Admin = SupabaseClient<Database>

export const UPLOAD_TICKET_TTL_SECONDS = 2 * 3600   // signed upload URLs last 2 hours

const ticketData = (userId: string, purpose: UploadPurpose, slot: string, path: string, exp: number) =>
  `${userId}|${purpose}|${slot}|${path}|${exp}`

// "{expiresAt}.{hmac}" over the user, purpose, slot and path
export async function makeUploadTicket(userId: string, purpose: UploadPurpose, slot: string, path: string, now = Date.now()): Promise<string> {
  const exp = Math.floor(now / 1000) + UPLOAD_TICKET_TTL_SECONDS
  return `${exp}.${await hmacHex('upload-ticket', ticketData(userId, purpose, slot, path, exp))}`
}

// True only for a ticket this server issued to this user for exactly this purpose, slot and path,
// still in date, and for a path of the issued shape
export async function checkUploadTicket(
  userId: string, purpose: UploadPurpose, slot: string, path: unknown, ticket: unknown, now = Date.now(),
): Promise<boolean> {
  if (typeof path !== 'string' || typeof ticket !== 'string' || ticket.length > 200) return false
  if (!parseIssuedPath(purpose, slot, userId, path)) return false
  const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(ticket)
  if (!m || Number(m[1]) < Math.floor(now / 1000)) return false
  try {
    return await hmacVerifyHex('upload-ticket', ticketData(userId, purpose, slot, path, Number(m[1])), m[2])
  } catch {
    return false   // missing secret: fail closed
  }
}

export type IssuedUpload = { url: string; token: string; path: string; ticket: string }

// A signed upload URL for a new random path in this user's folder. Never overwrites (no upsert).
export async function issueUpload(admin: Admin, userId: string, purpose: UploadPurpose, slot: string, ext: string): Promise<IssuedUpload | null> {
  const path = buildUploadPath(purpose, slot, userId, randomUUID(), ext)
  const { data, error } = await admin.storage.from(bucketFor(purpose)).createSignedUploadUrl(path)
  if (error || !data?.signedUrl || !data.token) {
    console.error('[uploads] signed upload URL failed')
    return null
  }
  return { url: data.signedUrl, token: data.token, path, ticket: await makeUploadTicket(userId, purpose, slot, path) }
}

// What each allowed extension's file must start with (checked on the stored bytes)
export const FILE_SIGNATURES: Record<string, number[][]> = {
  pdf:  [[0x25, 0x50, 0x44, 0x46]],                 // %PDF
  png:  [[0x89, 0x50, 0x4e, 0x47]],                 // \x89PNG
  jpg:  [[0xff, 0xd8, 0xff]],
  jpeg: [[0xff, 0xd8, 0xff]],
  xlsx: [[0x50, 0x4b, 0x03, 0x04]],                 // PK.. (zip)
}

export type StoredUpload = { ok: true; ext: string; size: number } | { ok: false; reason: 'missing' | 'rejected' }

// The object really is at the issued path, non-empty, within the size limit, of the allowed type, and
// its first bytes match that type. Anything else is removed from storage and refused.
export async function verifyStoredUpload(admin: Admin, userId: string, purpose: UploadPurpose, slot: string, path: string): Promise<StoredUpload> {
  const ext = parseIssuedPath(purpose, slot, userId, path)
  if (!ext) return { ok: false, reason: 'rejected' }
  const bucket = admin.storage.from(bucketFor(purpose))
  const { data: blob, error } = await bucket.download(path)
  if (error || !blob) return { ok: false, reason: 'missing' }

  const contentType = (blob.type || '').split(';')[0].trim().toLowerCase()
  const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer())
  const signatureOk = (FILE_SIGNATURES[ext] ?? []).some(sig => sig.every((byte, i) => head[i] === byte))
  if (blob.size === 0 || blob.size > maxBytes(purpose) || contentType !== allowedTypes(purpose, slot)[ext] || !signatureOk) {
    const { error: removeError } = await bucket.remove([path])
    if (removeError) console.error('[uploads] failed to remove a rejected upload')
    return { ok: false, reason: 'rejected' }
  }
  return { ok: true, ext, size: blob.size }
}
