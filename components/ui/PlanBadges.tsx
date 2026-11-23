import Link from 'next/link'
import '../../styles/components/plan-badges.css'
import { PLAN_STATUS_LABELS, PLAN_CHIP_LABELS, CLEARANCE_LABELS } from '@/lib/manager-plan'
import { CLEARANCE_STATUS_LABELS } from '@/lib/clearance'
import { PM_CHIP_LABELS } from '@/lib/pm'
import { formatCalendarDate, isCalendarDate } from '@/lib/calendar-date'
import type { ManagerPlanStatus, PlanChip, ClearanceType, ClearanceStatus, PmChip } from '@/types'

// Every badge carries its meaning in text; colour and icon only reinforce it.

function formatDate(iso: string): string {
  // Date-only values (YYYY-MM-DD: start dates, due dates) are calendar dates, never shifted by a
  // time zone. Timestamps are shown as the viewer's local day.
  if (isCalendarDate(iso)) return formatCalendarDate(iso, 'short')
  return new Date(iso).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' })
}

export { formatDate as formatPlanDate }

export function PlanStatusBadge({
  status, submittedAt, onDark = false,
}: { status: ManagerPlanStatus; submittedAt?: string | null; onDark?: boolean }) {
  const label = status === 'submitted' && submittedAt
    ? `Submitted ${formatDate(submittedAt)}`
    : PLAN_STATUS_LABELS[status]
  return (
    <span className={`plan-badge ${status}${onDark ? ' on-dark' : ''}`}>
      {status === 'submitted' && (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
      )}
      {label}
    </span>
  )
}

export function OverdueBadge() {
  return (
    <span className="plan-badge overdue">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
      </svg>
      Overdue
    </span>
  )
}

export function ClearanceBadge({ type }: { type: ClearanceType }) {
  return <span className={`plan-badge clearance-${type}`}>{CLEARANCE_LABELS[type]}</span>
}

// Quiet companion to a hire's status badge (HR hires tables): same height and pill shape,
// a soft tint and thin border. Lay it out next to the status badge inside .status-badge-row.
export function PlanChipBadge({ chip }: { chip: PlanChip }) {
  return (
    <span className={`plan-chip ${chip}`}>
      <span className="plan-chip-dot" aria-hidden="true" />
      Plan · {PLAN_CHIP_LABELS[chip]}
    </span>
  )
}

// Clearance chip: the same quiet pill as the plan chip, reusing its colour meaning
// (not submitted → grey, needs review → amber, approved → green, flagged → red)
const CLEARANCE_CHIP_TONE: Record<ClearanceStatus, PlanChip> = {
  pending: 'awaiting', review: 'draft', approved: 'submitted', flagged: 'overdue',
}

// With href (HR dashboard), the chip links to the hire's Clearance tab
export function ClearanceChipBadge({ status, href }: { status: ClearanceStatus; href?: string }) {
  if (href) {
    return (
      <Link href={href} className={`plan-chip ${CLEARANCE_CHIP_TONE[status]} action`} onClick={e => e.stopPropagation()}>
        <span className="plan-chip-dot" aria-hidden="true" />
        Clearance · {CLEARANCE_STATUS_LABELS[status]}
      </Link>
    )
  }
  return (
    <span className={`plan-chip ${CLEARANCE_CHIP_TONE[status]}`}>
      <span className="plan-chip-dot" aria-hidden="true" />
      Clearance · {CLEARANCE_STATUS_LABELS[status]}
    </span>
  )
}

// Project management chip: open → amber (waiting), claimed → copper (the project portal's colour),
// done → green, needs region → red (the manager plan has no project region)
const PM_CHIP_TONE: Record<PmChip, string> = {
  open: 'draft', claimed: 'pm', done: 'submitted', needs_region: 'overdue',
}

// With href, the chip links to the hire's Plan & Project tab (HR dashboard)
export function PmChipBadge({ state, claimedByName, href }: { state: PmChip; claimedByName?: string | null; href?: string }) {
  const label = state === 'claimed' && claimedByName ? `Claimed by ${claimedByName}` : PM_CHIP_LABELS[state]
  if (href) {
    return (
      <Link href={href} className={`plan-chip ${PM_CHIP_TONE[state]} action`} onClick={e => e.stopPropagation()}>
        <span className="plan-chip-dot" aria-hidden="true" />
        Project mgmt · {label}
      </Link>
    )
  }
  return (
    <span className={`plan-chip ${PM_CHIP_TONE[state]}`}>
      <span className="plan-chip-dot" aria-hidden="true" />
      Project mgmt · {label}
    </span>
  )
}
