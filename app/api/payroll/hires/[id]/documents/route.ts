import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { DocumentReviewBody, isUuid } from '@/lib/review-schemas'
import { firstIssue, readJsonBody, BODY_TOO_LARGE, INVALID_REQUEST } from '@/lib/field-validation'
import { recomputeProfileStatus } from '@/lib/hire-status-server'
import { esc } from '@/lib/safe-html'
import { documentDisplayLabel } from '@/lib/required-documents'
import { queueNotification } from '@/lib/notify'
import { inPayrollQueue, PAYROLL_FLAG_ONLY } from '@/lib/payroll-access'

const ALLOWED_DOC_TYPES = new Set(['td1_federal', 'td1_provincial', 'direct_deposit'])

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireRole('payroll')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const admin = createServiceClient()

  const { id } = await params
  if (!isUuid(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const read = await readJsonBody(request)
  if (!read.ok) return NextResponse.json({ error: read.status === 413 ? BODY_TOO_LARGE : INVALID_REQUEST }, { status: read.status })
  const parsed = DocumentReviewBody.safeParse(read.data)
  if (!parsed.success) {
    const { field, message } = firstIssue(parsed.error)
    return NextResponse.json({ error: message, field }, { status: 400 })
  }
  const { documentId, action, reason } = parsed.data
  // Payroll can only FLAG a document (action 'reject', shown as "Flag"). Approving is HR's.
  if (action !== 'reject') return NextResponse.json({ error: PAYROLL_FLAG_ONLY }, { status: 403 })

  // The same boundary as every other payroll route: only hires in the payroll queue
  const { data: hire } = await admin.from('profiles').select('status, entered_payroll_queue_at').eq('id', id).maybeSingle()
  if (!inPayrollQueue(hire)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  // Verify document belongs to this hire and is a payroll-visible type
  const { data: doc } = await admin
    .from('newhire_documents')
    .select('id, user_id, document_type, document_label, uploaded_at')
    .eq('id', documentId)
    .maybeSingle()

  if (!doc || doc.user_id !== id) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (!ALLOWED_DOC_TYPES.has(doc.document_type)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const now = new Date().toISOString()
  const { error } = await admin.from('newhire_documents').update({
    form_status: 'rejected',
    flag_reason: reason,
    reviewed_at: now,
    reviewed_by: user.id,
    updated_at:  now,
  }).eq('id', documentId)

  if (error) {
    console.error(`payroll document review failed (code ${error.code})`)
    return NextResponse.json({ error: 'Could not save. Please try again.' }, { status: 500 })
  }

  // HR's activity log: "<document> was flagged by Payroll — <note>" (the same word the pages use)
  const reasonNote = reason ? ` — ${esc(reason)}` : ''
  await admin.from('audit_log').insert({
    user_id:      id,
    action_type:  'red',
    message:      `${esc(documentDisplayLabel(doc.document_type, doc.document_label))} was <strong>flagged by Payroll</strong>${reasonNote}`,
    performed_by: user.id,
  })

  // Documents are one of the 5 onboarding items: refresh the stored status. A flag can only take the
  // hire out of Approved; the hire stays in payroll's queue (lib/payroll-access.ts).
  await recomputeProfileStatus(admin, id)
  // The hire is told the Documents section needs a fix (once per upload, never the reason)
  await queueNotification({ template: 'item_flagged', hireId: id, payload: { section: 'documents' }, version: `${doc.id}:${doc.uploaded_at}` })

  return NextResponse.json({ ok: true })
}
