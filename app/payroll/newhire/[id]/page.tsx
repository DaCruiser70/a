'use client'

import { notFound } from 'next/navigation'
import { useCallback, useEffect, useRef, useState, use } from 'react'
import '../../../../styles/components/portal-theme.css'
import '../../../../styles/pages/hr-hire.css'
import '../../../../styles/pages/payroll-hire.css'
import PortalHeader from '@/components/ui/PortalHeader'
import Modal from '@/components/ui/Modal'
import CharCount from '@/components/ui/CharCount'
import { FIELD_LIMITS } from '@/lib/field-limits'
import { timeAgo } from '@/lib/time-ago'
import { formatCalendarDate } from '@/lib/calendar-date'
import { torontoDate } from '@/lib/business-days'
import { documentDisplayLabel } from '@/lib/required-documents'
import { REVEAL_VISIBLE_SECONDS } from '@/lib/reveal'
import RevealModal, { type RevealResult } from '@/components/hr/hire/RevealModal'

// The payroll hire page. Payroll can VIEW (files open in the browser; nothing is downloaded), reveal
// the banking numbers and the SIN (with a code emailed to their own address, as HR), FLAG a form or a payroll
// document, and assign the employee ID. Approving is HR's: payroll never approves. Every read and
// write goes through the payroll API routes; nothing here touches the database or storage.

type FormStatus = 'pending' | 'review' | 'approved' | 'flagged'
type DocStatus  = 'pending' | 'review' | 'approved' | 'rejected'
type HireStatus = 'not-started' | 'in-progress' | 'needs-review' | 'approved' | 'flagged'

// Encrypted-at-rest fields are null when server-side decryption fails
type PersonalData = {
  first_name: string; last_name: string; date_of_birth: string | null
  phone: string | null; personal_email: string
  street: string | null; city: string | null; province: string; postal_code: string | null
  emergency_name: string | null; emergency_relationship: string; emergency_phone: string | null
  form_status: FormStatus; flag_reason: string | null; submitted_at: string | null
}
type BankingData = {
  bank_name: string; account_type: string; has_void_cheque: boolean
  has_numbers: boolean   // values are fetched on an explicit Reveal click, never with the page
  form_status: FormStatus; flag_reason: string | null; submitted_at: string | null
}
type SinData = { has_sin: boolean; form_status: FormStatus; flag_reason: string | null; submitted_at: string | null }
type DocumentData = {
  id: string; document_type: string; document_label: string; file_name: string
  form_status: DocStatus; flag_reason: string | null; uploaded_at: string
}
type HireDetail = {
  id: string; full_name: string; preferred_name: string | null
  position: string | null; start_date: string | null; region: string | null; status: HireStatus
  entered_payroll_queue_at: string | null
  employee_id: string | null; payroll_completed_at: string | null
  personal: PersonalData | null
  banking: BankingData | null
  sin: SinData | null
  policy_signed: boolean; policy_signed_at: string | null; policy_status: FormStatus | null
  documents_status: 'pending' | 'review' | 'approved' | 'flagged'
  documents: DocumentData[]
}

// One set of words for every status on the page (documents say "Flagged", never "Rejected")
const ITEM: Record<string, { text: string; tone: 'green' | 'red' | 'amber' | 'grey' }> = {
  approved: { text: 'Approved',      tone: 'green' },
  review:   { text: 'In review',     tone: 'amber' },
  flagged:  { text: 'Flagged',       tone: 'red' },
  rejected: { text: 'Flagged',       tone: 'red' },
  pending:  { text: 'Not submitted', tone: 'grey' },
}
const item = (s: string | null | undefined) => ITEM[s ?? 'pending'] ?? ITEM.pending

function overall(h: HireDetail): { text: string; tone: 'green' | 'red' | 'amber' | 'grey' } {
  if (h.employee_id)              return { text: 'Payroll complete',      tone: 'green' }
  if (h.status === 'approved')    return { text: 'Ready for payroll',     tone: 'green' }
  if (h.status === 'flagged')     return { text: 'Sent back to the hire', tone: 'red' }
  if (h.status === 'needs-review') return { text: 'With HR for review',   tone: 'amber' }
  return { text: 'Waiting on the hire', tone: 'grey' }
}

