import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RawStockHealthPage } from '@/features/inventory/pages/RawStockHealthPage';
import type { RawStockHealthReport } from '@/api/domains/inventory';

const fixture = vi.hoisted(() => ({ branch: 'branch-a' as string | null, allowed: true, user: 'user-a', api: vi.fn() }));
vi.mock('@/context/LanguageContext', () => ({ useLanguage: () => ({ lang: 'en' }) }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: fixture.user } }) }));
vi.mock('@/lib/useBranchFilter', () => ({ useBranchFilter: () => fixture.branch }));
vi.mock('@/lib/permissions', () => ({ useCan: () => (permission: string) => fixture.allowed || permission !== 'history.unlimited' }));
vi.mock('@/api/domains/inventory', () => ({ inventory: { getRawStockHealth: fixture.api } }));

const response = (branch: string, count = 1) => ({
  error: null,
  data: { branch_id: branch, from: '2026-11-03', to: '2026-12-02',
    rows: Array.from({length: count}, (_, index) => ({
      id: `material-${index}`, name: `Flour ${index}`, code: 'FL', on_hand: 3,
      unit: 'kg', net_issued: 9, cover_days: 10,
    })) } satisfies RawStockHealthReport,
});

beforeEach(() => {
  fixture.branch = 'branch-a'; fixture.allowed = true; fixture.user = 'user-a'; fixture.api.mockReset();
});

describe('Johna’s raw stock health screen', () => {
  it('does no background report queries, runs only on demand, and bounds the next page to 50', async () => {
    fixture.api.mockResolvedValueOnce(response('branch-a',51)).mockResolvedValueOnce(response('branch-a'));
    render(<RawStockHealthPage />);
    expect(fixture.api).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Run report' }));
    expect((await screen.findAllByText('Flour 0')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Flour 50')).not.toBeInTheDocument();
    expect(fixture.api.mock.calls[0][0]).toEqual({ p_branch_id: 'branch-a', p_mode: 'cover', p_offset: 0 });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(fixture.api.mock.calls[1][0]).toEqual({ p_branch_id: 'branch-a', p_mode: 'cover', p_offset: 50 }));
    expect(await screen.findByText('2026-11-03 — 2026-12-02')).toBeVisible();
  });

  it('blocks missing full history / branch; avoids showing stale data after scope change', async () => {
    fixture.branch = null;
    const { rerender } = render(<RawStockHealthPage />);
    expect(screen.getByRole('button', { name: 'Run report' })).toBeDisabled();
    fixture.allowed = false;
    rerender(<RawStockHealthPage />);
    expect(screen.getByRole('alert')).toHaveTextContent('full history access');
    expect(fixture.api).not.toHaveBeenCalled();
    fixture.allowed = true;
    fixture.branch = 'branch-a';
    let resolve!: (value: ReturnType<typeof response>) => void;
    fixture.api.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    rerender(<RawStockHealthPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Run report' }));
    const signal = fixture.api.mock.calls[0][1] as AbortSignal;
    fixture.branch = 'branch-b';
    rerender(<RawStockHealthPage />);
    expect(signal.aborted).toBe(true);
    await act(async () => resolve(response('branch-a')));
    expect(screen.queryByText('Flour 0')).not.toBeInTheDocument();
    expect(fixture.api).toHaveBeenCalledTimes(1);
  });

  it('never shows partial coverage when the safe input cap is exceeded', async () => {
    fixture.api.mockResolvedValue({ data: null, error: { message: 'RAW_STOCK_HEALTH_VOLUME_LIMIT' } });
    render(<RawStockHealthPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Run report' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No partial result is shown');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});
