'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { formatPlanDate } from '@/components/ui/PlanBadges'
import {
  ADDRESS_STAGE_LABEL, NAME_SEARCH_MAX, NAME_SEARCH_PATTERN, type AddressStage, type RecognitionHireRow,
} from '@/lib/recognition-hires'

type ListData = { rows: RecognitionHireRow[]; total: number }

const PAGE_SIZE = 25
const MAX_PAGE = 4000          // offset 100,000 / 25: the route's own limit
const SEARCH_DELAY_MS = 350

// Labels carry the meaning; the pill colour only reinforces it
function QuestionnairePill({ value }: { value: RecognitionHireRow['questionnaire'] }) {
  return <span className={`hh-pill ${value === 'sent' ? 'green' : 'grey'}`}>Questionnaire: {value === 'sent' ? 'Sent' : 'Not sent'}</span>
}
const ADDRESS_TONE: Record<AddressStage, string> = { ready: 'green', waiting_hire: 'amber', waiting_hr: 'amber' }
function AddressPill({ value }: { value: AddressStage }) {
  return <span className={`hh-pill ${ADDRESS_TONE[value]}`}>Address: {ADDRESS_STAGE_LABEL[value]}</span>
}

// ?q=…&page=… : the search text and page live in the address, so Back and refresh return to the
// same place. Anything malformed falls back to no search and page 1 (the server validates again).
function readUrl(params: URLSearchParams | null): { q: string; page: number } {
  const raw = (params?.get('q') ?? '').trim()
  const q = raw.length <= NAME_SEARCH_MAX && NAME_SEARCH_PATTERN.test(raw) ? raw : ''
  const page = Math.max(1, Math.min(MAX_PAGE, parseInt(params?.get('page') ?? '1', 10) || 1))
  return { q, page }
}

function setUrl(next: { q: string; page: number }, replace: boolean) {
  const p = new URLSearchParams(window.location.search)
  if (next.q) p.set('q', next.q); else p.delete('q')
  if (next.page > 1) p.set('page', String(next.page)); else p.delete('page')
  const url = p.toString() ? `?${p}` : window.location.pathname
  if (replace) window.history.replaceState(null, '', url)
  else window.history.pushState(null, '', url)
}

