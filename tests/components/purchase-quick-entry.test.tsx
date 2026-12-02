import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

const { fetchPurchaseMeta, show, reloadPurchases, processPurchase } = vi.hoisted(() => ({
  fetchPurchaseMeta: vi.fn(),
  show: vi.fn(),
  reloadPurchases: vi.fn(),
  processPurchase: vi.fn(),
}));
vi.mock('@/api', () => ({
  trade: { processPurchase, nextDocumentNumber: async () => ({ data: { success: true, number: 'PUR-TEST' }, error: null }) },
}));
vi.mock('@/features/trade/services/purchasePageData', () => ({ fetchPurchaseMeta }));
vi.mock('@/features/costing/services/rawCurrentPriceData', () => ({
  loadRawMaterialDisplayPrices: async () => [],
  rawCurrentPriceMap: () => ({}),
}));
vi.mock('@/context/LanguageContext', () => ({ useLanguage: () => ({ lang: 'ar', t: (s: string) => s }) }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'operator', branch_id: 'branch-a' } }) }));
vi.mock('@/lib/useBranchFilter', () => ({ useBranchFilter: () => null }));
vi.mock('@/lib/useHistoryAccess', () => ({ useHistoryAccess: () => ({ unlimited: true, minIso: null }) }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ show }) }));
vi.mock('@/lib/audit', () => ({ logAudit: async () => {} }));
vi.mock('@/lib/permissions', () => ({ useCan: () => (permission: string) => permission === 'purchases.manage' }));
vi.mock('@/context/SettingsContext', () => ({ useSettings: () => ({ effectiveSettings: () => ({ currency: 'EGP' }) }) }));
vi.mock('@/hooks/useBranches', () => ({ useBranches: () => ({ branches: [{ id: 'branch-a', name: 'A' }, { id: 'branch-b', name: 'B' }] }) }));
vi.mock('@/hooks/usePaginatedRows', () => ({ usePaginatedRows: () => ({
  rows: [], loading: false, error: null, total: 0, hasMore: false, refresh: reloadPurchases, fetchAll: async () => [],
}) }));
vi.mock('@/core/guard', () => ({
  useOperationalGuard: () => ({ guardPurchase: () => true }),
  PrerequisiteAlertBanner: () => null,
  PREREQUISITE_STEPS: {},
}));

import { PurchasesPage } from '@/features/trade/pages/PurchasesPage';

async function openInvoice() {
  vi.clearAllMocks();
  processPurchase.mockResolvedValue({ data: { success: true, purchase_id: 'new-purchase' }, error: null });
  fetchPurchaseMeta.mockResolvedValue({
    suppliers: [{ id: 'vendor', branch_id: 'branch-a', name: 'Vendor' }],
    products: [{ id: 'product', branch_id: 'branch-a', name: 'Product' }],
    rawMaterials: [
      { id: 'raw-a', name: 'أرز أبيض', code: 'R-100', branch_id: 'branch-a', default_cost: 12, unit: { symbol: 'kg' } },
      { id: 'raw-b', name: 'أرز بني', code: 'R-200', branch_id: 'branch-a', default_cost: 0, unit: { symbol: 'kg' } },
      { id: 'raw-c', name: 'ملح', code: 'S-100', branch_id: 'branch-a', unit: { symbol: 'g' } },
      { id: 'raw-other', name: 'أرز فرع آخر', code: 'R-900', branch_id: 'branch-b', default_cost: 80, unit: { symbol: 'kg' } },
    ],
    warehouses: [{ id: 'warehouse', branch_id: 'branch-a', name: 'Warehouse' }],
    rawUnits: [],
  });
  render(<MemoryRouter><PurchasesPage /></MemoryRouter>);
  await screen.findByTestId('purchases-page');
  fireEvent.click(screen.getByRole('button', { name: 'add', exact: true }));
  const modal = await screen.findByRole('dialog');
  const search = within(modal).getByRole('searchbox', { name: 'ابحث عن خامة بالاسم أو الكود' });
  return { modal, search, invoice: within(modal) };
}

