import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { StockCountsPage } from '@/features/inventory/pages/StockCountsPage';
import type { StockCount } from '@/lib/types';

const m = vi.hoisted(() => ({
  branch: 'branch-a', userId: 'user-a', permissions: new Set<string>(), rows: [] as StockCount[],
  t: (key: string) => key, show: vi.fn(), reload: vi.fn(), meta: vi.fn(), review: vi.fn(),
  from: vi.fn(), select: vi.fn(), eq: vi.fn(), create: vi.fn(), submit: vi.fn(), approve: vi.fn(), reject: vi.fn(), apply: vi.fn(),
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: m.userId, role: 'warehouse_manager', branch_id: m.branch, is_active: true }, session: { user: { id: m.userId } } }) }));
vi.mock('@/context/LanguageContext', () => ({ useLanguage: () => ({ lang: 'en', t: m.t }) }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ show: m.show }) }));
vi.mock('@/lib/useBranchFilter', () => ({ useBranchFilter: () => m.branch }));
vi.mock('@/lib/permissions', () => ({ useCan: () => (permission: string) => m.permissions.has(permission) }));
vi.mock('@/lib/useHistoryAccess', () => ({ useHistoryAccess: () => ({ minIso: null }) }));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/hooks/usePaginatedRows', () => ({ usePaginatedRows: () => ({ rows: m.rows, loading: false, error: null, total: m.rows.length, hasMore: false, loadMore: vi.fn(), refresh: m.reload }) }));
vi.mock('@/hooks/useMovementActors', () => ({ useMovementActors: () => ({ column: (key: string) => ({ key, header: key, render: () => null }) }) }));
vi.mock('@/api', () => ({ supabase: { from: m.from }, inventory: { createStockCount: m.create, submitStockCount: m.submit, approveStockCount: m.approve, rejectStockCount: m.reject, applyStockCount: m.apply } }));
vi.mock('@/features/inventory/services/stockCountData', async (importOriginal) => ({ ...await importOriginal<typeof import('@/features/inventory/services/stockCountData')>(), loadStockCountMetadata: m.meta, loadRawMaterialWarehouseSnapshot: vi.fn(), loadStockCountReviewPrices: vi.fn() }));

