'use client'

import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import '../../../../styles/pages/form-pages.css'
import '../../../../styles/components/portal-theme.css'
import '../../../../styles/pages/manager.css'
import PortalHeader from '@/components/ui/PortalHeader'
import DayOneBox from '@/components/manager/DayOneBox'
import { PlanStatusBadge, OverdueBadge, formatPlanDate } from '@/components/ui/PlanBadges'
import { REGIONS } from '@/lib/regions'
import { TRAINING_KEYS, TRAINING_LABELS, TRAINING_OTHER_MAX, type TrainingKey } from '@/lib/training-options'
import {
  EMPTY_PLAN, MAX_PLAN_TEXT, PlanDraftSchema, PlanSubmitSchema, fieldErrors,
  CLEARANCE_TYPES, CLEARANCE_LABELS, SCHEDULE_FIELDS, SCHEDULE_LABELS,
  type PlanAnswers,
} from '@/lib/manager-plan'
import type { ManagerPlanStatus } from '@/types'

type Hire = { id: string; name: string; position: string | null; start_date: string | null; office_location: string | null }
type PlanMeta = { status: ManagerPlanStatus; due_date: string | null; submitted_at: string | null; overdue: boolean }
type Errors = Partial<Record<keyof PlanAnswers, string>>
type TextKey = Exclude<keyof PlanAnswers, 'training_items' | 'training_other_selected' | 'training_other' | 'clearance_type'>

const FIELD_LABELS: Partial<Record<keyof PlanAnswers, string>> = {
  training_items: 'Safety training',
  training_other: 'Other training',
  ...SCHEDULE_LABELS,
  project_number: 'Project number', project_region: 'Project region',
}

// Where each error in the summary links to
function errorAnchor(k: keyof PlanAnswers): string {
  if (k === 'training_items') return `plan-training_items-${TRAINING_KEYS[0]}`
  if (k === 'training_other_selected') return 'plan-training_other_selected'
  if (k === 'clearance_type') return 'plan-clearance_type-none'
  return `plan-${k}`
}

const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
const savedWhen = (iso: string) => new Date(iso).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })

const BackIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
  </svg>
)

function ErrorText({ id, message }: { id: string; message?: string }) {
  if (!message) return null
  return (
    <span id={id} className="plan-field-error">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
      </svg>
      {message}
    </span>
  )
}

