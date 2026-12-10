# AEM Onboarding Platform — Test Plan (Phase 0)

Plan only. Nothing here has been built yet. Written 2026-11-11 from the code as it stands.

**How to read the tags.** Every test group carries three tags:

- **Type**: `U` unit (pure function, no database) · `A` server/API (calls a route handler or a server
  function against the TEST database) · `E` browser end-to-end (a real browser against a running app).
- **Priority**: `P1` must pass before go-live · `P2` can follow after go-live.
- **Needs**: `seed` (test accounts and hires) · `mail` (email capture) · `clock` (control of today's
  date or of `now`) · `files` (sample PDF/JPG/PNG and bad files).

Tests that already exist are marked **(exists)**: `scripts/test-forms.ts`, `scripts/test-notifications.ts`,
`scripts/test-reminders.ts`, `scripts/test-microsoft-login.ts`.

---

## 0. Check these first (before any test is built)

1. **Database write rules (possible privilege escalation).** `supabase/schema.sql` creates row
   level security policies that let a signed-in person UPDATE their own `profiles` row, and INSERT /
   UPDATE their own `personal_info`, `banking_info`, `sin_info` and `policy_acknowledgements` rows,
   directly with the public key. No later migration removes them. If they are still live:
   - a new hire could set their own `profiles.roles` to `{hr}`; the `profiles_sync_roles` trigger
     copies that into their login, so they would become HR;
   - a hire could write form rows directly, skipping the server's validation and encryption.
   Run this read-only query on the real project and send me the result:
   ```sql
   SELECT tablename, policyname, cmd, roles FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename, cmd;
   ```
   If those policies are there, they should be dropped (the app only writes through the server).
   This is the most important item in this plan.
2. **Storage bucket rules** for `newhire-documents` and `void-cheques` are not in the repo (only the
   clearance buckets are). The browser uploads straight to these buckets, so their policies decide who
   can upload, overwrite or read which folder. They need to be written down and tested (section 3.8).
3. **The existing test scripts run against the real project** (they create and delete temporary
   accounts there). Phase 1 should move them to the separate test project (section 7).

---

## 1. Roles and states

### 1.1 Roles

| Role | Portal | Sees | Can do | Sign-in |
|---|---|---|---|---|
| `hr` | /hr | All hires, forms (SIN/banking/DOB/personal phone only after an emailed reveal code), documents, audit, equipment, clearance, outbox, reminders | Add hire, send password links, approve / flag forms, approve / reject documents, notes, equipment and stakeholder tasks, vehicle start, reassign manager, change region, release a PM claim, clearance review and tracking, outbox retry / send now / clear dead, pause reminders | Password + emailed code, or Microsoft |
| `newhire` | /newhire | Only their own forms, documents, status, clearance form when unlocked | Fill the 5 items (+ clearance), upload / replace / delete own documents (not approved ones) | Password only (Microsoft refused; a non-password session is ended) |
| `stakeholder` | /stakeholder | Only tasks assigned to them, and the hires those tasks are for (minimal fields) | Confirm a task with an optional note, archive, vehicle steps (Rob / Heather / Marley) | Password + code, or Microsoft |
| `payroll` | /payroll | Only hires in the payroll queue (approved, or once queued) | Flag forms and payroll documents (never approve: HR approves), view files (view only, never download), reveal SIN / banking (code emailed to their own address, as HR), set employee ID | Password + code, or Microsoft |
| `manager` | /manager | Only hires whose plan is assigned to them | Fill and submit the onboarding plan (training, schedule, clearance type, project number and region) | Password + code, or Microsoft |
| `project_mgmt` | /project-mgmt | Only requests in their region (from their team row) | Claim, fill project details, mark done | Shared regional account + name picker + code, or Microsoft as themselves |
| `clearance` | /clearance | Only PSPC & RCMP packages sent to review | Move package: start → in process → done, or return to HR with a note; reveal clearance fields with a code | Password + code, or Microsoft |

Accounts can hold several roles (portal switcher). Rule: roles come only from `app_metadata`, which
the server sets from `profiles.roles`.

### 1.2 States and allowed moves

