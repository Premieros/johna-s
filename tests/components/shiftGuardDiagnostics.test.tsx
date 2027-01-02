import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@/components/Toast';
import { ShiftsPage } from '@/features/trade/pages/ShiftsPage';
import { userFacingErrorCategory, userFacingErrorMessage } from '@/lib/userFacingError';
import type { Shift } from '@/lib/types';

const m = vi.hoisted(() => ({
  record: vi.fn(), open: vi.fn(), close: vi.fn(), dayClose: vi.fn(), currentDay: vi.fn(),
  activeShift: vi.fn(), audit: vi.fn(), refresh: vi.fn(), print: vi.fn(),
  rows: [] as Shift[],
}));
const branch = 'selected-branch';
const workdate = '2027-01-02';
vi.mock('@/api', () => ({
  admin: { recordUserIssue: m.record },
  pos: { getActiveShift: m.activeShift },
  shifts: { open: m.open, close: m.close, dayClose: m.dayClose, getCurrentBusinessDay: m.currentDay },
}));
vi.mock('@/lib/activeBranch', () => ({ getActiveBranchId: () => 'different-active-branch' }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'owner', branch_id: 'home-branch' } }) }));
vi.mock('@/context/LanguageContext', () => ({ useLanguage: () => ({ lang: 'ar', t: (key: string) => key }) }));
vi.mock('@/lib/useBranchFilter', () => ({ useBranchFilter: () => 'selected-branch' }));
vi.mock('@/lib/permissions', () => ({ useCan: () => () => true }));
vi.mock('@/lib/useHistoryAccess', () => ({ useHistoryAccess: () => ({ minIso: null }) }));
vi.mock('@/context/SettingsContext', () => ({ useSettings: () => ({ effectiveSettings: () => null, branchSettingsMap: {} }) }));
vi.mock('@/hooks/useBranches', () => ({ useBranches: () => ({ branches: [{ id: 'selected-branch', name: 'Synthetic selected branch' }] }) }));
vi.mock('@/hooks/usePaginatedRows', () => ({ usePaginatedRows: () => ({ rows: m.rows, loading: false, total: m.rows.length, hasMore: false, loadingMore: false, refresh: m.refresh }) }));
vi.mock('@/hooks/useMovementActors', () => ({ useMovementActors: () => ({ column: () => ({ key: 'actor', header: 'Actor' }), label: () => 'Synthetic actor' }) }));
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }));
vi.mock('@/features/trade/services/shiftClosingReport', () => ({ buildThermalZReportText: vi.fn(), buildA4ZReportHtml: vi.fn() }));
vi.mock('@/features/trade/services/shiftClosingFinancials', () => ({ fetchShiftClosingReportServer: vi.fn() }));
vi.mock('@/features/trade/services/dayClosingReport', () => ({ buildA4DayClosingReportHtml: vi.fn(), fetchDayClosingReportServer: m.print }));
vi.mock('@/features/pos/services/cloudPrint', () => ({ enqueueCloudReportPrint: vi.fn() }));
vi.mock('@/features/trade/services/automaticShiftPrint', () => ({ enqueueAutomaticShiftZReport: m.print }));

let previousLanguage = '';
let previousHash = '';
beforeEach(() => {
  vi.clearAllMocks();
  m.rows = [];
  m.record.mockResolvedValue({});
  m.activeShift.mockResolvedValue({ data: { open: false }, error: null });
  m.currentDay.mockResolvedValue({ data: { success: true, business_date: workdate }, error: null });
  previousLanguage = document.documentElement.lang;
  previousHash = window.location.hash;
  document.documentElement.lang = 'ar';
  window.location.hash = '#/shifts';
});
afterEach(() => { cleanup(); document.documentElement.lang = previousLanguage; window.location.hash = previousHash; });

function mount() { return render(<MemoryRouter><ToastProvider><ShiftsPage /></ToastProvider></MemoryRouter>); }
async function clickDayClose() {
  fireEvent.click(screen.getByRole('button', { name: 'إغلاق اليوم' }));
  const modal = within(await screen.findByRole('dialog', { name: 'إغلاق اليوم المالي' }));
  fireEvent.click(modal.getByRole('button', { name: 'تأكيد إغلاق اليوم وطباعة التقرير' }));
  await waitFor(() => expect(m.record).toHaveBeenCalledTimes(1));
}
function expectPayload(code: string, action: string, displayed: string) {
  const alert = within(screen.getByRole('alert'));
  // The diagnostic identifier must not alter the original visible category or message.
  expect(alert.getByText(userFacingErrorCategory(displayed, 'ar'))).toBeInTheDocument();
  expect(alert.getByText(userFacingErrorMessage(displayed, 'ar'))).toBeInTheDocument();
  const payload = m.record.mock.calls[0][0];
  expect(payload).toEqual(expect.objectContaining({
    p_error_code: code, p_action: action, p_issue_kind: 'expected', p_screen: '/shifts', p_branch_id: branch,
    p_correlation_id: expect.stringMatching(/^ERR-/), p_entity_id: null, p_entity_type: null,
  }));
  expect(JSON.stringify(payload)).not.toContain('synthetic-private-detail');
  expect(JSON.stringify(payload)).not.toContain('synthetic-private-stack');
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.print).not.toHaveBeenCalled();
}