function TextAreaField({
  field, label, hint, required, value, error, onChange, rows = 4, placeholder,
}: {
  field: TextKey; label: string; hint?: string; required?: boolean; value: string; error?: string
  onChange: (v: string) => void; rows?: number; placeholder?: string
}) {
  const id = `plan-${field}`
  const describedBy = [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined
  return (
    <div className="form-field span-2">
      <label className="form-label" htmlFor={id}>
        {label} {required && <span className="form-label-required" aria-hidden="true">*</span>}
      </label>
      <textarea
        id={id}
        className={`plan-textarea${error ? ' invalid' : ''}`}
        rows={rows}
        maxLength={MAX_PLAN_TEXT}
        value={value}
        placeholder={placeholder}
        aria-required={required || undefined}
        aria-invalid={!!error || undefined}
        aria-describedby={describedBy}
        onChange={e => onChange(e.target.value)}
      />
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
        {hint ? <span id={`${id}-hint`} className="form-input-hint">{hint}</span> : <span />}
        <span className={`plan-counter${value.length > MAX_PLAN_TEXT - 200 ? ' near' : ''}`} aria-hidden="true">
          {value.length}/{MAX_PLAN_TEXT}
        </span>
      </div>
      <ErrorText id={`${id}-error`} message={error} />
    </div>
  )
}

function SectionCard({ icon, tone, title, sub, children, footer, id }: {
  icon: React.ReactNode; tone: 'navy' | 'amber' | 'green'; title: string; sub: string
  children: React.ReactNode; footer?: React.ReactNode; id?: string
}) {
  return (
    <section className="form-section-card" aria-label={title} id={id}>
      <div className="form-section-header">
        <div className={`form-section-icon ${tone}`} aria-hidden="true">{icon}</div>
        <div>
          <h2 className="form-section-heading" style={{ margin: 0 }}>{title}</h2>
          <div className="form-section-heading-sub">{sub}</div>
        </div>
      </div>
      <div className="form-section-body">{children}</div>
      {footer}
    </section>
  )
}

export default function ManagerPlanPage() {
  const params = useParams()
  const hireId = params?.id as string

  const [load, setLoad]       = useState<'loading' | 'ready' | 'notfound' | 'error'>('loading')
  const [attempt, setAttempt] = useState(0)
  const [hire, setHire]       = useState<Hire | null>(null)
  const [meta, setMeta]       = useState<PlanMeta | null>(null)
  const [answers, setAnswers] = useState<PlanAnswers>(EMPTY_PLAN)
  const [errors, setErrors]   = useState<Errors>({})
  const [saving, setSaving]   = useState<'draft' | 'submit' | null>(null)
  const [saveError, setSaveError] = useState('')
  // The result of the last save, shown just above the action bar: what was done and when (no plan content)
  const [result, setResult]   = useState<{ action: 'draft' | 'submit'; at: string } | null>(null)
  const resultRef  = useRef<HTMLDivElement>(null)
  const otherRef   = useRef<HTMLInputElement>(null)
  // Blocks a second click before the disabled state has rendered (the server has its own protections)
  const savingRef  = useRef(false)

  useEffect(() => {
    let cancelled = false
    fetch(`/api/manager/hires/${hireId}/plan`, { cache: 'no-store' })
      .then(async r => {
        if (cancelled) return
        if (r.status === 404) { setLoad('notfound'); return }
        if (!r.ok) { setLoad('error'); return }
        const data = await r.json()
        setHire(data.hire)
        setMeta({ status: data.plan.status, due_date: data.plan.due_date, submitted_at: data.plan.submitted_at, overdue: data.plan.overdue })
        setAnswers(data.plan.answers)
        setLoad('ready')
      })
      .catch(() => { if (!cancelled) setLoad('error') })
    return () => { cancelled = true }
  }, [hireId, attempt])

  function set<K extends keyof PlanAnswers>(field: K, value: PlanAnswers[K]) {
    setAnswers(a => ({ ...a, [field]: value }))
    setResult(null)
    if (errors[field]) setErrors(e => { const next = { ...e }; delete next[field]; return next })
  }

  // Kept in list order so the stored array is stable
  function toggleTraining(option: TrainingKey) {
    const has = answers.training_items.includes(option)
    set('training_items', has
      ? answers.training_items.filter(k => k !== option)
      : TRAINING_KEYS.filter(k => k === option || answers.training_items.includes(k)))
  }

  // Unticking "Other" clears its text; ticking it moves focus to the text box
  function toggleOther(checked: boolean) {
    set('training_other_selected', checked)
    if (!checked) set('training_other', '')
    else requestAnimationFrame(() => otherRef.current?.focus())
  }

  // After the banner has rendered: focus the first field with a problem (in page order) and bring it
  // into view, or, when there is none, the banner itself
  function focusFirstProblem(found: Errors) {
    requestAnimationFrame(() => {
      const targets = (Object.keys(found) as (keyof PlanAnswers)[])
        .filter(k => found[k])
        .map(k => document.getElementById(errorAnchor(k)))
        .filter((el): el is HTMLElement => !!el)
        .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
      const target = targets[0] ?? resultRef.current
      if (!target) return
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' })
    })
  }

  async function save(action: 'draft' | 'submit') {
    if (savingRef.current) return
    setSaveError('')
    setResult(null)
    const check = (action === 'submit' ? PlanSubmitSchema : PlanDraftSchema).safeParse(answers)
    if (!check.success) {
      const found = fieldErrors(check.error)
      setErrors(found)
      focusFirstProblem(found)
      return
    }
    setErrors({})
    savingRef.current = true
    setSaving(action)
    try {
      const res = await fetch(`/api/manager/hires/${hireId}/plan`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, plan: check.data }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.status === 404) { setLoad('notfound'); return }
      if (!res.ok) {
        const found: Errors = data.fields ?? {}
        if (data.fields) setErrors(found)
        setSaveError(data.error ?? 'Could not save the plan. Please try again.')
        focusFirstProblem(found)
        return
      }
      setMeta(m => m ? { ...m, status: data.status, submitted_at: data.submitted_at ?? m.submitted_at, overdue: data.status === 'submitted' ? false : m.overdue } : m)
      setResult({ action, at: new Date().toISOString() })
      // The banner sits where they clicked; focus stays on the button they pressed
      requestAnimationFrame(() => resultRef.current?.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' }))
    } catch {
      setSaveError('Could not reach the server. Check your connection and try again.')
      focusFirstProblem({})
    } finally {
      savingRef.current = false
      setSaving(null)
    }
  }

  const errorList = (Object.keys(errors) as (keyof PlanAnswers)[]).filter(k => errors[k])
  const submitted = meta?.status === 'submitted'

  return (
    <div className="form-page" data-portal="manager">
      <PortalHeader portal="manager" />

      <header className="form-page-header">
        <div className="form-page-header-orb" />
        <div className="form-page-header-inner">
          {/* Its own line above the pill and the title */}
          <Link href="/manager/dashboard" className="plan-back plan-back-top">
            <BackIcon />
            Back to my new hires
          </Link>
          <div className="form-page-step-tag">Onboarding plan</div>
          <h1 className="form-page-title">
            {load === 'ready' && hire ? `Plan for ${hire.name}` : 'Onboarding plan'}
          </h1>
          <p className="form-page-sub">
            {load === 'ready' && hire
              ? [hire.position, hire.start_date && `Starts ${formatPlanDate(hire.start_date)}`, hire.office_location].filter(Boolean).join(' · ')
              : 'Tell HR how this person will be trained and supported in their first three months.'}
          </p>
          {load === 'ready' && meta && (
            <div className="plan-header-badges">
              <PlanStatusBadge status={meta.status} submittedAt={meta.submitted_at} onDark />
              {meta.overdue && <OverdueBadge />}
              {meta.due_date && !submitted && (
                <span className="plan-badge on-dark requested">Due {formatPlanDate(meta.due_date)}</span>
              )}
            </div>
          )}
        </div>
      </header>

      {load === 'loading' && (
        <div className="form-page-body" aria-busy="true" aria-label="Loading plan">
          <div className="mgr-skeleton block" /><div className="mgr-skeleton block" /><div className="mgr-skeleton block" />
        </div>
      )}

      {load === 'notfound' && (
        <div className="form-page-body">
          <div className="mgr-empty">
            <div className="mgr-empty-icon" aria-hidden="true">🔍</div>
            <div className="mgr-empty-title">We couldn&apos;t find that plan</div>
            <div className="mgr-empty-text">It may have been moved to another manager. Your current plans are on your dashboard.</div>
            <div style={{ marginTop: '16px' }}>
              <Link href="/manager/dashboard" className="form-btn-secondary">← Back to my new hires</Link>
            </div>
          </div>
        </div>
      )}

      {load === 'error' && (
        <div className="form-page-body">
          <div className="mgr-error" role="alert">
            The plan could not be loaded. Check your connection and try again.
            <button type="button" onClick={() => { setLoad('loading'); setAttempt(a => a + 1) }}>Try again</button>
          </div>
        </div>
      )}

      {load === 'ready' && (
        <form className="form-page-body" noValidate onSubmit={e => { e.preventDefault(); save('submit') }}>

          {/* ── SAFETY TRAINING ── */}
          <SectionCard
            tone="amber" title="Safety training" sub="Tick every safety training this person needs. Leave it empty if none."
            icon={<svg viewBox="0 0 24 24" fill="none" stroke="#C8920A" strokeWidth="1.8" strokeLinecap="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>}
          >
            <fieldset className="plan-fieldset span-2" aria-describedby={errors.training_items ? 'plan-training_items-error' : undefined}>
              <legend className="form-label">Safety training needed</legend>
              <div className="plan-options">
                {TRAINING_KEYS.map(option => (
                  <label key={option} className={`plan-option${errors.training_items ? ' invalid' : ''}`}>
                    <input
                      id={`plan-training_items-${option}`}
                      type="checkbox"
                      checked={answers.training_items.includes(option)}
                      onChange={() => toggleTraining(option)}
                    />
                    <span>
                      <span className="plan-mark box" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round"><polyline points="20 6 9 17 4 12"/></svg>
                      </span>
                      {TRAINING_LABELS[option]}
                    </span>
                  </label>
                ))}
                <label className="plan-option">
                  <input
                    id="plan-training_other_selected"
                    type="checkbox"
                    checked={answers.training_other_selected}
                    aria-controls="plan-training_other-reveal"
                    aria-expanded={answers.training_other_selected}
                    onChange={e => toggleOther(e.target.checked)}
                  />
                  <span>
                    <span className="plan-mark box" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round"><polyline points="20 6 9 17 4 12"/></svg>
                    </span>
                    Other
                  </span>
                </label>
              </div>
              <ErrorText id="plan-training_items-error" message={errors.training_items} />
            </fieldset>

            <div id="plan-training_other-reveal" className="form-field span-2" hidden={!answers.training_other_selected}>
              {answers.training_other_selected && (
                <>
                  <label className="form-label" htmlFor="plan-training_other">
                    Other training <span className="form-label-required" aria-hidden="true">*</span>
                  </label>
                  <input
                    id="plan-training_other"
                    ref={otherRef}
                    className={`form-input${errors.training_other ? ' invalid' : ''}`}
                    value={answers.training_other}
                    maxLength={TRAINING_OTHER_MAX}
                    placeholder="A training that is not in the list"
                    aria-required="true"
                    aria-invalid={!!errors.training_other || undefined}
                    aria-describedby={errors.training_other ? 'plan-training_other-error' : 'plan-training_other-hint'}
                    onChange={e => set('training_other', e.target.value)}
                  />
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                    <span id="plan-training_other-hint" className="form-input-hint">One training, up to {TRAINING_OTHER_MAX} characters</span>
                    <span className={`plan-counter${answers.training_other.length > TRAINING_OTHER_MAX - 20 ? ' near' : ''}`} aria-hidden="true">
                      {answers.training_other.length}/{TRAINING_OTHER_MAX}
                    </span>
                  </div>
                  <ErrorText id="plan-training_other-error" message={errors.training_other} />
                </>
              )}
            </div>
          </SectionCard>

          {/* ── SCHEDULE ── */}
          <SectionCard
            tone="navy" title="First three months" sub="What they will be doing in each period"
            icon={<svg viewBox="0 0 24 24" fill="none" stroke="#1B3A6B" strokeWidth="1.8" strokeLinecap="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>}
          >
            {SCHEDULE_FIELDS.map(f => (
              <TextAreaField
                key={f} field={f} label={SCHEDULE_LABELS[f]} required rows={3}
                value={answers[f]} error={errors[f]} onChange={v => set(f, v)}
              />
            ))}
          </SectionCard>

          {/* ── DAY ONE: filled in by HR (read only here), with the manager's own notes ── */}
          <SectionCard
            id="day-one"
            tone="green" title="Day one" sub="Filled in by HR. Read it here and add your own notes."
            icon={<svg viewBox="0 0 24 24" fill="none" stroke="#0D5C46" strokeWidth="1.8" strokeLinecap="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>}
          >
            <DayOneBox hireId={hireId} />
          </SectionCard>

          {/* ── CLEARANCE ── */}
          <SectionCard
            tone="navy" title="Security clearance" sub="Whether this role needs a clearance before they can start on site"
            icon={<svg viewBox="0 0 24 24" fill="none" stroke="#1B3A6B" strokeWidth="1.8" strokeLinecap="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>}
          >
            <fieldset className="plan-fieldset span-2">
              <legend className="form-label">Clearance needed</legend>
              <div className="plan-options">
                {CLEARANCE_TYPES.map(type => (
                  <label key={type} className="plan-option">
                    <input
                      id={`plan-clearance_type-${type}`}
                      type="radio"
                      name="clearance_type"
                      value={type}
                      checked={answers.clearance_type === type}
                      onChange={() => set('clearance_type', type)}
                    />
                    <span>
                      <span className="plan-mark round" aria-hidden="true"><span className="dot" /></span>
                      {CLEARANCE_LABELS[type]}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

            {answers.clearance_type === 'pspc_rcmp' && (
              <div className="plan-reveal">
                <div className="plan-reveal-title">Project details for the PSPC &amp; RCMP clearance</div>
                <div className="form-field">
                  <label className="form-label" htmlFor="plan-project_number">
                    Project number <span className="form-label-required" aria-hidden="true">*</span>
                  </label>
                  <input
                    id="plan-project_number" className={`form-input${errors.project_number ? ' invalid' : ''}`}
                    value={answers.project_number} maxLength={MAX_PLAN_TEXT}
                    aria-required="true" aria-invalid={!!errors.project_number || undefined}
                    aria-describedby={errors.project_number ? 'plan-project_number-error' : undefined}
                    onChange={e => set('project_number', e.target.value)}
                  />
                  <ErrorText id="plan-project_number-error" message={errors.project_number} />
                </div>

                <div className="form-field">
                  <label className="form-label" htmlFor="plan-project_region">
                    Project region <span className="form-label-required" aria-hidden="true">*</span>
                  </label>
                  <select
                    id="plan-project_region" className={`form-input${errors.project_region ? ' invalid' : ''}`}
                    value={answers.project_region}
                    aria-required="true" aria-invalid={!!errors.project_region || undefined}
                    aria-describedby={errors.project_region ? 'plan-project_region-error' : undefined}
                    onChange={e => set('project_region', e.target.value)}
                  >
                    <option value="">Select a region</option>
                    {REGIONS.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                  <ErrorText id="plan-project_region-error" message={errors.project_region} />
                </div>
              </div>
            )}
          </SectionCard>

          {/* ── ANYTHING ELSE ── */}
          <SectionCard
            tone="amber" title="Anything else" sub="Optional"
            icon={<svg viewBox="0 0 24 24" fill="none" stroke="#C8920A" strokeWidth="1.8" strokeLinecap="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>}
          >
            <TextAreaField
              field="anything_else" label="Anything else HR should know?" rows={3}
              value={answers.anything_else} error={errors.anything_else}
              onChange={v => set('anything_else', v)}
            />
          </SectionCard>

          {/* ── RESULT: right above the buttons the manager pressed ── */}
          <div ref={resultRef} tabIndex={-1} className="plan-result-slot">
            {(errorList.length > 0 || saveError) && (
              <div className="plan-result error" role="alert">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
                  <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
                </svg>
                <div>
                  <strong>
                    {errorList.length === 0 ? 'The plan was not saved'
                      : errorList.length === 1 ? 'One answer needs attention' : `${errorList.length} answers need attention`}
                  </strong>
                  {saveError && <p>{saveError}</p>}
                  {errorList.length > 0 && (
                    <ul>
                      {errorList.map(k => (
                        <li key={k}><a href={`#${errorAnchor(k)}`}>{FIELD_LABELS[k] ?? k}: {errors[k]}</a></li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
            {result && (
              <div className="plan-result ok" role="status">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
                <div>
                  {result.action === 'submit' ? (
                    <>
                      <strong>Plan submitted</strong> <span className="plan-result-when">{savedWhen(result.at)}</span>
                      {/* Submitted plans stay editable today ("Save changes") */}
                      <p>You can still make changes and submit again.</p>
                    </>
                  ) : (
                    <>
                      <strong>Draft saved</strong> <span className="plan-result-when">{savedWhen(result.at)}</span>
                      <p>You can come back and finish it any time.</p>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* ── ACTION BAR: back on the left, the save buttons on the right (Submit first on a phone) ── */}
          <div className="plan-actionbar">
            <div className="form-save-note">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>
              </svg>
              {submitted ? 'Submitted plans can still be updated' : 'Drafts can be left incomplete'}
            </div>
            <div className="plan-actionbar-row">
              <Link href="/manager/dashboard" className="form-btn-secondary plan-btn">
                <BackIcon />
                Back to my new hires
              </Link>
              <div className="plan-actionbar-save">
                {!submitted && (
                  <button type="button" className="form-btn-secondary plan-btn" disabled={!!saving} aria-disabled={!!saving} onClick={() => save('draft')}>
                    {saving === 'draft' ? 'Saving…' : 'Save draft'}
                  </button>
                )}
                <button type="submit" className="form-btn-primary plan-btn" disabled={!!saving} aria-busy={saving === 'submit'}>
                  {saving === 'submit' && <span className="plan-spinner" aria-hidden="true" />}
                  {saving === 'submit' ? (submitted ? 'Saving…' : 'Submitting…') : submitted ? 'Save changes' : 'Submit plan →'}
                </button>
              </div>
            </div>
          </div>
        </form>
      )}
    </div>
  )
}
