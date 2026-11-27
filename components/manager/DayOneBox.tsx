'use client'

import { useEffect, useState } from 'react'
import CharCount from '@/components/ui/CharCount'
import {
  DAY_ONE_FIELDS, DAY_ONE_LABELS, DAY_ONE_NOTE_MAX, DAY_ONE_NOTES_SHOWN, dayOneWhen, type DayOneView,
} from '@/lib/day-one'

// The manager's Day 1 box (Phase 5). HR's Day One is shown read only (plain text), with an "Updated"
// marker when HR changed it after submitting. Below it, the manager's own notes: each labelled with
// who and when, appended, never editing HR's text. Sits inside the plan form, so every button here is
// type="button" and nothing submits the plan.
export default function DayOneBox({ hireId }: { hireId: string }) {
  const [view, setView]       = useState<DayOneView | null>(null)
  const [load, setLoad]       = useState<'loading' | 'ready' | 'notready' | 'error'>('loading')
  const [attempt, setAttempt] = useState(0)
  const [note, setNote]       = useState('')
  const [saving, setSaving]   = useState(false)
  const [error, setError]     = useState('')
  const [notice, setNotice]   = useState('')

  useEffect(() => {
    let cancelled = false
    fetch(`/api/manager/hires/${hireId}/day-one`, { cache: 'no-store' })
      .then(async r => {
        if (cancelled) return
        if (r.status === 503) { setLoad('notready'); return }
        if (!r.ok) { setLoad('error'); return }
        setView(await r.json())
        setLoad('ready')
      })
      .catch(() => { if (!cancelled) setLoad('error') })
    return () => { cancelled = true }
  }, [hireId, attempt])

  async function addNote() {
    setError('')
    setNotice('')
    const text = note.trim()
    if (!text) { setError('Write a note before adding it.'); return }
    if (text.length > DAY_ONE_NOTE_MAX) { setError(`Please keep your note to ${DAY_ONE_NOTE_MAX} characters.`); return }
    setSaving(true)
    try {
      const res = await fetch(`/api/manager/hires/${hireId}/day-one`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: text }),
      })
      const out = await res.json().catch(() => ({}))
      if (!res.ok) { setError(typeof out.error === 'string' ? out.error : 'Could not save your note. Please try again.'); return }
      setNote('')
      setNotice('Note added.')
      setAttempt(a => a + 1)
    } catch {
      setError('Could not reach the server. Check your connection and try again.')
    } finally {
      setSaving(false)
    }
  }

  if (load === 'loading') {
    return (
      <div className="span-2" aria-busy="true" aria-label="Loading Day One">
        <div className="mgr-skeleton line" /><div className="mgr-skeleton line" style={{ width: '70%' }} />
      </div>
    )
  }
  if (load === 'notready') {
    return <div className="d1-empty span-2">Day One is being moved to HR. It will appear here once HR shares it.</div>
  }
  if (load === 'error' || !view) {
    return (
      <div className="mgr-error span-2" role="alert">
        Day One could not be loaded. Check your connection and try again.
        <button type="button" onClick={() => { setLoad('loading'); setAttempt(a => a + 1) }}>Try again</button>
      </div>
    )
  }

  const plan = view.plan
  if (!plan) {
    return (
      <div className="d1-empty span-2">
        <strong>HR fills in Day One.</strong> Once HR shares it, it appears here and you are emailed. You can then add your own notes.
      </div>
    )
  }

  return (
    <div className="d1 span-2">
      <div className="d1-head">
        <span className="d1-from">
          {plan.carried_over
            ? 'Carried over from your onboarding plan. HR has not reviewed it yet.'
            : `From HR${plan.submitted_by ? ` (${plan.submitted_by})` : ''}${plan.submitted_at ? ` · ${dayOneWhen(plan.submitted_at)}` : ''}`}
        </span>
        {plan.updated && (
          <span className="plan-badge draft">
            Updated {dayOneWhen(plan.updated_at)}{plan.updated_by ? ` by ${plan.updated_by}` : ''}
          </span>
        )}
      </div>

      <dl className="d1-answers">
        {DAY_ONE_FIELDS.map(f => (
          <div key={f} className="d1-answer">
            <dt className="form-label">{DAY_ONE_LABELS[f]}</dt>
            <dd className={plan[f] ? 'd1-text' : 'd1-text empty'}>{plan[f] || 'Not answered'}</dd>
          </div>
        ))}
      </dl>
      <p className="d1-readonly">Read only. Only HR can change this; add anything of your own as a note below.</p>

      <div className="d1-notes">
        <h3 className="d1-notes-title">Your notes</h3>
        {view.more_notes && <p className="d1-readonly">Showing the latest {DAY_ONE_NOTES_SHOWN} notes.</p>}
        {view.notes.length === 0
          ? <p className="d1-text empty">No notes yet.</p>
          : (
            <ul className="d1-note-list">
              {view.notes.map(n => (
                <li key={n.id} className="d1-note">
                  <div className="d1-note-meta">{n.author} · {dayOneWhen(n.created_at)}</div>
                  <div className="d1-text">{n.note}</div>
                </li>
              ))}
            </ul>
          )}

        <label className="form-label" htmlFor="d1-note">Add a note <span className="d1-optional">(up to {DAY_ONE_NOTE_MAX} characters)</span></label>
        <textarea
          id="d1-note"
          className={`plan-textarea${error ? ' invalid' : ''}`}
          rows={3}
          maxLength={DAY_ONE_NOTE_MAX}
          value={note}
          disabled={saving}
          aria-invalid={!!error || undefined}
          aria-describedby={`d1-note-count${error ? ' d1-note-error' : ''}`}
          onChange={e => { setNote(e.target.value); setNotice(''); if (error) setError('') }}
        />
        <CharCount id="d1-note-count" value={note} max={DAY_ONE_NOTE_MAX} />
        {error && <div id="d1-note-error" className="plan-field-error" role="alert">{error}</div>}
        {notice && <div className="plan-saved" role="status">{notice}</div>}
        <div className="d1-note-actions">
          <button type="button" className="form-btn-secondary" disabled={saving} onClick={addNote}>
            {saving ? 'Adding…' : 'Add note'}
          </button>
        </div>
      </div>
    </div>
  )
}
