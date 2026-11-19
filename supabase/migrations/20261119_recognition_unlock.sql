-- ══════════════════════════════════════════════════════════════════════════════
-- RECOGNITION "NEW HIRES" TAB: let the existing reveal-code system issue a 'recognition' code
--
-- Run ONE statement at a time in the Supabase SQL editor, in order. Safe to re-run.
-- Needs 20261029_personal_phone_setup.sql (the last change to these two objects).
--
-- No new table. The recognition role's unlock code uses public.reveal_codes and the existing
-- issue_reveal_code / verify_reveal_code functions (hashed, 5 minutes, single use, 5 attempts).
-- The code is bound to the recognition user's own id (hr_user_id = hire_id = her id), because one
-- code unlocks every visible hire. verify_reveal_code has no group list, so it is unchanged.
-- Nothing here touches audit_log.
-- ══════════════════════════════════════════════════════════════════════════════

-- 1.
ALTER TABLE public.reveal_codes DROP CONSTRAINT IF EXISTS reveal_codes_grp_check;

-- 2.
ALTER TABLE public.reveal_codes ADD CONSTRAINT reveal_codes_grp_check
  CHECK (grp IN ('banking','sin','clearance','personal','recognition'));

-- 3. Same body as 20261029 statement 4, with 'recognition' allowed
CREATE OR REPLACE FUNCTION public.issue_reveal_code(
  p_hr_user_id uuid, p_hire_id uuid, p_group text, p_code_hash text, p_ttl_seconds integer
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_group NOT IN ('banking', 'sin', 'clearance', 'personal', 'recognition') OR p_ttl_seconds < 60 OR p_ttl_seconds > 900 THEN
    RETURN false;
  END IF;
  DELETE FROM public.reveal_codes
    WHERE hr_user_id = p_hr_user_id AND (used OR expires_at < now());
  UPDATE public.reveal_codes SET used = true
    WHERE hr_user_id = p_hr_user_id AND hire_id = p_hire_id AND grp = p_group AND NOT used;
  INSERT INTO public.reveal_codes (hr_user_id, hire_id, grp, purpose, code_hash, expires_at)
    VALUES (p_hr_user_id, p_hire_id, p_group, 'reveal', p_code_hash, now() + make_interval(secs => p_ttl_seconds));
  RETURN true;
END; $$;

-- 4.
REVOKE EXECUTE ON FUNCTION public.issue_reveal_code(uuid, uuid, text, text, integer) FROM PUBLIC, anon, authenticated;

-- 5.
GRANT EXECUTE ON FUNCTION public.issue_reveal_code(uuid, uuid, text, text, integer) TO service_role;

-- 6.
NOTIFY pgrst, 'reload schema';


-- ── VERIFY (read-only; run each on its own) ───────────────────────────────────

-- V1. Expected: the definition lists 'recognition'
-- SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'reveal_codes_grp_check';

-- V2. Expected: true (the function body allows 'recognition')
-- SELECT prosrc LIKE '%''recognition''%' FROM pg_proc WHERE proname = 'issue_reveal_code';

-- V3. Expected: anon_exec = false, auth_exec = false
-- SELECT has_function_privilege('anon', 'public.issue_reveal_code(uuid, uuid, text, text, integer)', 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', 'public.issue_reveal_code(uuid, uuid, text, text, integer)', 'EXECUTE') AS auth_exec;


-- ── ROLLBACK (only if needed) ─────────────────────────────────────────────────
-- R1. DELETE FROM public.reveal_codes WHERE grp = 'recognition';
-- R2. Re-run 20261029_personal_phone_setup.sql steps 3, 4, 5 and 6.
