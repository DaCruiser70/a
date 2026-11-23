// Local script: checks every new hire's stored dates. Not an HTTP route. Read-only: it never
// changes anything.
//
// Start dates must be plain calendar dates (YYYY-MM-DD). The create route stores the date HR picked
// exactly, so a stored start date is never shifted by the save itself; the one-day shift was only in
// how pages displayed it. Values that are not plain dates, start dates on a weekend (a Monday start
// shown a day early would be a Sunday) and form deadlines after the start date are listed for a
// human to check. There is no stored probation end to check: it is calculated from the start date
// and the probation period whenever it is shown (hireProbationEnd in lib/calendar-date.ts).
//
// Usage (from the project root):
//   npx tsx --env-file=.env.local scripts/check-hire-dates.ts            counts only
//   npx tsx --env-file=.env.local scripts/check-hire-dates.ts --list     + one line per hire to check
//
// --list prints the hire's id and the dates only: never a name or email.

import { createClient } from '@supabase/supabase-js'
import type { Database } from '../types'
import { hireProbationEnd, isCalendarDate, isProbationPeriod } from '../lib/calendar-date'

const args = process.argv.slice(2)
const LIST = args.includes('--list')
if (args.some(a => a !== '--list')) {
  console.error('Unknown option. Use --list.')
  process.exit(1)
}

const PAGE = 1000

type Row = Pick<Database['public']['Tables']['profiles']['Row'], 'id' | 'start_date' | 'form_deadline' | 'probation_period'>

async function main() {
  const missing = ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].filter(name => !process.env[name])
  if (missing.length > 0) {
    console.error(`Missing environment variables: ${missing.join(', ')}`)
    process.exit(1)
  }
  const admin = createClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )

  const rows: Row[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await admin
      .from('profiles')
      .select('id, start_date, form_deadline, probation_period')
      .eq('role', 'newhire')
      .order('id')
      .range(from, from + PAGE - 1)
    if (error) {
      console.error(`Profiles lookup failed (code ${error.code}).`)
      process.exit(1)
    }
    rows.push(...(data ?? []))
    if ((data ?? []).length < PAGE) break
  }

  const counts = {
    hires: rows.length,
    noStartDate: 0,
    startNotPlainDate: 0,
    startOnWeekend: 0,
    deadlineAfterStart: 0,
    probationWaivedOrUnset: 0,
    probationUnknownValue: 0,
    probationEndCalculated: 0,
  }
  const lines: string[] = []

  for (const r of rows) {
    const notes: string[] = []
    const start = r.start_date
    if (!start) counts.noStartDate++
    else if (!isCalendarDate(start)) { counts.startNotPlainDate++; notes.push('start date is not a plain YYYY-MM-DD value') }
    else {
      const day = new Date(`${start}T12:00:00Z`).getUTCDay()
      if (day === 0 || day === 6) { counts.startOnWeekend++; notes.push(`start ${start} is a ${day === 0 ? 'Sunday' : 'Saturday'}: check it`) }
      if (r.form_deadline && isCalendarDate(r.form_deadline) && r.form_deadline > start) {
        counts.deadlineAfterStart++; notes.push(`form deadline ${r.form_deadline} is after the start date`)
      }
    }
    if (r.probation_period && !isProbationPeriod(r.probation_period)) { counts.probationUnknownValue++; notes.push('probation period is not 3 Months, 6 Months or Waived') }
    else if (hireProbationEnd(r)) counts.probationEndCalculated++
    else counts.probationWaivedOrUnset++
    if (notes.length > 0) lines.push(`  ${r.id}  start ${start ?? 'none'}: ${notes.join('; ')}`)
  }

  console.log('READ-ONLY: nothing was changed.')
  for (const [k, v] of Object.entries(counts)) console.log(`  ${k}: ${v}`)
  if (LIST) {
    console.log(lines.length ? `Hires to check (${lines.length}), id and dates only:` : 'No hires to check.')
    for (const l of lines) console.log(l)
  } else if (lines.length) {
    console.log(`Run with --list to see the ${lines.length} hire id(s) and their dates.`)
  }
}

main().catch(() => { console.error('Check failed.'); process.exit(1) })
