# Demo feedback list (Nov 23, 2026)

Lucas ran a full demo, creating a hire and acting as every role. Most flows worked as intended. This is the list of bugs, changes and additions that came out of it, with the decisions made.

## Status at this date (context)
- Database lockdown: Part A (SQL 4 to 37, 28 skipped) done and verified (V1 to V8; test-lockdown --after reported Open: 0). Part B (SQL 38 to 41) waits until the server-side uploads, /api/me name read and Policy read are click-tested. Free Supabase plan has no backups: paid plan (Pro) and daily backups are a go-live item.
- "Getting to know you" questionnaire and the Recognition role (Elan, estewart@aemltd.com) are built: optional, not counted in N of 5, 500-character answers, Q3 (important people) encrypted, locked once submitted. Elan has one New hires list (25 per page, name search, no time window) and one page per hire: basics, questionnaire answers and PDF, and mailing address plus birthday (month and day only) that show only after HR approves Personal Info AND she enters an emailed code (30-minute unlock for all hires). Emails to Elan: hire created, questionnaire submitted. Needs commit after click-through and npm run build.

## The list
1. DELETE NEW HIRE: a complete, permanent delete of a new hire and everything tied to them (forms, documents and storage files, questionnaire, tasks, PM requests, notifications, the login account). Warning modal plus typed-name confirmation. HR only. Only ever a profile whose role is exactly new hire. One audit entry with ids and counts only. Later: add a safer Archive / withdrawn option for everyday use.
2. PM (project management) team got no email after the manager selected the security clearance and submitted the plan.
3. DAY ONE: move it from the manager form to HR. HR fills it on the hire page; when submitted it appears in the manager's Day 1 box read-only, with a box below where the manager can add notes. Manager is emailed when HR submits or changes it.
4. SIN starting with 9: a work permit is required. Notice and upload on the SIN form, marked required. A flag is stored when the SIN is saved (the SIN is never decrypted later for this). Work permit is a conditional required slot in Documents.
5. DRIVER'S LICENCE: two upload boxes, front and back, clearly labelled, both required for the Driver's License option.
6. HR EQUIPMENT: items assigned to Kavi and Charmaine (phone, safety, benefits, timesheet and others) can be confirmed by them on the hire's HR Equipment page, in a stakeholder-style box, same flow, without logging out. Either one can confirm any of those items. The confirmation shows exactly who confirmed and when. Both are HR people and get named accounts with the HR role, treated exactly like the shared hr@ account (Kavi: kjegatheesan@aemltd.com, may already have a stakeholder account; add the hr role to it). Only these two named accounts can confirm from the HR page, not the shared hr@ account.
7. No email when the security clearance form is rejected: send the hire and HR a short notice.
8. START DATE WRONG: Dec 4 shows as Dec 3 on payroll, manager, PM and Michelle's pages. Probation overview on HR shows Dec 4 with 6 months ending 2027-06-01. Diagnosis: one-day timezone shift when the date is displayed, plus the end date adds 180 days instead of calendar months. Expected: Dec 4 stays Dec 4 everywhere, and 6 months later is 2027-06-04.
9. HR gets an email when a hire resubmits a flagged form: "[Name] resubmitted [form]".
10. HR gets an email for each equipment item confirmed: "[Hire]: [item] confirmed by [person] on [date]".

## Order
1. Item 8 (dates). 2. Emails (2, 7, 9, 10) and an audit of every notification. 3. Documents (5, then 4). 4. HR equipment confirmation and named HR accounts (6). 5. Day One (3). 6. Delete hire (1).

## Decisions made (Nov 23)
- Probation end = same day-of-month N months later (clamped to month end).
- Rejection email goes to the hire and HR.
- HR gets one email per confirmed equipment item.
- Kavi and Charmaine get named HR accounts; only they can confirm those items from the HR page.
- Delete hire: complete delete for now, warning plus typed-name confirmation. Archive later.
- Still needed: Charmaine's email address.
