# Staff POS orders — 2026-12-08

Active candidate branch: `fix/day-report-error-clarity-20261207`. Consolidated into PR #683 alongside the business-day repair. PR #684 merged into the candidate branch only. No production database writes, role grants, merge, or deployment in this workstream.

## Requested behavior
Add an independent Staff order type, like takeaway, with its own permission. Only users granted `pos.order.staff` see the Staff initiation controls and can create or send staff orders. Existing platform-super-admin authorization remains intact. The permission depends on pos.view and does not grant payment, edit, receipt, discount or any other order type.

## Implementation
- Add persisted `staff` type, no table binding; preserve standard pricing/tax, stock and accounting. No special employee price, discount, free meal, expense, or payroll deduction has been requested.
- POS table landing, start wizard, picker, and unsaved-cart type selector hide Staff when unauthorized. Type-specific active-order filter is also permission-gated. Existing kitchen, settlement and financial report access are unchanged: staff records must still be processed by their existing authorized operational roles.
- Register the capability in the canonical role editor and permission dependency/description registry. No migration grants this permission to existing roles. Platform super-admin retains full existing capabilities.
- Extend orders CHECK and centralized server type gate. Guard direct order creation and type conversion; prevent staff direct sale bypass in the shared settlement core; allow existing authorized payment of a previously created staff order. Preserve linked-order type/branch validation. Extend cloud kitchen print's existing validated-source permission route. No pricing, inventory or ledger writes in migration.
- Add independent UI permission and SQL create/send regressions. Staff must not imply takeaway, payment, or editing. Display staff in receipt/report labels and filters.

## Verification and rollout
Run exact-head Full Verify, including fresh migrations, security and RLS, unit, build and browser smoke. Production migration is unapplied. Before release, confirm UI role grant/revoke, authorized staff creation without a table, rejection with takeaway-only or payment-only privileges, order send, kitchen print, settlement, inventory and financial report classification. Do not infer success before verified deployment. No default staff discount.
