-- Rollback of 20261021000072_dw2_backup_run_record.sql (DW-2 security round). Runs in its own transaction.
-- Dry run first (everything is undone at the end):  psql -v ON_ERROR_STOP=1 -v drishti_dry_run=1 -f <this file>
-- For real:                                         psql -v ON_ERROR_STOP=1 -f <this file>
-- Drops public.backup_run_record. What is lost: nothing stored (the housekeeping_runs rows and the backup_recorded audit rows stay).
-- Roll the code back with it: backup.ps1 of this release calls the function after each good dump and only warns when it is missing,
-- so the Health page's "Last backup" stops moving until the function is back.

BEGIN;

DROP FUNCTION IF EXISTS public.backup_run_record(boolean, text, text, bigint, text);

NOTIFY pgrst, 'reload schema';

\if :{?drishti_dry_run}
ROLLBACK;
\else
COMMIT;
\endif
