import { NextResponse } from 'next/server'
import {
  recognitionGate, loadSubmitted, fromStored, auditRecognition, questionnairePdf, questionnaireFileName, NOT_FOUND,
} from '@/lib/getting-to-know-you-server'

// The hire's sent questionnaire as a PDF, made on request and never stored. Recognition role only.
// Audited. Built from the questionnaire answers alone: never the mailing address or birthday.
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const gate = await recognitionGate('pdf', 60)
  if (gate instanceof NextResponse) return gate
  const { admin, userId } = gate

  const found = await loadSubmitted(admin, id)
  if (!found) return NOT_FOUND()

  const pdf = questionnairePdf(found.name, found.row.submitted_at, fromStored(found.row))
  await auditRecognition(admin, id, userId, 'downloaded the getting to know you questionnaire as a PDF')

  return new NextResponse(new Uint8Array(pdf), {
    status: 200,
    headers: {
      'Content-Type':           'application/pdf',
      'Content-Disposition':    `attachment; filename="${questionnaireFileName(found.name)}"`,
      'Content-Length':         String(pdf.length),
      'Cache-Control':          'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
