# Movement actor visibility — 2026-12-12

Owner requires the actual recorded operator to be visible to **every user authorized to view the movement**, not only managers/owners. Scope: display names and usernames only, no user-management permission grants, no widened transaction visibility or financial-history access.

Candidate: feat/movement-actor-visibility-20261212. Production canonical Supabase azzdesuowpdcoflmyezn. Added bounded row-ID-based label API for 16 transaction sources and integrated 15 screens (sales, expenses, purchases, treasury, customer/supplier payments, transfers, counts, requests, RFQs, receiving, waste, journal, ledger, audit and shifts). Separate creator/requester/approver/reversal roles; do not misrepresent the operator when data is absent. Existing POS order operator display remains in place.

Security: explicit source allowlist, authenticated active user, existing route permission, branch access and canonical SELECT visibility predicates, including restrictive financial history. Only name/username, no private user fields or unrestricted directory. The copied policy predicates require parity review when source policies evolve. Regression tests include cross-organization denial and non-admin lookup without users.view.

Not changed: accounting, inventory, sales writers, historical records, permissions, existing POS attribution. Missing historical actor IDs cannot be reconstructed reliably. This candidate is a first release of movement-list identity coverage; detail dialogs, specialized reports/exports, automatic and offline action attribution, and other operational event screens need separate end-to-end verification before claiming system-wide completion. No migration applied to production. Exact-head Full Verify, schema parity and release approval required.

Custom exports for expenses, purchases and inventory ledger now also resolve the full exported row set in bounded batches. Expense exports preserve the original IDs in separate audit columns. Frontend lookup keys include user, source, record IDs and actor/approval revision fields; no global name cache or per-row request fan-out.

Verification run 49023993617: DB/RLS, browser shards and Pages continuity passed; unit 2170 passed, 2 failed in receiving permission-path fixtures due to missing AuthProvider after introducing the scoped actor hook. Added authenticated test context without removing assertions or weakening production authorization. Exact-head verification required again.
