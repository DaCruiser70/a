import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { rateLimit, rateLimitKey } from '@/lib/rate-limit'
import { hasCompanyVehicle, workPermitHires } from '@/lib/hire-status'
import { recomputeProfileStatus } from '@/lib/hire-status-server'
import { documentDisplayLabel } from '@/lib/required-documents'
import { syncClearancePackage } from '@/lib/clearance-package'
import { afterHireFormSaved, afterResubmit } from '@/lib/submission-server'
import { FIELD_LIMITS, displayFileName } from '@/lib/field-limits'
import { zText, zIsoDate, firstIssue, readJsonBody, BODY_TOO_LARGE, INVALID_REQUEST } from '@/lib/field-validation'
import { DOCUMENTS_BUCKET as BUCKET, DOCUMENT_TYPES, MULTI_DOCUMENT_TYPES as MULTI_TYPES } from '@/lib/uploads'
import { checkUploadTicket, verifyStoredUpload } from '@/lib/uploads-server'

// Step C of a document upload (A: POST /api/forms/uploads issues a signed URL for a path the server
// picks; B: the browser uploads to it). Only what the page sends. The path must carry the ticket the
// server issued to THIS hire for THIS document type, and the stored file must pass the size, type and
// first-bytes check. Completeness is never taken from the browser: it is worked out from the stored
// documents after the save (afterHireFormSaved). Sizes come from storage, never from the browser.
const BodySchema = z.strictObject({
  document_type:  z.enum(DOCUMENT_TYPES, { error: 'Unknown document type.' }),
  document_label: zText('Document name', FIELD_LIMITS.shortText),
  file_path:      z.string().min(1).max(200),
  upload_ticket:  z.string().min(1).max(200),
  file_name:      z.string().max(1000),
  expiry_date:    zIsoDate.nullable().optional(),
})

export async function GET() {
  const auth = await requireRole('newhire')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const admin = createServiceClient()
  // file_path is deliberately excluded — storage paths never leave the server
  const [{ data: documents }, { data: equipment }, { data: profile }] = await Promise.all([
    admin
      .from('newhire_documents')
      .select('id, user_id, document_type, document_label, file_name, file_size, expiry_date, form_status, flag_reason, uploaded_at, updated_at, reviewed_at, reviewed_by, sharepoint_filed, sharepoint_filed_at')
      .eq('user_id', user.id)
      .order('uploaded_at', { ascending: false }),
    admin.from('equipment_provisioning').select('items').eq('user_id', user.id).maybeSingle(),
    admin.from('profiles').select('office_location').eq('id', user.id).maybeSingle(),
  ])

  // company_vehicle: the Driver's License (both sides) is then the required ID; needs_work_permit:
  // the SIN starts with 9, so a work permit is required (lib/required-documents.ts). The flag only,
  // never the SIN. office_location: the hire's own office, for the provincial TD1 hint
  return NextResponse.json({
    documents: documents ?? [],
    company_vehicle: hasCompanyVehicle(equipment?.items),
    needs_work_permit: (await workPermitHires(admin, [user.id])).has(user.id),
    office_location: profile?.office_location ?? null,
  })
}

