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
11. **Checks:** `scripts/test-lockdown.ts` (anon key cannot reach anything) and the verify queries at
   the end of `supabase/migrations/20261112_database_lockdown.sql`.
