'use client'

import { Suspense } from 'react'
import '../../../styles/components/portal-theme.css'
import '../../../styles/pages/hr-hire.css'
import '../../../styles/pages/clearance-portal.css'
import '../../../styles/pages/recognition-portal.css'
import PortalHeader from '@/components/ui/PortalHeader'
import { useMe } from '@/lib/use-me'
import NewHiresPanel from './NewHiresPanel'

// The recognition portal: one list of new hires. Each opens a page with the welcome-package details
// and the "Getting to know you" questionnaire. Uses the clearance portal's layout, in this portal's
// own colour (data-portal).
export default function RecognitionDashboardPage() {
  const { me } = useMe()
  const firstName = me?.name?.split(' ')[0]

  return (
    <div className="cp-page hh" data-portal="recognition">
      <PortalHeader portal="recognition" />

      <header className="cp-hero">
        <div className="cp-container">
          <div className="cp-hero-tag">Recognition</div>
          <h1 className="cp-title">{firstName ? `Welcome, ${firstName}` : 'Recognition'}</h1>
          <p className="cp-sub">New hires, their questionnaires, and the details you need to send each one a welcome package.</p>
        </div>
      </header>

      <main className="cp-container cp-body">
        {/* The list reads its page and search from the address */}
        <Suspense fallback={<section className="hh-card hh-skeleton-card" aria-busy="true" aria-label="Loading new hires"><div className="hh-skeleton" /><div className="hh-skeleton" /></section>}>
          <NewHiresPanel />
        </Suspense>
      </main>
    </div>
  )
}
