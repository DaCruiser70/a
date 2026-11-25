'use client'

import { useState } from 'react'
import Modal from '@/components/ui/Modal'
import CharCount from '@/components/ui/CharCount'
import { StatusPill } from '@/components/hr/hire/HireTabBar'
import { FIELD_LIMITS } from '@/lib/field-limits'

export type HrConfirmTask = {
  id:                string
  task_name:         string
  status:            'pending' | 'confirmed'
  confirmed_at:      string | null
  stakeholder_name:  string | null   // pending: "Kavi … or Charmaine …"; confirmed: who confirmed
  confirmed_by_name?: string | null
}

const when = (iso: string) => new Date(iso).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })

// HR Equipment page: the items the named HR confirmers (Kavi, Charmaine) confirm themselves, in the
// stakeholder confirmation style, above the stakeholder confirmations. The same dialog and rules as
// the stakeholder portal (an optional encrypted note; it cannot be undone), sent to
// POST /api/hr/hires/[id]/equipment/confirm, which uses the stakeholder portal's confirm function.
// Other HR users (including the shared hr@ account) see the list read-only; the server refuses them
// too.
export default function HrConfirmCard({ hireId, hireName, tasks, canConfirm, onConfirmed }: {
  hireId:      string
  hireName:    string
  tasks:       HrConfirmTask[]
  canConfirm:  boolean
  onConfirmed: (message: string) => void   // the parent reloads the tasks and shows the toast
}) {
  const [open, setOpen]     = useState<HrConfirmTask | null>(null)
  const [note, setNote]     = useState('')
  const [busy, setBusy]     = useState(false)
  const [error, setError]   = useState('')

  if (tasks.length === 0) return null
  const done = tasks.filter(t => t.status === 'confirmed').length

  function close() {
    if (busy) return
    setOpen(null)
    setNote('')
    setError('')
  }

  async function confirm() {
    if (!open) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch(`/api/hr/hires/${hireId}/equipment/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: open.id, note: note.trim() || null }),
      })
      const out = await res.json().catch(() => ({}))
      if (res.status === 409) {
        // The other confirmer (or another tab) got there first: show the list as it is now
        onConfirmed(`"${open.task_name}" was already confirmed`)
        setBusy(false)
        setOpen(null)
        setNote('')
        return
      }
      if (!res.ok) throw new Error(typeof out.error === 'string' ? out.error : 'Could not confirm. Please try again.')
      onConfirmed(`"${open.task_name}" confirmed`)
      setBusy(false)
      setOpen(null)
      setNote('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not confirm. Please try again.')
      setBusy(false)
    }
  }

  return (
    <section className="hh-card hh-hr-confirm" aria-labelledby="hh-hrconfirm-title">
      <div className="hh-card-head row">
        <div>
          <h2 id="hh-hrconfirm-title" className="hh-card-title">HR confirmations</h2>
          <p className="hh-card-sub">
            {canConfirm
              ? 'Confirm each item once you have completed it for this hire. Either named HR confirmer can confirm.'
              : 'Confirmed by the named HR confirmers (Kavi or Charmaine). Shown here for information.'}
          </p>
        </div>
        <span className="hh-count-inline">{done}/{tasks.length} confirmed</span>
      </div>

      <div>
        {tasks.map(t => (
          <div key={t.id} className="hh-stake">
            <div className="hh-stake-row">
              <div className="hh-doc-text">
                <div className="hh-doc-name">{t.task_name}</div>
                <div className="hh-doc-meta">
                  {t.status === 'confirmed'
                    ? <>Confirmed by {t.confirmed_by_name ?? t.stakeholder_name ?? 'HR'}{t.confirmed_at ? ` · ${when(t.confirmed_at)}` : ''}</>
                    : <>Awaiting confirmation{t.stakeholder_name ? ` from ${t.stakeholder_name}` : ''}</>}
                </div>
              </div>
              <StatusPill tone={t.status === 'confirmed' ? 'green' : 'amber'}>{t.status === 'confirmed' ? 'Confirmed' : 'Pending'}</StatusPill>
              {canConfirm && t.status === 'pending' && (
                <button type="button" className="hh-btn" onClick={() => { setError(''); setOpen(t) }}>
                  Confirm<span className="hh-sr-only"> {t.task_name}</span>
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {open && (
        <Modal title="Confirm task complete?" description="Please confirm that you have completed:" onClose={close} busy={busy}>
          <div className="hh-confirm-item">{open.task_name}</div>
          <p className="hh-confirm-for">for {hireName}. This action cannot be undone.</p>
          <label className="hh-confirm-label" htmlFor="hh-hrconfirm-note">
            Notes for HR <span className="hh-confirm-optional">(optional)</span>
          </label>
          <textarea
            id="hh-hrconfirm-note"
            className="hh-confirm-note"
            rows={3}
            maxLength={FIELD_LIMITS.note}
            aria-describedby="hh-hrconfirm-count hh-hrconfirm-enc"
            value={note}
            onChange={e => setNote(e.target.value)}
            disabled={busy}
          />
          <CharCount id="hh-hrconfirm-count" value={note} max={FIELD_LIMITS.note} />
          <p id="hh-hrconfirm-enc" className="hh-confirm-enc">Encrypted. Only HR can read this.</p>
          {error && <div className="ui-modal-error" role="alert">{error}</div>}
          <div className="ui-modal-actions">
            <button type="button" className="ui-btn-cancel" disabled={busy} onClick={close}>Cancel</button>
            <button type="button" className="ui-btn-primary" disabled={busy} onClick={confirm}>{busy ? 'Confirming…' : 'Yes, confirm'}</button>
          </div>
        </Modal>
      )}
    </section>
  )
}
