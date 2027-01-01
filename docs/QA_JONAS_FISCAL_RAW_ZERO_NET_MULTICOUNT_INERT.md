# Explicit zero-net raw multi-count proof (private draft)

A count with offsetting positive and negative physical movements is not a no-op. At the same approved price basis, each signed quantity still has its own immutable actual ledger, original measurement and approval chain, lot and source-price evidence.

The canonical raw count may legitimately create no journal if all signed approved movement values sum to exactly zero. This distinct stage has its own hard-false readiness flag. It verifies the nonzero signed individual movements and the exact zero aggregate with both signs present, proves no journal was created, and creates a separate no-journal receipt. It never creates a fictitious zero journal or marks historical/physical balances as zero.

The existing new-period report verifies the entire source document, including all sibling movements, exact zero aggregate and no journal. It exposes each item's signed approved movement and count of explicitly proved zero-net documents, not an opening or total stock balance. Missing price, unexpected journal or changed sibling evidence refuses. Existing nonzero and single-line paths remain unchanged.

No live activation, data mutation, migration, deployment or final period seal.
