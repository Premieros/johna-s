import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePosRealtime } from '@/features/pos/hooks/usePosRealtime';
import type { PosRealtimeData } from '@/features/pos/types';

const mock = vi.hoisted(() => ({ fetch: vi.fn(), wake: new Map<string, () => void>() }));
const empty: PosRealtimeData = { orders: [], tables: [], orderItems: [], kitchenSends: [], watchedOrderIds: [] };
vi.mock('@/features/pos/services/posOrders', () => ({
  fetchActiveOrders: mock.fetch,
  EMPTY_POS_REALTIME: { orders: [], tables: [], orderItems: [], kitchenSends: [], watchedOrderIds: [] },
}));
vi.mock('@/features/pos/services/posRealtime', () => ({
  posRealtimeEventMatchesWatchedOrders: () => true,
  subscribePosRealtime: ({ branchId, onEvent }: { branchId: string; onEvent: () => void }) => {
    mock.wake.set(branchId, onEvent);
    return () => { mock.wake.delete(branchId); };
  },
}));

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(100_000);
  mock.fetch.mockReset().mockResolvedValue(empty); mock.wake.clear();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});
afterEach(() => { cleanup(); vi.useRealTimers(); delete (document as unknown as { hidden?: boolean }).hidden; });

it('bounds full snapshots during sustained notifications and retains the final refresh', async () => {
  const hook = renderHook(() => usePosRealtime('a'));
  await act(async () => {});
  for (let i = 0; i < 20; i++) {
    await act(async () => { mock.wake.get('a')?.(); await vi.advanceTimersByTimeAsync(500); });
  }
  expect(mock.fetch.mock.calls.length).toBeLessThanOrEqual(6);
  expect(mock.fetch.mock.calls.length).toBeGreaterThan(1);
  expect(hook.result.current.loading).toBe(false);
  await act(async () => { mock.wake.get('a')?.(); await vi.advanceTimersByTimeAsync(2_000); });
  expect(mock.fetch).toHaveBeenLastCalledWith('a');
});

it('finishes initial loading despite an event during a slow read, then refreshes once', async () => {
  let finish!: (value: PosRealtimeData) => void;
  mock.fetch.mockImplementationOnce(() => new Promise<PosRealtimeData>(resolve => { finish = resolve; }));
  const hook = renderHook(() => usePosRealtime('a'));
  await act(async () => { mock.wake.get('a')?.(); await vi.advanceTimersByTimeAsync(2_000); });
  expect(mock.fetch).toHaveBeenCalledTimes(1);
  await act(async () => { finish(empty); });
  expect(hook.result.current.loading).toBe(false);
  expect(mock.fetch).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(150); });
  expect(mock.fetch).toHaveBeenCalledTimes(2);
});

it('reads the new branch before ending its loading and never schedules work after unmount', async () => {
  let finish!: (value: PosRealtimeData) => void;
  mock.fetch.mockImplementationOnce(() => new Promise<PosRealtimeData>(resolve => { finish = resolve; }));
  const hook = renderHook(({ branch }) => usePosRealtime(branch), { initialProps: { branch: 'a' } });
  hook.rerender({ branch: 'b' });
  expect(hook.result.current.loading).toBe(true);
  await act(async () => { finish(empty); });
  expect(mock.fetch.mock.calls.map(args => args[0])).toEqual(['a', 'b']);
  expect(hook.result.current.loading).toBe(false);
  act(() => { mock.wake.get('b')?.(); });
  hook.unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(mock.fetch).toHaveBeenCalledTimes(2);
});


const snapshotFor = (branch: string, id: string): PosRealtimeData => ({
  ...empty,
  orders: [{ id, branch_id: branch, status: 'open' } as PosRealtimeData['orders'][number]],
  watchedOrderIds: [id],
});

it('never renders the prior branch snapshot or error under a newly selected branch or signout', async () => {
  const commits: Array<{ branch: string; ids: string[]; loading: boolean; error: string }> = [];
  mock.fetch.mockResolvedValueOnce(snapshotFor('a', 'a-order')).mockRejectedValueOnce(new Error('a-only-error'));
  const hook = renderHook(({ branch }) => {
    const state = usePosRealtime(branch);
    commits.push({ branch, ids: state.data.watchedOrderIds, loading: state.loading, error: state.error });
    return state;
  }, { initialProps: { branch: 'a' } });
  await act(async () => {});
  await act(async () => { mock.wake.get('a')?.(); await vi.advanceTimersByTimeAsync(2_000); });
  expect(hook.result.current.data.watchedOrderIds).toEqual(['a-order']);
  expect(hook.result.current.error).toBe('a-only-error');
  mock.fetch.mockResolvedValueOnce(snapshotFor('b', 'b-order'));
  hook.rerender({ branch: 'b' });
  await act(async () => {});
  expect(commits.filter(row => row.branch === 'b').every(row => !row.ids.includes('a-order') && row.error !== 'a-only-error')).toBe(true);
  expect(hook.result.current.data.watchedOrderIds).toEqual(['b-order']);
  hook.rerender({ branch: '' });
  expect(commits.filter(row => row.branch === '').every(row => row.ids.length === 0 && row.error === '' && !row.loading)).toBe(true);
});

