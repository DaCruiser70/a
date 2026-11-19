// "Getting to know you": the optional new-hire questionnaire. Questions, wording, choice lists and
// limits in ONE place, used by the hire's page, the server validation, the recognition portal and
// the PDF. No server imports and no zod.
//
// It is NOT one of the five onboarding items (lib/form-order.ts): it never counts towards "X of 5",
// completion, HR notices or reminders. Wording is from Getting_to_Know_You_Questionnaire_081226.docx.

export const GTKY_HREF = '/newhire/forms/getting-to-know-you'
export const GTKY_TITLE = 'Getting to know you'

// Storage states. A row is written on the first save; 'submitted' is final (locked).
export const GTKY_STATUSES = ['draft', 'submitted'] as const
export type GtkyStatus = typeof GTKY_STATUSES[number]
// What the hire's pages show: no row yet, a saved draft, or sent
export type GtkyState = 'not_started' | GtkyStatus

export const GTKY_TEXT = {
  heading:        'Getting to Know You',
  subheading:     'New Employee Questionnaire',
  aboutYou:       'A little about you…',
  noteTitle:      'A quick note before you begin',
  note:           'We\'d love to get to know you beyond your role. Your answers can help us make future recognition, gifts, celebrations and team experiences more personal and thoughtful. Everything below is optional — share as much or as little as you\'re comfortable with, and feel free to skip any question.',
  privacyTitle:   'Privacy statement',
  privacy:        'This questionnaire is for internal use only and will be reviewed only by a select group involved in employee recognition, celebrations and team planning. All questions are optional, and employees should only share information they are comfortable providing.',
  thanks:         'Thanks for helping us get to know you!',
} as const

// Limits (characters, after cleaning)
export const GTKY_LIMITS = { preferredName: 60, size: 20, text: 500 } as const

// ── Choice lists: only these exact values are ever accepted ──

export const OUTSIDE_WORK_CHOICES = [
  'Sports / fitness', 'Outdoor activities', 'Arts / crafts / creative hobbies', 'Music', 'Cooking / baking',
  'Reading', 'Gaming', 'DIY / home projects', 'Travel', 'Volunteering', 'Other',
] as const

export const GIFT_CHOICES = [
  'Something practical', 'Food / treats', 'Something related to a hobby', 'Favourite hotel/resort gift card',
  'Gift cards', 'Company gear / apparel', 'Surprise me!', 'Premium wine, champagne or spirits',
] as const

export const TEAM_ACTIVITY_CHOICES = [
  'Outdoor / adventure activities', 'Sports / active events', 'Food-related outings', 'Games / trivia',
  'Creative activities', 'Live sports / entertainment', 'Volunteering / community activities',
  'Casual social gatherings', 'I\'m open to anything',
] as const

export const BRAND_CHOICES = [
  'Nike', 'Adidas', 'Helly Hansen', 'Patagonia', 'Carhartt', 'Columbia', 'Oakley', 'Under Armour',
  'Gildan', 'Champion', 'FootJoy', 'The North Face', 'Russell Athletic', 'lululemon', 'Other',
] as const

// ── Answer keys ──

export const GTKY_TEXT_KEYS = [
  'preferredName',
  'outsideWorkMore', 'fanOf', 'importantPeople',
  'favouriteFoods', 'goToOrder', 'treatPlace', 'places', 'dietary',
  'giftsSpecific', 'giftAvoid',
  'activityIdea', 'activityAvoid',
  'dayOff', 'wantToTry', 'funFact', 'anythingElse',
  'shirtSize', 'jacketSize', 'brandNotes',
] as const
export type GtkyTextKey = typeof GTKY_TEXT_KEYS[number]

export const GTKY_CHOICE_KEYS = ['outsideWork', 'gifts', 'teamActivities', 'brands'] as const
export type GtkyChoiceKey = typeof GTKY_CHOICE_KEYS[number]

export const GTKY_CHOICES: Record<GtkyChoiceKey, readonly string[]> = {
  outsideWork:    OUTSIDE_WORK_CHOICES,
  gifts:          GIFT_CHOICES,
  teamActivities: TEAM_ACTIVITY_CHOICES,
  brands:         BRAND_CHOICES,
}

// The only answer stored encrypted (names and details of other people)
export const GTKY_ENCRYPTED_KEY = 'importantPeople' satisfies GtkyTextKey

export type GtkyAnswers = { [K in GtkyTextKey]: string | null } & { [K in GtkyChoiceKey]: string[] }

export function emptyAnswers(): GtkyAnswers {
  return {
    ...Object.fromEntries(GTKY_TEXT_KEYS.map(k => [k, null])),
    ...Object.fromEntries(GTKY_CHOICE_KEYS.map(k => [k, []])),
  } as unknown as GtkyAnswers
}

export function textLimit(key: GtkyTextKey): number {
  return key === 'preferredName' ? GTKY_LIMITS.preferredName
    : key === 'shirtSize' || key === 'jacketSize' ? GTKY_LIMITS.size
    : GTKY_LIMITS.text
}

