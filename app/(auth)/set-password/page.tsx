import type { Metadata } from 'next'
import Image from 'next/image'
import SetPasswordForm from '../../../components/ui/SetPasswordForm'
import '../../../styles/pages/login-daylight.css'
import '../../../styles/pages/set-password.css'

// Where a welcome or reset email's link lands. Open to signed-out visitors (middleware.ts).
// Response headers (no-referrer, no-store, noindex) are set in next.config.ts.
// Presentation: the login page's "Daylight Circuit" (login-daylight.css) as one calm, centred card:
// the grid and the gold glow, no wires or rings.
export const metadata: Metadata = {
  title:    'Set your password · AEM Onboarding',
  referrer: 'no-referrer',
  robots:   { index: false, follow: false },
}

export default function SetPasswordPage() {
  return (
    <main className="ld-page">
      <header className="ld-brand">
        <span className="ld-logo-pill">
          <Image src="/logo.png" alt="Advanced Energy Management" width={925} height={356} priority className="ld-logo-img" />
        </span>
        <span className="ld-brand-label">Employee Onboarding</span>
      </header>

      <div className="ld-layout ld-layout-single">
        <div className="ld-card-wrap">
          <div className="ld-card-glow" aria-hidden="true" />
          <div className="ld-card sp-card">
            <SetPasswordForm />
          </div>
        </div>
      </div>
    </main>
  )
}
