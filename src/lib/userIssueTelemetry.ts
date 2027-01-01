import { admin } from '@/api';
import { getActiveBranchId } from '@/lib/activeBranch';
import { userFacingErrorMessage } from '@/lib/userFacingError';

export type UserIssueKind = 'expected' | 'technical';

export type ReportUserIssueOptions = {
  action?: string;
  issueKind?: UserIssueKind;
  branchId?: string | null;
  correlationId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
};

const EXPECTED_CODE_MARKERS = [
  'REQUIRED',
  'NOT_FOUND',
  'DENIED',
  'MISMATCH',
  'ALREADY',
  'INVALID',
  'EMPTY',
  'BUSY',
  'EXCEEDS',
  'CLOSED',
  'OUT_OF_SCOPE',
  'APPROVAL',
  'INSUFFICIENT',
  'NOT_ALLOWED',
];

const TECHNICAL_MARKERS = [
  'PGRST',
  'SQLSTATE',
  'POSTGRES',
  'POSTGREST',
  'FETCH',
  'NETWORK',
  'TIMEOUT',
  'CHUNK',
  'INTERNAL',
  'TECHNICAL',
  'JS_',
  'DATABASE_ERROR',
  'DATA_API_ERROR',
];

function extractRawText(input: unknown): string {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  if (input instanceof Error) return input.message;
  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    for (const key of ['code', 'error', 'message', 'detail']) {
      if (typeof obj[key] === 'string' && obj[key]) return String(obj[key]);
    }
  }
  return String(input);
}

export function deriveUserIssueCode(input: unknown): string {
  // Store a bounded identifier only; never persist the original error or stack.
  // The wrapper alone hides the cause. Keep only a bounded cause identifier;
  // never send raw detail, query or stack to telemetry.
  if (typeof input === 'object' && input !== null) {
    const obj = input as Record<string, unknown>;
    if (obj.error === 'TRANSACTION_FAILED' && typeof obj.detail === 'string') {
      const cause = deriveUserIssueCode(obj.detail);
      if (cause !== 'CLIENT_ERROR') return cause;
    }
  }
  const raw = extractRawText(input).toUpperCase();
  const sourceMessage = typeof input === 'object' && input !== null && 'message' in input
    ? String((input as { message?: unknown }).message || '')
    : extractRawText(input);
  const message = sourceMessage.toUpperCase();
  // Business codes in the message take precedence over generic SQLSTATE P0001.
  const explicit = sourceMessage.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]{1,77}\b/);
  if (explicit) return explicit[0];
  if (/^[A-Z][A-Z0-9]*_[A-Z0-9_]{1,77}$/.test(raw)) return raw;
  const sqlCauses: [RegExp, string][] = [
    [/DUPLICATE KEY/, '23505'], [/FOREIGN KEY/, '23503'],
    [/PERMISSION DENIED|ROW.LEVEL SECURITY/, '42501'],
    [/COLUMN .* DOES NOT EXIST/, '42703'], [/RELATION .* DOES NOT EXIST/, '42P01'],
    [/DEADLOCK/, '40P01'], [/COULD NOT SERIALIZE/, '40001'],
  ];
  for (const [pattern, state] of sqlCauses) if (pattern.test(message)) return `SQLSTATE_${state}`;
  const sqlState = message.match(/\b(?:SQLSTATE[_ :]*|code[ :]*)([0-9A-Z]{5})\b/);
  if (sqlState) return `SQLSTATE_${sqlState[1]}`;
  const apiCode = raw.match(/^PGRST\d{3}$/);
  if (apiCode) return apiCode[0];
  if (typeof input === 'object' && input !== null && 'code' in input && /^[0-9A-Z]{5}$/.test(raw)) {
    return `SQLSTATE_${raw}`;
  }
  // Dynamic-import failures also say 'failed to fetch'; classify the specific failure first.
  if (/CHUNKLOAD|DYNAMICALLY IMPORTED MODULE|MODULE SCRIPT FAILED|LOADING CHUNK .* FAILED/.test(message)) return 'CHUNK_LOAD_ERROR';
  if (/FAILED TO FETCH|NETWORK|CONNECTION/.test(message)) return 'NETWORK_ERROR';
  if (/TIMEOUT|TIMED OUT/.test(message)) return 'TIMEOUT_ERROR';
  if (input instanceof Error && ['TypeError', 'ReferenceError', 'RangeError', 'SyntaxError'].includes(input.name)) {
    return `JS_${input.name.toUpperCase()}`;
  }
  if (/FAILED TO FETCH|NETWORK|CONNECTION/.test(raw)) return 'NETWORK_ERROR';
  if (/TIMEOUT|TIMED OUT/.test(raw)) return 'TIMEOUT_ERROR';
  if (/CHUNKLOAD|DYNAMICALLY IMPORTED MODULE|MODULE SCRIPT FAILED/.test(raw)) return 'CHUNK_LOAD_ERROR';
  if (/PGRST|POSTGREST/.test(raw)) return 'DATA_API_ERROR';
  if (/SQLSTATE|POSTGRES|RELATION .* DOES NOT EXIST|COLUMN .* DOES NOT EXIST/.test(raw)) return 'DATABASE_ERROR';
  return 'CLIENT_ERROR';
}

