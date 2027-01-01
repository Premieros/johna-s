import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, useToast } from '@/components/Toast';

const mocks = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('@/api', () => ({ admin: { recordUserIssue: mocks.record } }));
vi.mock('@/lib/activeBranch', () => ({ getActiveBranchId: () => 'active-branch' }));

function Example({ source, action, issueKind }: { source: string; action: string; issueKind: 'expected' | 'technical' }) {
  const { show } = useToast();
  return <button onClick={() => show('Visible failure message', 'error', { source, action, issueKind })}>Fail</button>;
}

let priorLanguage = '';
let priorHash = '';
beforeEach(() => {
  mocks.record.mockReset().mockResolvedValue({});
  priorLanguage = document.documentElement.lang;
  priorHash = window.location.hash;
  document.documentElement.lang = 'en';
  window.location.hash = '#/pos';
});
afterEach(() => {
  document.documentElement.lang = priorLanguage;
  window.location.hash = priorHash;
});

describe('POS bounded diagnostics through the real Toast and telemetry adapter', () => {
  it.each([
    ['TARGET_TABLE_OCCUPIED', 'pos_order_transfer', 'expected'],
    ['PGRST116', 'pos_order_transfer', 'technical'],
    ['CLIENT_ERROR', 'pos_settlement_additions_save', 'technical'],
    ['MANAGER_APPROVAL_REQUIRED', 'pos_settlement_discount_save', 'expected'],
    ['DISCOUNT_VERIFICATION_FAILED', 'pos_settlement_discount_verify', 'technical'],
    ['PRINT_WINDOW_UNAVAILABLE', 'pos_paid_receipt_print', 'technical'],
    ['SQLSTATE_23505', 'pos_order_transfer', 'technical'],
    ['JS_TYPEERROR', 'pos_paid_receipt_print', 'technical'],
  ] as const)('persists bounded code %s, static action %s, and classification %s', async (source, action, issueKind) => {
    render(<ToastProvider><Example source={source} action={action} issueKind={issueKind} /></ToastProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Fail' }));
    expect(screen.getByText('Visible failure message')).toBeInTheDocument();
    await waitFor(() => expect(mocks.record).toHaveBeenCalledTimes(1));
    const payload = mocks.record.mock.calls[0][0];
    expect(payload).toEqual({
      p_branch_id: 'active-branch',
      p_screen: '/pos',
      p_action: action,
      p_error_code: source,
      p_issue_kind: issueKind,
      p_user_message: expect.any(String),
      p_app_version: expect.any(String),
      p_correlation_id: expect.stringMatching(/^ERR-[a-z0-9]+$/i),
      p_entity_type: null,
      p_entity_id: null,
    });
    expect(payload.p_user_message).not.toContain('Visible failure message');
    expect(payload.p_user_message.length).toBeLessThanOrEqual(360);
    expect(screen.getByText(payload.p_correlation_id)).toBeInTheDocument();
  });
});
