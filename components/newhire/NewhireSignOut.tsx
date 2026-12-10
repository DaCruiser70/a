'use client'

import '../../styles/components/newhire-signout.css'

// Sign out in the new hire's white top bar (welcome page and forms checklist): one shared,
// clearly visible outlined button. Sign-out itself is unchanged: POST /api/auth/logout, then /login.
async function signOut() {
  await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {})
  window.location.href = '/login'
}

export default function NewhireSignOut() {
  return (
    <button type="button" className="nh-signout" onClick={signOut}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
        <polyline points="16 17 21 12 16 7"/>
        <line x1="21" y1="12" x2="9" y2="12"/>
      </svg>
      Sign out
    </button>
  )
}
