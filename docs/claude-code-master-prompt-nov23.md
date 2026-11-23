# Master prompt for Claude Code: demo feedback fixes (Nov 23, 2026)

FILL IN BEFORE SENDING: Charmaine's email is [CHARMAINE'S EMAIL] (used in Phase 4).
Put docs/demo-feedback-nov23.md in the repo first (the feedback list this prompt is based on).

## How to work
Read docs/demo-feedback-nov23.md first. Work in 6 PHASES, in order. After EACH phase: run `npx tsc --noEmit` and every test script, then STOP and give me a report (what was wrong, every file changed, the numbered SQL, a short hand click-through) and wait for me to say "continue". Never start the next phase on your own.

Rules for all phases:
- Do NOT commit. Do NOT run SQL yourself. Give me numbered SQL, one statement at a time, for the Supabase editor, with verify queries. Any data-fix script defaults to a dry run.
- Security first, same as the whole app: server routes use createServiceClient(); no browser database or storage access; zod validation (strict, unknown keys refused); rate limits like the other routes; audit entries carry codes and ids only, never names, emails, notes or personal data; no sensitive content in emails or logs; roles come from app_metadata only. Update docs/database-access-rules.md whenever access rules change, and scripts/test-lockdown.ts for any new table.
- Match the existing look: reuse existing components, CSS tokens, modals and patterns. Everything works at 375px.
- Emails use the existing outbox, dedupe keys, templates and test mode (EMAIL_MODE=test goes only to EMAIL_TEST_RECIPIENT). No addresses stored in outbox rows.
- Extend the existing test scripts; all existing suites must keep passing.

## PHASE 1: start date and probation date bugs
Symptom: a hire with start date December 4 shows December 3 on payroll, manager, project management and clearance (Michelle) pages. The HR overview probation shows start December 4 and "6 months ends 2027-06-01", which is wrong; it should be 2027-06-04.
Likely causes (confirm each): a date-only value (YYYY-MM-DD) parsed as midnight UTC and shown in Toronto time (moves it back a day); probation end calculated as N x 30 days instead of calendar months.
Fix:
- Treat start dates as plain calendar dates everywhere: store, pass and show them as YYYY-MM-DD with no timezone conversion. "Today" is always the Toronto date (reuse torontoDate in lib/business-days.ts).
- Probation end = same day of the month N months later (3 or 6), clamped to the last day of a shorter month. One shared function used everywhere.
- Search the whole codebase for every place a start date or probation end is shown, calculated or sent: HR overview and dashboard (Starting soon), payroll, manager, project management, clearance, stakeholders, emails and templates, reminders, PDFs, the Recognition portal. Make them all use the shared helpers.
- Check existing stored dates for already-shifted values and give me a dry-run script listing hires whose stored start date or probation end looks wrong, before anything is changed.
Tests: Dec 4 shows Dec 4 on every page and in every email, with TZ set to UTC, America/Toronto and Pacific/Auckland; 6 months from Dec 4 is 2027-06-04; 3 months from Nov 30 clamps to Feb 28/29; leap year; DST change days; Starting soon and reminder timing still correct.

## PHASE 2: missing emails, then an audit of all emails
1. Project management: the regional PM team got no email after a manager selected the security clearance and submitted the plan. Find out why and fix it.
2. Security clearance rejected: nobody was emailed. Send the hire a short "your security clearance form needs changes" email and notify HR. No sensitive details or reviewer notes in either.
3. Resubmitted forms: the hire gets an email when HR flags a form (works). Add an email to HR when the hire resubmits a flagged form: "[Hire name] resubmitted [form name]", with a link to the hire's HR page, no form content. One email per resubmission (a double click must not send two). Flagged-form reminders must stop once it is resubmitted.
4. Equipment: send HR one email per equipment item confirmed: "[Hire name]: [item] confirmed by [person] on [date]". Applies to every confirmer (stakeholders now, HR people after Phase 4).
For each: (a) find the code path and tell me whether the email is queued at all; (b) if queued, why it was not sent (dispatcher, status, error code, recipient rules, dedupe key); (c) give me a read-only SQL query showing the recent outbox rows for that event. Also check whether, in development, anything triggers the dispatcher after a message is queued or whether it only sends on the cron or "Send now".
COVERAGE AUDIT: list every state change someone should be told about (hire created, form submitted, flagged, resubmitted, approved, clearance stages, manager plan, PM request created and claimed, equipment, documents, payroll, Day One once it exists) and whether it queues an email today, and to whom. Give it as a table. Do not add emails beyond items 1 to 4 without telling me.
Tests: each event queues exactly once, to the right people, with no sensitive content.

## PHASE 3: documents (driver's licence front and back, work permit)
A. Driver's licence: two upload boxes, clearly labelled "Driver's License: front" and "Driver's License: back". Both are required for the Driver's License option to count (the Alternative ID stays a single upload). A company vehicle still requires the Driver's License (both sides). Keep all rules in lib/required-documents.ts. Check and update: Marley's insurance-step access (she may view the licence for her hire only, both sides, same rules, signed 60-second links, audited), HR's and payroll's document views (labelled front and back), clearance packages if they use the licence, completeness and status recompute, the hire's "next step" text. Existing single-file licences: treat the old file as "front" and ask for the back; tell me how many existing test hires this affects.
B. Work permit for SIN starting with 9: SINs starting with 9 mean a temporary resident, so a work permit is required.
- When the SIN is saved, the server computes a flag from the first digit and stores only that flag (needs_work_permit). Never decrypt the SIN later for this, and never log or return SIN digits. If the SIN is edited, update the flag; the requirement appears or disappears and the hire's status recomputes.
- The SIN form shows a clear notice ("Your SIN starts with 9, so we also need a copy of your work permit") and an upload box marked required, using the same signed-upload flow, same file rules (PDF, JPG, PNG, 10 MB). The same slot also appears on the Documents page.
- Work permit is a conditional required slot in Documents: Documents is not complete without it when the flag is set. Optional expiry date field on it (not enforced yet).
- HR and payroll see it in the documents list. Add a clear message to the hire's checklist and next-step text.
Tests: both licence sides required; one side alone is not complete; flag set for SIN starting with 9 and cleared when edited; Documents completeness with and without the permit; Alternative ID rules unchanged; uploads follow all existing refusal rules; no SIN digits in any log, audit entry or response other than where they are shown today.

