# Jonas inactive explicit branch grant: isolated candidate

## Scope

Current production definition of `public.user_may_access_branch(uuid)` tests active status for the direct primary branch and super-admin path, but not for the explicit-grant path. A retained grant can let a stale authenticated subject pass branch-bound RLS, e.g. `auth_select_branch_settings` and `auth_insert_audit_log`. Read-only aggregate inspection confirmed retained grants on inactive accounts. This is a guard defect, not evidence of actual malicious access.

The candidate adds the missing active-user join only. It does not alter any user, role, membership, grant row, or accounting transaction. Active employees' primary and explicitly granted branches continue to work, unrelated branches remain denied, and active super-admin access is unchanged. No changes to organization policy or permissions.

## Verification and release gates

- Native PostgreSQL tests require loopback and the CI-only auth stub before any fixture or function replacement. They reproduce the old RLS behavior, install only this candidate within a rollback transaction, and prove inactive JWT denial for direct/explicit branch read and synthetic audit write. Tests retain existing grant rows, re-enable a synthetic user and verify both active scopes resume, unrelated branches remain denied, and function ACL and owner are unchanged.
- This file is outside `supabase/migrations`. **Do not apply to production, enable deployment, or merge merely because the candidate tests pass.**
- For a separately approved migration, compare the deployed function signature/body, ACL and owner with the inspected source before change; inspect required policy regressions; take a verified backup as appropriate; apply only to the Jonas database; independently verify helper, disabled-user denial, actual active scope, stable grant counts and existing authorization regressions. No production fixture users, payments, or expensive tests.
- If the deployed helper has changed in the meantime, re-review rather than blindly replace it.
