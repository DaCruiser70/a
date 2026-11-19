'use client'

import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import '../../../../styles/components/portal-theme.css'
import '../../../../styles/pages/hr-hire.css'
import '../../../../styles/pages/clearance-portal.css'
import '../../../../styles/pages/recognition-portal.css'
import PortalHeader from '@/components/ui/PortalHeader'
import { formatPlanDate } from '@/components/ui/PlanBadges'
import RevealModal from '@/components/hr/hire/RevealModal'
import { GTKY_SECTIONS, GTKY_TEXT, type GtkyAnswers } from '@/lib/getting-to-know-you'
import {
  ADDRESS_STAGE_LABEL, ADDRESS_STAGE_MESSAGE, NOT_PROVIDED, RECOGNITION_UNLOCK_MINUTES, addressLines,
  type RecognitionHireDetail,
} from '@/lib/recognition-hires'

const BACK = '/recognition/dashboard'
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' })

function Hidden() {
  return <><span aria-hidden="true">••••••••</span><span className="hh-sr-only">Hidden</span></>
}

// One new hire for the recognition role, three cards stacked:
//   1. New hire: name, preferred name (from the sent questionnaire) and start date.
//   2. Mailing address and birthday: shown only once HR has approved the hire's Personal Info, and
//      then only after an emailed code (one code covers every hire for 30 minutes). Before approval
//      and after a flag, the server sends neither.
//   3. Getting to know you: the sent questionnaire's answers and its PDF, or "Not sent yet".
export default function RecognitionHirePage() {
  const params = useParams()
  const hireId = params?.id as string

  const [data, setData]       = useState<RecognitionHireDetail | null>(null)
  const [load, setLoad]       = useState<'loading' | 'ready' | 'notfound' | 'error'>('loading')
  const [attempt, setAttempt] = useState(0)
  const [revealOpen, setRevealOpen] = useState(false)
  const [copied, setCopied]   = useState<'' | 'ok' | 'failed'>('')
  const [pdfBusy, setPdfBusy] = useState(false)
  const [pdfError, setPdfError] = useState('')

  // Loads on open, on "Try again" and after a successful code (attempt + 1)
  useEffect(() => {
    let cancelled = false
    fetch(`/api/recognition/hires/${hireId}`, { cache: 'no-store' })
      .then(async r => {
        if (cancelled) return
        if (r.status === 404) { setLoad('notfound'); return }
        if (!r.ok) { setLoad('error'); return }
        const body = await r.json() as RecognitionHireDetail
        if (cancelled) return
        setData(body)
        setLoad('ready')
      })
      .catch(() => { if (!cancelled) setLoad('error') })
    return () => { cancelled = true }
  }, [hireId, attempt])

  // Hide the details again when the unlock ends
  const until = data?.unlocked_until
  useEffect(() => {
    if (!until) return
    const ms = Date.parse(until) - Date.now()
    const hide = () => {
      setData(d => d ? { ...d, unlocked_until: undefined, address: undefined, birthday: undefined } : d)
      setCopied('')
    }
    const t = setTimeout(hide, Math.min(Math.max(0, ms || 0), 2_147_000_000))
    return () => clearTimeout(t)
  }, [until])

  async function copyAddress() {
    if (!data?.address) return
    try {
      await navigator.clipboard.writeText(addressLines(data.address).join('\n'))
      setCopied('ok')
    } catch {
      setCopied('failed')
    }
  }

  async function downloadPdf() {
    setPdfBusy(true)
    setPdfError('')
    try {
      const res = await fetch(`/api/recognition/hires/${hireId}/pdf`, { cache: 'no-store' })
      if (!res.ok) { setPdfError('The PDF could not be made. Please try again.'); return }
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'Getting-to-know-you.pdf'
      const url = URL.createObjectURL(await res.blob())
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch {
      setPdfError('The PDF could not be made. Check your connection and try again.')
    } finally {
      setPdfBusy(false)
    }
  }

  const stage    = data?.address_stage
  const unlocked = stage === 'ready' && !!data?.unlocked_until

  return (
    <div className="cp-page hh" data-portal="recognition">
      <PortalHeader portal="recognition" back={{ href: BACK, label: 'New hires' }} />

      <header className="cp-hero">
        <div className="cp-container">
          <div className="cp-hero-tag">New hire</div>
          <h1 className="cp-title">{load === 'ready' && data ? data.name : 'New hire'}</h1>
          <p className="cp-sub">
            {load === 'ready' && data?.start_date ? `Starts ${formatPlanDate(data.start_date)}` : 'Their questionnaire and the details you need to send a welcome package.'}
          </p>
        </div>
      </header>

      <main className="cp-container cp-body">
        {load === 'loading' && (
          <div aria-busy="true" aria-label="Loading new hire">
            <div className="hh-card hh-skeleton-card"><div className="hh-skeleton" /><div className="hh-skeleton" /></div>
            <div className="hh-card hh-skeleton-card"><div className="hh-skeleton" /><div className="hh-skeleton" /></div>
            <div className="hh-card hh-skeleton-card"><div className="hh-skeleton" /><div className="hh-skeleton" /></div>
          </div>
        )}

        {load === 'notfound' && (
          <section className="hh-card">
            <div className="hh-empty">
              We couldn’t find that new hire. Check the link, or find them on the new hires list.
              <div className="cp-gap"><Link href={BACK} className="hh-btn secondary">← New hires</Link></div>
            </div>
          </section>
        )}

        {load === 'error' && (
          <div className="hh-error" role="alert">
            The details could not be loaded. Check your connection and try again.
            <button type="button" className="hh-btn" onClick={() => { setLoad('loading'); setAttempt(a => a + 1) }}>Try again</button>
          </div>
        )}

        {load === 'ready' && data && stage && (
          <>
            {/* 1. New hire */}
            <section className="hh-card" aria-labelledby="rc-hire-title">
              <div className="hh-card-head"><h2 id="rc-hire-title" className="hh-card-title">New hire</h2></div>
              <dl className="hh-fields">
                <dt>Name</dt>
                <dd>{data.name}</dd>
                <dt>Preferred name</dt>
                <dd className={data.preferred_name ? undefined : 'cp-empty-value'}>{data.preferred_name ?? NOT_PROVIDED}</dd>
                <dt>Start date</dt>
                <dd className={data.start_date ? undefined : 'cp-empty-value'}>{data.start_date ? formatPlanDate(data.start_date) : NOT_PROVIDED}</dd>
              </dl>
            </section>

            {/* 2. Mailing address and birthday */}
            <section className="hh-card" aria-labelledby="rc-private-title">
              <div className="hh-card-head row">
                <div>
                  <h2 id="rc-private-title" className="hh-card-title">Mailing address and birthday</h2>
                  {stage === 'ready' && (
                    <p className="hh-card-sub">
                      {unlocked
                        ? `Shown for every new hire until ${timeOf(data.unlocked_until!)}. Then they are hidden again.`
                        : `Hidden until you enter a code we email to you. One code shows them for every new hire for ${RECOGNITION_UNLOCK_MINUTES} minutes.`}
                    </p>
                  )}
                </div>
                {stage === 'ready' && !unlocked && (
                  <button type="button" className="hh-btn" onClick={() => setRevealOpen(true)}>Reveal details</button>
                )}
              </div>

              {stage !== 'ready' ? (
                <div className="hh-card-body rc-wait">
                  <span className="hh-pill amber">{ADDRESS_STAGE_LABEL[stage]}</span>
                  <p>{ADDRESS_STAGE_MESSAGE[stage]}</p>
                </div>
              ) : (
                <>
                  <dl className="hh-fields">
                    <dt>Mailing address</dt>
                    <dd className={unlocked && data.address ? 'rc-address' : data.address_ready && !unlocked ? 'hh-secret' : 'cp-empty-value'}>
                      {unlocked
                        ? data.address
                          ? <>{addressLines(data.address).map((l, i) => <span key={i} className="rc-address-line">{l}</span>)}</>
                          : NOT_PROVIDED
                        : data.address_ready ? <Hidden /> : NOT_PROVIDED}
                    </dd>
                    <dt>Birthday</dt>
                    <dd className={unlocked && data.birthday ? undefined : data.birthday_ready && !unlocked ? 'hh-secret' : 'cp-empty-value'}>
                      {unlocked
                        ? data.birthday ?? NOT_PROVIDED
                        : data.birthday_ready ? <Hidden /> : NOT_PROVIDED}
                    </dd>
                  </dl>
                  {unlocked && data.address && (
                    <div className="hh-card-foot left">
                      <button type="button" className="hh-btn secondary" onClick={copyAddress}>Copy address</button>
                      <span role="status" className="rc-copy-status">
                        {copied === 'ok' ? 'Address copied.' : copied === 'failed' ? 'Copy didn’t work. Select the address and copy it instead.' : ''}
                      </span>
                    </div>
                  )}
                </>
              )}
            </section>

            {/* 3. Getting to know you */}
            <section className="hh-card" aria-labelledby="rc-gtky-title">
              <div className="hh-card-head row">
                <div>
                  <h2 id="rc-gtky-title" className="hh-card-title">Getting to know you</h2>
                  {data.questionnaire && (
                    <p className="hh-card-sub">
                      {data.questionnaire.submitted_at ? `Sent ${formatPlanDate(data.questionnaire.submitted_at)}. ` : ''}Confidential. {GTKY_TEXT.privacy}
                    </p>
                  )}
                </div>
                {data.questionnaire && (
                  <button type="button" className="hh-btn" disabled={pdfBusy} onClick={downloadPdf}>
                    {pdfBusy ? 'Making the PDF…' : 'Download PDF'}
                  </button>
                )}
              </div>
              {pdfError && <div className="hh-card-body"><div className="hh-error" role="alert">{pdfError}</div></div>}
              {data.questionnaire
                ? <Answers answers={data.questionnaire.answers} />
                : <div className="hh-card-body"><p className="cp-empty-value rc-none">Not sent yet</p></div>}
            </section>
          </>
        )}
      </main>

      {revealOpen && (
        <RevealModal
          hireId={hireId}
          group="recognition"
          endpoint="/api/recognition/unlock"
          description={`We email a 6-digit code to your work address. Enter it to see mailing addresses and birthdays for every new hire whose Personal Info HR has approved, for ${RECOGNITION_UNLOCK_MINUTES} minutes. Every request and reveal is recorded in the audit log.`}
          onClose={() => setRevealOpen(false)}
          onRevealed={() => { setRevealOpen(false); setAttempt(a => a + 1) }}
        />
      )}
    </div>
  )
}

// Every answer as plain text, grouped by the questionnaire's own sections
function Answers({ answers }: { answers: GtkyAnswers }) {
  return (
    <>
      {GTKY_SECTIONS.map(section => (
        <div key={section.id} className="rc-gtky-section">
          <h3 id={`rc-${section.id}`} className="rc-section-title">{section.title}</h3>
          <dl className="rc-answers" aria-labelledby={`rc-${section.id}`}>
            {section.items.map((item, i) => {
              if (item.kind === 'heading') return (
                <div key={`h-${i}`} className="rc-answer-row rc-question-only">
                  <dt>{item.label}</dt>
                  <dd className="rc-hint">Answered below.</dd>
                </div>
              )
              const value = item.kind === 'choices' ? answers[item.key].join(', ') : answers[item.key]
              return (
                <div key={item.key} className="rc-answer-row">
                  <dt>{item.label}</dt>
                  {item.kind === 'choices' && answers[item.key].length > 0 ? (
                    <dd>
                      <ul className="rc-chips" aria-label="Chosen">
                        {answers[item.key].map(c => <li key={c} className="hh-pill navy">{c}</li>)}
                      </ul>
                    </dd>
                  ) : (
                    <dd className={value ? 'rc-answer' : 'rc-answer cp-empty-value'}>{value || 'No answer'}</dd>
                  )}
                </div>
              )
            })}
          </dl>
        </div>
      ))}
    </>
  )
}