## PHASE 4: HR equipment confirmation, and named HR accounts for Kavi and Charmaine
Accounts: both are HR people and are treated exactly like the shared hr@aemltd.com HR account, but as named people. Kavi: kjegatheesan@aemltd.com. Charmaine: [CHARMAINE'S EMAIL]. Check whether either already has a profile (Kavi may have a stakeholder account). If so, ADD the hr role to the existing account (multi-role accounts are supported); do not create a duplicate. If not, give me the same steps as the temporary HR account and Elan's account (dashboard Add user, then set the profile role to hr, with verify queries and a check that Microsoft sign-in by email matches). No passwords in chat, code or files.
Which items: find which equipment items are assigned to Kavi and Charmaine today (phone, safety, benefits, timesheet and others) and list them for me. Derive them from the existing stakeholder assignment; do not guess.
Behaviour:
- On a hire's HR Equipment page, when one of those items is selected, show a confirmation box above the stakeholder confirmation area, styled like the stakeholder confirmation, with the same modal, rules and flow, so they confirm right there without logging out or switching portals.
- Either Kavi or Charmaine can confirm any of those items. Once one confirms it is done for both (no duplicate pending task in the stakeholder portal).
- Only these two named accounts can confirm from the HR page. The shared hr@ account and other HR users cannot confirm on their behalf (the audit must name a real person).
- Use the SAME confirmation function as the stakeholder portal so completion, notifications, next steps and status behave identically. The confirmations/activity view shows exactly who confirmed, and the day and time.
- Their task notification emails link to the HR hire page, not the stakeholder portal. Do not break the other stakeholders (Marley, Rob, Heather, Guillaume and others).
- Their confirmations also trigger the HR email from Phase 2 item 4 with their name.
Tests: assigned HR person can confirm; another HR user and hr@ are refused; either person can confirm and the other no longer sees it pending; audit shows who and when; the stakeholder portal shows no leftover task; double confirm is safe.

## PHASE 5: Day One moves from the manager to HR
Find the Day One fields on the manager form today and move them, unchanged, to an HR section on the hire's HR page where HR fills them in and submits. When HR submits, the content appears in the manager's Day 1 box as READ-ONLY, with a separate box below where the manager can add their own notes (limit 500 characters, labelled with who and when, appended not overwriting HR's content). HR can edit after submitting; the manager then sees the latest version with an "Updated" marker, and is emailed when HR submits or changes it (one email per submit or change, dedupe key, no content in the email, a link only). Day One is removed from the manager form. Existing hires with Day One already entered by managers: tell me what exists and migrate it safely (dry run first).
Tests: only HR can write Day One; the manager can read it and add notes but cannot change HR's content; other managers and roles are refused; the email queues once; no content in emails or audit entries.

## PHASE 6: delete new hire (complete, permanent)
UI (HR hire page): a clearly separated "Danger zone" with a red "Delete new hire" button. It opens a modal with a strong warning that this permanently deletes the person and everything tied to them and cannot be undone, listing what will be removed. The confirm button stays disabled until I type the hire's full name exactly. Cancel and Escape close it; focus stays inside the modal.
What gets deleted: the login account and profile, personal info, banking, SIN, policy, documents and every storage file in newhire-documents, void-cheques and clearance-files, clearance records, the Getting to know you questionnaire, work permit and licence files, equipment and stakeholder tasks, manager plan and Day One data, project management requests, reveal and one-time codes, password-setup tokens, queued and pending notifications for that hire (cancel them so nothing is sent), reminder records, and anything else tied to the hire. Search the schema and code to find every table and storage folder that references the hire (do not trust a list) and tell me the full list. Delete storage files explicitly and verify none remain.
Safety:
- Only the HR role can do it. The server route requires a session, a zod-validated id and confirmation text, a strict rate limit (for example 5 per 15 minutes), and the server re-checks the typed name itself.
- It can ONLY delete a profile whose role is exactly new hire. It must refuse staff, HR, stakeholder, payroll, manager, clearance, recognition and project management accounts and any account with more than the new-hire role.
- Delete in a safe order (one database transaction for rows, then storage), report any storage failure clearly instead of hiding it, safe to retry, a second call returns 404.
- Audit: ONE entry saying who deleted a hire and when, with the hire id and counts of what was removed. No name, email or other personal data. audit_log stays append-only (the existing deletion cascade is allowed). Tell me exactly what happens to existing audit entries that mention this hire (kept or removed), what you recommend, and anything that blocks the delete (foreign keys pointing at the hire from "who did it" columns).
- End the hire's open sessions. Elan's list, payroll, manager, clearance and PM pages must stop showing them straight away.
- TODO for later: when the SharePoint mirror is built, deleting a hire must delete the mirrored row too. Add a TODO comment and mention it in the report.
Tests: HR deletes a temporary hire and nothing remains in any table or storage folder; wrong typed name refused; non-HR refused; trying to delete a staff account refused; the deleted hire's pending emails never send; double delete is safe; the audit entry holds no personal data.

## At the very end (after Phase 6)
Give me one combined summary: all SQL in the order to run, everything I must click through by hand, and anything left over. Still do not commit.
