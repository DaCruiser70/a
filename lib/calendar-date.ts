// Calendar dates (YYYY-MM-DD): start dates, form deadlines, probation ends, plan due dates. A
// calendar date is a day, not a moment. It is stored, passed and compared as the plain YYYY-MM-DD
// text, and is never parsed as midnight UTC or shown through a time zone (that is what moved a
// December 4 start to December 3). "Today" is the Toronto date. No server imports: pages, routes,
// emails and scripts all use these.
import { isIsoDate, torontoDate } from '@/lib/business-days'

export { isIsoDate as isCalendarDate }

type Ymd = { y: number; m: number; d: number }   // m is 1–12

function parse(date: string): Ymd | null {
  if (!isIsoDate(date)) return null
  return { y: Number(date.slice(0, 4)), m: Number(date.slice(5, 7)), d: Number(date.slice(8, 10)) }
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const iso = ({ y, m, d }: Ymd) => `${pad(y, 4)}-${pad(m)}-${pad(d)}`

// Noon UTC, read back in UTC: the same day whatever the machine's time zone
const utcNoon = ({ y, m, d }: Ymd) => new Date(Date.UTC(y, m - 1, d, 12))

const STYLES = {
  short:    { month: 'short', day: 'numeric', year: 'numeric' },                  // Dec 4, 2026
  long:     { month: 'long', day: 'numeric', year: 'numeric' },                   // December 4, 2026
  weekday:  { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' },  // Friday, December 4, 2026
  monthDay: { month: 'short', day: 'numeric' },                                   // Dec 4
} as const satisfies Record<string, Intl.DateTimeFormatOptions>

export type CalendarDateStyle = keyof typeof STYLES

// A calendar date as text. Anything that is not a valid YYYY-MM-DD is returned unchanged.
export function formatCalendarDate(date: string, style: CalendarDateStyle = 'short'): string {
  const p = parse(date)
  if (!p) return date
  return utcNoon(p).toLocaleDateString('en-CA', { ...STYLES[style], timeZone: 'UTC' })
}

// Today's date in Toronto (the business day everyone sees)
export function todayCalendarDate(now: Date = new Date()): string {
  return torontoDate(now)
}

export function addCalendarDays(date: string, days: number): string {
  const p = parse(date)
  if (!p) throw new RangeError('Not a calendar date')
  const t = utcNoon(p)
  t.setUTCDate(t.getUTCDate() + days)
  return t.toISOString().slice(0, 10)
}

// The same day of the month N months later, or the last day of that month when it is shorter:
// Dec 4 + 6 months = Jun 4; Nov 30 + 3 months = Feb 28 (Feb 29 in a leap year); Aug 31 + 6 = Feb 28.
export function addCalendarMonths(date: string, months: number): string {
  const p = parse(date)
  if (!p || !Number.isInteger(months)) throw new RangeError('Not a calendar date')
  const index = p.y * 12 + (p.m - 1) + months
  const y = Math.floor(index / 12)
  const m = index - y * 12 + 1
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return iso({ y, m, d: Math.min(p.d, lastDay) })
}

// Whole days from one calendar date to another (negative when `to` is earlier)
export function calendarDaysBetween(from: string, to: string): number {
  const a = parse(from), b = parse(to)
  if (!a || !b) throw new RangeError('Not a calendar date')
  return Math.round((utcNoon(b).getTime() - utcNoon(a).getTime()) / 86_400_000)
}

// ── Probation ──────────────────────────────────────────────────────────────────────────────────
// The choices on the HR "Add new hire" form (stored in profiles.probation_period)
export const PROBATION_PERIODS = ['3 Months', '6 Months', 'Waived'] as const
export type ProbationPeriod = typeof PROBATION_PERIODS[number]

export const PROBATION_MONTHS: Record<Exclude<ProbationPeriod, 'Waived'>, number> = {
  '3 Months': 3,
  '6 Months': 6,
}

export function isProbationPeriod(value: unknown): value is ProbationPeriod {
  return typeof value === 'string' && (PROBATION_PERIODS as readonly string[]).includes(value)
}

// The probation end: the start date's day of the month, 3 or 6 calendar months later (clamped to
// the end of a shorter month). Null when probation is waived.
export function probationEndDate(startDate: string, period: ProbationPeriod): string | null {
  return period === 'Waived' ? null : addCalendarMonths(startDate, PROBATION_MONTHS[period])
}

// A hire's probation end, always calculated from what is stored now (profiles.start_date and
// profiles.probation_period). There is no stored end date, so it can never go stale: a new start
// date or probation length changes it everywhere at once. Null when waived, unset or no start date.
export function hireProbationEnd(hire: { start_date: string | null; probation_period: string | null }): string | null {
  if (!hire.start_date || !isIsoDate(hire.start_date) || !isProbationPeriod(hire.probation_period)) return null
  return probationEndDate(hire.start_date, hire.probation_period)
}
