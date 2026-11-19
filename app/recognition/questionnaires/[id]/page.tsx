import { redirect } from 'next/navigation'

// The old questionnaire page (still linked from earlier emails): the questionnaire now lives on the
// hire's page, so send the reader there. The recognition layout's role check runs first.
export default async function OldQuestionnairePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  redirect(`/recognition/hires/${encodeURIComponent(id)}`)
}
