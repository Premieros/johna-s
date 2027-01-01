/**
 * Background & Triggered Offline Sync Engine
 * Watches network online/offline transitions, runs batch sync of queued sales/orders,
 * handles conflict prevention and emits sync progress/events.
 */

import { pos as posApi, supabase } from '@/api';
import { FISCAL_OFFLINE_DATE_REQUIRED, isFiscalOfflineDateRequired } from './fiscalOfflineBoundary';
import {
  getAllOfflineSales,
  updateOfflineSaleStatus,
  scheduleOfflineSaleRetry,
  blockOfflineSale,
  removeOfflineSale,
  getPendingSalesCount,
  subscribeToQueueChanges,
  type OfflineSaleQueueItem,
} from './offlineStorage';

export interface SyncStatus {
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  lastSyncTime: string | null;
  lastError: string | null;
  syncedRecentlyCount: number;
}

type SyncSubscriber = (status: SyncStatus) => void;

type SaleSyncResponse = {
  success?: boolean;
  sale_id?: string;
  error?: string;
  detail?: string;
  reconciled?: boolean;
};

type OwnedOfflineSaleQueueItem = OfflineSaleQueueItem & {
  created_by_user_id?: string;
};

class OfflineSyncEngine {
  private isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
  private isSyncing = false;
  private pendingCount = 0;
  private lastSyncTime: string | null = null;
  private lastError: string | null = null;
  private syncedRecentlyCount = 0;
  private subscribers: Set<SyncSubscriber> = new Set();
  private timer: number | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => this.handleOnlineChange(true));
      window.addEventListener('offline', () => this.handleOnlineChange(false));
    }
    subscribeToQueueChanges((pendingCount) => {
      this.pendingCount = pendingCount;
      this.emit();
    });
  }

  public init() {
    void this.refreshPendingCount();
    // Auto-sync every 30 seconds if online
    if (typeof window !== 'undefined') {
      this.timer = window.setInterval(() => {
        if (this.isOnline && !this.isSyncing) {
          void this.syncAll();
        }
      }, 30000);
    }
  }

  public destroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public subscribe(cb: SyncSubscriber): () => void {
    this.subscribers.add(cb);
    cb(this.getStatus());
    return () => {
      this.subscribers.delete(cb);
    };
  }

  public getStatus(): SyncStatus {
    return {
      isOnline: this.isOnline,
      isSyncing: this.isSyncing,
      pendingCount: this.pendingCount,
      lastSyncTime: this.lastSyncTime,
      lastError: this.lastError,
      syncedRecentlyCount: this.syncedRecentlyCount,
    };
  }

  private emit() {
    const status = this.getStatus();
    this.subscribers.forEach((cb) => {
      try {
        cb(status);
      } catch (e) {
        console.error('[OfflineSyncEngine] Subscriber error:', e);
      }
    });
  }

  private handleOnlineChange(online: boolean) {
    this.isOnline = online;
    this.emit();
    if (online) {
      void this.syncAll({ force: true });
    }
  }

  public async refreshPendingCount() {
    this.pendingCount = await getPendingSalesCount();
    this.emit();
  }

  private async resolveReplayWarehouse(item: OfflineSaleQueueItem): Promise<string | null> {
    const existingWarehouseId = String(item.payload.p_warehouse_id || '').trim();
    if (existingWarehouseId) return existingWarehouseId;

    const branchId = String(item.payload.p_branch_id || '').trim();
    if (!branchId) return null;

    const orderId = String(item.payload.p_order_id || '').trim();
    if (orderId) {
      try {
        const { data, error } = await supabase
          .from('orders')
          .select('inventory_warehouse_id')
          .eq('id', orderId)
          .eq('branch_id', branchId)
          .maybeSingle();
        if (error) return null;
        return String((data as { inventory_warehouse_id?: string | null } | null)?.inventory_warehouse_id || '').trim() || null;
      } catch {
        return null;
      }
    }

    try {
      const { data, error } = await supabase
        .from('warehouses')
        .select('id,is_default,created_at')
        .eq('branch_id', branchId)
        .eq('is_active', true)
        .order('is_default', { ascending: false })
        .order('created_at', { ascending: true })
        .order('id', { ascending: true });
      if (error) return null;
      const rows = (data as { id: string }[] | null) || [];
      return rows[0]?.id || null;
    } catch {
      return null;
    }
  }

  private async reconcileCommittedSale(item: OfflineSaleQueueItem, replay?: Parameters<typeof posApi.processSaleIdempotent>[0]): Promise<SaleSyncResponse | null> {
    const branchId = String(item.payload.p_branch_id || '');
    const paidAmount = Number(item.payload.p_paid_amount);
    const paymentMethod = String(item.payload.p_payment_method || '');
    const invoiceNumber = String(item.payload.p_invoice_number || item.invoice_number || '');

    if (!branchId || !Number.isFinite(paidAmount) || !paymentMethod) return null;
    try {
      let original=replay;
      if(!original){
        const warehouseId=await this.resolveReplayWarehouse(item);
        if(warehouseId)original={...item.payload,p_warehouse_id:warehouseId,p_client_operation_key:String(item.payload.p_client_operation_key||item.client_id||item.id)} as Parameters<typeof posApi.processSaleIdempotent>[0];
      }
      if(original){
        const {data,error}=await posApi.processOfflineSaleIdempotent({...original,p_reconcile_only:true});
        const exact=data as SaleSyncResponse|null;
        if(!error&&exact?.success===true&&exact.sale_id)return exact;
        // Only an absent original key may fall back to the legacy
        // cashier-scoped invoice reader, never a conflicting or unknown key.
        if(error||!isFiscalOfflineDateRequired(exact?.error))return null;
      }
    }catch{return null;}
    if (!invoiceNumber.startsWith('INV-OFF-')) {
      return null;
    }

    try {
      const { data, error } = await posApi.reconcileOfflineSale({
        p_invoice_number: invoiceNumber,
        p_branch_id: branchId,
        p_paid_amount: paidAmount,
        p_payment_method: paymentMethod,
      });
      if (error) return null;
      const result = data as SaleSyncResponse | null;
      return result?.success === true && Boolean(result.sale_id) ? result : null;
    } catch {
      return null;
    }
  }

  public async syncAll(options: { force?: boolean } = {}): Promise<{ successCount: number; failedCount: number }> {
    if (!this.isOnline || this.isSyncing) {
      return { successCount: 0, failedCount: 0 };
    }

    const items = await getAllOfflineSales();
    const now = Date.now();
    // Automatic sync respects bounded backoff and leaves blocked/dead-letter
    // rows quiet. A manual/reconnect force pass may retry them after the operator
    // has corrected the underlying condition.
    const pendingItems = items.filter((item) => {
      if (item.status === 'synced') return false;
      if (options.force) return true;
      if (item.status === 'blocked' || item.status === 'dead_letter') return false;
      if (!item.next_retry_at) return true;
      const nextRetryAt = Date.parse(item.next_retry_at);
      return !Number.isFinite(nextRetryAt) || nextRetryAt <= now;
    });

    if (pendingItems.length === 0) {
      // "Nothing eligible right now" is not the same as "queue empty".
      // Backoff/blocked/dead-letter rows remain operator-visible until they are
      // explicitly reconciled or removed.
      this.pendingCount = await getPendingSalesCount();
      this.emit();
      return { successCount: 0, failedCount: 0 };
    }

    this.isSyncing = true;
    this.lastError = null;
    this.emit();

    // The same authenticated user who created an offline financial action must
    // be the one who replays/reconciles it. Otherwise process_sale would record
    // cashier_id = auth.uid() for the user who happened to log in later on the
    // shared terminal, corrupting operator attribution.
    let currentUserId: string | null = null;
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (!sessionError) currentUserId = sessionData.session?.user?.id || null;
    } catch {
      currentUserId = null;
    }

    if (!currentUserId) {
      this.isSyncing = false;
      this.lastError = 'AUTH_REQUIRED_OFFLINE_SYNC';
      this.emit();
      return { successCount: 0, failedCount: 0 };
    }

    let successCount = 0;
    let failedCount = 0;

    for (const item of pendingItems) {
      const originatingUserId = (item as OwnedOfflineSaleQueueItem).created_by_user_id || null;
      if (!originatingUserId || originatingUserId !== currentUserId) {
        const ownerError = originatingUserId ? 'OFFLINE_SALE_OWNER_MISMATCH' : 'OFFLINE_SALE_OWNER_MISSING';
        failedCount++;
        this.lastError = ownerError;
        if (isFiscalOfflineDateRequired(item.error)) await blockOfflineSale(item.id, FISCAL_OFFLINE_DATE_REQUIRED);
        else await blockOfflineSale(item.id, ownerError);
        continue;
      }

      // A manual/reconnect check is read-only after a fiscal date refusal.
      // The original authenticated cashier and durable sale ID still apply.
      if (isFiscalOfflineDateRequired(item.error)) {
        const reconciled = await this.reconcileCommittedSale(item);
        if (reconciled?.success && reconciled.sale_id) {
          await removeOfflineSale(item.id);
          successCount++;
          this.syncedRecentlyCount++;
        } else {
          failedCount++;
          this.lastError = FISCAL_OFFLINE_DATE_REQUIRED;
          await blockOfflineSale(item.id, FISCAL_OFFLINE_DATE_REQUIRED);
        }
        continue;
      }
      try {
        await updateOfflineSaleStatus(item.id, 'syncing');

        // Offline capture intentionally does not invent a warehouse. Once back
        // online, resolve the linked order's pinned inventory warehouse, or the
        // branch's deterministic active default for a direct sale, before any
        // financial write. Missing warehouse stays fail-closed in the outbox.
        const warehouseId = await this.resolveReplayWarehouse(item);
        if (!warehouseId) throw new Error('WAREHOUSE_REQUIRED_OFFLINE_SYNC');
        const replayPayload = {
          ...item.payload,
          p_warehouse_id: warehouseId,
          p_client_operation_key: String(
            item.payload.p_client_operation_key || item.client_id || item.id,
          ),
        } as unknown as Parameters<typeof posApi.processSaleIdempotent>[0];

        // Call the authoritative sale RPC. A sync is confirmed only by an
        // explicit success=true plus a durable sale_id; null/undefined data is
        // never treated as success.
        const { data, error } = await posApi.processOfflineSaleIdempotent({...replayPayload,p_reconcile_only:false});
        const res = data as SaleSyncResponse | null;

        let confirmed = !error && res?.success === true && Boolean(res.sale_id);
        if (!confirmed) {
          // If the response was lost after COMMIT (or a retry hit the unique
          // invoice guard), reconcile by the offline invoice key before retrying.
          const reconciled = await this.reconcileCommittedSale(item,replayPayload);
          confirmed = Boolean(reconciled?.success && reconciled.sale_id);
        }

        if (!confirmed) {
          const fiscalRefusal = [error?.message,res?.detail,res?.error].some(isFiscalOfflineDateRequired);
          const message = fiscalRefusal ? FISCAL_OFFLINE_DATE_REQUIRED : error?.message || res?.detail || res?.error || 'Offline sale was not confirmed by the server';
          throw new Error(message);
        }

        // Successfully synced/reconciled -> delete from queue.
        await removeOfflineSale(item.id);
        successCount++;
        this.syncedRecentlyCount++;
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : 'Sync failed';
        console.warn('[OfflineSyncEngine] Failed syncing item:', item.id, err);
        failedCount++;
        this.lastError = errorMsg;
        if (isFiscalOfflineDateRequired(errorMsg)) {
          await blockOfflineSale(item.id, FISCAL_OFFLINE_DATE_REQUIRED);
        } else {
          await scheduleOfflineSaleRetry(item.id, errorMsg);
        }
      }
    }

    this.isSyncing = false;
    this.lastSyncTime = new Date().toISOString();
    this.pendingCount = await getPendingSalesCount();
    this.emit();

    return { successCount, failedCount };
  }
}

export const offlineSyncEngine = new OfflineSyncEngine();
offlineSyncEngine.init();
