import { NextResponse } from 'next/server'
import { redirect } from 'next/navigation'
import { requireRole } from '@/lib/roles'

// Server-side gate for the recognition portal (the middleware already routes by role; this runs the
// same requireRole('recognition') the API routes use before anything renders).
export default async function RecognitionLayout({ children }: { children: React.ReactNode }) {
  const auth = await requireRole('recognition')
  if (auth instanceof NextResponse) redirect('/login')
  return children
}
