// Server validation for the "Getting to know you" questionnaire (lib/getting-to-know-you.ts).
// Strict objects (unknown keys refused), choices only from the fixed lists, plain text only: control
// and zero-width characters and anything that looks like HTML are refused. Messages never contain
// the submitted value. No server imports, so scripts can test it directly.

import { z } from 'zod'
import { cleanLine, cleanMultiline, hasForbiddenChars, NAME_PATTERN } from '@/lib/field-limits'
import {
  GTKY_CHOICES, GTKY_CHOICE_KEYS, GTKY_TEXT_KEYS, answeredCount, isSingleLine, textLimit,
  type GtkyAnswers, type GtkyChoiceKey, type GtkyTextKey,
} from '@/lib/getting-to-know-you'

// A tag, comment, doctype or closing tag: "<b", "</", "<!", "<?" (a tag never has a space after "<").
// "I <3 dogs" and "a < b" are fine.
const HTML_LIKE = /<[A-Za-z!/?]/

// Friendly field names for messages
const FIELD_NAMES: Record<GtkyTextKey | GtkyChoiceKey, string> = {
  preferredName: 'Preferred name', outsideWork: 'Question 1', outsideWorkMore: 'Question 1',
  fanOf: 'Question 2', importantPeople: 'Question 3', favouriteFoods: 'Question 4', goToOrder: 'Question 5',
  treatPlace: 'Question 6', places: 'Question 7', dietary: 'Question 8', gifts: 'Question 9',
  giftsSpecific: 'Question 9', giftAvoid: 'Question 10', teamActivities: 'Question 11',
  activityIdea: 'Question 11', activityAvoid: 'Question 12', dayOff: 'Question 13', wantToTry: 'Question 14',
  funFact: 'Question 15', anythingElse: 'Question 16', shirtSize: 'Shirt size', jacketSize: 'Jacket size',
  brands: 'Apparel brands', brandNotes: 'Brand notes',
}

export function gtkyFieldName(key: string): string {
  return (FIELD_NAMES as Record<string, string>)[key] ?? 'This answer'
}

function answerText(key: GtkyTextKey) {
  const label = FIELD_NAMES[key]
  const max = textLimit(key)
  return z.string().max(max * 2).nullable().optional().transform((value, ctx) => {
    const v = typeof value === 'string' ? value : ''
    if (hasForbiddenChars(v)) {
      ctx.addIssue({ code: 'custom', message: `${label} contains characters that are not allowed.` })
      return z.NEVER
    }
    if (HTML_LIKE.test(v)) {
      ctx.addIssue({ code: 'custom', message: `${label} can only be plain text (no HTML).` })
      return z.NEVER
    }
    const clean = isSingleLine(key) ? cleanLine(v) : cleanMultiline(v)
    if (!clean) return null
    if (clean.length > max) {
      ctx.addIssue({ code: 'custom', message: `${label} must be ${max} characters or fewer.` })
      return z.NEVER
    }
    if (key === 'preferredName' && !NAME_PATTERN.test(clean)) {
      ctx.addIssue({ code: 'custom', message: 'Preferred name can only contain letters, spaces, hyphens, apostrophes and periods.' })
      return z.NEVER
    }
    return clean
  })
}

function answerChoices(key: GtkyChoiceKey) {
  const list = GTKY_CHOICES[key] as readonly [string, ...string[]]
  return z.array(z.enum(list, { error: `${FIELD_NAMES[key]}: choose from the list.` }))
    .max(list.length)
    .optional()
    .transform((values, ctx) => {
      const v = values ?? []
      if (new Set(v).size !== v.length) {
        ctx.addIssue({ code: 'custom', message: `${FIELD_NAMES[key]}: each choice can only be picked once.` })
        return z.NEVER
      }
      // Stored in the list's own order, whatever order they were sent in
      return list.filter(c => v.includes(c))
    })
}

export const GtkyAnswersSchema = z.strictObject({
  ...Object.fromEntries(GTKY_TEXT_KEYS.map(k => [k, answerText(k)])),
  ...Object.fromEntries(GTKY_CHOICE_KEYS.map(k => [k, answerChoices(k)])),
}) as unknown as z.ZodType<GtkyAnswers>

// POST /api/forms/getting-to-know-you: "save" keeps a draft; "submit" sends it (final)
export const GtkyBodySchema = z.strictObject({
  action:  z.enum(['save', 'submit']),
  answers: GtkyAnswersSchema,
})

export const EMPTY_SUBMIT_MESSAGE = 'Answer at least one question before you submit.'

// Submit needs at least one answer; a draft may be empty
export function submitError(answers: GtkyAnswers): string | null {
  return answeredCount(answers) === 0 ? EMPTY_SUBMIT_MESSAGE : null
}