const initials = (name: string) => name.split(' ').filter(Boolean).map(n => n[0]).join('').toUpperCase().slice(0, 2)
const submitted = (at: string | null | undefined) => at ? `Submitted ${timeAgo(at)}` : 'Not submitted yet'
const day = (at: string | null | undefined) => at ? formatCalendarDate(torontoDate(at), 'long') : ''

const Pill = ({ status }: { status: string | null | undefined }) => {
  const p = item(status)
  return <span className={`hh-pill ${p.tone}`}>{p.text}</span>
}

// ── Icons (decorative) ──
const I = {
  person: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>,
  bank:   <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M3 10h18M5 10v8M9 10v8M15 10v8M19 10v8M3 20h18M12 3l9 5H3z"/></svg>,
  id:     <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="12" r="2"/><path d="M14 10h4M14 14h4"/></svg>,
  doc:    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>,
  pen:    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>,
  badge:  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 7h6M8 12h8M8 16h5"/></svg>,
  lock:   <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>,
  eye:    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>,
  check:  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>,
}

function Card({ icon, title, sub, actions, children, labelId }: {
  icon: React.ReactNode; title: string; sub?: string; actions?: React.ReactNode; children: React.ReactNode; labelId: string
}) {
  return (
    <section className="hh-card" aria-labelledby={labelId}>
      <div className="hh-card-head pr-head">
        <span className="pr-icon">{icon}</span>
        <div className="pr-head-text">
          <h2 id={labelId} className="hh-card-title">{title}</h2>
          {sub && <div className="hh-card-sub">{sub}</div>}
        </div>
        {actions && <div className="pr-head-actions">{actions}</div>}
      </div>
      <div className="hh-card-body">{children}</div>
    </section>
  )
}

function Field({ label, value, wide }: { label: string; value: React.ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? 'pr-field wide' : 'pr-field'}>
      <dt className="pr-label">{label}</dt>
      <dd className="pr-value">{value || '—'}</dd>
    </div>
  )
}

// Masked until revealed. Reveal opens the emailed-code dialog (the same as HR's): the value is
// decrypted only after the payroll user enters the code from their own email, for this one hire and
// field, and stays on screen for 60 seconds or until Hide. It is never part of the page data.
function RevealField({ label, has, value, onReveal, onHide }: {
  label: string; has: boolean; value: string | undefined; onReveal: () => void; onHide: () => void
}) {
  if (!has) return <Field label={label} value="—" />
  const shown = value !== undefined
  return (
    <div className="pr-field">
      <dt className="pr-label">{label}</dt>
      <dd className="pr-value pr-reveal">
        <span className={shown ? 'hh-secret shown' : 'hh-secret'}>{shown ? value : '•••••••'}</span>
        <button type="button" className="hh-btn secondary small" onClick={shown ? onHide : onReveal}
          aria-label={`${shown ? 'Hide' : 'Reveal'} ${label}`}>
          {I.lock}{shown ? 'Hide' : 'Reveal'}
        </button>
      </dd>
    </div>
  )
}

function FlagButton({ onClick, busy }: { onClick: () => void; busy: boolean }) {
  return <button type="button" className="hh-btn danger small" onClick={onClick} disabled={busy}>{busy ? 'Saving…' : 'Flag'}</button>
}

function FlagDialog({ label, onConfirm, onCancel }: { label: string; onConfirm: (reason: string) => Promise<boolean>; onCancel: () => void }) {
  const [reason, setReason] = useState('')
  const [busy, setBusy]     = useState(false)
  const [error, setError]   = useState('')
  async function confirm() {
    const r = reason.trim()
    if (!r) return
    setBusy(true)
    setError('')
    const ok = await onConfirm(r)
    if (!ok) { setBusy(false); setError('Could not save the flag. Please try again.') }
  }
  return (
    <Modal title={`Flag ${label}`} description="Say what needs to be corrected. The hire is told which section to fix (never your note), and HR approves it again once it is fixed." onClose={onCancel} busy={busy}>
      <label className="hh-label" htmlFor="pr-flag-reason">What needs to be corrected</label>
      <textarea id="pr-flag-reason" className="hh-textarea pr-textarea" rows={4} value={reason} maxLength={FIELD_LIMITS.note}
        aria-describedby="pr-flag-count" disabled={busy} onChange={e => setReason(e.target.value)} />
      <CharCount id="pr-flag-count" value={reason} max={FIELD_LIMITS.note} />
      {error && <div className="ui-modal-error" role="alert">{error}</div>}
      <div className="ui-modal-actions">
        <button type="button" className="ui-btn-cancel" onClick={onCancel} disabled={busy}>Cancel</button>
        <button type="button" className="hh-btn danger" onClick={confirm} disabled={!reason.trim() || busy}>{busy ? 'Saving…' : 'Flag'}</button>
      </div>
    </Modal>
  )
}

function Skeleton() {
  return (
    <div className="pr-body" aria-busy="true" aria-label="Loading the hire">
      <div className="hh-card hh-skeleton-card"><div className="hh-skeleton" style={{ width: '40%' }} /><div className="hh-skeleton" style={{ width: '60%' }} /></div>
      <div className="pr-split">
        <div className="pr-col">{[0, 1, 2].map(i => <div key={i} className="hh-card hh-skeleton-card"><div className="hh-skeleton" /><div className="hh-skeleton" /><div className="hh-skeleton" style={{ width: '70%' }} /></div>)}</div>
        <div className="pr-col">{[0, 1].map(i => <div key={i} className="hh-card hh-skeleton-card"><div className="hh-skeleton" /><div className="hh-skeleton" style={{ width: '50%' }} /></div>)}</div>
      </div>
    </div>
  )
}

export default function PayrollNewHireDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params)

  const [detail, setDetail]         = useState<HireDetail | null>(null)
  const [state, setState]           = useState<'loading' | 'ready' | 'notfound' | 'error'>('loading')
  const [saving, setSaving]         = useState<string | null>(null)
  const [opening, setOpening]       = useState<string | null>(null)
  const [flagTarget, setFlagTarget] = useState<{ key: string; label: string } | null>(null)
  const [employeeIdInput, setEmployeeIdInput] = useState('')
  const [assigning, setAssigning]   = useState(false)
  const [assignError, setAssignError] = useState('')
  const [toast, setToast]           = useState('')
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Revealed on request only (one hire, one group per click)
  const [bankingNumbers, setBankingNumbers] = useState<{ institution_number: string; transit_number: string; account_number: string } | null>(null)
  const [sinValue, setSinValue]     = useState<string | null>(null)
  // The emailed-code dialog, open for one field at a time
  const [revealGroup, setRevealGroup] = useState<'banking' | 'sin' | null>(null)

  function showToast(msg: string) {
    setToast(msg)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 4000)
  }

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/payroll/hires/${id}`, { cache: 'no-store' })
      if (r.status === 404) { setState('notfound'); return }
      if (!r.ok) { setState('error'); return }
      const j = await r.json()
      setDetail(j.detail)
      setState('ready')
    } catch {
      setState('error')
    }
  }, [id])
  useEffect(() => { load() }, [load])

  // Revealed values are cleared after 60 seconds (as on HR's page), or at once by Hide
  const hideTimers = useRef<Partial<Record<'banking' | 'sin', ReturnType<typeof setTimeout>>>>({})
  function hide(group: 'banking' | 'sin') {
    if (hideTimers.current[group]) clearTimeout(hideTimers.current[group])
    if (group === 'banking') setBankingNumbers(null)
    else setSinValue(null)
  }
  useEffect(() => {
    const timers = hideTimers.current
    return () => { Object.values(timers).forEach(t => t && clearTimeout(t)) }
  }, [])
  function onRevealed(result: RevealResult) {
    if (result.group === 'banking') setBankingNumbers(result.values)
    else if (result.group === 'sin') setSinValue(result.values)
    else return
    const group = result.group
    if (hideTimers.current[group]) clearTimeout(hideTimers.current[group])
    hideTimers.current[group] = setTimeout(() => hide(group), REVEAL_VISIBLE_SECONDS * 1000)
    setRevealGroup(null)
  }

  // Flag a form (PATCH status 'flagged') or a payroll document (PATCH action 'reject', shown as Flag)
  async function flag(key: string, reason: string): Promise<boolean> {
    setSaving(key)
    try {
      const isDoc = key.startsWith('doc-')
      const res = await fetch(isDoc ? `/api/payroll/hires/${id}/documents` : `/api/payroll/hires/${id}/status`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isDoc ? { documentId: key.slice(4), action: 'reject', reason } : { formId: key, status: 'flagged', reason }),
      })
      if (!res.ok) return false
      setFlagTarget(null)
      showToast('Flagged. The hire has been told which section to fix.')
      await load()
      return true
    } catch {
      return false
    } finally {
      setSaving(null)
    }
  }

  // VIEW ONLY: a short-lived link that opens in the browser (the server never issues a download link)
  async function openFile(key: string, endpoint: string, what: string) {
    setOpening(key)
    try {
      const res = await fetch(endpoint, { cache: 'no-store' })
      if (!res.ok) { showToast(`Could not open the ${what}. Please try again.`); return }
      const { url } = await res.json()
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch {
      showToast(`Could not open the ${what}. Please try again.`)
    } finally {
      setOpening(null)
    }
  }

  async function assignEmployeeId() {
    const value = employeeIdInput.trim()
    if (!value) return
    setAssignError('')
    setAssigning(true)
    try {
      const res = await fetch(`/api/payroll/hires/${id}/employee-id`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ employeeId: value }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setAssignError(typeof j.error === 'string' ? j.error : 'Could not assign the employee ID. Please try again.'); return }
      setDetail(prev => prev ? { ...prev, employee_id: j.employeeId, payroll_completed_at: new Date().toISOString() } : prev)
      setEmployeeIdInput('')
      showToast('Employee ID assigned. HR has been told payroll is done.')
    } catch {
      setAssignError('Could not reach the server. Please try again.')
    } finally {
      setAssigning(false)
    }
  }

  if (state === 'notfound') notFound()

  const hire = detail
  const name = hire ? (hire.preferred_name ? `${hire.preferred_name} (${hire.full_name})` : hire.full_name) : ''
  const st = hire ? overall(hire) : null
  const lastDocAt = hire?.documents.reduce<string | null>((m, d) => (!m || d.uploaded_at > m ? d.uploaded_at : m), null) ?? null

  return (
    <div className="hh pr" data-portal="payroll">
      <PortalHeader portal="payroll" back={{ href: '/payroll/dashboard', label: 'Dashboard' }} />

      <div className="pr-toast-region" role="status" aria-live="polite">
        {toast && <div className="pr-toast">{toast}</div>}
      </div>

      {flagTarget && (
        <FlagDialog label={flagTarget.label} onConfirm={r => flag(flagTarget.key, r)} onCancel={() => setFlagTarget(null)} />
      )}

      {revealGroup && (
        <RevealModal hireId={id} group={revealGroup} endpoint={`/api/payroll/hires/${id}/reveal`}
          onClose={() => setRevealGroup(null)} onRevealed={onRevealed} />
      )}

      {state === 'loading' && <Skeleton />}

      {state === 'error' && (
        <div className="pr-body">
          <div className="hh-error" role="alert">
            This hire could not be loaded.
            <button type="button" className="hh-btn secondary small" onClick={() => { setState('loading'); load() }}>Try again</button>
          </div>
        </div>
      )}

      {state === 'ready' && hire && st && (
        <main className="pr-body">

          {/* ── Summary header card ── */}
          <section className="hh-card pr-summary" aria-labelledby="pr-name">
            <div className="pr-summary-row">
              <div className="hh-avatar" aria-hidden="true">{initials(hire.full_name)}</div>
              <div className="pr-summary-main">
                <h1 id="pr-name" className="pr-name">{name}</h1>
                <div className="pr-meta">
                  {hire.position ?? 'Position not set'}
                  {hire.start_date && <><span className="pr-meta-sep" aria-hidden="true">·</span>Starts {formatCalendarDate(hire.start_date, 'long')}</>}
                  {hire.region && <><span className="pr-meta-sep" aria-hidden="true">·</span>{hire.region}</>}
                </div>
              </div>
              <span className={`hh-pill ${st.tone}`}>{st.text}</span>
            </div>
            <ul className="pr-chips" aria-label="Onboarding items">
              {([
                ['Personal', hire.personal?.form_status],
                ['Banking', hire.banking?.form_status],
                ['SIN', hire.sin?.form_status],
                ['Policy', hire.policy_status],
                ['Documents', hire.documents_status],
              ] as const).map(([label, s]) => (
                <li key={label} className={`pr-chip ${item(s).tone}`}>
                  <span className="pr-chip-dot" aria-hidden="true" />
                  <span className="pr-chip-name">{label}</span>{item(s).text}
                </li>
              ))}
            </ul>
          </section>

          <div className="pr-split">

            {/* ── Main column ── */}
            <div className="pr-col">

              <Card icon={I.person} title="Personal information" labelId="pr-personal" sub={submitted(hire.personal?.submitted_at)}
                actions={hire.personal && <>
                  <Pill status={hire.personal.form_status} />
                  {hire.personal.form_status !== 'flagged' && <FlagButton busy={saving === 'personal'} onClick={() => setFlagTarget({ key: 'personal', label: 'Personal information' })} />}
                </>}>
                {!hire.personal ? <p className="hh-muted">Not submitted yet.</p> : <>
                  {hire.personal.flag_reason && <div className="hh-flag-note"><strong>Flagged:</strong> {hire.personal.flag_reason}</div>}
                  <dl className="pr-fields">
                    <Field label="First name" value={hire.personal.first_name} />
                    <Field label="Last name" value={hire.personal.last_name} />
                    <Field label="Date of birth" value={hire.personal.date_of_birth ? formatCalendarDate(hire.personal.date_of_birth, 'long') : null} />
                    <Field label="Phone" value={hire.personal.phone} />
                    <Field label="Personal email" value={hire.personal.personal_email} wide />
                    <Field label="Address" wide value={[hire.personal.street, [hire.personal.city, hire.personal.province, hire.personal.postal_code].filter(Boolean).join(' ')].filter(Boolean).join(', ')} />
                  </dl>
                  <div className="pr-group">Emergency contact</div>
                  <dl className="pr-fields">
                    <Field label="Name" value={hire.personal.emergency_name} />
                    <Field label="Relationship" value={hire.personal.emergency_relationship} />
                    <Field label="Phone" value={hire.personal.emergency_phone} />
                  </dl>
                </>}
              </Card>

              <Card icon={I.bank} title="Banking and direct deposit" labelId="pr-banking" sub={submitted(hire.banking?.submitted_at)}
                actions={hire.banking && <>
                  <Pill status={hire.banking.form_status} />
                  {hire.banking.form_status !== 'flagged' && <FlagButton busy={saving === 'banking'} onClick={() => setFlagTarget({ key: 'banking', label: 'Banking and direct deposit' })} />}
                </>}>
                {!hire.banking ? <p className="hh-muted">Not submitted yet.</p> : <>
                  {hire.banking.flag_reason && <div className="hh-flag-note"><strong>Flagged:</strong> {hire.banking.flag_reason}</div>}
                  <dl className="pr-fields">
                    <Field label="Bank name" value={hire.banking.bank_name} />
                    <Field label="Account type" value={hire.banking.account_type} />
                  </dl>
                  <div className="pr-group">Account details</div>
                  <dl className="pr-fields">
                    <RevealField label="Institution #" has={hire.banking.has_numbers} value={bankingNumbers?.institution_number} onReveal={() => setRevealGroup('banking')} onHide={() => hide('banking')} />
                    <RevealField label="Transit #" has={hire.banking.has_numbers} value={bankingNumbers?.transit_number} onReveal={() => setRevealGroup('banking')} onHide={() => hide('banking')} />
                    <RevealField label="Account #" has={hire.banking.has_numbers} value={bankingNumbers?.account_number} onReveal={() => setRevealGroup('banking')} onHide={() => hide('banking')} />
                  </dl>
                  <div className="pr-file-row">
                    <span className={hire.banking.has_void_cheque ? 'pr-file-text' : 'pr-file-text muted'}>
                      {I.doc}{hire.banking.has_void_cheque ? 'Void cheque on file' : 'No void cheque uploaded'}
                    </span>
                    {hire.banking.has_void_cheque && (
                      <button type="button" className="hh-btn secondary small" disabled={opening === 'void-cheque'}
                        onClick={() => openFile('void-cheque', `/api/payroll/hires/${id}/void-cheque`, 'void cheque')}>
                        {I.eye}{opening === 'void-cheque' ? 'Opening…' : 'View'}
                        <span className="hh-sr-only"> the void cheque (opens in a new tab)</span>
                      </button>
                    )}
                  </div>
                </>}
              </Card>

              <Card icon={I.id} title="Social Insurance Number" labelId="pr-sin" sub={submitted(hire.sin?.submitted_at)}
                actions={hire.sin && <>
                  <Pill status={hire.sin.form_status} />
                  {hire.sin.form_status !== 'flagged' && <FlagButton busy={saving === 'sin'} onClick={() => setFlagTarget({ key: 'sin', label: 'Social Insurance Number' })} />}
                </>}>
                {!hire.sin ? <p className="hh-muted">Not submitted yet.</p> : <>
                  {hire.sin.flag_reason && <div className="hh-flag-note"><strong>Flagged:</strong> {hire.sin.flag_reason}</div>}
                  <dl className="pr-fields">
                    <RevealField label="SIN" has={hire.sin.has_sin} value={sinValue ?? undefined} onReveal={() => setRevealGroup('sin')} onHide={() => hide('sin')} />
                  </dl>
                </>}
              </Card>

              <Card icon={I.doc} title="Tax and deposit documents" labelId="pr-docs"
                sub={lastDocAt ? `Submitted ${timeAgo(lastDocAt)}` : 'Not submitted yet'}>
                {hire.documents.length === 0 ? <p className="hh-muted">No documents uploaded yet.</p> : (
                  <div>
                    {hire.documents.map(doc => {
                      const label = documentDisplayLabel(doc.document_type, doc.document_label)
                      return (
                        <div key={doc.id} className="hh-doc">
                          <div className="hh-doc-text">
                            <div className="hh-doc-name">{label}</div>
                            <div className="hh-doc-meta">{doc.file_name} · Uploaded {day(doc.uploaded_at)}</div>
                            {doc.flag_reason && <div className="hh-flag-note small"><strong>Flagged:</strong> {doc.flag_reason}</div>}
                          </div>
                          <div className="pr-doc-actions">
                            <Pill status={doc.form_status} />
                            <button type="button" className="hh-btn secondary small" disabled={opening === doc.id}
                              onClick={() => openFile(doc.id, `/api/payroll/hires/${id}/documents/${doc.id}/view`, 'document')}>
                              {I.eye}{opening === doc.id ? 'Opening…' : 'View'}
                              <span className="hh-sr-only"> {label} (opens in a new tab)</span>
                            </button>
                            {doc.form_status !== 'rejected' && (
                              <button type="button" className="hh-btn danger small" disabled={saving === `doc-${doc.id}`}
                                onClick={() => setFlagTarget({ key: `doc-${doc.id}`, label })}>
                                {saving === `doc-${doc.id}` ? 'Saving…' : 'Flag'}
                                <span className="hh-sr-only"> {label}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </Card>
            </div>

            {/* ── Side column ── */}
            <div className="pr-col">
              <Card icon={I.pen} title="Policy acknowledgement" labelId="pr-policy"
                actions={<Pill status={hire.policy_status} />}>
                {hire.policy_signed
                  ? <>
                      <div className="pr-signed">{I.check}Signed</div>
                      {hire.policy_signed_at && <p className="pr-hint">{day(hire.policy_signed_at)}</p>}
                    </>
                  : <p className="hh-muted">Not yet signed.</p>}
              </Card>

              <Card icon={I.badge} title="Employee ID" labelId="pr-empid"
                actions={hire.employee_id ? <span className="hh-pill green">Assigned</span> : <span className="hh-pill grey">Not assigned</span>}>
                {hire.employee_id && (
                  <>
                    <div className="pr-empid">{hire.employee_id}</div>
                    {hire.payroll_completed_at && <p className="pr-hint">Assigned {day(hire.payroll_completed_at)}</p>}
                    <div className="pr-group">Change the employee ID</div>
                  </>
                )}
                {!hire.employee_id && <p className="pr-hint">Assign an employee ID to mark payroll processing as complete.</p>}
                <form className="pr-form" onSubmit={e => { e.preventDefault(); assignEmployeeId() }}>
                  <label className="hh-label" htmlFor="pr-empid-input">{hire.employee_id ? 'New employee ID' : 'Employee ID'}</label>
                  <div className="pr-form-row">
                    <input id="pr-empid-input" className="pr-input" value={employeeIdInput} maxLength={FIELD_LIMITS.employeeId}
                      placeholder="e.g. EMP-1042" autoComplete="off" disabled={assigning}
                      aria-invalid={assignError ? true : undefined} aria-describedby={assignError ? 'pr-empid-error' : undefined}
                      onChange={e => { setEmployeeIdInput(e.target.value); setAssignError('') }} />
                    <button type="submit" className="hh-btn" disabled={!employeeIdInput.trim() || assigning}>
                      {assigning ? 'Saving…' : hire.employee_id ? 'Update ID' : 'Assign ID'}
                    </button>
                  </div>
                  {assignError && <p id="pr-empid-error" className="pr-error" role="alert">{assignError}</p>}
                </form>
              </Card>
            </div>
          </div>
        </main>
      )}
    </div>
  )
}
