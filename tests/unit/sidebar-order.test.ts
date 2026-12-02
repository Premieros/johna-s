import { describe, expect, it } from 'vitest';
import { EMPTY_SIDEBAR_ORDER, fullSidebarOrder, moveSidebarEntry, readSidebarOrder, visibleSidebarOrder, writeSidebarOrder } from '@/core/navigation/sidebarOrder';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

describe('Johna’s sidebar order', () => {
  it('persists separate preferences per authenticated user and resets just that user', () => {
    const storage = memoryStorage();
    const cashier = { groups: ['inventory', 'operations'], links: { inventory: ['stock-counts', 'inventory'] } };
    const manager = { groups: ['finance'], links: { finance: ['journal', 'treasury'] } };
    expect(writeSidebarOrder(storage, 'cashier-id', cashier)).toBe(true);
    expect(readSidebarOrder(storage, 'cashier-id')).toEqual(cashier);
    expect(readSidebarOrder(storage, 'manager-id')).toEqual(EMPTY_SIDEBAR_ORDER);
    expect(writeSidebarOrder(storage, 'manager-id', manager)).toBe(true);
    expect(writeSidebarOrder(storage, 'cashier-id', null)).toBe(true);
    expect(readSidebarOrder(storage, 'cashier-id')).toEqual(EMPTY_SIDEBAR_ORDER);
    expect(readSidebarOrder(storage, 'manager-id')).toEqual(manager);
  });

  it('never reads or writes guest state and degrades safely when browser storage is blocked', () => {
    const storage = memoryStorage();
    expect(writeSidebarOrder(storage, '', { groups: ['operations'], links: {} })).toBe(false);
    expect(readSidebarOrder(storage, '')).toEqual(EMPTY_SIDEBAR_ORDER);
    expect(writeSidebarOrder(undefined, 'id', null)).toBe(false);
    expect(readSidebarOrder(undefined, 'id')).toEqual(EMPTY_SIDEBAR_ORDER);
    storage.setItem('johnas:sidebar-order:v1:id', '{broken');
    expect(readSidebarOrder(storage, 'id')).toEqual(EMPTY_SIDEBAR_ORDER);
  });

  it('keeps stable IDs, drops removed entries, and appends newly available items in default order', () => {
    expect(fullSidebarOrder(['sales', 'inventory', 'purchases', 'journal'], ['inventory', 'retired', 'inventory', 'sales']))
      .toEqual(['inventory', 'sales', 'purchases', 'journal']);
  });

  it('moves visible siblings only, keeping hidden permissions from leaking or changing order', () => {
    const ids = ['a', 'hidden', 'b', 'new'];
    const saved = moveSidebarEntry(ids, [], ['a', 'b', 'new'], 'b', -1)!;
    expect(saved).toEqual(['b', 'hidden', 'a', 'new']);
    expect(visibleSidebarOrder(ids, saved, ['a', 'b', 'new'])).toEqual(['b', 'a', 'new']);
    expect(visibleSidebarOrder(ids, saved, ids)).toEqual(['b', 'hidden', 'a', 'new']);
    expect(moveSidebarEntry(ids, saved, ['a', 'b', 'new'], 'hidden', 1)).toBeNull();
    expect(moveSidebarEntry(ids, saved, ['a', 'b', 'new'], 'b', -1)).toBeNull();
    expect(moveSidebarEntry(ids, saved, ['a', 'b', 'new'], 'different-group', 1)).toBeNull();
  });
});
