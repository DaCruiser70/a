import { NextResponse } from 'next/server'
import { recognitionGate, auditRecognition, NOT_FOUND } from '@/lib/getting-to-know-you-server'
import { currentUnlock, loadVisibleHire, packageDetails } from '@/lib/recognition-hires-server'
import type { RecognitionHireDetail } from '@/lib/recognition-hires'

// One new hire's page for the recognition role: name, preferred name and start date; the mailing
// address and birthday; and the sent questionnaire (every answer, Question 3 decrypted on the server).
//
// The address and birthday (month and day only) are added only when both hold: HR has approved the
// hire's Personal Info (checked on every request, so a later flag hides them at once), and this
// session holds a valid unlock. Otherwise they are not in the response at all. Every new hire has a
// page for as long as their profile exists; unknown ids, bad ids and staff ids are the same 404.
// Every view is audited on the hire's record (no values, no answers).
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const gate = await recognitionGate('hires-read', 300)
  if (gate instanceof NextResponse) return gate
  const { admin, userId } = gate

  const hire = await loadVisibleHire(admin, id)
  if (!hire) return NOT_FOUND()

  const unlock  = await currentUnlock(userId)
  const details = await packageDetails(admin, hire.id, unlock.valid)
  const stage   = details.stage
  const shown   = stage === 'ready' && unlock.valid

  const body: RecognitionHireDetail = {
    name:           hire.full_name,
    preferred_name: hire.questionnaire?.answers.preferredName?.trim() || null,
    start_date:     hire.start_date,
    address_stage:  stage,
    address_ready:  details.addressReady,
    birthday_ready: details.birthdayReady,
    questionnaire:  hire.questionnaire,
  }
  if (shown) {
    body.unlocked_until = new Date(unlock.expiresAt * 1000).toISOString()
    body.address  = details.address
    body.birthday = details.birthday
  }

  await auditRecognition(admin, hire.id, userId, shown
    ? 'viewed the welcome package details (mailing address and birthday shown)'
    : 'viewed the welcome package details')
  if (hire.questionnaire) await auditRecognition(admin, hire.id, userId, 'viewed the getting to know you questionnaire')

  return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } })
}
