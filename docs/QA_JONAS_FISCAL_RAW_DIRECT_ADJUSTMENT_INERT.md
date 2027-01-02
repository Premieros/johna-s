# Jonas prospective direct raw warehouse adjustment (private draft)

This is a separate explicit direct adjustment, not a stock count or old branch-total adjustment. Exact actor permission, branch, warehouse, active raw measurement unit, approved cost coordinate, current fixed workday and bound prospective receipt are required. Existing legacy/count handoff remains available under its own rules; there is no direct fallback or automatic adjustment.

The approved price is the exact dated canonical resolver winner, including its recorded source row and digest, not a catalog/default/recipe guess. Current recorded warehouse quantity and branch mirror must match actual lots/ledger; no unscoped or negative stock or unresolved debt. Explicit target and reason are required, and preflight source/stock digests must still match under committed registry + canonical per-material lock.

Increase invokes actual approved raw receipt with exactly that price and a distinct reference; the native direct receive helper does not claim count-price provenance, so the immutable direct receipt stores the actual winner separately. Decrease invokes approved raw issue with exact price and source, currently bounded to one positive lot. Both protect other warehouses and existing lot costs, verify one signed ledger, one balanced raw-inventory/stock-variance journal and one evidence revision. Exact intent replay is side-effect-free. Unknown price, stale stock, unsupported lot or date refuses instead of estimating.

Receipt-era first-new-day report verifies immutable ledger/journal/source digests and exposes signed recorded direct adjustment movement, never a physical, opening or full stock balance. UI provides explicit check/confirm and retry of ambiguous exact intent only, separate from approved-count draft.

Independent readiness remains hard-false. This draft does not authorize production activation, grants, data alteration, deployment, or a fiscal seal.

The immutable direct operation also binds the actual configured work-date window; first new day starts exactly at the saved old boundary. The archive keeps the canonical saved-close digest timezone, and checks UTC-normalized individual ledger/journal proof hashes separately. A source drift is refused, not recomputed. Both midnight and an alternative configured branch cutoff are native fixture cases.