export function classifyUserIssue(input: unknown): UserIssueKind {
  const code = deriveUserIssueCode(input);
  if (code === 'ORDER_LOAD_FAILED' || code === 'DAY_REPORT_RAW_COST_LOAD_FAILED' || code === 'TRANSACTION_FAILED' || (code === 'CLIENT_ERROR' && !/[\u0600-\u06FF]/.test(extractRawText(input))) || code === 'KITCHEN_STATION_NOT_CONFIGURED') return 'technical';
  if (TECHNICAL_MARKERS.some((marker) => code.includes(marker))) return 'technical';
  if (EXPECTED_CODE_MARKERS.some((marker) => code.includes(marker))) return 'expected';

  const raw = extractRawText(input).toUpperCase();
  if (/FAILED TO FETCH|NETWORK|TIMEOUT|PGRST|POSTGREST|SQLSTATE|POSTGRES|CHUNKLOAD/.test(raw)) return 'technical';
  return 'expected';
}

export function redactTelemetryMessage(message: string): string {
  return String(message || '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:\d[ -]*?){12,19}\b/g, '[number]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:access[_ -]?token|refresh[_ -]?token|password|secret|cvv)\s*[:=]\s*\S+/gi, '[redacted]')
    .slice(0, 360);
}

function currentScreen(): string {
  if (typeof window === 'undefined') return '/unknown';
  const hashPath = window.location.hash.replace(/^#/, '').split('?')[0];
  const path = hashPath || window.location.pathname || '/unknown';
  return path.slice(0, 120);
}

export async function reportUserIssue(
  input: unknown,
  options: ReportUserIssueOptions = {},
): Promise<void> {
  try {
    const issueKind = options.issueKind ?? classifyUserIssue(input);
    const safeMessage = redactTelemetryMessage(userFacingErrorMessage(input));
    const code = deriveUserIssueCode(input).slice(0, 80);

    await admin.recordUserIssue({
      p_branch_id: options.branchId ?? getActiveBranchId(),
      p_screen: currentScreen(),
      p_action: (options.action || 'user_visible_error').slice(0, 120),
      p_error_code: code,
      p_user_message: safeMessage,
      p_issue_kind: issueKind,
      p_app_version: String(import.meta.env.VITE_APP_VERSION || 'development').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 80) || 'development',
      p_correlation_id: options.correlationId ?? null,
      p_entity_type: options.entityType ?? null,
      p_entity_id: options.entityId ?? null,
    });
  } catch {
    // Telemetry must never block the user's primary workflow.
  }
}
