import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { readJsonBody, BODY_TOO_LARGE, INVALID_REQUEST } from '@/lib/field-validation'
import { packageLocked } from '@/lib/clearance'
import { loadClearanceRequirements } from '@/lib/clearance-server'
import {
  UPLOAD_PURPOSES, MULTI_DOCUMENT_TYPES, allowedTypes, fileExtension, maxBytes, validSlot, type UploadPurpose,
} from '@/lib/uploads'
import { issueUpload } from '@/lib/uploads-server'

// Step A of an upload (documents, the void cheque, clearance files): the hire says what they want to
// upload; the server checks it and returns a signed upload URL for a path it picks itself (their own
// folder, a random id). Step B: the browser PUTs the file to that URL. Step C: the form's own save
// route confirms the upload (checks the ticket and the stored file) and records it.

const BodySchema = z.strictObject({
  purpose:     z.enum(UPLOAD_PURPOSES),
  slot:        z.string().min(1).max(40),
  fileName:    z.string().min(1).max(1000),
  size:        z.number().int().positive(),
  contentType: z.string().min(1).max(200),
})

// The same limits as the save routes had (per hire, per 15 minutes)
const LIMITS: Record<UploadPurpose, number> = { document: 40, void_cheque: 20, clearance: 20 }

const NO_STORE = { 'Cache-Control': 'no-store' }
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status, headers: NO_STORE })

export async function POST(request: Request) {
  const auth = await requireRole('newhire')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const read = await readJsonBody(request)
  if (!read.ok) return bad(read.status === 413 ? BODY_TOO_LARGE : INVALID_REQUEST, read.status)
  const parsed = BodySchema.safeParse(read.data)
  if (!parsed.success) return bad(INVALID_REQUEST)
  const { purpose, slot, fileName, size, contentType } = parsed.data

  const limit = await rateLimit(await rateLimitKey(`uploads:${purpose}`, user.id), LIMITS[purpose], 15 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many uploads. Please wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds), ...NO_STORE } },
    )
  }

  if (!validSlot(purpose, slot)) return bad(INVALID_REQUEST)
  const ext = fileExtension(fileName)
  const types = allowedTypes(purpose, slot)
  if (!types[ext] || types[ext] !== contentType.toLowerCase()) {
    return bad(purpose === 'clearance' && slot === 'rcmp' ? 'Upload the RCMP form as an Excel (.xlsx) or PDF file.' : 'Only PDF, JPG or PNG files can be uploaded.')
  }
  if (size > maxBytes(purpose)) return bad('File is too large. Maximum size is 10 MB.')

  const admin = createServiceClient()

  // Refuse early what the save would refuse anyway
  if (purpose === 'document' && !MULTI_DOCUMENT_TYPES.includes(slot)) {
    const { data: existing } = await admin.from('newhire_documents').select('form_status')
      .eq('user_id', user.id).eq('document_type', slot).maybeSingle()
    if (existing?.form_status === 'approved') return bad('Document already approved and cannot be replaced.', 409)
  }
  if (purpose === 'clearance') {
    const req = await loadClearanceRequirements(admin, user.id)
    if (!req.required || (slot === 'fingerprint' && !req.fingerprint)) return bad('Forbidden', 403)
    const { data: tracking } = await admin.from('clearance_tracking').select('package_stage').eq('newhire_id', user.id).maybeSingle()
    if (packageLocked(tracking?.package_stage)) return bad('Your clearance package is with the reviewer, so it can’t be changed right now.', 409)
  }

  const issued = await issueUpload(admin, user.id, purpose, slot, ext)
  if (!issued) return bad('Could not start the upload. Please try again.', 500)
  return NextResponse.json(issued, { headers: NO_STORE })
}