// One-line answers (the name and the sizes); everything else keeps line breaks
export function isSingleLine(key: GtkyTextKey): boolean {
  return key === 'preferredName' || key === 'shirtSize' || key === 'jacketSize'
}

// How many questions have something in them (a count for audit entries; never the content)
export function answeredCount(a: Partial<GtkyAnswers>): number {
  return GTKY_TEXT_KEYS.filter(k => typeof a[k] === 'string' && (a[k] as string).trim() !== '').length
    + GTKY_CHOICE_KEYS.filter(k => Array.isArray(a[k]) && (a[k] as string[]).length > 0).length
}

// ── The questionnaire as shown (page, recognition detail and PDF all walk this) ──

export type GtkyItem =
  | { kind: 'text';    key: GtkyTextKey;   label: string; hint?: string }
  | { kind: 'choices'; key: GtkyChoiceKey; label: string; hint?: string }
  | { kind: 'heading'; label: string; hint?: string }   // a question whose answers are the next fields

export type GtkySection = { id: string; title: string; items: GtkyItem[] }

export const GTKY_SECTIONS: GtkySection[] = [
  {
    id: 'about', title: GTKY_TEXT.aboutYou, items: [
      { kind: 'text',    key: 'preferredName',   label: 'Name you prefer us to use?' },
      { kind: 'choices', key: 'outsideWork',     label: '1. What do you enjoy doing outside of work?', hint: 'Select any that apply, then use the space below to tell us more about your favourites.' },
      { kind: 'text',    key: 'outsideWorkMore', label: 'Tell us more — favourite sports, hobbies, activities, creative interests, etc.' },
      { kind: 'text',    key: 'fanOf',           label: '2. Do you have a favourite sports team, musician or band, hobby, or something else you\'re a big fan of?' },
      { kind: 'text',    key: 'importantPeople', label: '3. Tell us a little about the important people (or pets!) in your life, if you\'d like.', hint: 'For example: children, partner/spouse, pets, etc. Names and ages are completely optional, but helpful.' },
    ],
  },
  {
    id: 'food', title: 'Food & favourites', items: [
      { kind: 'text', key: 'favouriteFoods', label: '4. What are some of your favourite foods, treats or snacks?' },
      { kind: 'text', key: 'goToOrder',      label: '5. Coffee, tea or something else? What\'s your go-to order?' },
      { kind: 'text', key: 'treatPlace',     label: '6. Do you have a favourite restaurant, coffee shop, pub, store or place you like to treat yourself?' },
      { kind: 'text', key: 'places',         label: '7. Are there any local favourites, Canadian destinations or international places you love to visit — or would love to visit someday?', hint: 'For example: favourite local spots, weekend getaways, dream trips, places you return to often, or destinations on your wish list.' },
      { kind: 'text', key: 'dietary',        label: '8. Are there any dietary preferences, allergies or food restrictions you\'d like us to keep in mind for company events or treats?', hint: 'Optional. Please only share what you\'re comfortable sharing.' },
    ],
  },
  {
    id: 'gifts', title: 'Gifts & recognition', items: [
      { kind: 'choices', key: 'gifts',         label: '9. When it comes to gifts or recognition, what would you most enjoy?', hint: 'Select any that appeal to you.' },
      { kind: 'text',    key: 'giftsSpecific', label: 'Anything specific you\'d especially enjoy?' },
      { kind: 'text',    key: 'giftAvoid',     label: '10. Is there anything you really wouldn\'t want as a gift?' },
    ],
  },
  {
    id: 'team', title: 'Team activities', items: [
      { kind: 'choices', key: 'teamActivities', label: '11. What kinds of team activities would you enjoy most?', hint: 'Select any that apply, then feel free to suggest a specific activity or outing.' },
      { kind: 'text',    key: 'activityIdea',   label: 'Have an activity or outing you\'d especially love to do with the team?' },
      { kind: 'text',    key: 'activityAvoid',  label: '12. Is there a team-building or social activity you\'d rather not participate in?', hint: 'Optional.' },
    ],
  },
  {
    id: 'fun', title: 'Just for fun', items: [
      { kind: 'text',    key: 'dayOff',       label: '13. What\'s your ideal way to spend a day off?' },
      { kind: 'text',    key: 'wantToTry',    label: '14. What\'s something you\'ve always wanted to try or experience?' },
      { kind: 'text',    key: 'funFact',      label: '15. Tell us one fun or unexpected fact about yourself.' },
      { kind: 'text',    key: 'anythingElse', label: '16. Anything else you\'d like us to know that might help us make future celebrations, recognition or team experiences a little more personal?' },
      { kind: 'heading', label: '17. For company apparel, what shirt and jacket sizes usually fit you best?', hint: 'This is mainly to help with fit when ordering branded apparel. Please include size details only if you are comfortable sharing them.' },
      { kind: 'text',    key: 'shirtSize',    label: 'Shirt size' },
      { kind: 'text',    key: 'jacketSize',   label: 'Jacket size' },
      { kind: 'choices', key: 'brands',       label: 'Are there any apparel brands you already know tend to fit you well?' },
      { kind: 'text',    key: 'brandNotes',   label: 'Other preferred brands, fit notes, or sizing details we should keep in mind?' },
    ],
  },
]