describe('shift page guard diagnostics through real ToastProvider and telemetry', () => {
  it.each([
    ['OPEN_SHIFTS_REMAIN', 'تعذر ترحيل اليوم مع الشفت المفتوح.', 'day_close'],
    ['CURRENT_BUSINESS_DAY_ALREADY_CLOSED', 'اليومية الحالية مغلقة بالفعل؛ حدّث الصفحة لإظهار يوم العمل الجديد.', 'day_close'],
    ['NO_SHIFTS_FOR_DAY', 'لا توجد شفتات لهذا اليوم المالي، لذلك لا يمكن إغلاقه بوضع أول شفت/آخر شفت.', 'day_close'],
    ['BUSINESS_DAY_NOT_FINISHED', 'لا يمكن إغلاق يوم العمل قبل موعد النهاية المحدد في إعدادات الفرع.', 'day_close_before_cutoff'],
  ])('retains known day refusal %s, scoped to the chosen branch', async (error, displayed, action) => {
    m.dayClose.mockResolvedValue({ data: { success: false, error, detail: 'synthetic-private-detail', stack: 'synthetic-private-stack' }, error: null });
    mount();
    await clickDayClose();
    expect(m.dayClose).toHaveBeenCalledExactlyOnceWith({ p_branch_id: branch, p_business_date: workdate });
    expectPayload(error, action, displayed);
    expect(screen.getByRole('dialog', { name: 'إغلاق اليوم المالي' })).toBeInTheDocument();
  });

  it('retains actual native shift open rejection without replacing the existing presentation', async () => {
    const displayed = 'يوجد شفت مفتوح بالفعل لهذا الفرع.';
    m.open.mockResolvedValue({ data: { success: false, error: 'SHIFT_ALREADY_OPEN', detail: displayed, stack: 'synthetic-private-stack' }, error: null });
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'openShift' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'openShift' })).getByRole('button', { name: 'openShift' }));
    await waitFor(() => expect(m.record).toHaveBeenCalledTimes(1));
    expect(m.open).toHaveBeenCalledExactlyOnceWith({ p_branch_id: branch, p_opening_amount: 0, p_notes: null });
    expectPayload('SHIFT_ALREADY_OPEN', 'shift_open', displayed);
    expect(screen.queryByRole('dialog', { name: 'openShift' })).not.toBeInTheDocument();
  });

  it('retains the known local race guard without making a native open request', async () => {
    const view = mount();
    fireEvent.click(screen.getByRole('button', { name: 'openShift' }));
    m.rows = [{ id: 'shift', branch_id: branch, status: 'open', opened_at: '2027-01-02T10:00:00Z', opening_amount: 0, expected_amount: 0, actual_amount: null, difference: 0, closed_at: null } as Shift];
    view.rerender(<MemoryRouter><ToastProvider><ShiftsPage /></ToastProvider></MemoryRouter>);
    fireEvent.click(within(screen.getByRole('dialog', { name: 'openShift' })).getByRole('button', { name: 'openShift' }));
    await waitFor(() => expect(m.record).toHaveBeenCalledTimes(1));
    expect(m.open).not.toHaveBeenCalled();
    expectPayload('SHIFT_ALREADY_OPEN', 'shift_open_existing', 'يوجد شفت مفتوح بالفعل لهذا الفرع. يجب إغلاقه قبل فتح شفت جديد.');
  });

  it('retains a native open-orders rejection and its actual shift branch', async () => {
    m.rows = [{ id: 'shift', branch_id: branch, status: 'open', opened_at: '2027-01-02T10:00:00Z', opening_amount: 0, expected_amount: 0, actual_amount: null, difference: 0, closed_at: null } as Shift];
    m.close.mockResolvedValue({ data: { success: false, error: 'OPEN_ORDERS_BLOCK_SHIFT_CLOSE', open_order_count: 2, open_table_count: 1, detail: 'synthetic-private-detail' }, error: null });
    mount();
    fireEvent.click(within(screen.getByTestId('shifts-open-banner')).getByRole('button', { name: 'إغلاق الوردية' }));
    const modal = within(await screen.findByRole('dialog', { name: 'إغلاق الوردية' }));
    fireEvent.change(modal.getByLabelText('صافي رصيد الشفت الفعلي (يسمح بالسالب) - بعد العد *'), { target: { value: '10' } });
    fireEvent.click(modal.getByRole('button', { name: 'تأكيد إغلاق الوردية' }));
    await waitFor(() => expect(m.record).toHaveBeenCalledTimes(1));
    expect(m.close).toHaveBeenCalledExactlyOnceWith({ p_shift_id: 'shift', p_actual_amount: 10, p_notes: null });
    expectPayload('OPEN_ORDERS_BLOCK_SHIFT_CLOSE', 'shift_close', 'تعذر إغلاق الوردية: يوجد 2 طلب مفتوح/معلق على 1 طاولة.');
    expect(modal.getByText('توجد طلبات مفتوحة في الفرع')).toBeInTheDocument();
  });

  it('leaves an unrelated technical failure on its existing technical path, without classifying it as a guard', async () => {
    m.dayClose.mockResolvedValue({ data: null, error: { message: 'NETWORK_ERROR', detail: 'synthetic-private-detail' } });
    mount();
    await clickDayClose();
    expect(m.record.mock.calls[0][0]).toEqual(expect.objectContaining({ p_error_code: 'NETWORK_ERROR', p_issue_kind: 'technical', p_action: 'toast_error' }));
    expect(JSON.stringify(m.record.mock.calls)).not.toContain('synthetic-private-detail');
    expect(m.audit).not.toHaveBeenCalled();
    expect(m.print).not.toHaveBeenCalled();
  });
});
