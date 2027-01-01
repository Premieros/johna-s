// A fiscal date refusal is not a network failure. Preserve the original
// sale for read-only reconciliation; do not resubmit it as a new-day sale.
export const FISCAL_OFFLINE_DATE_REQUIRED = 'FISCAL_OFFLINE_ORIGINAL_DATE_REQUIRED';
export function isFiscalOfflineDateRequired(error: unknown): boolean {
  return typeof error === 'string' && /(?:^|[^A-Z0-9_])FISCAL_OFFLINE_ORIGINAL_DATE_REQUIRED(?:$|[^A-Z0-9_])/.test(error);
}
