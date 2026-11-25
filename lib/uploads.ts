// Upload rules shared by the browser (lib/upload-client.ts) and the server (lib/uploads-server.ts,
// POST /api/forms/uploads and the three confirm routes). No server imports.
//
// The browser never picks a storage path. It asks the server for an upload (purpose, slot, file name,
// size, type); the server picks the path itself (the user's id plus a random id) and returns a signed
// upload URL for that exact path, plus a ticket that proves it issued that path to that user.

import { UPLOAD_MAX_BYTES } from '@/lib/field-limits'
import { CLEARANCE_FILE_TYPES, CLEARANCE_FILES_BUCKET, CLEARANCE_MAX_BYTES, type ClearanceKind } from '@/lib/clearance'

export const UPLOAD_PURPOSES = ['document', 'void_cheque', 'clearance'] as const
export type UploadPurpose = typeof UPLOAD_PURPOSES[number]

export const DOCUMENTS_BUCKET   = 'newhire-documents'
export const VOID_CHEQUE_BUCKET = 'void-cheques'   // same as lib/void-cheque.ts (checked by a test)

// Every document type the Documents page offers (the required ones and their rules live in
// lib/required-documents.ts; the rest are optional)
export const DOCUMENT_TYPES = [
  // drivers_license is the front of the licence; drivers_license_back the back (lib/required-documents.ts)
  'td1_federal', 'td1_provincial', 'drivers_license', 'drivers_license_back', 'alternative_id', 'proof_of_insurance',
  'cpic_background_check', 'work_permit', 'trade_license', 'safety_certification',
] as const
export type DocumentType = typeof DOCUMENT_TYPES[number]
export const MULTI_DOCUMENT_TYPES: readonly string[] = ['trade_license', 'safety_certification']

const STANDARD_TYPES: Record<string, string> = {
  pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
}

export function isUploadPurpose(v: unknown): v is UploadPurpose {
  return typeof v === 'string' && (UPLOAD_PURPOSES as readonly string[]).includes(v)
}

// The slots a purpose accepts
export function validSlot(purpose: UploadPurpose, slot: string): boolean {
  if (purpose === 'document') return (DOCUMENT_TYPES as readonly string[]).includes(slot)
  if (purpose === 'void_cheque') return slot === 'void_cheque'
  return slot === 'fingerprint' || slot === 'rcmp'
}

// Extension → content type allowed for this purpose and slot
export function allowedTypes(purpose: UploadPurpose, slot: string): Record<string, string> {
  return purpose === 'clearance' ? CLEARANCE_FILE_TYPES[slot as ClearanceKind] ?? {} : STANDARD_TYPES
}

export function maxBytes(purpose: UploadPurpose): number {
  return purpose === 'clearance' ? CLEARANCE_MAX_BYTES : UPLOAD_MAX_BYTES
}

export function bucketFor(purpose: UploadPurpose): string {
  return purpose === 'document' ? DOCUMENTS_BUCKET : purpose === 'void_cheque' ? VOID_CHEQUE_BUCKET : CLEARANCE_FILES_BUCKET
}

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'

// The path the server issues. userId and randomId are always server values (session id, randomUUID).
export function buildUploadPath(purpose: UploadPurpose, slot: string, userId: string, randomId: string, ext: string): string {
  if (purpose === 'document') return `${userId}/${slot}/${randomId}.${ext}`
  if (purpose === 'void_cheque') return `${userId}/void-cheque-${randomId}.${ext}`
  return `${userId}/${slot}-${randomId}.${ext}`
}

// Is this exactly a path the server could have issued to this user for this purpose and slot?
// Returns the extension, or null. Rejects other users' folders, "..", extra slashes and odd names.
export function parseIssuedPath(purpose: UploadPurpose, slot: string, userId: string, path: string): string | null {
  if (typeof path !== 'string' || path.length > 200 || !validSlot(purpose, slot)) return null
  if (!/^[0-9a-f-]{36}$/.test(userId)) return null
  const exts = Object.keys(allowedTypes(purpose, slot)).join('|')
  const name = purpose === 'document' ? `${slot}/(${UUID_RE})` : purpose === 'void_cheque' ? `void-cheque-(${UUID_RE})` : `${slot}-(${UUID_RE})`
  const m = new RegExp(`^${userId}/${name}\\.(${exts})$`).exec(path)
  return m ? m[2] : null
}
