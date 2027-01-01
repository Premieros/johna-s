# Jonas prospective mixed-purchase route — private draft only

This is the bounded continuation of pure finished-product and pure raw-material purchase stages. It is **not** an enabled period seal or evidence of production balances.

## Supported candidate
- 2–50 distinct exact lines, at least one active ready product and one active raw material, all in the same selected organization, branch, active warehouse and supplier.
- Product: exactly one factor-1 base unit; raw: active authoritative measurement unit, no unresolved FIFO debt/negative or unscoped lots. No inferred unit or cost, and no implicit rounding.
- Only completed cash or credit invoices, with no tax, discount, partial payments, historical allocation or editing. Bank funding is not an accepted substitute for cash.
- Cash must use the exact selected active branch primary cash treasury with semantic GL mapping `cash` / account code 1000. Credit uses branch AP / code 2000. Both inventory accounts are explicitly mapped: finished goods 1200, raw materials 1210.
- One original canonical `process_purchase` leaf at the current committed business date; the resulting journal must contain exactly two inventory debits (their independently calculated subtotals) and exactly one matching funding credit. No duplicate treasury movement or historic supplier allocation.
- Before/after checks bind per-line quantity, lot, ledger, stock transaction for products, and approved raw purchase price provenance. Existing lot digests must not change. One stable operation ID, receipt and evidence revision; exact replay is side-effect free; a failed receipt inserts nothing.
- Existing pure raw/product receipt constraints remain unchanged. The mixed receipt stores separate exact typed arrays and provenance. Its independently disabled readiness gate remains false.

## Verification
Native disposable DB fixture uses distinct product and raw lines, actual public admission/posting, exact native stock effects in both raw engines, journal codes and amounts, cash close once, credit payable once, historical close digest unchanged, actor/branch/unit/funding refusal, repeat and rollback. Browser fixture uses the actual Purchases page, denies before consuming a serial if not ready, then routes the supported mixed invoice by immutable intent only when isolated mock readiness is enabled.

The whole fiscal seal and ordinary no-receipt behavior are unchanged. The matching old selected inventory report still requires independent mixed-receipt source validation before it can claim even selected holdings; no complete historical or physical holdings are certified. Remaining partial/discount/tax/returns and unbound routes must stay refused after a prospective receipt until individually supported. No live grants, data capture, deployment, migration apply, or owner seal is authorized by this draft.
