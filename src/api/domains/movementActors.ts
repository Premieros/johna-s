import { rpc } from '../rpc';
import type { ApiResult } from '../types';

export type MovementActorSource =
  | 'expenses' | 'sales' | 'purchases' | 'treasury_transactions'
  | 'customer_payments' | 'supplier_payments' | 'warehouse_transfers'
  | 'stock_counts' | 'purchase_requests' | 'rfqs' | 'waste_entries'
  | 'journal_entries' | 'inventory_ledger' | 'purchase_receipts' | 'audit_log' | 'shifts';

export interface MovementActorRow {
  row_id: string;
  actors: Record<string, string | null>;
}

export const movementActors = {
  getLabels(p: { p_source: MovementActorSource; p_ids: string[] }, signal?: AbortSignal): ApiResult<MovementActorRow[]> {
    return rpc<MovementActorRow[]>('get_movement_actor_labels', p, signal);
  },
};