const branch = { id: 'branch-a', name: 'Branch A', is_active: true };
const one = { id: 'wh-one', branch_id: branch.id, name: 'Warehouse One', is_active: true };
const two = { id: 'wh-two', branch_id: branch.id, name: 'Warehouse Two', is_active: true };
function count(status: StockCount['status'] = 'draft', createdAt = new Date(), changes = {}) {
  return { id: 'count-one', branch_id: branch.id, warehouse_id: one.id, count_number: 'SC-001', status, created_at: createdAt.toISOString(), count_type: 'partial', items: [], ...changes } as unknown as StockCount;
}
function page() { return <MemoryRouter><StockCountsPage /></MemoryRouter>; }
async function openCreate() {
  fireEvent.click(await screen.findByRole('button', { name: 'newStockCount' }));
  const dialog = screen.getByRole('dialog');
  const warehouse = within(dialog).getByLabelText('warehouse');
  await waitFor(() => expect(within(dialog).getByRole('option', { name: 'Warehouse One' })).toBeInTheDocument());
  return { dialog, warehouse, save: within(dialog).getByRole('button', { name: 'Save Draft' }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.branch = branch.id; m.userId = 'user-a';
  m.permissions = new Set(['inventory.view', 'inventory.count.create']);
  m.rows = [];
  m.meta.mockResolvedValue({ branches: [branch], warehouses: [one, two], products: [], rawMaterials: [] });
  m.reload.mockResolvedValue(undefined);
  m.review.mockReset();
  const chain = { select: m.select, eq: m.eq, maybeSingle: m.review };
  m.from.mockReturnValue(chain); m.select.mockReturnValue(chain); m.eq.mockReturnValue(chain);
});

describe('active stock-count guidance through the actual create route', () => {
  it('disables incomplete scope and directs a blocked warehouse to its fresh, read-only count', async () => {
    const current = count(); m.rows = [current]; m.review.mockResolvedValue({ data: current, error: null });
    render(page());
    const { dialog, warehouse, save } = await openCreate();
    expect(save).toBeDisabled();
    expect(within(dialog).getByText('Select branch and warehouse before saving the draft.')).toBeVisible();
    fireEvent.change(warehouse, { target: { value: one.id } });
    expect(save).toBeDisabled();
    fireEvent.click(save); fireEvent.click(save);
    expect(m.create).not.toHaveBeenCalled(); expect(m.show).not.toHaveBeenCalled();
    const notice = within(dialog).getByTestId('stock-count-active-conflict');
    fireEvent.click(within(notice).getByRole('button', { name: 'Review existing count (close unsaved draft)' }));
    await screen.findByText('countItems - SC-001');
    expect(m.from).toHaveBeenCalledWith('stock_counts');
    expect(m.eq.mock.calls).toEqual([['id', current.id], ['branch_id', branch.id], ['warehouse_id', one.id]]);
    expect(m.create).not.toHaveBeenCalled(); expect(m.submit).not.toHaveBeenCalled();
    expect(m.approve).not.toHaveBeenCalled(); expect(m.reject).not.toHaveBeenCalled(); expect(m.apply).not.toHaveBeenCalled();
  });
  it.each(['draft', 'submitted', 'approved'] as const)('preserves the original active guard for %s', async (status) => {
    m.rows = [count(status)];
    render(page());
    const { dialog, warehouse, save } = await openCreate();
    fireEvent.change(warehouse, { target: { value: one.id } });
    expect(within(dialog).getByTestId('stock-count-active-conflict')).toBeVisible();
    expect(save).toBeDisabled();
  });
  it('does not block prior-month approved counts, terminal counts, or a different exact scope', async () => {
    const now = new Date();
    m.rows = [
      count('approved', new Date(now.getFullYear(), now.getMonth() - 1, 15)),
      count('applied', now, { id: 'terminal' }),
      count('draft', now, { id: 'other-wh', warehouse_id: two.id }),
      count('submitted', now, { id: 'other-branch', branch_id: 'branch-b' }),
    ];
    render(page());
    const { dialog, warehouse, save } = await openCreate();
    fireEvent.change(warehouse, { target: { value: one.id } });
    expect(within(dialog).queryByTestId('stock-count-active-conflict')).not.toBeInTheDocument();
    expect(save).toBeEnabled();
    expect(m.review).not.toHaveBeenCalled();
  });
  it('never opens an old loaded count after the exact fresh status changed', async () => {
    const old = count(); m.rows = [old]; m.review.mockResolvedValue({ data: { ...old, status: 'applied' }, error: null });
    const view = render(page());
    const { dialog, warehouse, save } = await openCreate();
    fireEvent.change(warehouse, { target: { value: one.id } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review existing count (close unsaved draft)' }));
    await waitFor(() => expect(m.reload).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('countItems - SC-001')).not.toBeInTheDocument();
    expect(save).toBeDisabled();
    m.rows = [{ ...old, status: 'applied' }]; view.rerender(page());
    await waitFor(() => expect(save).toBeEnabled());
    expect(m.create).not.toHaveBeenCalled();
  });
  it('does not offer review without inventory view permission', async () => {
    m.rows = [count()]; m.permissions.delete('inventory.view');
    render(page());
    const { dialog, warehouse, save } = await openCreate();
    fireEvent.change(warehouse, { target: { value: one.id } });
    expect(save).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: 'Review existing count (close unsaved draft)' })).not.toBeInTheDocument();
    expect(m.review).not.toHaveBeenCalled();
  });
  it('discards a delayed exact review when the active actor changes', async () => {
    const current = count(); m.rows = [current];
    let resolve!: (value: unknown) => void;
    m.review.mockReturnValue(new Promise(yes => { resolve = yes; }));
    const view = render(page());
    const { dialog, warehouse } = await openCreate();
    fireEvent.change(warehouse, { target: { value: one.id } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review existing count (close unsaved draft)' }));
    await waitFor(() => expect(m.review).toHaveBeenCalledTimes(1));
    m.userId = 'user-b'; view.rerender(page());
    await act(async () => resolve({ data: current, error: null }));
    expect(screen.queryByText('countItems - SC-001')).not.toBeInTheDocument();
    expect(m.create).not.toHaveBeenCalled();
  });
});