**Hire status** (`lib/hire-status.ts`, computed, never set directly)
`not-started` → `in-progress` → `needs-review` → `approved`, with `flagged` reachable from any of them.
Flagged if anything is rejected and waiting on the hire; needs review if anything waits on HR; approved
only when all 5 items are approved; not started when nothing at all was sent.

**Form status** (personal, banking, sin, policy) `pending` → `review` (hire saves) → `approved` or
`flagged` (HR / payroll) → `review` again (hire re-saves). Approved can be flagged later.

**Document status** `review` (uploaded) → `approved` or `rejected` → (`rejected`) → `review` on
re-upload. Approved cannot be replaced or deleted by the hire. Optional types never affect progress.

**Documents item** (`computeDocumentsItem`): slots TD1 Federal, TD1 Provincial, ID (Driver's License
OR Alternative ID; with Company Vehicle, Driver's License only). For HR: approved when every slot is
approved, flagged if a slot is rejected, review if any slot waits on HR, else pending. For the hire's
"sent" count: only when every slot has a stored document.

**Payroll queue** `entered_payroll_queue_at` set once, the first time the hire becomes approved. Never
cleared. Employee ID sets `payroll_completed_at`.

**Stakeholder task** `pending` → `confirmed` (by the assigned stakeholder). Hidden / archived flag.
Retired task keys refuse confirmation. Vehicle tasks tied to a request only move through the vehicle route.

**Manager plan** `requested` → `draft` → `submitted`. Reassign creates a new request
(`assignment_seq` + 1). Submitting with a clearance type unlocks the hire's clearance form; PSPC & RCMP
with a project region opens a PM request.

**PM request** `open` → `claimed` (one member) → `done`. `cancelled` when the plan stops needing it;
reopened if it needs it again. HR can release a claim (back to `open`). Moves to another region only
while `open`.

**Clearance form** `pending` → `review` → `approved` / `flagged` (per file: RCMP review, fingerprint
review). **Package stage** (PSPC & RCMP): `null` → `needs_review` (HR sends) → `in_process` (reviewer)
→ `done`; or `needs_review`/`in_process` → `returned` (reviewer, note required) → `needs_review` (HR
resends). Locked for HR while needs_review / in_process / done. RCMP only: "Sent to BGIS" tracking by
recipient (Ontario / Atlantic / HR's choice for Remote).

**Equipment item** unticked → ticked (HR). Ticking creates the stakeholder tasks for that item (once
per item); HR-only items are done when ticked. Company Vehicle starts a vehicle request.

**Vehicle request** `rob` → `heather` → `license` → `marley` → `complete`; `cancelled` if HR unticks
before complete (restartable). `license` waits until the hire's Driver's License is approved.

**Notification (outbox)** `queued` → `sending` → `sent`; on failure `failed` (retry after 1 min, 5 min,
30 min, 2 h) → `dead` after 5 attempts. HR: Retry (failed/dead → queued), Send now, Clear dead
(dead rows deleted). Cleanup deletes sent/dead older than 30 days. The dedupe ledger
(`notification_keys`) is permanent.

**Codes and links**: login code (5 min, single use, locks after wrong tries), reveal code (5 min,
per HR user + hire + group), password link (72 h, single use, newest replaces older), Microsoft start
(10 min, single use).

---

## 2. Happy-path journeys

Each journey is one test (or a few). Steps are numbered with the expected result after each.

### J1. Add hire, welcome email, set password — `A` + `E`, P1, seed + mail
1. HR adds a hire (all fields valid). → 200; profile with role `newhire`; manager plan `requested`;
   audit "created the onboarding account"; `manager_plan_requested` queued once.
2. Welcome email sent to the contact email (or AEM email). → one email, link with `#token=`, no
   password; HR sees "sent to j***@…".
3. Hire opens the link, sets a valid password. → 200; link used; audit "Password set using the
   welcome link"; older sessions ended.
4. Hire signs in on the New hire tab. → lands on /newhire/welcome; no code step.
5. Same link again. → "This link has expired or was already used."

### J2. Hire completes the 5 items — `A` + `E`, P1, seed + files
Order shown: Personal, Banking, SIN, Documents, Policy. After each save the checklist count rises by
one; Documents counts only when all required slots have a file.
1. Personal Information valid → saved, encrypted fields, status review, "1 of 5".
2. Banking → saved encrypted; void cheque optional. 3. SIN → encrypted.
4. Documents: TD1 Federal → stays on page, "Still needed: …", count unchanged. TD1 Provincial →
   unchanged. Driver's License → count 4, page offers "See what happens next".
5. Policy → done screen; `onboarding_complete` queued exactly once **(exists, test-forms)**.
6. Finishing Documents last instead → same single notice **(exists)**.

### J3. HR approves each item — `A`, P1
1. Approve the four forms and each document. → statuses approved; hire status moves to approved on
   the last one; `entered_payroll_queue_at` set once; `hire_approved` (payroll) and `hire_all_set`
   (hire) queued once each.
2. Approving again or re-saving → no second notice.

### J4. Flag, fix, re-review — `A` + `E`, P1, mail
1. HR flags Banking with a comment. → form `flagged`; hire status flagged; `item_flagged` (section
   banking) queued; audit with the escaped comment.
2. Hire sees the banner with the comment and who flagged it; re-saves. → `review`; status
   needs-review.
3. HR approves. → approved. Flagging without a comment → 400 **(exists, test-forms schema)**.

### J5. Documents rules — `U` **(exists)** + `A` + `E`, P1, files
OR rule; company-vehicle rule; optional types never count; reject → hire sees reason → re-upload →
review; approved document cannot be replaced (409) or deleted (409); multi types (trade licence,
safety certification) allow several.

### J6. Payroll — `A` **(test-notifications, testPayroll)** + `E`, P1, seed
1. Approved hire appears in the payroll queue; a not-approved hire is 404 for payroll (page, file, flag).
2. Payroll flags a form → the hire is emailed once (never the note); the hire stays in payroll's queue
   shown as sent back; hire re-saves → HR gets "resubmitted" once; payroll approve → 403; HR approves;
   hire is Ready for payroll again.
3. Payroll flags a payroll document (approve → 403); HR's activity log says "flagged by Payroll". Reveals SIN / banking only
   with the code emailed to their own address: no code, a wrong, used or expired code, or another
   person's code → no value; HR / stakeholder → 403; audited (who and which field, no hire name, code or value).
4. View only: the TD1 and void cheque open as 60-second inline links, audited "Payroll viewed …" with
   no file name; `?download=1` (or any query) → 400 with no link; HR's downloads unchanged.
5. HR approves a hire payroll flagged → one "ready for payroll again" email to payroll (a double click
   or a repeat sends one; the first-time "ready" email is not resent). The payroll daily reminder lists
   only ready hires with no employee ID, counted from the latest time they became ready.
6. Payroll sets the employee ID → `payroll_done` to HR once; invalid ID characters → 400.
7. The page at 375px: one column, no sideways scroll; Reveal shows a lock; no Download or Approve button.

### J7. Stakeholder tasks — `A` + `E`, P1, seed + mail
1. HR ticks equipment items. → tasks created per mapped stakeholder; one `stakeholder_tasks_created`
   per stakeholder (several tasks merge into one email).
2. Stakeholder confirms with a note → confirmed; note encrypted; HR can read it.
3. Another stakeholder's task id → 403; confirmed twice → 409; retired key → 409.

### J8. Manager plan and training schedule — `A` + `E`, P1
1. Manager opens the plan (only their hires); saves draft; submits with training and the five
   schedule boxes. → `manager_plan_submitted` to HR; audit.
2. Clearance type RCMP or PSPC & RCMP → `clearance_unlocked` to the hire.
3. PSPC & RCMP with a project region → PM request opens in that region (J10).
4. HR reassigns → old manager loses access; new manager gets `manager_plan_requested`.
5. Day One (Phase 5) is not on the manager form any more. HR fills it on the Plan & Project tab and
   submits → `day_one_shared` to the manager once (a double click sends one). The manager's Day 1
   box shows it read only and takes notes (500 characters, who and when). HR changes it →
   "Updated" marker and `day_one_updated` once. Other managers and other roles → 404 / 403; no PUT
   for managers. **(test-notifications, testPhase5)**

### J8b. Delete a new hire (Phase 6) — `A` **(test-notifications, testPhase6)** + `E`
1. HR → Overview → Danger zone → Delete new hire. The button stays off until the full name is typed
   exactly; Cancel and Escape close the dialog. → the hire, every row, every file and the login are
   gone (`hire_leftovers()` empty); queued emails never send; ONE audit entry (HR user, hire id,
   counts, no personal data); a second delete → 404. Another person's sent reminder and HR's
   unsent digest that mention the hire keep their recipients and status, lose the hire's id
   (`outbox_payloads_scrubbed`), and the digest still renders with the other hires only.
2. Wrong name → 400; a staff, stakeholder or mixed-role account → 404; non-HR → 403; no session →
   401; a sixth attempt in 15 minutes → 429.

### J9. Reassign manager — covered in J8 step 4. Also: reassign to the same manager → `unchanged`,
no new request and no email; an unknown manager → 400; a retried reassign → no duplicate email.

### J10. Project management by region — `A` **(partly exists, test-notifications)** + `E`, P1
1. Plan with project region New Brunswick → request `open` in NB; `pm_request_created` to NB members only.
2. NB member claims → `claimed` by them; Ontario member gets 404 for it.
3. Member fills project details and marks done → `pm_request_done` to HR.
4. Region changed while open → moves; while claimed → stays and HR is warned; HR releases → moves.

### J11. Security clearance — `A` + `E`, P1, files
1. RCMP path: hire fills legal name, place of birth, uploads RCMP form, submits → `clearance_submitted`.
   HR approves the RCMP file; records "Sent to BGIS" for the right recipient.
2. PSPC & RCMP: HR approves both files; sends the package → stage needs_review;
   `clearance_package_sent` to clearance accounts.
3. Reviewer: start → in process → done → `clearance_package_done` to HR.
4. Reviewer returns with a note → `returned`; `clearance_package_returned`; HR fixes and resends.
5. While locked, HR cannot reject files (refused).

### J12. Company vehicle — `A` + `E`, P1, seed
Rob fills details → Heather checks → waits for the Driver's License → HR approves the licence →
Marley confirms insurance → complete. Each step's email once (`vehicle_*`). Unticking before complete
→ cancelled; re-ticking restarts.

### J13. Automatic completion — `A`, P1 (see J3).

### J14. Reveal gate (HR) — `A` + `E`, P1, mail
1. HR requests a reveal code for SIN → code emailed to HR (only the code, 5 min).
2. Correct code → values returned once; audit "revealed"; nothing cached.
3. Wrong code, expired code, used code, code for another hire or group → refused.

### J15. HR notes — `A`, P1: add note (≤1000), shown with author; audit without the note text.

### J16. Dashboard filters and counts — `A`, P1, seed
Seed one hire per status; check counts for All, Needs attention, Needs review, Flagged, In progress,
Approved; search by name / email; paging (25 default).

### J17. Reminders and pause — `A` **(exists, test-reminders)**, P1, clock
Cadences, holidays, one merged email per person per day, HR digest, pause switch fails closed,
re-run same day queues nothing.

### J18. Outbox — `A` **(exists, test-notifications)** + `E`, P1
Dispatch, retries with backoff, dead after 5, HR Retry, Send now, Clear dead (only dead), cleanup
(30 days, ledger kept, no re-send), cron secret checks.

### J19. Microsoft sign-in logic — `U` **(exists, test-microsoft-login)** + manual, P1
Domain, unknown, inactive, newhire, ambiguous, id binding and mismatch, PM member by region, staff wins.
Full sign-in needs a real Microsoft test account (manual, section 7).

### J20. Password login and emailed code — `A` + `E`, P1, mail
Staff password → code emailed → correct code → portal; wrong code; expired; resend; shared PM account
→ name picker → code to that member.

### J21. STAFF_PASSWORD_LOGIN and break-glass — `A`, P1
On: everyone as today. Off: staff password refused (generic error, audit); break-glass account allowed
(red audit); new hires unaffected **(rule exists in test-microsoft-login; route test to add)**.

### J22. Forgot password / reset link — `A`, P1, mail: same answer for any email; link 72 h; 3 per hour per email.

### J23. Phone, postal, SIN and other formats — `U` **(exists, test-forms)**.

### J24. Welcome page and checklist order — `E`, P2: order Personal, Banking, SIN, Documents, Policy;
"Step N of 5" labels; "next" item is the first not sent.

---

## 3. Failure and abuse cases

### 3.1 Applies to EVERY route (one shared test table) — `A`, P1, seed
For each of the ~95 routes listed in `app/api/**/route.ts`:
- Not signed in → 401 (pages → /login).
- Signed in with the wrong role → 403 (or 404 where the route hides existence).
- Staff without a completed code step (no valid `otp_session`) → 401.
- New-hire session not from a password sign-in → 401 (middleware and `requireRole`).
- Malformed id in the URL → 404, never 500.
- Another hire's id (new hire) / a hire not assigned (manager, PM region, stakeholder, payroll queue)
  → 404, with no hint that it exists.
- Deactivated (banned) or deleted account with an old session → refused (check: banning ends access).
- Unknown extra fields in the body → 400 (strict schemas).
- Body over 16 KB on the form routes / over 64 KB declared on any API → 413.
- Response never contains another person's data, storage paths, tokens or stack traces.

### 3.2 Fields — `U` **(exists)** + `A`, P1
Every field in the limits table (`lib/field-limits.ts`): empty, one over the limit, wrong format,
script text (`<script>`), control and zero-width characters, accents and apostrophes in names, values
never echoed in the error or logs. Stored HTML is shown escaped on HR, payroll and audit screens (`E`).

### 3.3 Sign-in and sessions — `A`, P1, mail + clock
Wrong password (generic error, same for unknown email); 6th attempt per email → 429; login code
wrong 5 times → locked; code replayed → refused; pending-session cookie tampered → 401; `otp_session`
for another user or expired (8 h) → refused; logout clears both cookies; set-password link reused,
expired, tampered, for a staff account → refused; two tabs using one link → only one succeeds.

### 3.4 Microsoft — `U` **(exists)** + `A`, P1
Replayed callback (no start cookie) → refused; extra query params → refused; start cookie older than
10 min → refused; 11th refusal from an address → everything refused; redirect never leaves the site.

### 3.5 Reveal gate and encryption — `A`, P1, mail
Codes per HR user, hire and group; wrong group; 20 verify attempts per 10 min; decrypt failure returns
nothing (not a 500 with details); payroll reveal only for queued hires; every reveal audited; encrypted
columns never readable in plain text in the database (spot check).

### 3.6 Double submit and races — `A`, P1/P2
- Two saves of the last item at once → one `onboarding_complete` (ledger dedupe) **(partly exists)**.
- Two HR people approve / flag the same form at once → last write wins today; both audited (P2: decide
  whether to add a conditional update).
- Two PM members claim at once → one wins **(exists)**.
- Two reviewers move a package at once → database function allows one.
- Two dispatchers at once → each row claimed once **(exists)**.
- Double click on "Add hire" → second refused (AEM email unique).

### 3.7 Rate limits — `A`, P2
Each limited route returns 429 with Retry-After after its limit; limits are per user or per IP as
designed. Note: some mutating routes have no limit (section 8).

### 3.8 Uploads — `A` + `E`, P1, files
- Documents: wrong extension, wrong real type (renamed .exe), over 10 MB, path for another hire's
  folder, path with `..`, path for another document type, file not actually uploaded, 300-character
  file name (shown shortened), approved slot replace → all refused with friendly messages; the refused
  file is removed from storage.
- Void cheque: path must be exactly `{user}/void-cheque.{ext}`; size checked from storage.
- Clearance files: existing checks (`verifyClearanceUpload`).
- Bucket policies (section 0.2): a hire cannot upload into or read another hire's folder directly.

### 3.9 Scheduled jobs — `A` **(exists)**, P1
Cron routes refuse missing / wrong / short secrets and any query or body; rate-limited.

---

## 4. Email matrix

All notices go through the outbox (one row per event, deduplicated), except the five direct emails at
the bottom. **Test mode** (`EMAIL_MODE=test`): every email goes only to `EMAIL_TEST_RECIPIENT`; notices
get "[TEST → roles]" in the subject and a "Would have gone to" line; codes get "[TEST for j***@…]".
**Console mode**: nothing is sent (welcome links are cancelled immediately).

| Template | To | Triggered by | How many times |
|---|---|---|---|
| manager_plan_requested | assigned manager | hire created; manager reassigned | once per assignment |
| manager_plan_submitted | HR | manager submits plan | once per hire |
| clearance_unlocked | hire | plan submitted with a clearance type | once per hire |
| clearance_submitted | HR | hire submits clearance form | once per hire |
| onboarding_complete | HR | the save that sends the 5th item | once per hire |
| pm_request_created | region's active PM members | request opened / reopened / moved | once per change |
| pm_request_done | HR | request marked done | once per hire |
| clearance_package_sent / _returned / _done | clearance reviewers / HR / HR | package stage moves | once per move |
| vehicle_rob_task, vehicle_heather_task, vehicle_license_review, vehicle_insurance_task, vehicle_complete | Rob / Heather / HR / Marley / HR | each vehicle step | once per step |
| item_flagged | hire | a form flagged, a document rejected | once per flag / rejected upload |
| hire_approved | payroll accounts | hire enters payroll queue | once per hire |
| hire_ready_again | payroll accounts | a queued hire is approved again after leaving Ready (flagged, or back with the hire or HR) | once per return |
| hire_all_set | hire | same moment | once per hire |
| payroll_done | HR | employee ID set | once per hire |
| stakeholder_tasks_created | the stakeholder | HR ticks equipment | once per stakeholder per batch |
| clearance_changes_needed | hire | HR rejects a clearance form (form becomes sent back) | once per send-back |
| clearance_rejected | HR | same moment | once per send-back |
| form_resubmitted | HR | hire resubmits a sent-back form, document or clearance form | once per send-back (a double click sends one) |
| equipment_confirmed | HR | a stakeholder or a named HR confirmer confirms an equipment task | once per task |
| hr_equipment_tasks_created | the named HR confirmers (Kavi, Charmaine) | HR saves Phone, Safety Training, Benefits or Timesheet | once per batch of new items |
| day_one_shared | the hire's assigned manager | HR first submits Day One (Plan & Project tab) | once (dedupe: Day One version) |
| day_one_updated | the hire's assigned manager | HR changes Day One after submitting (the same text again sends nothing) | once per change (dedupe: Day One version) |
| daily_reminder | hire / manager / stakeholder / PM / payroll / HR digest | daily cron, cadence rules | at most one per person per day |
| sign-in code (direct) | the account (or the PM member) | password step | per request |
| reveal code (direct) | the HR / clearance user | reveal request | per request |
| welcome (direct) | hire's contact or AEM email | hire created; HR resend | per send |
| password reset (direct) | hire | forgot password; HR reset | per send |
| test email (direct) | test recipient | `scripts/test-email.ts` | manual |

**Must NEVER be in any email**: SIN, banking numbers, passwords, date of birth, addresses, phone
numbers, flag or rejection reasons, document contents or file names, storage paths, other people's
names beyond the hire's first name (except `equipment_confirmed`, which names the person who confirmed the item, as HR asked), tokens (except the one password link in a welcome / reset email)
and codes (except in a code email). Tests: render every template with seeded data containing these
values and assert none appear `U`, P1, mail.

---

## 5. Time-based behaviour — needs `clock`

| What | Rule | Test |
|---|---|---|
| Business days | America/Toronto; holidays list in `lib/business-days.ts` (2026–2027 only) | `U` **(exists)**, P1 |
| Reminder cadences | first / every / max per type (`lib/reminders.ts`); payroll daily after 2 days, ready (HR-approved) hires with no employee ID only, counted from the latest time they became ready | `A` **(exists)**, P1 |
| Reminder send hour | one run per day; same day again queues nothing | `A` **(exists)**, P1 |
| Login code | 5 min | `A`, P1 |
| Staff session | 8 h `otp_session` | `A`, P1 |
| Pending session cookie | 5 min | `A`, P2 |
| Password link | 72 h; newest replaces older | `A`, P1 |
| Reveal code | 5 min | `A`, P1 |
| Microsoft start | 10 min | `U` **(exists)** |
| Outbox retry | 1 min, 5 min, 30 min, 2 h, then dead | `A` **(exists)** |
| Outbox retention | sent / dead older than 30 days deleted daily; ledger kept | `A` **(exists)** |
| Rate-limit windows | fixed windows; old rows purged | `A`, P2 |
| Date of birth | age 14 to 100, as of today | `U` **(exists)** |
| Form deadline | on or before start date (add hire) | `A`, P2 |
| Year end | holidays after 2027 missing (section 8) | `U`, P1 |

Clock control: the reminder code already takes an `asOf` date; other expiries use the database's
`now()`, so tests set the stored timestamps in the past instead of moving the clock.

---

## 6. Summary of types, priorities and needs

| Area | Type | Priority | Needs | Exists? |
|---|---|---|---|---|
| Field rules and formats | U | P1 | — | yes |
| Documents completion, order, completion once | U + A | P1 | seed | yes |
| Status rules (hire, documents item) | U | P1 | — | partly |
| Every-route access matrix (3.1) | A | P1 | seed | no |
| Sign-in, codes, sessions, links | A | P1 | seed, mail, clock | partly |
| Microsoft rules | U | P1 | — | yes |
| Reveal gate | A | P1 | seed, mail | no |
| Uploads and bucket rules | A + E | P1 | seed, files | no |
| Notifications, outbox, cleanup | A | P1 | seed | yes |
| Reminders | A | P1 | seed, clock | yes |
| Email contents (nothing sensitive) | U | P1 | mail | no |
| Journeys J1–J12 in a browser | E | P1 for J1, J2, J4, J14; P2 others | seed, mail, files | no |
| Races (3.6) | A | P2 | seed | partly |
| Rate limits | A | P2 | seed | no |
| Dashboard counts | A | P1 | seed | no |

---

## 7. Test infrastructure proposal

**A separate Supabase test project.** Never the real one.
- A hard guard at the top of every test script and the browser test setup: refuse to start unless
  `AEM_TEST_ENV=1` is set AND the project ref inside `NEXT_PUBLIC_SUPABASE_URL` equals
  `TEST_SUPABASE_PROJECT_REF` AND it is not equal to `PROD_SUPABASE_PROJECT_REF`. Any mismatch prints
  "refusing to run: not the test project" and exits before creating a client.
- Its own `.env.test` (you create it; I never read env files). `EMAIL_MODE` must be `capture` (below)
  or `console`.
- Schema: run every migration in `supabase/migrations` in order on the test project (same as prod),
  plus the bucket setup. I can produce one combined script for that.

**Seed and reset.**
- `scripts/test-seed.ts`: creates one account per role (HR, payroll, stakeholder ×3 for the vehicle
  steps, manager, clearance, the three PM shared accounts and team rows, a break-glass HR) and a set of
  hires in each status, all with emails on a reserved test domain. Idempotent; prints counts only.
- `scripts/test-reset.ts`: deletes everything created by the seed (auth users cascade to profiles,
  forms, notices, ledger keys) and empties `rate_limits`. Refuses to run outside the test project.

**Capturing emails safely.** Add an `EMAIL_MODE=capture` that only works when `AEM_TEST_ENV=1`: instead
of sending, it stores the rendered subject and body in a `test_mailbox` table that exists only in the
test project. Tests read from it (to find codes and links) and check what must never appear. This is
a small code change; I'd do it in Phase 1 with your OK.

**Controlling the clock.** Reminders already accept `asOf`. For expiries, tests write past timestamps
directly (for example set a code's `expires_at` to a minute ago). No global clock library needed.

**Browser tests.** Playwright is the standard choice and Chromium is already on this machine, but the
`@playwright/test` package is not in the project. **I'd like your OK before adding it** (dev only).
Without it, the browser journeys stay manual, or use the small DevTools-protocol scripts I used for
the login page.

**Microsoft.** The real flow needs a test Entra user in a test app registration; keep it manual
(checklist) and keep the decision logic covered by unit tests.

**Run time (estimate).** Unit: under 30 s. Server/API against the test project: 3–6 min (network bound).
Browser journeys: 10–15 min. Full run: about 20 min; the unit and API layers can run on every change.

---

## 8. Gaps, bugs and risky areas

1. **Database policies allow direct writes** (`supabase/schema.sql`, no later DROP): self role change
   via `profiles` (possible privilege escalation) and direct writes to form tables bypassing validation
   and encryption. Also "HR can update all profiles" lets an HR browser session change any profile
   without the server's audit. Verify with the query in section 0 and drop if live. **Critical.**
2. **Bucket policies for `newhire-documents` and `void-cheques` are not in the repo.** Who can
   upload / read / overwrite which folder is unknown from code. **High.**
3. **Mutating routes with no rate limit**: `app/api/forms/banking`, `forms/sin`, `forms/policy`,
   `forms/documents/[documentId]` (DELETE), `hr/hires/[id]/notes`, `hr/hires/[id]/status`,
   `hr/hires/[id]/documents` (PATCH), `payroll/hires/[id]/status`, `payroll/hires/[id]/documents`,
   `payroll/hires/[id]/employee-id`, `stakeholder/tasks/[taskId]`, `stakeholder/tasks/archive`,
   `hr/hires/[id]/equipment/notify`. **Medium.**
4. **Browser reads a table directly**: `app/newhire/forms/documents/page.tsx` reads `profiles` with the
   browser client (breaks the "no browser table queries" rule). **Low**, but relies on policy 1.
5. **Payroll reveal has no code step** (`app/api/payroll/hires/[id]/reveal/route.ts`, by design per its
   comment). Confirm this is wanted. **Decision.**
6. **Last write wins on reviews**: `lib/form-status.ts` and the document review routes update without a
   condition; two reviewers acting at once can overwrite each other (both audited). **Low/Medium.**
7. **Holidays end in 2027** (`lib/business-days.ts`). Reminders will count holidays as business days
   from 2028. **Medium** (date-bound).
8. **Flag sources read audit text** (`app/api/newhire/flag-sources/route.ts` matches message wording
   like "personal form as"). Changing audit wording breaks "flagged by HR / Payroll". **Low, fragile.**
9. **Abandoned uploads**: files go to storage before the database row; a failed or abandoned save
   leaves orphan files (no sweeper). **Low.**
10. **Microsoft member sign-ins need sign-ups on**; an abandoned sign-in can leave a profile-less auth
    user (`lib/microsoft-server.ts`). Harmless but untidy; no sweeper. **Low.**
11. **Rate limits fail closed** (`lib/rate-limit.ts`): if the `rate_limits` table or function errors,
    every limited action is refused (a database hiccup locks people out). By design; note for
    monitoring. **Note.**
12. **Login lockout by email** (5 per 15 min per email): anyone who knows a staff email can lock that
    person out for 15 minutes. **Low.**
13. **Hard-coded people**: PSPC / RCMP recipients in `lib/clearance.ts`, stakeholder and vehicle
    accounts in `lib/stakeholder-mapping.ts`. Changes need a code release; tests must not email them
    (capture mode). **Note.**
14. **Crons**: the schedules are not in the repo's `vercel.json` (kept out on purpose). Go-live
    checklist item; a test can only check the routes, not that the schedules exist. **Note.**
15. **Multi-file document types** (trade licence, safety certification) have no per-hire cap beyond the
    upload rate limit. **Low.**
16. **The existing test scripts touch the real project** (temporary accounts, outbox rows). Move them to
    the test project in Phase 1. **Medium.**
17. **HR vs hire view of Documents**: HR sees "needs review" while a required document is still
    missing; the hire sees "still to do". Intended (both are true), but worth a line in HR training. **Note.**
