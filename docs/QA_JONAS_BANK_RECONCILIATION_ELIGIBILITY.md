# Ordinary bank reconciliation eligibility (private draft)

Confirmed source issue: ReconciliationPage fell back to every treasury account when the selected branch had no bank account. The canonical create RPC accepted any active branch treasury account and could therefore open a "bank" reconciliation for cash.

This isolated correction makes the actual account query and UI candidates active branch bank only (account_type=bank, kind=bank, scope=branch), shows the explicit no-bank/loading/error state, and discards an account response for a previously selected branch. New creation requires explicit current branch bank selection. The original native create RPC now verifies exact authorized branch, actual active branch bank with consistent organization and active branch asset GL account before the existing book calculation. Original role/ACL and fiscal unbound refusal remain.

Existing reconciliation records, original balance data, historical read and ordinary calculation semantics are not changed. In particular, this does not certify historical bank statements or a new fiscal opening, and does not activate fiscal period close. Tests exercise no-bank, cash/foreign rejection, valid reconciliation permission and bank, historical read unchanged, actual browser branch selection and create, delayed old-branch response.

No production migration, grant, data, publish or final seal.