describe('purchase invoice quick raw-material entry', () => {
  it('adds by Arabic name/code without duplicate or cross-branch entries, and keeps editable approved prices', async () => {
    const { search, invoice } = await openInvoice();
    fireEvent.change(search, { target: { value: 'ارز' } });
    expect(invoice.queryByRole('button', { name: /R-900/ })).not.toBeInTheDocument();
    fireEvent.click(invoice.getByRole('button', { name: /R-100/ }));
    expect(search).toHaveFocus();
    expect(invoice.getByLabelText('cost 1')).toHaveValue(12);
    expect(invoice.getByLabelText('quantity 1')).toHaveValue(null);
    fireEvent.change(invoice.getByLabelText('cost 1'), { target: { value: '15.25' } });
    expect(invoice.queryByRole('button', { name: /R-100/ })).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'r-200' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(invoice.getByLabelText('cost 2')).toHaveValue(0);
    fireEvent.change(search, { target: { value: 's-100' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(invoice.getByLabelText('cost 3')).toHaveValue(0);
    fireEvent.change(invoice.getByLabelText('quantity 1'), { target: { value: '4.25' } });
    expect(invoice.getByLabelText('cost 1')).toHaveValue(15.25);
    expect(fetchPurchaseMeta).toHaveBeenCalledTimes(1);
    expect(processPurchase).not.toHaveBeenCalled();
  });

  it('submits only entered quantities with the invoice override or approved zero', async () => {
    const { search, invoice } = await openInvoice();
    for (const code of ['r-100', 'r-200', 's-100']) {
      fireEvent.change(search, { target: { value: code } });
      fireEvent.keyDown(search, { key: 'Enter' });
    }
    fireEvent.change(invoice.getByLabelText('cost 1'), { target: { value: '15.25' } });
    fireEvent.change(invoice.getByLabelText('quantity 1'), { target: { value: '2' } });
    fireEvent.change(invoice.getByLabelText('quantity 2'), { target: { value: '3' } });
    fireEvent.click(invoice.getByRole('button', { name: 'save', exact: true }));
    await waitFor(() => expect(processPurchase).toHaveBeenCalledWith(expect.objectContaining({
      p_branch_id: 'branch-a',
      p_supplier_id: 'vendor',
      p_total: 30.5,
      p_items: [
        { raw_material_id: 'raw-a', unit_name: 'kg', quantity: 2, unit_cost: 15.25 },
        { raw_material_id: 'raw-b', unit_name: 'kg', quantity: 3, unit_cost: 0 },
      ],
    })));
  });

  it('starts quantity entry and uses arrows only between selected raw rows', async () => {
    const { search, invoice } = await openInvoice();
    fireEvent.change(search, { target: { value: 'r-100' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    fireEvent.click(invoice.getByRole('button', { name: 'add', exact: true }));
    fireEvent.change(search, { target: { value: 'r-200' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    const first = invoice.getByLabelText('quantity 1');
    const last = invoice.getByLabelText('quantity 3');
    fireEvent.click(invoice.getByRole('button', { name: 'إدخال الكميات' }));
    expect(first).toHaveFocus();
    fireEvent.change(first, { target: { value: '3' } });
    expect(fireEvent.keyDown(first, { key: 'ArrowDown' })).toBe(false);
    expect(last).toHaveFocus();
    fireEvent.change(last, { target: { value: '6' } });
    expect(fireEvent.keyDown(last, { key: 'ArrowDown' })).toBe(false);
    expect(last).toHaveFocus();
    expect(last).toHaveValue(6);
    fireEvent.keyDown(last, { key: 'ArrowUp' });
    expect(first).toHaveFocus();
    expect(first).toHaveValue(3);
    const price = invoice.getByLabelText('cost 1');
    price.focus();
    expect(fireEvent.keyDown(price, { key: 'ArrowDown' })).toBe(true);
    expect(price).toHaveFocus();
  });
});
