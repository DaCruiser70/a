import { z } from 'zod'
import { MAX_PLAN_TEXT } from './manager-plan'
import { zOptionalText, zText } from './field-validation'

// Day One (Phase 5): the two questions that used to be on the manager's plan form, moved unchanged to
// HR. HR fills them in and submits on the hire's HR page; the manager reads them (read only) and
// appends their own notes. Shared by the HR card, the manager page and the API routes. No server
// imports.

export const DAY_ONE_FIELDS = ['day_one_contact', 'first_day_gear'] as const
export type DayOneField = typeof DAY_ONE_FIELDS[number]

// The labels exactly as they were on the manager form
export const DAY_ONE_LABELS: Record<DayOneField, string> = {
  day_one_contact: 'Who will meet them and show them around?',
  first_day_gear:  'Any gear they need on day one (PPE, tools, vehicle)?',
}

// The same limit the manager form had
export const DAY_ONE_TEXT_MAX  = MAX_PLAN_TEXT
export const DAY_ONE_NOTE_MAX  = 500
// Notes shown per hire (newest kept); the list says when older ones are not shown
export const DAY_ONE_NOTES_SHOWN = 100

export type DayOneAnswers = Record<DayOneField, string>
export const EMPTY_DAY_ONE: DayOneAnswers = { day_one_contact: '', first_day_gear: '' }

// HR's submit. Both questions are optional on their own (as they were), but at least one is needed.
export const DayOneSubmitSchema = z.strictObject({
  day_one_contact: zOptionalText('Who will meet them', DAY_ONE_TEXT_MAX, { multiline: true }),
  first_day_gear:  zOptionalText('Day-one gear', DAY_ONE_TEXT_MAX, { multiline: true }),
}).superRefine((v, ctx) => {
  if (!v.day_one_contact && !v.first_day_gear) {
    ctx.addIssue({ code: 'custom', path: ['day_one_contact'], message: 'Answer at least one question before submitting.' })
  }
})

// The manager's note: plain text, 1–500 characters
export const DayOneNoteSchema = z.strictObject({
  note: zText('Your note', DAY_ONE_NOTE_MAX, { multiline: true }),
})

// What both portals receive. Names are staff names (HR and the manager), never the hire's details.
export type DayOneView = {
  // null: HR has not submitted Day One yet (and nothing was carried over)
  plan: null | {
    day_one_contact: string | null
    first_day_gear:  string | null
    version:         number
    carried_over:    boolean          // copied from the manager's old plan, HR has not submitted it yet
    submitted_at:    string | null
    submitted_by:    string | null    // name
    updated_at:      string
    updated_by:      string | null    // name
    updated:         boolean          // changed after HR first submitted it (the "Updated" marker)
  }
  notes: { id: string; note: string; author: string; created_at: string }[]
  more_notes: boolean                 // older notes exist beyond DAY_ONE_NOTES_SHOWN
}

export const dayOneWhen = (iso: string) => new Date(iso).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })
