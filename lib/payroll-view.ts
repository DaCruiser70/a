import { z } from 'zod'

// Payroll's file links are VIEW ONLY (the void cheque and the tax and deposit documents). The two
// payroll file routes accept no query at all: ?download=1, or anything else, is refused before any
// lookup, so a download (attachment) link is never issued to payroll. The HR, clearance and Marley
// file routes are separate and unchanged. Server only.

const NoQuery = z.strictObject({})

export const VIEW_ONLY_ERROR = 'Payroll can view files but not download them.'

export function payrollViewOnlyQuery(request: Request): boolean {
  return NoQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams)).success
}
