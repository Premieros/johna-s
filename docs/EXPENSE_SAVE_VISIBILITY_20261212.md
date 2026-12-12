# Expense registration visibility — 2026-12-12

Candidate: fix/expense-save-visibility-20261212. Canonical production project azzdesuowpdcoflmyezn. Owner requested repair of cashier expense registration. Read-only production diagnosis confirmed four posted records created Dec 12 under the user's accessible branch with expense_date Dec 8. User-scoped SELECT confirmed all four were visible; existing list ordering by expense_date and local search could obscure them. Actual UI session was not reproduced, so display cause is probable, not proven.

Changes: order the expense list by created_at (stable cursor); display creation time; default new form to existing branch business-day RPC; warn/confirm date mismatch; synchronous in-flight lock; reuse key for identical retry in the open form; clear search and refresh on confirmed posting; read back returned expense ID under existing RLS; warn rather than invite re-post when read-back fails. Tests cover date/order, concurrent submission and failed read-back. No change to accounting writers, permissions, historical dates, balances, or production rows. Potential historical duplicates require separate confirmation and audited reversal.

Release gate: exact-head Full Verify must pass before merge and existing production publication checks. No production test writes. No other active work branches changed.

First exact-head Verify main run 49014839462: lint, typecheck, DB/RLS, browser shards and Pages continuity passed; unit tests 2167 passed / 3 failed (architecture boundary and two ambiguous test selectors). Read-back moved into expenseOptions service; selectors scoped to dialog and service mock updated. All gates retained; new exact-head verification required before merge.
