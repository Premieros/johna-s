import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fetchActiveOrders, EMPTY_POS_REALTIME } from '../services/posOrders';
import { posRealtimeEventMatchesWatchedOrders, subscribePosRealtime } from '../services/posRealtime';
import { mergeItemTransferSnapshot } from '../utils/itemTransfer';
import type { PosItemTransferSnapshot, PosRealtimeData } from '../types';

const SNAPSHOT_REFRESH_MIN_INTERVAL_MS = 2_000;

export interface UsePosRealtimeResult {
  data: PosRealtimeData;
  loading: boolean;
  error: string;
  applyTransferSnapshot: (snapshot: PosItemTransferSnapshot) => void;
}

type Scope = { branchId: string };
const emptyState = (scope: Scope) => ({ scope, data: EMPTY_POS_REALTIME, loading: !!scope.branchId, error: '' });

export function usePosRealtime(branchId: string): UsePosRealtimeResult {
  const scope = useMemo<Scope>(() => ({ branchId }), [branchId]);
  const [state, setState] = useState(() => emptyState(scope));
  const activeScopeRef = useRef<Scope | null>(null);
  const generationRef = useRef(0);
  const inFlightRef = useRef(false);
  const trailingRefreshRef = useRef(false);
  const loadCyclePromiseRef = useRef<Promise<void> | null>(null);
  const watchedOrderIdsRef = useRef<Set<string>>(new Set());
  const visibleItemIdsRef = useRef<Set<string>>(new Set());
  const mutationRevisionRef = useRef(0);
  const eventRefreshTimerRef = useRef<number | null>(null);
  const lastReadStartedAtRef = useRef(0);
  const mountedRef = useRef(false);

  const isCurrent = useCallback((requestedScope: Scope, generation: number) =>
    mountedRef.current && activeScopeRef.current === requestedScope && generationRef.current === generation, []);

  const load = useCallback((requestedScope: Scope, generation: number): Promise<void> => {
    if (!requestedScope.branchId || !isCurrent(requestedScope, generation) ||
        (typeof document !== 'undefined' && document.hidden)) return Promise.resolve();

    // A kitchen send/order update can emit several Realtime events together.
    // Return the same in-flight promise when coalescing so branch-change loading
    // cannot finish before the queued snapshot for the new branch completes.
    if (inFlightRef.current && loadCyclePromiseRef.current) {
      trailingRefreshRef.current = true;
      return loadCyclePromiseRef.current;
    }

    inFlightRef.current = true;
    const cycle = (async () => {
      let targetScope = requestedScope;
      let targetGeneration = generation;
      try {
        while (targetScope.branchId && isCurrent(targetScope, targetGeneration)) {
          trailingRefreshRef.current = false;
          lastReadStartedAtRef.current = Date.now();
          const revision = mutationRevisionRef.current;
          const readScope = targetScope;
          const readGeneration = targetGeneration;
          try {
            const snapshot = await fetchActiveOrders(readScope.branchId);
            if (isCurrent(readScope, readGeneration) && revision === mutationRevisionRef.current) {
              watchedOrderIdsRef.current = new Set(snapshot.watchedOrderIds);
              visibleItemIdsRef.current = new Set(snapshot.orderItems.map((item) => item.id));
              setState(current => current.scope === readScope && isCurrent(readScope, readGeneration) && revision === mutationRevisionRef.current
                ? { ...current, data: snapshot, error: '' } : current);
            }
          } catch (err) {
            if (isCurrent(readScope, readGeneration) && revision === mutationRevisionRef.current) {
              setState(current => current.scope === readScope && isCurrent(readScope, readGeneration) && revision === mutationRevisionRef.current
                ? { ...current, error: err instanceof Error ? err.message : String(err) } : current);
            }
          }

          const nextScope = activeScopeRef.current;
          if (!trailingRefreshRef.current || !mountedRef.current || !nextScope?.branchId || document.hidden) break;
          // Same-generation events keep the existing backpressure. A branch
          // transition (including A→B→A) must finish its own fresh read.
          if (readScope === nextScope && readGeneration === generationRef.current) break;
          targetScope = nextScope;
          targetGeneration = generationRef.current;
        }
      } finally {
        inFlightRef.current = false;
        const nextScope = activeScopeRef.current;
        const nextGeneration = generationRef.current;
        if (trailingRefreshRef.current && mountedRef.current && nextScope?.branchId && !document.hidden && eventRefreshTimerRef.current === null) {
          eventRefreshTimerRef.current = window.setTimeout(() => {
            if (!isCurrent(nextScope, nextGeneration)) return;
            eventRefreshTimerRef.current = null;
            void load(nextScope, nextGeneration);
          }, Math.max(150, SNAPSHOT_REFRESH_MIN_INTERVAL_MS - (Date.now() - lastReadStartedAtRef.current)));
        }
      }
    })();

    loadCyclePromiseRef.current = cycle;
    void cycle.finally(() => {
      if (loadCyclePromiseRef.current === cycle) loadCyclePromiseRef.current = null;
    });
    return cycle;
  }, [isCurrent]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    activeScopeRef.current = scope;
    const generation = ++generationRef.current;
    trailingRefreshRef.current = false;
    watchedOrderIdsRef.current = new Set();
    visibleItemIdsRef.current = new Set();
    setState(emptyState(scope));
    let unsubscribe: (() => void) | undefined;

    if (scope.branchId) {
      void load(scope, generation).finally(() => {
        if (isCurrent(scope, generation)) setState(current => current.scope === scope && isCurrent(scope, generation) ? { ...current, loading: false } : current);
      });
      const scheduleRefresh = () => {
        if (!isCurrent(scope, generation) || eventRefreshTimerRef.current !== null) return;
        eventRefreshTimerRef.current = window.setTimeout(() => {
          if (!isCurrent(scope, generation)) return;
          eventRefreshTimerRef.current = null;
          void load(scope, generation);
        }, Math.max(150, SNAPSHOT_REFRESH_MIN_INTERVAL_MS - (Date.now() - lastReadStartedAtRef.current)));
      };
      unsubscribe = subscribePosRealtime({
        branchId: scope.branchId,
        onEvent: scheduleRefresh,
        shouldRefresh: (event) => isCurrent(scope, generation) &&
          posRealtimeEventMatchesWatchedOrders(event, watchedOrderIdsRef.current, visibleItemIdsRef.current),
      });
    }
    return () => {
      mountedRef.current = false;
      activeScopeRef.current = null;
      generationRef.current += 1;
      trailingRefreshRef.current = false;
      if (eventRefreshTimerRef.current !== null) {
        window.clearTimeout(eventRefreshTimerRef.current);
        eventRefreshTimerRef.current = null;
      }
      unsubscribe?.();
    };
  }, [scope, load, isCurrent]);

  const applyTransferSnapshot = useCallback((snapshot: PosItemTransferSnapshot) => {
    const generation = generationRef.current;
    if (!isCurrent(scope, generation) || !scope.branchId || !snapshot.orders.length || snapshot.orders.some((order) => order.branch_id !== scope.branchId)) return;
    mutationRevisionRef.current += 1;
    setState(current => {
      if (current.scope !== scope || !isCurrent(scope, generation)) return current;
      const next = mergeItemTransferSnapshot(current.data, snapshot, scope.branchId);
      watchedOrderIdsRef.current = new Set(next.watchedOrderIds);
      visibleItemIdsRef.current = new Set(next.orderItems.map((item) => item.id));
      return { ...current, data: next };
    });
  }, [scope, isCurrent]);

  // Never publish stale branch data (or its error/loading flag) during the
  // render before the committed branch-change effect.
  const visible = state.scope === scope ? state : emptyState(scope);
  return { data: visible.data, loading: visible.loading, error: visible.error, applyTransferSnapshot };
}
