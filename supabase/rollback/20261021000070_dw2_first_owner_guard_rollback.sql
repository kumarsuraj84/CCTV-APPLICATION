-- Rollback of 20261021000070_dw2_first_owner_guard.sql (DW-2 fix round 1). Runs in its own transaction.
-- Dry run first (everything is undone at the end):  psql -v ON_ERROR_STOP=1 -v drishti_dry_run=1 -f <this file>
-- For real:                                         psql -v ON_ERROR_STOP=1 -f <this file>
-- Drops public.first_owner_claim and public.install_first_owner. What is lost: the record of which address was claimed as the first
-- super administrator (the profiles keep the owner). Roll the code back with it: scripts/create-first-admin.mjs of the release before
-- this migration checks the profiles instead (and refuses a re-run once a super administrator exists).

BEGIN;

DROP FUNCTION IF EXISTS public.first_owner_claim(text);
DROP TABLE IF EXISTS public.install_first_owner;

NOTIFY pgrst, 'reload schema';

\if :{?drishti_dry_run}
ROLLBACK;
\else
COMMIT;
\endif
