'use client'

import { useEffect, useState } from 'react'
import CharCount from '@/components/ui/CharCount'
import { StatusPill } from '@/components/hr/hire/HireTabBar'
import {
  DAY_ONE_FIELDS, DAY_ONE_LABELS, DAY_ONE_TEXT_MAX, EMPTY_DAY_ONE, dayOneWhen,
  type DayOneAnswers, type DayOneView,
} from '@/lib/day-one'

type Data = DayOneView & { has_manager: boolean }

// Day One on the hire's HR page (Plan & Project tab), Phase 5. The two questions that used to be on
// the manager's form, unchanged. HR fills them in and submits; the manager sees them read only in
// their Day 1 box and is emailed (a link only). HR can change them afterwards: the manager sees the
// latest version marked "Updated" and is emailed again. The manager's notes are shown below, read only.
export default function DayOneCard({ hireId, onSaved }: {
  hireId:  string
  onSaved: (message: string, outcome: 'created' | 'updated') => void
}) {
  const [data, setData]         = useState<Data | null>(null)
  const [load, setLoad]         = useState<'loading' | 'ready' | 'notready' | 'error'>('loading')
  const [attempt, setAttempt]   = useState(0)
  const [answers, setAnswers]   = useState<DayOneAnswers>(EMPTY_DAY_ONE)
  const [saving, setSaving]     = useState(false)
  const [error, setError]       = useState('')
  const [errorField, setErrorField] = useState<string | null>(null)
  const [notice, setNotice]     = useState('')

  useEffect(() => {
    let cancelled = false
    fetch(`/api/hr/hires/${hireId}/day-one`, { cache: 'no-store' })
      .then(async r => {
        if (cancelled) return
        if (r.status === 503) { setLoad('notready'); return }
        if (!r.ok) { setLoad('error'); return }
        const d: Data = await r.json()
        setData(d)
        setAnswers({
          day_one_contact: d.plan?.day_one_contact ?? '',
          first_day_gear:  d.plan?.first_day_gear ?? '',
        })
        setLoad('ready')
      })
      .catch(() => { if (!cancelled) setLoad('error') })
    return () => { cancelled = true }
  }, [hireId, attempt])

  const plan     = data?.plan ?? null
  const shared   = !!plan && !plan.carried_over
  const changed  = !plan
    || (plan.day_one_contact ?? '') !== answers.day_one_contact.trim()
    || (plan.first_day_gear ?? '') !== answers.first_day_gear.trim()

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setErrorField(null)
    setNotice('')
    if (!answers.day_one_contact.trim() && !answers.first_day_gear.trim()) {
      setError('Answer at least one question before submitting.')
      setErrorField('day_one_contact')
      return
    }
    setSaving(true)
    try {
      const res = await fetch(`/api/hr/hires/${hireId}/day-one`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ day_one_contact: answers.day_one_contact, first_day_gear: answers.first_day_gear }),
      })
      const out = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(typeof out.error === 'string' ? out.error : 'Could not save Day One. Please try again.')
        setErrorField(typeof out.field === 'string' ? out.field : null)
        return
      }
      if (out.outcome === 'unchanged') {
        setNotice('No changes to save.')
      } else {
        const who = data?.has_manager ? ' The manager has been emailed.' : ' No manager is assigned yet; they will see it once assigned.'
        const msg = out.outcome === 'created' ? `Day One shared with the manager.${who}` : `Day One updated.${who}`
        setNotice(msg)
        onSaved(out.outcome === 'created' ? 'Day One shared with the manager' : 'Day One updated', out.outcome)
        setAttempt(a => a + 1)
      }
    } catch {
      setError('Could not reach the server. Check your connection and try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="hh-card" id="hh-day-one" aria-labelledby="hh-day-one-title">
      <div className="hh-card-head row">
        <div>
          <h2 id="hh-day-one-title" className="hh-card-title">Day One</h2>
          <p className="hh-card-sub">Help them feel welcome from the first morning. The manager sees this read only and can add notes.</p>
        </div>
        {load === 'ready' && (
          shared
            ? <StatusPill tone={plan!.updated ? 'navy' : 'green'}>{plan!.updated ? 'Updated' : 'Shared'}</StatusPill>
            : <StatusPill tone="amber">{plan?.carried_over ? 'Carried over' : 'Not shared'}</StatusPill>
        )}
      </div>

      {load === 'loading' && (
        <div className="hh-card-body" aria-busy="true" aria-label="Loading Day One"><div className="hh-skeleton" /><div className="hh-skeleton" /></div>
      )}
      {load === 'notready' && (
        <div className="hh-empty">Day One is not set up yet (the Phase 5 database update has not been run).</div>
      )}
      {load === 'error' && (
        <div className="hh-card-body">
          <div className="hh-error" role="alert">
            Day One could not be loaded.
            <button type="button" className="hh-btn" onClick={() => { setLoad('loading'); setAttempt(a => a + 1) }}>Try again</button>
          </div>
        </div>
      )}

      {load === 'ready' && data && (
        <form className="hh-card-body hh-d1" onSubmit={submit} noValidate>
          <p className="hh-d1-status">
            {shared
              ? <>Shared{plan!.submitted_by ? ` by ${plan!.submitted_by}` : ''}{plan!.submitted_at ? ` · ${dayOneWhen(plan!.submitted_at)}` : ''}
                  {plan!.updated && <> · Updated{plan!.updated_by ? ` by ${plan!.updated_by}` : ''} · {dayOneWhen(plan!.updated_at)}</>}</>
              : plan?.carried_over
                ? 'Carried over from the manager’s onboarding plan. Check it and submit to share it as HR’s Day One.'
                : 'Not shared yet. Fill this in and submit; the manager is emailed a link.'}
          </p>

          {DAY_ONE_FIELDS.map(f => {
            const id = `hh-d1-${f}`
            const invalid = errorField === f
            return (
              <div key={f} className="hh-d1-field">
                <label className="hh-label" htmlFor={id}>{DAY_ONE_LABELS[f]}</label>
                <textarea
                  id={id}
                  className="hh-textarea"
                  rows={3}
                  maxLength={DAY_ONE_TEXT_MAX}
                  value={answers[f]}
                  disabled={saving}
                  aria-invalid={invalid || undefined}
                  aria-describedby={`${id}-count${invalid ? ' hh-d1-error' : ''}`}
                  onChange={e => { const v = e.target.value; setAnswers(a => ({ ...a, [f]: v })); setNotice('') }}
                />
                <CharCount id={`${id}-count`} value={answers[f]} max={DAY_ONE_TEXT_MAX} />
              </div>
            )
          })}

          {error && <div id="hh-d1-error" className="hh-error" role="alert">{error}</div>}
          {notice && <p className="hh-d1-notice" role="status">{notice}</p>}

          <div className="hh-btn-row">
            <button type="submit" className="hh-btn" disabled={saving || (shared && !changed)}>
              {saving ? 'Saving…' : shared ? 'Save changes' : 'Submit Day One'}
            </button>
          </div>

          <div className="hh-d1-notes">
            <h3 className="hh-d1-notes-title">Manager&apos;s notes</h3>
            {data.notes.length === 0
              ? <p className="hh-empty flush">No notes from the manager yet.</p>
              : (
                <ul className="hh-notes">
                  {data.notes.map(n => (
                    <li key={n.id} className="hh-note">
                      <div className="hh-note-text">{n.note}</div>
                      <div className="hh-note-meta">{n.author} · {dayOneWhen(n.created_at)}</div>
                    </li>
                  ))}
                </ul>
              )}
          </div>
        </form>
      )}
    </section>
  )
}
