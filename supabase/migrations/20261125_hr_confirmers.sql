-- Phase 4 (Nov 23 demo feedback): HR equipment confirmation and the named HR accounts for Kavi and
-- Charmaine. Run the numbered statements one at a time in the Supabase SQL editor, in order. No
-- password is ever written here, in chat or in code.
--
-- What changes:
--   * stakeholder_tasks.confirmed_by: who confirmed a task (a stakeholder, or the named HR person for
--     Phone, Safety Training, Benefits and Timesheet). Indexed. Set by lib/stakeholder-confirm.ts.
--   * Charmaine (ccamannong@aemltd.com) already has an account with the manager role: the hr role is
--     ADDED to it. No duplicate account.
--   * Kavi (kjegatheesan@aemltd.com) has no account yet: create it in the dashboard first (see the
--     steps before statement 5), then statement 5 makes it an HR account.

-- 1. Who confirmed a task
ALTER TABLE public.stakeholder_tasks ADD COLUMN IF NOT EXISTS confirmed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL;

-- 2. Index on the new foreign key
CREATE INDEX IF NOT EXISTS idx_stakeholder_tasks_confirmed_by ON public.stakeholder_tasks(confirmed_by);

-- 3. (Optional, recommended) Tasks confirmed before this change were confirmed by their assignee
--    (only stakeholders could confirm): record that. Safe to re-run.
UPDATE public.stakeholder_tasks SET confirmed_by = assigned_to
  WHERE status = 'confirmed' AND confirmed_by IS NULL;

-- 4. Charmaine: ADD the hr role to her existing account (she keeps manager). Her landing portal stays
--    Manager; the portal switcher takes her to HR. The roles trigger copies this to her sign-in.
UPDATE public.profiles SET roles = array_append(roles, 'hr')
  WHERE lower(aem_email) = 'ccamannong@aemltd.com' AND NOT ('hr' = ANY(roles));

-- 4b. (Optional) If she should land in HR instead of Manager when she signs in:
--   UPDATE public.profiles SET role = 'hr' WHERE lower(aem_email) = 'ccamannong@aemltd.com' AND 'hr' = ANY(roles);

-- Kavi: create the account in the dashboard (Authentication → Users → Add user → Create new user):
--   Email: kjegatheesan@aemltd.com · tick "Auto Confirm User" · password: generate a long random one
--   and do not keep it anywhere (Kavi signs in with Microsoft, or uses "Forgot password" to choose
--   her own). The sign-up trigger creates her profile as a new hire; statement 5 turns it into HR
--   straight away. Run statement 5 immediately after creating the user.

-- 5. Kavi: the hr role (and her name, for the audit and the emails). Only touches the account while it
--    is still the default new-hire profile, so re-running it does nothing.
UPDATE public.profiles SET role = 'hr', roles = ARRAY['hr'], full_name = 'Kavi Jegatheesan'
  WHERE lower(aem_email) = 'kjegatheesan@aemltd.com' AND roles = ARRAY['newhire'];

-- 6.
NOTIFY pgrst, 'reload schema';

-- ── Verify (read only) ──
-- V1. The column and its index exist:
--   SELECT column_name, data_type FROM information_schema.columns
--     WHERE table_schema = 'public' AND table_name = 'stakeholder_tasks' AND column_name = 'confirmed_by';   -- uuid
--   SELECT indexname FROM pg_indexes WHERE tablename = 'stakeholder_tasks' AND indexname = 'idx_stakeholder_tasks_confirmed_by';   -- 1 row
-- V2. Exactly one account each (no duplicate), with the hr role:
--   SELECT lower(aem_email) AS email, count(*) AS accounts, bool_and('hr' = ANY(roles)) AS has_hr, max(role) AS landing, max(array_to_string(roles, ',')) AS roles
--     FROM public.profiles WHERE lower(aem_email) IN ('kjegatheesan@aemltd.com', 'ccamannong@aemltd.com') GROUP BY 1;
--   -- expected: kjegatheesan 1 true hr hr · ccamannong 1 true manager manager,hr
-- V3. The roles reached sign-in (app_metadata):
--   SELECT lower(email) AS email, raw_app_meta_data -> 'roles' AS roles FROM auth.users
--     WHERE lower(email) IN ('kjegatheesan@aemltd.com', 'ccamannong@aemltd.com');   -- both include "hr"
-- V4. Microsoft sign-in by email finds exactly one active account each:
--   SELECT count(*) AS kavi_matches FROM public.microsoft_sign_in_candidates('kjegatheesan@aemltd.com') WHERE active;        -- 1
--   SELECT count(*) AS charmaine_matches FROM public.microsoft_sign_in_candidates('ccamannong@aemltd.com') WHERE active;    -- 1
-- V5. Kavi's profile is not left as a new hire (nothing should show her in the new hires lists):
--   SELECT count(*) FROM public.profiles WHERE lower(aem_email) = 'kjegatheesan@aemltd.com' AND 'newhire' = ANY(roles);   -- 0