it('does not start reads from a retired callback after branch switch, signout or unmount', async () => {
  const hook = renderHook(({ branch }) => usePosRealtime(branch), { initialProps: { branch: 'a' } });
  await act(async () => {});
  const wakeA = mock.wake.get('a')!;
  hook.rerender({ branch: 'b' });
  await act(async () => {});
  const wakeB = mock.wake.get('b')!;
  await act(async () => { wakeA(); await vi.advanceTimersByTimeAsync(5_000); });
  expect(mock.fetch.mock.calls.map(args => args[0])).toEqual(['a', 'b']);
  hook.rerender({ branch: '' });
  await act(async () => { wakeB(); await vi.advanceTimersByTimeAsync(5_000); });
  expect(mock.fetch.mock.calls.map(args => args[0])).toEqual(['a', 'b']);
  hook.unmount();
  await act(async () => { wakeA(); wakeB(); await vi.advanceTimersByTimeAsync(5_000); });
  expect(mock.fetch.mock.calls.map(args => args[0])).toEqual(['a', 'b']);
});

it('does not publish an old in-flight snapshot after A to B to A selection', async () => {
  let finishOld!: (value: PosRealtimeData) => void;
  let finishNew!: (value: PosRealtimeData) => void;
  mock.fetch.mockImplementationOnce(() => new Promise<PosRealtimeData>(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise<PosRealtimeData>(resolve => { finishNew = resolve; }));
  const hook = renderHook(({ branch }) => usePosRealtime(branch), { initialProps: { branch: 'a' } });
  hook.rerender({ branch: 'b' });
  hook.rerender({ branch: 'a' });
  await act(async () => { finishOld(snapshotFor('a', 'retired-order')); });
  expect(hook.result.current.data.watchedOrderIds).toEqual([]);
  expect(mock.fetch.mock.calls.map(args => args[0])).toEqual(['a', 'a']);
  expect(hook.result.current.loading).toBe(true);
  await act(async () => { finishNew(snapshotFor('a', 'fresh-order')); });
  expect(hook.result.current.data.watchedOrderIds).toEqual(['fresh-order']);
  expect(hook.result.current.loading).toBe(false);
});

it('ignores a late in-flight response with a retired queued callback after unmount', async () => {
  let finish!: (value: PosRealtimeData) => void;
  mock.fetch.mockImplementationOnce(() => new Promise<PosRealtimeData>(resolve => { finish = resolve; }));
  const hook = renderHook(() => usePosRealtime('a'));
  const wakeA = mock.wake.get('a')!;
  hook.unmount();
  await act(async () => { finish(snapshotFor('a', 'retired')); wakeA(); await vi.advanceTimersByTimeAsync(5_000); });
  expect(mock.fetch).toHaveBeenCalledTimes(1);
});

it('keeps an authoritative same-branch transfer result over an older in-flight refresh', async () => {
  let finish!: (value: PosRealtimeData) => void;
  mock.fetch.mockResolvedValueOnce(snapshotFor('a', 'original')).mockImplementationOnce(() => new Promise<PosRealtimeData>(resolve => { finish = resolve; }));
  const hook = renderHook(() => usePosRealtime('a'));
  await act(async () => {});
  await act(async () => { mock.wake.get('a')?.(); await vi.advanceTimersByTimeAsync(2_000); });
  const fresh = snapshotFor('a', 'replacement');
  act(() => hook.result.current.applyTransferSnapshot({
    orders: fresh.orders, orderItems: [], kitchenSends: [], tables: [], order_ids: ['original', 'replacement'],
  }));
  expect(hook.result.current.data.watchedOrderIds).toEqual(['replacement']);
  await act(async () => { finish(snapshotFor('a', 'original')); });
  expect(hook.result.current.data.watchedOrderIds).toEqual(['replacement']);
});

it('rejects a retired transfer callback after leaving and returning to the same branch', async () => {
  const hook = renderHook(({ branch }) => usePosRealtime(branch), { initialProps: { branch: 'a' } });
  await act(async () => {});
  const retired = hook.result.current.applyTransferSnapshot;
  hook.rerender({ branch: 'b' });
  hook.rerender({ branch: 'a' });
  await act(async () => {});
  const old = snapshotFor('a', 'retired-transfer');
  act(() => retired({ orders: old.orders, orderItems: [], kitchenSends: [], tables: [], order_ids: ['retired-transfer'] }));
  expect(hook.result.current.data.watchedOrderIds).toEqual([]);
});

it('discards a retired in-flight error when returning to the same branch', async () => {
  let fail!: (error: Error) => void;
  let finish!: (value: PosRealtimeData) => void;
  mock.fetch.mockImplementationOnce(() => new Promise<PosRealtimeData>((_, reject) => { fail = reject; }))
    .mockImplementationOnce(() => new Promise<PosRealtimeData>(resolve => { finish = resolve; }));
  const hook = renderHook(({ branch }) => usePosRealtime(branch), { initialProps: { branch: 'a' } });
  hook.rerender({ branch: 'b' });
  hook.rerender({ branch: 'a' });
  await act(async () => { fail(new Error('retired branch epoch error')); });
  expect(hook.result.current.error).toBe('');
  expect(hook.result.current.loading).toBe(true);
  await act(async () => { finish(snapshotFor('a', 'fresh-after-error')); });
  expect(hook.result.current.data.watchedOrderIds).toEqual(['fresh-after-error']);
  expect(hook.result.current.error).toBe('');
});
