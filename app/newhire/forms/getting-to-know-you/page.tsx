'use client'

import Image from 'next/image'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import '../../../../styles/pages/form-pages.css'
import '../../../../styles/pages/getting-to-know-you.css'
import CharCount from '@/components/ui/CharCount'
import Modal from '@/components/ui/Modal'
import { FORMS_HOME } from '@/lib/routes'
import {
  GTKY_CHOICES, GTKY_SECTIONS, GTKY_TEXT, answeredCount, emptyAnswers, isSingleLine, textLimit,
  type GtkyAnswers, type GtkyChoiceKey, type GtkyTextKey,
} from '@/lib/getting-to-know-you'

function getInitials(name: string) {
  return name.split(' ').filter(Boolean).map(n => n[0]).join('').toUpperCase().slice(0, 2)
}

const SECTION_ICONS: Record<string, { tone: 'navy' | 'amber' | 'green'; icon: React.ReactNode }> = {
  about: { tone: 'navy', icon: <><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></> },
  food:  { tone: 'amber', icon: <><path d="M18 8h1a4 4 0 0 1 0 8h-1"/><path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"/><line x1="6" y1="1" x2="6" y2="4"/><line x1="10" y1="1" x2="10" y2="4"/><line x1="14" y1="1" x2="14" y2="4"/></> },
  gifts: { tone: 'green', icon: <><polyline points="20 12 20 22 4 22 4 12"/><rect x="2" y="7" width="20" height="5"/><line x1="12" y1="22" x2="12" y2="7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></> },
  team:  { tone: 'navy', icon: <><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></> },
  fun:   { tone: 'amber', icon: <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/> },
}
const ICON_STROKE = { navy: '#1B3A6B', amber: '#C8920A', green: '#0D5C46' } as const

type Load = 'loading' | 'ready' | 'sent' | 'error'

// The optional "Getting to know you" questionnaire. Every question is optional; at least one answer
// is needed to submit. "Save for later" keeps a draft; Submit sends it and it can no longer be
// changed. Never counted in the five onboarding items.
export default function GettingToKnowYouPage() {
  const router = useRouter()
  const [load, setLoad]           = useState<Load>('loading')
  const [attempt, setAttempt]     = useState(0)
  const [answers, setAnswers]     = useState<GtkyAnswers>(emptyAnswers)
  const [userName, setUserName]   = useState('')
  const [saving, setSaving]       = useState<null | 'save' | 'submit'>(null)
  const [error, setError]         = useState('')
  const [errorField, setErrorField] = useState<string | null>(null)
  const [notice, setNotice]       = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const [res, me] = await Promise.all([
        fetch('/api/forms/getting-to-know-you', { cache: 'no-store' }),
        fetch('/api/me', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null),
      ])
      if (cancelled) return
      if (res.status === 401) { window.location.href = '/login'; return }
      if (me?.fullName) setUserName(me.fullName)
      if (!res.ok) { setLoad('error'); return }
      const data = await res.json() as { state: string; answers: GtkyAnswers | null }
      if (data.state === 'submitted') { setLoad('sent'); return }
      if (data.answers) setAnswers({ ...emptyAnswers(), ...data.answers })
      setLoad('ready')
    })().catch(() => { if (!cancelled) setLoad('error') })
    return () => { cancelled = true }
  }, [attempt])

  function setText(key: GtkyTextKey, value: string) {
    setAnswers(a => ({ ...a, [key]: value }))
    setNotice('')
    if (errorField === key) { setErrorField(null); setError('') }
  }

  function toggleChoice(key: GtkyChoiceKey, choice: string) {
    setAnswers(a => {
      const has = a[key].includes(choice)
      const next = has ? a[key].filter(c => c !== choice) : [...a[key], choice]
      return { ...a, [key]: GTKY_CHOICES[key].filter(c => next.includes(c)) }
    })
    setNotice('')
    if (errorField === key) { setErrorField(null); setError('') }
  }

  const hasAnswer = answeredCount(answers) > 0

  async function send(action: 'save' | 'submit') {
    setSaving(action)
    setError('')
    setErrorField(null)
    setNotice('')
    try {
      const res = await fetch('/api/forms/getting-to-know-you', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, answers }),
      })
      const body = await res.json().catch(() => ({})) as { error?: string; field?: string | null }
      if (res.status === 401) { window.location.href = '/login'; return }
      if (res.status === 409) { setConfirmOpen(false); setLoad('sent'); return }
      if (!res.ok) {
        setConfirmOpen(false)
        setError(body.error ?? 'Failed to save. Please try again.')
        if (body.field) {
          setErrorField(body.field)
          document.getElementById(`gtky-${body.field}`)?.focus()
        }
        return
      }
      if (action === 'submit') {
        // replace, so Back does not return to the sent questionnaire
        router.replace(FORMS_HOME)
        return
      }
      setNotice('Saved. You can come back and finish any time.')
    } catch {
      setConfirmOpen(false)
      setError('Could not reach the server. Check your connection and try again.')
    } finally {
      setSaving(null)
    }
  }

  return (
    <div className="form-page gtky-page">

      <nav className="form-page-nav">
        <div className="form-page-nav-left">
          <Image src="/logo.png" alt="AEM" width={925} height={356} className="form-page-nav-logo" />
          <div className="form-page-nav-div" />
          <span className="form-page-nav-label">Employee Onboarding Portal</span>
        </div>
        <div className="form-page-nav-right">
          <div className="form-page-nav-user">
            <div className="form-page-nav-avatar">{userName ? getInitials(userName) : '…'}</div>
            {userName && <span className="form-page-nav-name">{userName}</span>}
          </div>
        </div>
      </nav>

      <div className="form-page-header">
        <div className="form-page-header-orb" />
        <div className="form-page-header-inner">
          <button type="button" className="form-page-back" onClick={() => router.push(FORMS_HOME)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <polyline points="15 18 9 12 15 6"/>
            </svg>
            Back to checklist
          </button>
          <div className="form-page-step-tag">Optional</div>
          <h1 className="form-page-title">{GTKY_TEXT.heading}</h1>
          <p className="form-page-sub">{GTKY_TEXT.subheading}</p>
        </div>
      </div>

      {load === 'loading' && (
        <div className="form-page-body" aria-busy="true" aria-label="Loading questionnaire">
          <div className="gtky-skeleton" /><div className="gtky-skeleton" />
        </div>
      )}

      {load === 'error' && (
        <div className="form-page-body">
          <div className="gtky-error gtky-error-row" role="alert">
            The questionnaire could not be loaded. Check your connection and try again.
            <button type="button" className="form-btn-secondary" onClick={() => { setLoad('loading'); setAttempt(a => a + 1) }}>Try again</button>
          </div>
        </div>
      )}

      {load === 'sent' && (
        <div className="form-page-body">
          <div className="form-section-card">
            <div className="gtky-sent" role="status">
              <div className="gtky-sent-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
              </div>
              <div className="gtky-sent-title">{GTKY_TEXT.thanks}</div>
              <p className="gtky-sent-text">Your answers have been sent. They can no longer be changed.</p>
              <button type="button" className="form-btn-secondary" onClick={() => router.push(FORMS_HOME)}>← Back to checklist</button>
            </div>
          </div>
        </div>
      )}

      {load === 'ready' && (
        <form className="form-page-body" onSubmit={e => { e.preventDefault(); if (hasAnswer) setConfirmOpen(true) }} noValidate>

          {/* ── Intro note and privacy statement ── */}
          <div className="form-section-card">
            <div className="form-section-header">
              <div className="form-section-icon navy">
                <svg viewBox="0 0 24 24" fill="none" stroke="#1B3A6B" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>
                </svg>
              </div>
              <div>
                <h2 className="form-section-heading">{GTKY_TEXT.noteTitle}</h2>
                <div className="form-section-heading-sub">Every question is optional</div>
              </div>
            </div>
            <div className="form-section-body single-col">
              <div>
                <div className="gtky-note"><p>{GTKY_TEXT.note}</p></div>
                <div className="gtky-note">
                  <div className="gtky-note-title">{GTKY_TEXT.privacyTitle}</div>
                  <p>{GTKY_TEXT.privacy}</p>
                </div>
              </div>
            </div>
          </div>

          {notice && <div className="gtky-saved" role="status">{notice}</div>}

          {GTKY_SECTIONS.map((section, si) => {
            const look = SECTION_ICONS[section.id]
            const last = si === GTKY_SECTIONS.length - 1
            return (
              <div key={section.id} className="form-section-card">
                <div className="form-section-header">
                  <div className={`form-section-icon ${look.tone}`}>
                    <svg viewBox="0 0 24 24" fill="none" stroke={ICON_STROKE[look.tone]} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      {look.icon}
                    </svg>
                  </div>
                  <div>
                    <h2 className="form-section-heading">{section.title}</h2>
                  </div>
                </div>

                <div className="form-section-body single-col">
                  {section.items.map((item, ii) => {
                    if (item.kind === 'heading') return (
                      <div key={`h-${ii}`}>
                        <div className="gtky-question">{item.label}</div>
                        {item.hint && <span className="form-input-hint">{item.hint}</span>}
                      </div>
                    )

                    const id = `gtky-${item.key}`
                    const hintId = item.hint ? `${id}-hint` : undefined
                    const invalid = errorField === item.key

                    if (item.kind === 'choices') return (
                      <fieldset key={item.key} className="form-choice-fieldset" aria-describedby={[hintId, invalid ? `${id}-error` : null].filter(Boolean).join(' ') || undefined}>
                        <legend className="form-label" id={id} tabIndex={-1}>{item.label}</legend>
                        {item.hint && <span className="form-input-hint" id={hintId}>{item.hint}</span>}
                        <div className="form-choice-group">
                          {GTKY_CHOICES[item.key].map((choice, ci) => {
                            const checked = answers[item.key].includes(choice)
                            const cid = `${id}-${ci}`
                            return (
                              <label key={choice} htmlFor={cid} className={`form-choice${checked ? ' selected' : ''}`}>
                                <input id={cid} type="checkbox" checked={checked} onChange={() => toggleChoice(item.key, choice)} />
                                {choice}
                              </label>
                            )
                          })}
                        </div>
                        {invalid && <div className="form-field-error gtky-field-error" id={`${id}-error`}>{error}</div>}
                      </fieldset>
                    )

                    const value = answers[item.key] ?? ''
                    const max = textLimit(item.key)
                    const countId = `${id}-count`
                    const describedBy = [hintId, isSingleLine(item.key) ? null : countId, invalid ? `${id}-error` : null].filter(Boolean).join(' ')
                    return (
                      <div key={item.key} className="form-field">
                        <label className="form-label" htmlFor={id}>{item.label}</label>
                        {item.hint && <span className="form-input-hint" id={hintId}>{item.hint}</span>}
                        {isSingleLine(item.key) ? (
                          <input
                            id={id} className="form-input" value={value} maxLength={max}
                            onChange={e => setText(item.key, e.target.value)}
                            placeholder={item.key === 'preferredName' ? 'Type your name' : undefined}
                            autoComplete={item.key === 'preferredName' ? 'nickname' : 'off'}
                            aria-invalid={invalid || undefined} aria-describedby={describedBy || undefined}
                          />
                        ) : (
                          <>
                            <textarea
                              id={id} className="form-input gtky-textarea" rows={3} value={value} maxLength={max}
                              onChange={e => setText(item.key, e.target.value)}
                              aria-invalid={invalid || undefined} aria-describedby={describedBy || undefined}
                            />
                            <CharCount id={countId} value={value} max={max} />
                          </>
                        )}
                        {invalid && <div className="form-field-error gtky-field-error" id={`${id}-error`}>{error}</div>}
                      </div>
                    )
                  })}
                </div>

                {last && (
                  <>
                    <p className="gtky-thanks">{GTKY_TEXT.thanks}</p>
                    <div className="form-actions">
                      <div className="form-save-note">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                          <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>
                        </svg>
                        Once submitted, your answers can no longer be changed
                      </div>
                      <div className="form-action-btns">
                        <button type="button" className="form-btn-secondary" onClick={() => router.push(FORMS_HOME)}>← Back</button>
                        <button type="button" className="form-btn-secondary" disabled={!!saving} onClick={() => send('save')}>
                          {saving === 'save' ? 'Saving…' : 'Save for later'}
                        </button>
                        <button
                          type="submit" className="form-btn-primary" disabled={!hasAnswer || !!saving}
                          aria-describedby={!hasAnswer ? 'gtky-submit-help' : undefined}
                          style={{ opacity: hasAnswer && !saving ? 1 : 0.5, cursor: hasAnswer && !saving ? 'pointer' : 'not-allowed' }}
                        >
                          Submit
                        </button>
                      </div>
                    </div>
                    {!hasAnswer && <p id="gtky-submit-help" className="form-input-hint gtky-after">Answer at least one question to submit.</p>}
                    {error && !errorField && <div className="gtky-error gtky-after" role="alert">{error}</div>}
                    {error && errorField && <div className="form-sr-only" role="alert">{error}</div>}
                  </>
                )}
              </div>
            )
          })}
        </form>
      )}

      {confirmOpen && (
        <Modal
          title="Submit your answers?"
          description="Once you submit, your answers are sent and can no longer be changed."
          onClose={() => setConfirmOpen(false)}
          busy={saving === 'submit'}
        >
          <div className="ui-modal-actions">
            <button type="button" className="ui-btn-cancel" disabled={saving === 'submit'} onClick={() => setConfirmOpen(false)}>Cancel</button>
            <button type="button" className="ui-btn-primary" disabled={saving === 'submit'} onClick={() => send('submit')}>
              {saving === 'submit' ? 'Sending…' : 'Submit'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
