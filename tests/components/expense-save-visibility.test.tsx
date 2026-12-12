import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const m = vi.hoisted(() => ({
  post: vi.fn(), edit: vi.fn(), date: vi.fn(), shift: vi.fn(), routes: vi.fn(),
  refresh: vi.fn(), show: vi.fn(), read: vi.fn(), query: vi.fn(),
}));
vi.mock('@/api', () => ({
  accounting: { postShiftExpense: m.post, editShiftExpense: m.edit, getExpenseRoutingRules: m.routes },
  pos: { getActiveShift: m.shift },
  shifts: { getCurrentBusinessDay: m.date },
  supabase: { from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: m.read }) }) }) }) },
}));
vi.mock('@/context/LanguageContext', () => ({ useLanguage: () => ({ t: (s: string) => s, lang: 'en' }) }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u', branch_id: 'b' } }) }));
vi.mock('@/lib/useBranchFilter', () => ({ useBranchFilter: () => 'b' }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ show: m.show }) }));
vi.mock('@/lib/permissions', () => ({ useCan: () => (p: string) => p === 'expenses.manage' }));
vi.mock('@/lib/useHistoryAccess', () => ({ useHistoryAccess: () => ({ minDate: undefined }) }));
vi.mock('@/context/SettingsContext', () => ({ useSettings: () => ({ effectiveSettings: () => ({ currency: 'EGP' }) }) }));
vi.mock('@/hooks/useBranches', () => ({ useBranches: () => ({ branches: [{ id: 'b', name: 'Branch' }] }) }));
vi.mock('@/hooks/usePaginatedRows', () => ({
  usePaginatedRows: (opts: unknown) => { m.query(opts); return { rows: [], loading: false, error: null, total: 0, hasMore: false, refresh: m.refresh, fetchAll: async () => [] }; },
}));
vi.mock('@/features/trade/services/expenseOptions', () => ({
  verifyPostedExpense: m.read,
  fetchExpensePostingOptions: async () => ({ expenseAccounts: [{ id: 'a', code: '1', name: 'Expense' }], treasuryAccounts: [{ id: 't', account_name: 'Cash', account_type: 'cash' }] }),
}));
vi.mock('@/lib/excel', () => ({ exportToExcel: vi.fn() }));
import { ExpensesPage } from '@/features/trade/pages/ExpensesPage';

describe('expense registration visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.date.mockResolvedValue({ data: { success: true, business_date: '2026-12-12' }, error: null });
    m.shift.mockResolvedValue({ data: { open: true, shift: { id: 's' } }, error: null });
    m.routes.mockResolvedValue({ data: [{ category: 'other', expense_account_id: 'a', treasury_account_id: 't', payment_method: 'cash', is_active: true }], error: null });
    m.refresh.mockResolvedValue(undefined);
    m.read.mockResolvedValue(true);
  });
  it('sorts by registration time and uses the actual business date', async () => {
    render(<ExpensesPage />);
    expect(m.query).toHaveBeenCalledWith(expect.objectContaining({ order: { column: 'created_at', ascending: false }, cursorPagination: true }));
    fireEvent.click(screen.getByRole('button', { name: 'add' }));
    await waitFor(() => expect(screen.getByDisplayValue('2026-12-12')).toBeTruthy());
  });
  async function fill() {
    fireEvent.click(screen.getByRole('button', { name: 'add' }));
    await waitFor(() => expect(screen.getByDisplayValue('2026-12-12')).toBeTruthy());
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByRole('combobox', { name: 'expenseCategory' }), { target: { value: 'other' } });
    fireEvent.change(dialog.getByRole('spinbutton', { name: 'amount' }), { target: { value: '200' } });
    return dialog.getByRole('button', { name: 'save' });
  }
  it('locks a pending save, reads back its row, and refreshes once', async () => {
    let resolvePost!: (value: unknown) => void;
    m.post.mockImplementation(() => new Promise(resolve => { resolvePost = resolve; }));
    render(<ExpensesPage />);
    const save = await fill();
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(m.post).toHaveBeenCalledTimes(1));
    resolvePost({ data: { success: true, expense_id: 'new' }, error: null });
    await waitFor(() => expect(m.show).toHaveBeenCalledWith('Expense saved for 2026-12-12', 'success'));
    expect(m.read).toHaveBeenCalledExactlyOnceWith('new', 'b');
    expect(m.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('does not reopen or retry a committed write if read-back fails', async () => {
    m.post.mockResolvedValue({ data: { success: true, expense_id: 'new' }, error: null });
    m.read.mockResolvedValue(false);
    render(<ExpensesPage />);
    fireEvent.click(await fill());
    await waitFor(() => expect(m.show).toHaveBeenCalledWith(expect.stringContaining('do not post again'), 'warning'));
    expect(m.post).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
