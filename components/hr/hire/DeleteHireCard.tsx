'use client'

import { useState } from 'react'
import Modal from '@/components/ui/Modal'

// Phase 6: the "Danger zone" at the bottom of the hire's Overview tab. Permanently deletes the new
// hire and everything tied to them (POST /api/hr/hires/[id]/delete). The confirm button stays
// disabled until the full name is typed exactly; the server re-checks it. Cancel and Escape close
// the dialog and focus stays inside it (the shared Modal).

// What is removed, in plain words (the server's list is in lib/delete-hire-server.ts and the SQL)
const REMOVED = [
  'The login account and profile (every open session ends)',
  'Personal information, banking, SIN and policy acknowledgement',
  'Every uploaded document and file: ID, Driver’s Licence front and back, work permit, void cheque, clearance files',
  'Security clearance records and the Getting to know you questionnaire',
  'Equipment, stakeholder and HR confirmation tasks, and the company vehicle request',
  'The manager’s plan, Day One and the manager’s notes',
  'Project management requests',
  'HR notes, reveal and one-time codes, password links',
  'Queued emails and reminders for this hire (cancelled, never sent)',
  'This hire’s activity history',
]

const collapse = (v: string) => v.trim().replace(/\s+/g, ' ')

export default function DeleteHireCard({ hireId, hireName, onDeleted }: {
  hireId:    string
  hireName:  string
  onDeleted: (warning: string | null) => void   // the parent leaves the page
}) {
  const [open, setOpen]     = useState(false)
  const [typed, setTyped]   = useState('')
  const [busy, setBusy]     = useState(false)
  const [error, setError]   = useState('')

  const matches = collapse(typed) !== '' && collapse(typed) === collapse(hireName)

  function close() {
    if (busy) return
    setOpen(false)
    setTyped('')
    setError('')
  }

  async function confirm() {
    if (!matches) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch(`/api/hr/hires/${hireId}/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmName: typed }),
      })
      const out = await res.json().catch(() => ({}))
      if (res.status === 404) {
        setError('This hire no longer exists, or cannot be deleted here. Nothing was deleted.')
        setBusy(false)
        return
      }
      if (!res.ok) {
        setError(typeof out.error === 'string' ? out.error : 'The hire could not be deleted. Please try again.')
        setBusy(false)
        return
      }
      onDeleted(typeof out.warning === 'string' ? out.warning : null)
    } catch {
      setError('Could not reach the server. Check your connection and try again. Nothing was deleted.')
      setBusy(false)
    }
  }

  return (
    <section className="hh-card hh-danger" aria-labelledby="hh-danger-title">
      <div className="hh-card-head row">
        <div>
          <h2 id="hh-danger-title" className="hh-card-title">Danger zone</h2>
          <p className="hh-card-sub">Permanently delete this new hire and everything tied to them. This cannot be undone.</p>
        </div>
        <button type="button" className="hh-btn danger" onClick={() => { setError(''); setOpen(true) }}>
          Delete new hire
        </button>
      </div>

      {open && (
        <Modal
          title="Delete this new hire permanently?"
          description="This permanently deletes the person and everything tied to them. It cannot be undone."
          onClose={close}
          busy={busy}
        >
          <div className="hh-danger-warning" role="note">
            <strong>Warning:</strong> {hireName} and all of the following will be removed for good:
          </div>
          <ul className="hh-danger-list">
            {REMOVED.map(r => <li key={r}>{r}</li>)}
          </ul>
          <p className="hh-danger-keep">One entry is kept in the activity log: who deleted a hire, when, and how many records were removed. It holds no name or personal details.</p>
          <label className="hh-label" htmlFor="hh-delete-name">
            Type the hire&apos;s full name to confirm: <span className="hh-danger-name">{hireName}</span>
          </label>
          <input
            id="hh-delete-name"
            className="hh-danger-input"
            value={typed}
            autoComplete="off"
            spellCheck={false}
            maxLength={121}
            disabled={busy}
            aria-describedby="hh-delete-hint"
            onChange={e => { setTyped(e.target.value); if (error) setError('') }}
          />
          <p id="hh-delete-hint" className="hh-danger-hint">
            {matches ? 'Name matches. You can now delete.' : 'The delete button stays off until the name matches exactly.'}
          </p>
          {error && <div className="ui-modal-error" role="alert">{error}</div>}
          <div className="ui-modal-actions">
            <button type="button" className="ui-btn-cancel" disabled={busy} onClick={close}>Cancel</button>
            <button type="button" className="hh-btn danger" disabled={!matches || busy} onClick={confirm}>
              {busy ? 'Deleting…' : 'Delete permanently'}
            </button>
          </div>
        </Modal>
      )}
    </section>
  )
}
