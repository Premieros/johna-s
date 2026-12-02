export type SidebarOrder = {
  groups: string[];
  links: Record<string, string[]>;
};

type SidebarStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const EMPTY_SIDEBAR_ORDER: SidebarOrder = { groups: [], links: {} };
const storageKey = (userId: string) => `johnas:sidebar-order:v1:${encodeURIComponent(userId)}`;

function ids(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 100))].slice(0, 250);
}

export function readSidebarOrder(storage: SidebarStorage | undefined, userId: string): SidebarOrder {
  if (!storage || !userId) return EMPTY_SIDEBAR_ORDER;
  try {
    const stored = storage.getItem(storageKey(userId));
    if (!stored || stored.length > 50_000) return EMPTY_SIDEBAR_ORDER;
    const value = JSON.parse(stored) as SidebarOrder | null;
    if (!value || typeof value !== 'object') return EMPTY_SIDEBAR_ORDER;
    return {
      groups: ids(value.groups),
      links: Object.fromEntries(Object.entries(value.links ?? {}).slice(0, 30).map(([group, values]) => [group, ids(values)])),
    };
  } catch {
    return EMPTY_SIDEBAR_ORDER;
  }
}

export function writeSidebarOrder(storage: SidebarStorage | undefined, userId: string, order: SidebarOrder | null): boolean {
  if (!storage || !userId) return false;
  try {
    if (order) storage.setItem(storageKey(userId), JSON.stringify(order));
    else storage.removeItem(storageKey(userId));
    return true;
  } catch {
    return false;
  }
}

/** Keep valid saved IDs, append new IDs in their canonical order, and discard obsolete IDs. */
export function fullSidebarOrder(defaultIds: readonly string[], storedIds: readonly string[] = []): string[] {
  const remaining = new Set(defaultIds);
  return [...storedIds.filter((id) => remaining.delete(id)), ...remaining];
}

export function visibleSidebarOrder(defaultIds: readonly string[], storedIds: readonly string[], visibleIds: readonly string[]): string[] {
  const visible = new Set(visibleIds);
  return fullSidebarOrder(defaultIds, storedIds).filter((id) => visible.has(id));
}

/** Swap only two visible entries. Permission-hidden entries keep their saved positions. */
export function moveSidebarEntry(
  defaultIds: readonly string[],
  storedIds: readonly string[],
  visibleIds: readonly string[],
  id: string,
  delta: -1 | 1,
): string[] | null {
  const full = fullSidebarOrder(defaultIds, storedIds);
  const visible = visibleSidebarOrder(defaultIds, storedIds, visibleIds);
  const index = visible.indexOf(id);
  const next = index + delta;
  if (index < 0 || next < 0 || next >= visible.length) return null;
  const fromSlot = full.indexOf(id);
  const toSlot = full.indexOf(visible[next]);
  [full[fromSlot], full[toSlot]] = [full[toSlot], full[fromSlot]];
  return full;
}
