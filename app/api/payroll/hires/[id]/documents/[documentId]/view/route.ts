import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { inPayrollQueue } from '@/lib/payroll-access'
import { getDocumentSignedUrl } from '@/lib/document-view'
import { documentDisplayLabel } from '@/lib/required-documents'
import { isUuid } from '@/lib/review-schemas'
import { esc } from '@/lib/safe-html'
import { payrollViewOnlyQuery, VIEW_ONLY_ERROR } from '@/lib/payroll-view'

const PAYROLL_DOC_TYPES = new Set(['td1_federal', 'td1_provincial', 'direct_deposit'])
const NOT_FOUND = () => NextResponse.json({ error: 'Not found' }, { status: 404 })

// Payroll views one tax or deposit document: VIEW ONLY. The link is the short-lived (60-second)
// inline kind, never an attachment, and a request asking for anything else (?download=1 or any other
// query) is refused before anything is looked up. Audited as today: who, which document, no file name.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; documentId: string }> }
) {
  const auth = await requireRole('payroll')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const { id, documentId } = await params
  if (!isUuid(id) || !isUuid(documentId)) return NOT_FOUND()
  if (!payrollViewOnlyQuery(request)) return NextResponse.json({ error: VIEW_ONLY_ERROR }, { status: 400 })

  const admin = createServiceClient()
  const { data: hire } = await admin.from('profiles').select('status, entered_payroll_queue_at').eq('id', id).maybeSingle()
  if (!inPayrollQueue(hire)) return NOT_FOUND()

  const result = await getDocumentSignedUrl(admin, id, documentId)
  // Treat non-payroll document types identically to not-found so payroll
  // cannot enumerate which other document types exist for a hire.
  if (!result || !PAYROLL_DOC_TYPES.has(result.document_type)) return NOT_FOUND()

  await admin.from('audit_log').insert({
    user_id:      id,
    action_type:  'amber',
    message:      `<strong>Payroll</strong> viewed ${esc(documentDisplayLabel(result.document_type, null))}`,
    performed_by: user.id,
  })

  return NextResponse.json({ url: result.url }, { headers: { 'Cache-Control': 'no-store' } })
}
