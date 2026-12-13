import { describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
const m = vi.hoisted(() => ({ getLabels: vi.fn(), user: 'user-a' }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: m.user } }) }));
vi.mock('@/api/domains/movementActors', () => ({ movementActors: { getLabels: m.getLabels } }));
import { fetchMovementActors, useMovementActors } from '@/hooks/useMovementActors';

describe('movement actor display', () => {
  it('batches at most 100 IDs and deduplicates without requesting account data', async () => {
    m.getLabels.mockReset();
    m.getLabels.mockImplementation(async (p: {p_ids:string[]}) => ({data:p.p_ids.map(row_id => ({row_id,actors:{created_by:'Operator'}})),error:null}));
    const ids = Array.from({length:201},(_,i)=>String(i));
    const labels = await fetchMovementActors('expenses',[...ids,ids[0]]);
    expect(labels.size).toBe(201);
    expect(m.getLabels.mock.calls.map(c=>c[0].p_ids.length)).toEqual([100,100,1]);
  });
  it('shows names, distinguishes missing attribution, and never reuses another user scope', async () => {
    m.user='user-a';
    m.getLabels.mockReset();
    m.getLabels.mockResolvedValueOnce({data:[{row_id:'1',actors:{created_by:'Emaan',voided_by:null}}],error:null});
    const rows=[{id:'1'}];
    const { result, rerender } = renderHook(() => useMovementActors('expenses',rows));
    await waitFor(() => expect(result.current.label(rows[0],'created_by',true)).toBe('Emaan'));
    expect(result.current.label(rows[0],'voided_by',true)).toBe('غير مسجل');
    m.user='user-b';
    m.getLabels.mockResolvedValueOnce({data:[],error:null});
    rerender();
    expect(result.current.label(rows[0],'created_by',true)).not.toBe('Emaan');
    await waitFor(() => expect(result.current.label(rows[0],'created_by',true)).toBe('الاسم غير متاح'));
  });
});
