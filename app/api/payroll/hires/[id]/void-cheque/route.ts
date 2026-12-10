import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { inPayrollQueue } from '@/lib/payroll-access'
import { getVoidChequeSignedUrl } from '@/lib/void-cheque'
import { isUuid } from '@/lib/review-schemas'
import { payrollViewOnlyQuery, VIEW_ONLY_ERROR } from '@/lib/payroll-view'

const NOT_FOUND = () => NextResponse.json({ error: 'Not found' }, { status: 404 })

// Payroll views the void cheque: VIEW ONLY. The link is the short-lived (60-second) inline kind,
// never an attachment; a request asking for anything else (?download=1 or any other query) is
// refused before anything is looked up. Audited as today: who and what, no file name or path.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole('payroll')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const { id } = await params
  if (!isUuid(id)) return NOT_FOUND()
  if (!payrollViewOnlyQuery(request)) return NextResponse.json({ error: VIEW_ONLY_ERROR }, { status: 400 })

  const admin = createServiceClient()
  // Enforce the same hard boundary as the rest of the payroll portal
  const { data: hire } = await admin.from('profiles').select('status, entered_payroll_queue_at').eq('id', id).maybeSingle()
  if (!inPayrollQueue(hire)) return NOT_FOUND()

  const url = await getVoidChequeSignedUrl(admin, id)
  if (!url) return NextResponse.json({ error: 'No void cheque on file' }, { status: 404 })

  await admin.from('audit_log').insert({
    user_id:      id,
    action_type:  'amber',
    message:      '<strong>Payroll</strong> viewed the void cheque',
    performed_by: user.id,
  })

  return NextResponse.json({ url }, { headers: { 'Cache-Control': 'no-store' } })
}
