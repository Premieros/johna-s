// The order workspace can reject with a PostgREST object, not just Error.
// Preserve bounded phase/cause metadata; never send raw messages, details, or IDs.
const EXPECTED_ORDER_LOAD_CODES = new Set([
  'AUTH_REQUIRED', 'PERMISSION_DENIED', 'FORBIDDEN', 'BRANCH_REQUIRED', 'BRANCH_MISMATCH',
  'ORDER_NOT_FOUND', 'ORDER_CLOSED', 'ORDER_CANCELLED', 'ORDER_NOT_EDITABLE',
  'ORDER_OPERATOR_REQUIRED',
]);
const TECHNICAL_ORDER_LOAD_CODES = new Set([
  'NETWORK_ERROR', 'TIMEOUT_ERROR', 'DATABASE_ERROR', 'DATA_API_ERROR', 'TRANSACTION_FAILED',
]);
const SQLSTATES = new Set(['23503', '23505', '42501', '42703', '42P01', '40P01', '40001', '57014', '55P03']);
const JS_ERROR_NAMES = new Set(['TypeError', 'ReferenceError', 'RangeError', 'SyntaxError']);

export function orderLoadDiagnostic(failure: unknown): {
  message: string;
  context: { action: 'pos_order_resume_load'; source: string; issueKind: 'expected' | 'technical'; operation: 'read' };
} {
  const object = failure !== null && typeof failure === 'object'
      ? failure as { code?: unknown; error?: unknown; message?: unknown }
      : null;
  const code = typeof object?.code === 'string' ? object.code : '';
  const error = typeof object?.error === 'string' ? object.error : '';
  const message = typeof failure === 'string' ? failure : typeof object?.message === 'string' ? object.message : '';
  const outcome = (source: string, issueKind: 'expected' | 'technical') => ({
      message: issueKind === 'expected' ? source : 'ORDER_LOAD_FAILED',
      context: { action: 'pos_order_resume_load' as const, source, issueKind, operation: 'read' as const },
  });
  // Exact known business guards only; structured transport/API failures take
  // precedence over arbitrary text. P0001 can contain an exact business guard.
  if (SQLSTATES.has(code)) return outcome(`SQLSTATE_${code}`, 'technical');
  if (/^PGRST[0-9]{3}$/.test(code)) return outcome(code, 'technical');
  for (const candidate of [code, error, message]) {
      if (EXPECTED_ORDER_LOAD_CODES.has(candidate)) return outcome(candidate, 'expected');
      if (TECHNICAL_ORDER_LOAD_CODES.has(candidate)) return outcome(candidate, 'technical');
  }
  if (/\b(?:timeout|timed out)\b/i.test(message)) return outcome('TIMEOUT_ERROR', 'technical');
  if (/failed to fetch|fetch failed|networkerror|network request failed|network unavailable|connection (?:failed|lost|refused|reset)/i.test(message)) {
      return outcome('NETWORK_ERROR', 'technical');
  }
  if (failure instanceof Error && JS_ERROR_NAMES.has(failure.name)) {
      return outcome(`JS_${failure.name.toUpperCase()}`, 'technical');
  }
  return outcome('ORDER_LOAD_FAILED', 'technical');
}