export async function POST(request: Request) {
  const auth = await requireRole('newhire')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const limit = await rateLimit(await rateLimitKey('forms:documents', user.id), 40, 15 * 60)
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many uploads. Please wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    )
  }

  const read = await readJsonBody(request)
  if (!read.ok) return NextResponse.json({ error: read.status === 413 ? BODY_TOO_LARGE : INVALID_REQUEST }, { status: read.status })
  const parsed = BodySchema.safeParse(read.data)
  if (!parsed.success) {
    const { field, message } = firstIssue(parsed.error)
    return NextResponse.json({ error: message, field }, { status: 400 })
  }
  const { document_type, file_path, upload_ticket, expiry_date } = parsed.data
  // Known types get their fixed label ("Driver’s License: front", "Work Permit"); trade licences and
  // certifications keep the name the hire picked
  const document_label = documentDisplayLabel(document_type, parsed.data.document_label)
  const file_name = displayFileName(parsed.data.file_name, `${document_type}.pdf`)

  // Issued by this server to this hire for this document type (path shape, owner, expiry, signature)
  if (!(await checkUploadTicket(user.id, 'document', document_type, file_path, upload_ticket))) {
    return NextResponse.json({ error: 'That upload could not be confirmed. Please upload the file again.' }, { status: 400 })
  }

  const admin = createServiceClient()

  // The file must really be at that path, and be what it claims (removed from storage if not)
  const stored = await verifyStoredUpload(admin, user.id, 'document', document_type, file_path)
  if (!stored.ok) {
    return NextResponse.json({
      error: stored.reason === 'missing'
        ? 'We could not find your upload. Please upload the file again.'
        : 'That file could not be accepted. Upload a PDF, JPG or PNG of 10 MB or less.',
    }, { status: 400 })
  }
  const size = stored.size

  let resubmitVersion: string | null = null
  if (MULTI_TYPES.includes(document_type)) {
    const { error } = await admin.from('newhire_documents').insert({
      user_id:       user.id,
      document_type,
      document_label,
      file_path,
      file_name,
      file_size:     size,
      expiry_date:   expiry_date ?? null,
      form_status:   'review',
      flag_reason:   null,
      reviewed_at:   null,
      reviewed_by:   null,
      sharepoint_filed:    null,
      sharepoint_filed_at: null,
    })
    if (error) {
      console.error(`newhire_documents insert failed (code ${error.code})`)
      return NextResponse.json({ error: 'Failed to save document. Please try again.' }, { status: 500 })
    }
  } else {
    // One row per slot: an upload replaces the earlier file (unless HR already approved it)
    const { data: existing } = await admin
      .from('newhire_documents')
      .select('id, form_status, file_path, uploaded_at')
      .eq('user_id', user.id)
      .eq('document_type', document_type)
      .maybeSingle()
    // A sent-back document being replaced: the same version as its flag notice (id and upload time)
    // (HR's and payroll's document review store a send-back as 'rejected')
    resubmitVersion = existing?.form_status === 'rejected' ? `${existing.id}:${existing.uploaded_at}` : null

    if (existing?.form_status === 'approved') {
      await admin.storage.from(BUCKET).remove([file_path])
      return NextResponse.json({ error: 'Document already approved and cannot be replaced.' }, { status: 409 })
    }

    const { error } = existing
      ? await admin.from('newhire_documents').update({
          document_label,
          file_path,
          file_name,
          file_size:   size,
          expiry_date: expiry_date ?? null,
          form_status: 'review',
          flag_reason: null,
          // A new file is a new upload: its time keys the next send-back and resubmission notices
          // (without this, a second send-back of the same slot was dropped as a duplicate)
          uploaded_at: new Date().toISOString(),
          updated_at:  new Date().toISOString(),
        }).eq('id', existing.id)
      : await admin.from('newhire_documents').insert({
          user_id:       user.id,
          document_type,
          document_label,
          file_path,
          file_name,
          file_size:     size,
          expiry_date:   expiry_date ?? null,
          form_status:   'review',
          flag_reason:   null,
          reviewed_at:   null,
          reviewed_by:   null,
          sharepoint_filed:    null,
          sharepoint_filed_at: null,
        })
    if (error) {
      console.error(`newhire_documents save failed (code ${error.code})`)
      return NextResponse.json({ error: 'Failed to save document. Please try again.' }, { status: 500 })
    }
    // The replaced file goes only after the row points at the new one
    if (existing?.file_path && existing.file_path !== file_path) {
      const { error: removeError } = await admin.storage.from(BUCKET).remove([existing.file_path])
      if (removeError) console.error('[documents] failed to remove a replaced file')
    }
  }

  await afterResubmit(admin, user.id, 'documents', resubmitVersion)

  // Documents are one of the 5 onboarding items: refresh the stored status (and payroll queueing)
  await recomputeProfileStatus(admin, user.id)
  // An ID document (driver's licence or alternate ID) is part of the clearance package
  await syncClearancePackage(admin, user.id, user.id)

  // Whether every required item is now sent, decided from the STORED documents and forms. The
  // page only uses this to offer the "what happens next" link; it never redirects on an upload.
  const { complete } = await afterHireFormSaved(admin, user.id)
  return NextResponse.json({ ok: true, complete })
}
