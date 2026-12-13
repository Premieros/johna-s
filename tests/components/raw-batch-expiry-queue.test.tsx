import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PaginatedQueryOptions } from '@/hooks/usePaginatedRows';
import { InventoryBatchesPage } from '@/features/inventory/pages/InventoryBatchesPage';

const fixtures = vi.hoisted(() => ({
  branch: null as string | null,
  query: vi.fn<(opts: PaginatedQueryOptions) => void>(),
}));
vi.mock('@/context/LanguageContext', () => ({ useLanguage: () => ({ lang: 'en', t: (key: string) => key }) }));
vi.mock('@/lib/useBranchFilter', () => ({ useBranchFilter: () => fixtures.branch }));
vi.mock('@/hooks/usePaginatedRows', () => ({
  usePaginatedRows: (opts: PaginatedQueryOptions) => {
    fixtures.query(opts);
    return { rows: [], loading: false, total: 0, hasMore: false };
  },
}));

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); fixtures.branch = null; });

describe('Johna’s raw batch expiry queue', () => {
  it('does not scan all branches, and applies Cairo expiry, positive quantity and stable sorting before pagination', () => {
    vi.setSystemTime(new Date('2026-12-31T22:30:00Z'));
    const { rerender } = render(<InventoryBatchesPage />);
    const filter = screen.getByRole('combobox', { name: 'status' });
    expect(fixtures.query.mock.lastCall?.[0]).toMatchObject({ enabled: true, order: { column: 'created_at' } });
    fireEvent.change(filter, { target: { value: 'expiry_attention' } });
    expect(screen.getByText('Select a single branch to see lots needing attention.')).toBeVisible();
    expect(fixtures.query.mock.lastCall?.[0]).toMatchObject({ enabled: false });
    fixtures.branch = 'branch-b';
    rerender(<InventoryBatchesPage />);
    expect(fixtures.query.mock.lastCall?.[0]).toMatchObject({
      table: 'raw_material_batches', enabled: true, branch_id: 'branch-b',
      or: 'and(quantity.gt.0,expiry_date.lte.2027-01-31)',
      order: { column: 'expiry_date', ascending: true, tieBreaker: 'id' }, pageSize: 100,
    });
    fireEvent.change(filter, { target: { value: 'expired' } });
    expect(fixtures.query.mock.lastCall?.[0].or).toBeUndefined();
  });

  it('debounces server search for lot number, raw material name and warehouse name', async () => {
    fixtures.branch = 'branch-a';
    render(<InventoryBatchesPage />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Lot 205' } });
    expect(fixtures.query.mock.lastCall?.[0].search?.term).toBe('');
    await waitFor(() => expect(fixtures.query.mock.lastCall?.[0]).toMatchObject({
      branch_id: 'branch-a',
      search: { term: 'Lot 205', columns: ['batch_number'], relations: { search_material: ['name'], search_warehouse: ['name'] } },
    }));
  });
});