// The new hires list: every new hire, upcoming starts soonest first, then past starts most recent
// first, then hires with no start date. A name search (on the server) and 25 per page keep it usable
// as it grows. Never an address, birthday or answer (those are on each hire's page; the address behind
// HR approval and the emailed code).
export default function NewHiresPanel() {
  const { q, page } = readUrl(useSearchParams())

  const [data, setData]       = useState<ListData | null>(null)
  const [status, setStatus]   = useState<'loading' | 'ready' | 'error'>('loading')
  const [attempt, setAttempt] = useState(0)
  const [input, setInput]     = useState(q)
  const [seenQ, setSeenQ]     = useState(q)
  const headingRef = useRef<HTMLHeadingElement>(null)

  // Back/forward to another search: the box follows the address
  if (q !== seenQ) { setSeenQ(q); setInput(q) }

  const term = input.trim()
  const invalid = !NAME_SEARCH_PATTERN.test(term)

  // A new search, after a short pause in typing, always starts at page 1. Characters a name never has
  // are explained, not sent.
  useEffect(() => {
    if (invalid || term === q) return
    const t = setTimeout(() => setUrl({ q: term, page: 1 }, true), SEARCH_DELAY_MS)
    return () => clearTimeout(t)
  }, [term, invalid, q])

  useEffect(() => {
    let cancelled = false
    const params = new URLSearchParams({ offset: String((page - 1) * PAGE_SIZE), limit: String(PAGE_SIZE) })
    if (q) params.set('q', q)
    fetch(`/api/recognition/hires?${params}`, { cache: 'no-store' })
      .then(r => r.ok ? r.json() as Promise<ListData> : Promise.reject(new Error()))
      .then(d => {
        if (cancelled) return
        // A page past the end (the list got shorter, or an edited address): go to the last page
        const last = Math.max(1, Math.ceil(d.total / PAGE_SIZE))
        if (page > last) { setUrl({ q, page: last }, true); return }
        setData(d)
        setStatus('ready')
      })
      .catch(() => { if (!cancelled) setStatus('error') })
    return () => { cancelled = true }
  }, [q, page, attempt])

  function goTo(next: number) {
    setStatus('loading')
    setUrl({ q, page: next }, false)
    headingRef.current?.focus({ preventScroll: true })
    headingRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }

  const total = data?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const first = (page - 1) * PAGE_SIZE + 1
  const last  = Math.min(page * PAGE_SIZE, total)
  const rows  = status === 'ready' ? data?.rows ?? [] : []

  return (
    <section className="hh-card" aria-labelledby="rc-hires-title">
      <div className="hh-card-head row">
        <div>
          <h2 id="rc-hires-title" className="hh-card-title" ref={headingRef} tabIndex={-1}>New hires</h2>
          <p className="hh-card-sub">Upcoming start dates first, then the most recent starts, then new hires without a start date.</p>
        </div>
        {status === 'ready' && (
          <span className="hh-count-inline" aria-live="polite">
            {total} {total === 1 ? 'hire' : 'hires'}{q ? ' found' : ''}
          </span>
        )}
      </div>

      <div className="hh-card-body rc-search-row">
        <div className="rc-search">
          <label htmlFor="rc-search-input" className="hh-sr-only">Search new hires by name</label>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
          </svg>
          <input
            id="rc-search-input"
            type="search"
            placeholder="Search by name"
            maxLength={NAME_SEARCH_MAX}
            autoComplete="off"
            value={input}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? 'rc-search-error' : undefined}
            onChange={e => setInput(e.target.value)}
          />
        </div>
        {invalid && (
          <p id="rc-search-error" className="rc-search-error" role="alert">
            Search by name only: letters, spaces, apostrophes, hyphens and periods.
          </p>
        )}
      </div>

      {status === 'loading' && (
        <div className="hh-card-body" aria-busy="true" aria-label="Loading new hires">
          <div className="hh-skeleton" /><div className="hh-skeleton" /><div className="hh-skeleton" />
        </div>
      )}
      {status === 'error' && (
        <div className="hh-card-body">
          <div className="hh-error" role="alert">
            The new hires could not be loaded.
            <button type="button" className="hh-btn" onClick={() => { setStatus('loading'); setAttempt(a => a + 1) }}>Try again</button>
          </div>
        </div>
      )}
      {status === 'ready' && rows.length === 0 && (
        <p className="hh-empty">
          {q ? <>No new hires match “{q}”. Check the spelling or try part of the name.</> : 'No new hires yet. They appear here as soon as HR adds them.'}
        </p>
      )}
      {rows.length > 0 && (
        <div className="cp-table-wrap">
          <table className="cp-table rc-table">
            <caption className="hh-sr-only">New hires, page {page} of {pages}</caption>
            <thead>
              <tr>
                <th scope="col">New hire</th>
                <th scope="col" className="rc-wide">Start date</th>
                <th scope="col" className="rc-wide">Questionnaire</th>
                <th scope="col" className="rc-wide">Address</th>
                <th scope="col"><span className="hh-sr-only">Action</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.hire_id}>
                  <td>
                    <div className="cp-name">{r.name}</div>
                    {/* Phones: the other columns fold in here */}
                    <div className="rc-narrow">
                      {r.start_date && <div className="cp-sub-cell">Starts {formatPlanDate(r.start_date)}</div>}
                      <div className="rc-pills"><QuestionnairePill value={r.questionnaire} /><AddressPill value={r.address} /></div>
                    </div>
                  </td>
                  <td className="cp-nowrap rc-wide">{r.start_date ? formatPlanDate(r.start_date) : ''}</td>
                  <td className="rc-wide"><QuestionnairePill value={r.questionnaire} /></td>
                  <td className="rc-wide"><AddressPill value={r.address} /></td>
                  <td className="cp-action">
                    <Link href={`/recognition/hires/${r.hire_id}`} className="hh-btn" aria-label={`Open ${r.name}`}>Open</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Only when there is more than one page */}
      {status === 'ready' && total > PAGE_SIZE && (
        <nav className="rc-pagination" aria-label="New hires pages">
          <p className="rc-page-range">Showing {first} to {last} of {total}</p>
          <div className="rc-page-controls">
            {page > 1 && (
              <button type="button" className="hh-btn secondary small" onClick={() => goTo(page - 1)}>
                ← Previous<span className="hh-sr-only"> page</span>
              </button>
            )}
            <span className="rc-page-number" aria-current="page">Page {page} of {pages}</span>
            {page < pages && (
              <button type="button" className="hh-btn secondary small" onClick={() => goTo(page + 1)}>
                Next<span className="hh-sr-only"> page</span> →
              </button>
            )}
          </div>
        </nav>
      )}
    </section>
  )
}
