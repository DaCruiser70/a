# Database access rules

Short and strict. These hold for every table, function and bucket.

1. **The browser never touches tables or database functions.** Browser code uses Supabase only for
   sign-in (`auth.*`). Every read and write goes through a server route.
2. **Every table in `public` is service-role only.** Row level security is ON with no policies for
   `anon`, `authenticated` or `public`, and those roles have no grants (no SELECT, INSERT, UPDATE,
   DELETE, REFERENCES or TRIGGER). The server uses `createServiceClient()` (service role, bypasses RLS).
   `createClient()` (the signed-in user's client) is used only for `auth.getUser()`, `getClaims()` and
   session cookies.
3. **Functions** are callable only by the service role: `REVOKE ALL ... FROM PUBLIC, anon,
   authenticated` and `GRANT EXECUTE ... TO service_role`. Trigger functions are not called directly.
4. **Storage buckets are private.** No browser policies on `storage.objects`. Files are read through
   short-lived signed URLs made by the server, and uploaded through server-issued signed upload URLs
   for one exact path.
5. **`audit_log` is append-only.** No UPDATE, DELETE or TRUNCATE; the only rows that ever go are the
   ones cascaded when a whole person's account is deleted.
6. **Every new table** gets, in its migration: `ENABLE ROW LEVEL SECURITY`, `REVOKE ALL ... FROM anon,
   authenticated`, `GRANT ALL ... TO service_role`, an index on every foreign key and filtered column,
   and no policies. New functions: `SET search_path`, `REVOKE ALL ... FROM PUBLIC, anon,
   authenticated`, `GRANT EXECUTE ... TO service_role`.
7. **Sensitive answers stay with their audience.** The optional "Getting to know you" questionnaire
   (`getting_to_know_you`, 20261118) is read only by `/api/recognition/hires*` (role `recognition`) and,
   while it is still a draft, by the hire who owns it. HR and every other role get its status only.
   Question 3 is stored only as AES-256-GCM ciphertext. A sent row is locked by a trigger, and the
   row is removed with the hire's profile (ON DELETE CASCADE).
8. **Welcome-package details are an allow-list and follow HR approval.** The recognition role's
   new hires routes (`/api/recognition/hires*`, `lib/recognition-hires-server.ts`) read only
   `profiles.id, full_name, start_date, created_at` (new hires only), the sent questionnaire
   (`answers, important_people_enc, submitted_at`), `personal_info.form_status, submitted_at` (the
   approval stage; never `flag_reason`) and `personal_info.street, city, province, postal_code,
   date_of_birth`. Never `select *`, and nothing else from `personal_info` or any other table. Every
   new hire stays listed for as long as their profile exists (no time window). The list's search
   (`?q=`) matches `profiles.full_name` only, with a name-characters-only pattern, and is never
   audited. The address and birthday are returned only when both hold: HR has approved the hire's
   Personal Info form (`personal_info.form_status = 'approved'`, re-checked on every request so a
   later flag hides them at once), and the reader's sign-in session holds the 30-minute unlock from
   the existing emailed reveal code (`reveal_codes`, group `recognition`, bound to the reader's own
   id). The code is not sent while no new hire has approved Personal Info. The birthday leaves the
   server as month and day only, never the year. The questionnaire PDF never contains the address
   or birthday.
9. **Driver's License sides and the work permit flag.** The licence is two documents:
   `drivers_license` (the front; every licence uploaded before the split counts as the front) and
   `drivers_license_back`. Marley's insurance view (`/api/stakeholder/vehicle/[hireId]/license`)
   takes `?side=front|back`, never a document id, and returns a 60-second signed link only for her
   account, at her step, with her open task, and with BOTH sides approved; every view and download
   is audited with the side only. The work permit requirement is `sin_info.needs_work_permit`, set by
   the SIN save route from the digits at that moment (a SIN starting with 9) and stored as a boolean
   only: the SIN is never decrypted again for this, and no digit is logged, audited or returned.
10. **HR-confirmed equipment items.** Mobile Phone, Safety Training, Benefits Setup and Timesheet
   Access (`HR_CONFIRM_ITEMS`) are confirmed only by the named HR confirmers (`HR_CONFIRMER_EMAILS`:
   Kavi, Charmaine) holding the hr role, through `POST /api/hr/hires/[id]/equipment/confirm`. Every
   other HR user, including the shared hr@ account, is refused (403), and the stakeholder portal
   neither lists nor confirms them. One task per hire and item; either confirmer completes it for
   both. The stakeholder portal and the HR page use the same function (`lib/stakeholder-confirm.ts`),
   which only confirms a pending task and records `stakeholder_tasks.confirmed_by`. Their task email
   links to the hire's HR Equipment tab.
   **Documented exception to "audit entries carry codes and ids only":** the audit message for these
   confirmations names the confirming staff member (for example "Kavi Jegatheesan (HR) confirmed
   Mobile Phone"), through `esc()`, so the activity view always names a real person. This covers the
   confirming staff member's name only: never the hire's personal data, and never the note.
11. **Day One belongs to HR.** `day_one_plans` (one row per hire) is written only by HR, through
   `PUT /api/hr/hires/[id]/day-one`, which calls `save_day_one()`: one statement that inserts or
   changes the row and bumps `version` only when the text really changes, so a double click sends one
   email. The manager the hire's plan belongs to (`ownedPlan`) reads it through
   `GET /api/manager/hires/[id]/day-one` and can only append notes (`day_one_notes`, 500 characters,
   `POST` on the same route; there is no route that edits or deletes a note or changes HR's text).
   Every other manager and role gets 404 or 403. The manager's email (`day_one_shared` /
   `day_one_updated`) carries a link only, deduplicated by the Day One version. Audit entries say
   "shared", "updated (version N)" or "added a Day One note", never the text. The old
   `manager_plans.day_one_contact` / `first_day_gear` columns are no longer read or written.
12. **Deleting a new hire is HR only, exactly-new-hire only, and complete.** `POST
   /api/hr/hires/[id]/delete` (HR, 5 per 15 minutes, strict body) calls `delete_new_hire()`, which
   refuses (404) anything whose role and roles are not exactly new hire (also in the sign-in
   metadata) or that is linked to a managers row, and re-checks the typed full name itself. It
   deletes every row of the hire in ONE transaction (each table explicitly, then the login account,
   which ends every session and removes the profile and, by the existing cascade, the hire's own
   audit entries), cancels the hire's queued emails, takes the hire's id out of other people's
   stored emails (`notification_outbox.payload`, any status: the list entry holding it is removed;
   recipients, template, status and dates are untouched; counted as `outbox_payloads_scrubbed`,
   20261128_delete_hire_scrub_outbox.sql), and refuses with nothing deleted if a "who did
   it" foreign key with no ON DELETE rule still points at the hire. Then the server removes the
   listed storage files and `hire_leftovers()` searches every table, the three per-hire buckets and
   the auth tables; anything left is reported, never hidden (`scripts/purge-orphan-hire-files.ts`
   removes orphaned files, dry run by default). ONE audit entry is written, filed under the HR user
   who deleted (the hire's own rows are gone): the hire's id and counts only, no name or personal
   data. `delete_new_hire()`, `hire_leftovers()` and `orphan_hire_files()` are SECURITY DEFINER and
   executable by the service role only.
13. **Payroll views and flags; it never downloads or approves.** The payroll file routes
   (`payroll/hires/[id]/void-cheque` and `payroll/hires/[id]/documents/[documentId]/view`) accept no
   query at all (`lib/payroll-view.ts`): `?download=1` or anything else is refused (400) before any
   lookup, and the only link issued is the 60-second inline kind (never an attachment), audited as
   "Payroll viewed …" with the fixed document name (no file name). The payroll status route accepts
   only `flagged` and the payroll documents route only `reject` (shown as "Flag"); anything else is
   403 with nothing changed (`PAYROLL_FLAG_ONLY`). After a payroll flag the hire fixes the item, it
   returns to HR's review, and only HR approves it. The payroll documents route also checks the
   payroll queue like every other payroll route. The HR, clearance and Marley file routes, and the
   shared link helpers, are unchanged. Payroll reveals the SIN and the banking numbers only with a
   code emailed to its own address (`payroll/hires/[id]/reveal/request` and `/verify`, HR's code system:
   6 digits, 5 minutes, single use, stored as an HMAC bound to the user, hire and field; the email names
   the kind of record only). The audit entry names who and which field, never the hire, a code or a
   value. Every change of a hire's overall status goes through `saveHireStatus()`
   (`lib/hire-status-server.ts`): a hire already in the payroll queue that becomes Approved again sends
   payroll one `hire_ready_again` per return (a conditional update, so a double click sends one).
14. **Checks:** `scripts/test-lockdown.ts` (anon key cannot reach anything) and the verify queries at
   the end of `supabase/migrations/20261112_database_lockdown.sql`.
