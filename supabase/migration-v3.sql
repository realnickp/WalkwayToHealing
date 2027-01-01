-- Walkway to Healing — Security Migration v3
-- Applied to the live database on 2027-01-01. Safe to run more than once.
--
-- What it does:
--   1. Creates lead_deletion_log, the lasting record of who deleted which lead.
--   2. Locks down the two helper functions the security advisor flags.
--   3. Stops a signed-in non-staff account from inserting intake forms.

-- ============================================================
-- 1. LEAD DELETION LOG
-- ============================================================
-- No foreign key to leads on purpose: the row must outlive the lead.
-- Holds ids and the staff member's name only, never patient details.
CREATE TABLE IF NOT EXISTS lead_deletion_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lead_id UUID NOT NULL,
  staff_id UUID,
  staff_name TEXT,
  action TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_lead_deletion_log_created ON lead_deletion_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lead_deletion_log_lead ON lead_deletion_log(lead_id);

-- Row level security on with no policies: only the server (service role) can
-- read or write. Nobody can edit or remove entries through the public API.
ALTER TABLE lead_deletion_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON lead_deletion_log FROM anon, authenticated;

-- ============================================================
-- 2. HELPER FUNCTIONS
-- ============================================================
ALTER FUNCTION public.is_active_staff() SET search_path = public, pg_temp;
ALTER FUNCTION public.is_admin() SET search_path = public, pg_temp;
ALTER FUNCTION public.update_updated_at_column() SET search_path = public, pg_temp;

-- Signed-in staff still need these for the row level security policies;
-- anonymous visitors do not.
REVOKE EXECUTE ON FUNCTION public.is_active_staff() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_staff() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

-- ============================================================
-- 3. INTAKE FORMS INSERT POLICY
-- ============================================================
-- The website saves intake forms with the service role, which bypasses
-- policies, so this only closes the door on other signed-in accounts.
DROP POLICY IF EXISTS "System can insert intake forms" ON intake_forms;
DROP POLICY IF EXISTS "Staff can insert intake forms" ON intake_forms;
CREATE POLICY "Staff can insert intake forms"
  ON intake_forms FOR INSERT TO authenticated
  WITH CHECK (is_active_staff());
