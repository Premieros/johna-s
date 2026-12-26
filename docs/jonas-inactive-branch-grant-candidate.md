# Jonas inactive explicit branch grant: isolated candidate

## Scope

Current production definition of `public.user_may_access_branch(uuid)` tests active status for the direct primary branch and super-admin path, but not for the explicit-grant path. A retained grant can let a stale authenticated subject pass branch-bound RLS, e.g. `auth_select_branch_settings` and `auth_insert_audit_log`. Read-only aggregate inspection confirmed retained grants on inactive accounts. This is a guard defect, not evidence of actual malicious access.

The candidate adds the missing active-user join only. It does not alter any user, role, membership, grant row, or accounting transaction. Active employees' primary and explicitly granted branches continue to work, unrelated branches remain denied, and active super-admin access is unchanged. No changes to organization policy or permissions.

## Verification and release gates

- Native PostgreSQL tests require loopback and the CI-only auth stub before any fixture or function replacement. They reproduce the old RLS behavior, install only this candidate within a rollback transaction, and prove inactive JWT denial for direct/explicit branch read and synthetic audit write. Tests retain existing grant rows, re-enable a synthetic user and verify both active scopes resume, unrelated branches remain denied, and function ACL and owner are unchanged.
- The candidate was tested before separate approval. On 26 Dec 2026 the owner explicitly authorized #692 migration in Jonas only. The exact production function was applied once as migration `20261226195515_jonas_block_inactive_branch_grants` and verified by exact definition readback. The committed migration records that already-applied version; do not reapply it.
- Before and after: signature, owner, ACL and 38 users/34 active, 46 explicit grants (including 6 inactive), and user/role/branch/grant fingerprints were identical. Native isolated tests prove stale inactive access denial while active access remains functional. No real authenticated impersonation or financial write was performed. The previous exact helper differs by only the active-user JOIN; if rollback is intentionally required, review recovery and the security impact first.
- If the deployed helper has changed in the meantime, re-review rather than blindly replace it.
