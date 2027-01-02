import type { PosItemTransferResult } from '../types';
import { useMemo, useRef, useState, useCallback } from 'react';
import { supabase, type SplitTenderInput } from '@/api';
import * as api from '@/api';
import { useLanguage } from '@/context/LanguageContext';
import { useToast } from '@/components/Toast';
import { cartToItems, type ItemPayload } from '../utils/cart';
import { createSaleOperationKey, nextInvoiceNumber, processSaleForOrder, type ProcessSalePayload } from '../services/payment';
import type { OrderSettlementPreview } from '../services/settlementPreview';
import { useScopedSettlementPreview } from './useScopedSettlementPreview';
import { APPROVED_FIXED_THERMAL_WIDTH_MM, buildReceiptFixedTemplate, buildReceiptHtml, buildReceiptThermalText, openPrintWindow, ReceiptPrintApprovalError, type ReceiptData } from '../utils/printing';
import { enqueueCloudOpenOrderPrint } from '../services/cloudPrint';
import { ORDER_TYPE_KEY } from '../utils/orderTypes';
import { resolveOrderBindingForSave } from '../utils/orderBinding';
import { usePosPermissions } from './usePosPermissions';
import {
  usePosOrder as usePosOrderBase,
  type ActiveShiftInfo,
  type UsePosOrderInput,
} from './usePosOrderBase';

export type { ActiveShiftInfo, UsePosOrderInput } from './usePosOrderBase';

// New phase-specific diagnostics retain only known, non-identifying codes.
// No raw errors, message text, order/customer identifiers or receipt data are added.
function posDiagnostic(action: string, failure: unknown) {
  const source = typeof failure === 'object' && failure !== null
    ? (failure as { code?: unknown; error?: unknown })
    : null;
  const candidate = source?.code || source?.error || failure;
  const code = typeof candidate === 'string' ? candidate : '';
  const expected = [
    'TARGET_TABLE_OCCUPIED', 'ORDER_CLOSED', 'ORDER_NOT_EDITABLE', 'ORDER_NOT_FOUND',
    'SHIFT_NOT_OPEN', 'BRANCH_REQUIRED', 'FORBIDDEN', 'PERMISSION_DENIED',
    'MANAGER_APPROVAL_REQUIRED', 'KITCHEN_WAREHOUSE_MISMATCH',
  ];
  if (expected.includes(code)) return { action, source: code, issueKind: 'expected' as const };
  const technical = [
    'NETWORK_ERROR', 'TIMEOUT_ERROR', 'TRANSACTION_FAILED', 'DATABASE_ERROR',
    'DATA_API_ERROR', 'DISCOUNT_APPLY_FAILED', 'DISCOUNT_VERIFICATION_FAILED',
    'PRINT_WINDOW_UNAVAILABLE',
  ];
  if (technical.includes(code) || /^PGRST[0-9]{3}$/.test(code)) {
    return { action, source: code, issueKind: 'technical' as const };
  }
  if (['23503', '23505', '42501', '42703', '42P01', '40P01', '40001', '57014'].includes(code)) {
    return { action, source: `SQLSTATE_${code}`, issueKind: 'technical' as const };
  }
  if (failure instanceof Error && ['TypeError', 'ReferenceError', 'RangeError', 'SyntaxError'].includes(failure.name)) {
    return { action, source: `JS_${failure.name.toUpperCase()}`, issueKind: 'technical' as const };
  }
  return { action, source: 'CLIENT_ERROR', issueKind: 'technical' as const };
}


/**
 * POS wrapper for unconditional quantity sell-through.
 *
 * Stock quantity is informational/accounting state, not a saleability gate.
 * Physical raw-material deduction remains server-owned at send_to_kitchen and
 * may take inventory negative according to the established inventory contract.
 * Configuration, branch, permission, shift and order-state checks remain intact.
 */
export function usePosOrder(input: UsePosOrderInput) {
  const sellThroughInput = useMemo<UsePosOrderInput>(() => ({
    ...input,
    rawShortageOnly: Object.fromEntries(input.products.map((product) => [product.id, true])),
  }), [input]);

  const base = usePosOrderBase(sellThroughInput);
  const { t, lang } = useLanguage();
  const isAr = lang === 'ar';
  const { show } = useToast();
  const perms = usePosPermissions();
  const [offlineCompleting, setOfflineCompleting] = useState(false);
  const fallbackMutationLockRef = useRef(false);
  const saleMutationLockRef = base.mutationLockRef || fallbackMutationLockRef;
  const pendingSaleRef = useRef<{payload:ProcessSalePayload; payments?:SplitTenderInput[]; preview:OrderSettlementPreview; receipt:ReceiptData; scope:object} | null>(null);
  const directDiscountDirtyOrderRef = useRef<string | null>(null);
  const saleAttemptRef = useRef<{ fingerprint: string; operationKey: string } | null>(null);
  const { preview: settlementPreview, load: loadScopedSettlementPreview, clear: clearSettlementPreview, isCurrent: isCurrentSettlementPreview } = useScopedSettlementPreview(base.activeOrderId, input.branchId);
  const [settlementReceipt, setSettlementReceipt] = useState<ReceiptData | null>(null);
  const [settlementReceiptSaleId, setSettlementReceiptSaleId] = useState<string | null>(null);
  const [settlementReceiptOrderCompleted, setSettlementReceiptOrderCompleted] = useState<boolean | null>(null);
  const [openCheckPrintLockedOrderId, setOpenCheckPrintLockedOrderId] = useState<string | null>(null);
  const receiptWorkspace = useMemo(() => ({
    orderId: base.activeOrderId, branchId: input.branchId, orderNumber: base.activeOrderNumber,
    tableId: base.tableId, loadedTableId: base.activeTable?.id, customerId: base.customerId, guestCount: base.guestCount, tableName: base.activeTable?.name, tableBranch: base.activeTable?.branch_id,
    orderType: base.orderType, loading: base.orderLoading, cart: base.cart,
  }), [base.activeOrderId, input.branchId, base.activeOrderNumber, base.tableId, base.activeTable?.id, base.customerId, base.guestCount, base.activeTable?.name, base.activeTable?.branch_id, base.orderType, base.orderLoading, base.cart]);
  const receiptWorkspaceRef = useRef(receiptWorkspace);
  receiptWorkspaceRef.current = receiptWorkspace;


  const findCartSource = useCallback((item: ItemPayload) => {
    const wanted = [...(item.modifier_option_ids || [])].sort().join(',');
    return base.cart.find((entry) => {
      if (entry.product.id !== item.product_id) return false;
      const ids = [...(entry.modifier_option_ids || entry.modifiers?.flatMap((m) => m.id ? [m.id] : []) || [])]
        .sort()
        .join(',');
      return ids === wanted && (entry.item_note || '') === (item.notes || '');
    }) || base.cart.find((entry) => entry.product.id === item.product_id);
  }, [base.cart]);

  const buildSettlementReceipt = useCallback((
    preview: OrderSettlementPreview,
    invoice: string,
    paid: number,
    payments: Array<{ payment_method: string; amount: number }> = [],
  ): ReceiptData => ({
    invoice,
    branchName: input.branchName,
    items: preview.items.map((item) => {
      const source = findCartSource(item);
      return {
        name: source
          ? [source.product.name, source.modifiers?.map((m) => m.name).join(' · ')].filter(Boolean).join(' — ')
          : item.product_id,
        qty: Number(item.quantity),
        price: Number(item.unit_price),
        total: Number(item.total),
      };
    }),
    subtotal: preview.subtotal,
    discount: preview.discount_amount,
    tax: preview.tax_amount,
    total: preview.total,
    paid,
    change: Math.max(paid - preview.total, 0),
    date: new Date().toISOString(),
    customerName: input.customers.find((c) => c.id === base.customerId)?.name || '',
    orderNumber: base.activeOrderNumber || undefined,
    tableName: base.activeTable?.name || undefined,
    orderTypeLabel: t(ORDER_TYPE_KEY[base.orderType]),
    guestCount: base.guestCount || undefined,
    operatorName: null,
    payments: payments.map((payment) => ({
      method: payment.payment_method,
      amount: Number(payment.amount || 0),
    })),
  }), [base.activeOrderNumber, base.activeTable?.name, base.customerId, base.guestCount, base.orderType, findCartSource, input.branchName, input.customers, t]);

  const saveOpenOrderSnapshot = useCallback(async (): Promise<boolean> => {
    if (!base.activeOrderId || !perms.canEditOrder) return true;

    const { data: currentOrder, error: currentOrderError } = await supabase
      .from('orders')
      .select('status')
      .eq('id', base.activeOrderId)
      .eq('branch_id', input.branchId)
      .maybeSingle();

    if (currentOrderError) {
      show(currentOrderError.message, 'error', { source: currentOrderError, action: 'pos_settlement_order_read', branchId: input.branchId, entityType: 'order', entityId: base.activeOrderId });
      return false;
    }

    const status = (currentOrder as { status?: 'open' | 'held' | 'completed' | 'cancelled' } | null)?.status;
    if (status !== 'open' && status !== 'held') {
      if (status === 'completed' || status === 'cancelled') {
        if (receiptWorkspaceRef.current === receiptWorkspace) {
          clearSettlementPreview();
          base.resetWorkspace();
        }
      }
      show(isAr ? 'الطلب لم يعد مفتوحًا للتحصيل' : 'The order is no longer open for settlement', 'error');
      return false;
    }

    const binding = resolveOrderBindingForSave({
      activeOrderId: base.activeOrderId,
      orderType: base.orderType,
      tableId: base.tableId,
      activeTableId: base.activeTable?.id ?? null,
    });
    const { data, error } = await api.floorPlan.updateOrder({
      p_order_id: base.activeOrderId,
      p_order_type: binding.orderType,
      p_table_id: binding.tableId,
      p_customer_id: base.customerId || null,
      p_guest_count: base.guestCount,
      p_notes: base.orderNotes || null,
      p_items: cartToItems(base.cart),
      p_subtotal: base.subtotal,
      p_discount_amount: base.discountValue,
      p_discount_type: base.discountType === 'percent' ? 'percent' : 'amount',
      p_tax_amount: base.taxAmount,
      p_total: base.total,
      p_status: status,
    });

    const result = data as { success?: boolean; error?: string; detail?: string } | null;
    if (error || !result?.success) {
      show(error?.message || result?.detail || result?.error || (isAr ? 'تعذر حفظ الإضافات قبل التحصيل' : 'Could not save order additions before settlement'), 'error', posDiagnostic('pos_settlement_additions_save', error ?? result));
      return false;
    }

    return true;
  }, [base, clearSettlementPreview, input.branchId, isAr, perms.canEditOrder, receiptWorkspace, show]);

  const loadSettlementPreview = useCallback(async (saveSnapshot: boolean): Promise<OrderSettlementPreview | null> => {
    if (!base.activeOrderId) return null;
    if (saveSnapshot && !(await saveOpenOrderSnapshot())) return null;

    const { preview, error, diagnostic } = await loadScopedSettlementPreview();
    // A superseded or closed checkout read must not open another order checkout.
    if (!preview && !error) return null;
    if (error || !preview?.has_payable_items) {
      const code = diagnostic && typeof diagnostic === 'object' && 'error' in diagnostic ? diagnostic.error : null;
      if (['ORDER_NOT_EDITABLE', 'ORDER_CLOSED', 'ORDER_CANCELLED'].includes(String(code)) && receiptWorkspaceRef.current === receiptWorkspace) {
        clearSettlementPreview();
        base.resetWorkspace();
      }
      show(error || (isAr ? 'لا توجد أصناف مرسلة للمطبخ جاهزة للتحصيل' : 'No sent kitchen items are ready for settlement'), 'error', { source: diagnostic, action: 'pos_settlement_preview', branchId: input.branchId, entityType: 'order', entityId: base.activeOrderId });
      return null;
    }

    if (preview.unsent_quantity > 0) {
      show(isAr ? 'لا يمكن التحصيل أو طباعة الحساب قبل إرسال جميع الأصناف للمطبخ أو حذف غير المرسل.' : 'Send all items to the kitchen or remove unsent items before payment or printing.', 'error', { source: 'ORDER_NOT_FULLY_SENT', action: 'pos_settlement_preview', branchId: input.branchId, entityType: 'order', entityId: base.activeOrderId });
      return null;
    }

    return preview;
  }, [base, clearSettlementPreview, input.branchId, isAr, loadScopedSettlementPreview, receiptWorkspace, saveOpenOrderSnapshot, show]);

  const applyApprovedDiscount = useCallback(async (
    type: 'amount' | 'percent', amount: number, requestId: string,
  ): Promise<void> => {
    if (saleMutationLockRef.current) throw new Error('PAYMENT_IN_PROGRESS');
    if (!base.activeOrderId) {
      base.setDiscountType(type);
      base.setDiscountAmount(amount);
      return;
    }
    saleMutationLockRef.current = true;
    setOfflineCompleting(true);
    try {
      const preview = await loadSettlementPreview(false);
      if (!preview?.order_id) throw new Error('SETTLEMENT_PREVIEW_UNAVAILABLE');
      const monetary = Math.round((type === 'percent' ? preview.subtotal * amount / 100 : amount) * 100) / 100;
      const { data, error } = await api.floorPlan.setCheckoutDiscount({
        p_order_id: preview.order_id,
        p_discount_amount: monetary,
        p_approval_request_id: requestId,
      });
      const result = data as { success?: boolean; error?: string } | null;
      if (error || !result?.success) throw new Error(error?.message || result?.error || 'DISCOUNT_APPLY_FAILED');
      if (!isCurrentSettlementPreview(preview)) throw new Error('SETTLEMENT_PREVIEW_SCOPE_MISMATCH');
      const refreshed = await loadSettlementPreview(false);
      if (!refreshed || refreshed.discount_amount !== monetary) throw new Error('DISCOUNT_PREVIEW_MISMATCH');
      base.setDiscountType('amount');
      base.setDiscountAmount(monetary);
      base.setPaidAmount(refreshed.total);
    } finally {
      saleMutationLockRef.current = false;
      setOfflineCompleting(false);
    }
  }, [base, loadSettlementPreview, isCurrentSettlementPreview, saleMutationLockRef]);

  const transferOrderToTable = useCallback(async (
    targetOrderId: string,
    _fromTableId: string,
    toTableId: string,
  ): Promise<boolean> => {
    if (saleMutationLockRef.current) return false;
    try {
      const { data, error } = await supabase.rpc('transfer_order_to_table', {
        p_order_id: targetOrderId,
        p_target_table_id: toTableId,
      });

      if (error) {
        show(error.message, 'error', posDiagnostic('pos_order_transfer', error));
        return false;
      }

      const result = data as { success?: boolean; error?: string; detail?: string } | null;
      if (!result?.success) {
        const message = result?.error === 'TARGET_TABLE_OCCUPIED'
          ? (isAr ? 'الطاولة المستهدفة عليها طلب نشط بالفعل.' : 'The target table already has an active order.')
          : result?.detail || result?.error || (isAr ? 'تعذر تحويل الطلب' : 'Order transfer failed');
        show(message, 'error', posDiagnostic('pos_order_transfer', result));
        return false;
      }

      if (base.activeOrderId === targetOrderId) base.setTableId(toTableId);
      show(isAr ? 'تم تحويل الطلب إلى الطاولة الجديدة بنجاح' : 'Order transferred successfully', 'success');
      return true;
    } catch (error) {
      show(error instanceof Error ? error.message : (isAr ? 'تعذر تحويل الطلب' : 'Order transfer failed'), 'error', posDiagnostic('pos_order_transfer', error));
      return false;
    }
  }, [base.activeOrderId, base.setTableId, isAr, show, saleMutationLockRef]);

  const loadPaymentPreview = useCallback(async (): Promise<OrderSettlementPreview | null> => {
    let preview = await loadSettlementPreview(false);
    if (!preview?.order_id || !isCurrentSettlementPreview(preview)) return null;
    // A direct discount edited inside checkout must be durable before payment.
    // Cashier-approved discounts are already persisted by applyApprovedDiscount.
    if (perms.canDiscount && directDiscountDirtyOrderRef.current === preview.order_id) {
      const intendedDiscount = Math.round((base.discountType === 'percent'
        ? preview.subtotal * base.discountAmount / 100 : base.discountAmount) * 100) / 100;
      // An explicit confirmation also reauthorizes the same saved value.
      const saved = await api.floorPlan.setCheckoutDiscount({
        p_order_id: preview.order_id,
        p_discount_amount: intendedDiscount,
        p_approval_request_id: null,
      });
      if (saved.error || !saved.data?.success) {
        show(saved.error?.message || saved.data?.error || 'DISCOUNT_APPLY_FAILED', 'error', posDiagnostic('pos_settlement_discount_save', saved.error ?? saved.data ?? 'DISCOUNT_APPLY_FAILED'));
        return null;
      }
      preview = await loadSettlementPreview(false);
      if (!preview || preview.discount_amount !== intendedDiscount) {
        show(isAr ? 'تعذر تأكيد الخصم؛ لم يتم تحصيل الطلب' : 'Discount verification failed; payment was not taken', 'error', posDiagnostic('pos_settlement_discount_verify', 'DISCOUNT_VERIFICATION_FAILED'));
        return null;
      }
    }
    directDiscountDirtyOrderRef.current = null;
    return preview;
  }, [base, isAr, isCurrentSettlementPreview, loadSettlementPreview, perms.canDiscount, show]);

  const setCheckoutOpen = useCallback((open: boolean) => {
    if (!open) {
      clearSettlementPreview();
      base.setCheckoutOpen(false);
      return;
    }

    const hasMatchingPending = pendingSaleRef.current?.payload.p_order_id === base.activeOrderId && pendingSaleRef.current?.payload.p_branch_id === input.branchId;
    if (!hasMatchingPending && base.blockKnownTerminalOrder?.()) return;

    if (!base.activeOrderId) {
      base.setCheckoutOpen(true);
      return;
    }

    void (async () => {
      const preview = await loadPaymentPreview();
      if (!preview) return;
      base.setPaidAmount(base.paymentMethod === 'credit' ? 0 : preview.total);
      base.setCheckoutOpen(true);
    })();
  }, [base, clearSettlementPreview, loadPaymentPreview, input.branchId]);

  const completeSale = useCallback(async (payments?: SplitTenderInput[]): Promise<boolean> => {
    const explicitlyOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    const hasMatchingPending = pendingSaleRef.current?.payload.p_order_id === base.activeOrderId && pendingSaleRef.current?.payload.p_branch_id === input.branchId;
    if ((explicitlyOffline || !hasMatchingPending) && base.blockKnownTerminalOrder?.()) return false;

    if (explicitlyOffline) {
      if (payments) { show(isAr ? 'الدفع المقسّم يتطلب اتصالًا بالإنترنت' : 'Split payment requires an online connection', 'error'); return false; }
      if (saleMutationLockRef.current || base.cart.length === 0 || base.completing || offlineCompleting) return false;
      if (!input.branchId) {
        show(isAr ? 'اختر الفرع أولاً' : 'Select a branch first', 'error');
        return false;
      }
      if (!input.activeShift?.id) {
        show(isAr ? 'يجب وجود وردية مفتوحة' : 'An open shift is required', 'error');
        return false;
      }

      // Hold a synchronous mutex before the first await; React's completing
      // state is not synchronous enough to stop a same-tick duplicate submit.
      saleMutationLockRef.current = true;
      setOfflineCompleting(true);
      try {
        const invoiceNumber = await nextInvoiceNumber();
        const paidAmountToUse = base.paymentMethod === 'credit' ? 0 : base.paidAmount || base.total;
        const itemsPayload = cartToItems(base.cart);
        const binding = resolveOrderBindingForSave({
          activeOrderId: base.activeOrderId,
          orderType: base.orderType,
          tableId: base.tableId,
          activeTableId: base.activeTable?.id ?? null,
        });
        const attemptFingerprint = JSON.stringify({
          mode: 'offline',
          branchId: input.branchId,
          shiftId: input.activeShift.id,
          customerId: base.customerId || null,
          subtotal: base.subtotal,
          discountValue: base.discountValue,
          discountType: base.discountType,
          taxAmount: base.taxAmount,
          total: base.total,
          paidAmountToUse,
          paymentMethod: base.paymentMethod,
          items: itemsPayload,
          orderType: binding.orderType,
          tableId: binding.tableId,
          orderId: base.activeOrderId,
          guestCount: base.guestCount,
        });
        if (!saleAttemptRef.current || saleAttemptRef.current.fingerprint !== attemptFingerprint) {
          saleAttemptRef.current = {
            fingerprint: attemptFingerprint,
            operationKey: createSaleOperationKey(),
          };
        }
        const { result, error, diagnostic } = await processSaleForOrder({
          p_client_operation_key: saleAttemptRef.current.operationKey,
          p_invoice_number: invoiceNumber,
          p_branch_id: input.branchId,
          p_shift_id: input.activeShift.id,
          p_warehouse_id: null,
          p_customer_id: base.customerId || null,
          p_salesperson_id: null,
          p_subtotal: base.subtotal,
          p_discount_amount: base.discountValue,
          p_discount_type: base.discountType === 'percent' ? 'percent' : 'amount',
          p_tax_amount: base.taxAmount,
          p_bonus_amount: 0,
          p_total: base.total,
          p_paid_amount: paidAmountToUse,
          p_payment_method: base.paymentMethod,
          p_status: 'completed',
          p_items: itemsPayload,
          p_order_type: binding.orderType,
          p_table_id: binding.tableId,
          p_order_id: base.activeOrderId,
          p_guest_count: base.guestCount,
        });

        if (error || !result?.success || !result.offline || !result.pending_sync) {
          show(error || result?.detail || result?.error || (isAr ? 'تعذر حفظ البيع دون اتصال بأمان' : 'Could not safely queue the offline sale'), 'error', { source: diagnostic, action: 'pos_sale_submit', branchId: input.branchId });
          return false;
        }

        saleAttemptRef.current = null;
        base.resetWorkspace();
        show(
          isAr
            ? 'تم حفظ العملية محليًا كمعلّقة للمزامنة. لم يتم تسجيل البيع أو الدفع نهائيًا بعد.'
            : 'Saved locally as pending sync. The sale/payment is not final until the server confirms it.',
          'warning',
        );
        return true;
      } finally {
        saleMutationLockRef.current = false;
        setOfflineCompleting(false);
      }
    }

    if (!base.activeOrderId) {
      const completed = await base.completeSale(payments);
      if (completed) {
        setSettlementReceipt(null);
        setSettlementReceiptSaleId(null);
        setSettlementReceiptOrderCompleted(null);
      }
      return completed;
    }
    if (saleMutationLockRef.current) return false;
    if (!input.branchId || !input.activeShift?.id) {
      show(isAr ? 'يجب اختيار فرع وفتح وردية قبل التحصيل' : 'Select a branch and open a shift before settlement', 'error');
      return false;
    }

    saleMutationLockRef.current = true;
    setOfflineCompleting(true);
    try {
      // Re-read authoritative sent items and pinned warehouse at confirmation.
      const previous = pendingSaleRef.current;
      const retry = previous?.payload.p_order_id === base.activeOrderId && previous.payload.p_branch_id === input.branchId ? previous : null;
      const preview = retry?.preview || await loadPaymentPreview();
      if (!preview) return false;

      const invoiceNumber = retry?.payload.p_invoice_number || await nextInvoiceNumber();
      if ((!retry && !isCurrentSettlementPreview(preview)) || receiptWorkspaceRef.current !== receiptWorkspace) return false;
      const paidAmountToUse = base.paymentMethod === 'credit' ? 0 : (base.paidAmount || preview.total);
      const binding = resolveOrderBindingForSave({
        activeOrderId: base.activeOrderId,
        orderType: base.orderType,
        tableId: base.tableId,
        activeTableId: base.activeTable?.id ?? null,
      });
      const attemptFingerprint = JSON.stringify({
        mode: 'linked',
        branchId: input.branchId,
        shiftId: input.activeShift.id,
        warehouseId: preview.warehouse_id || null,
        customerId: base.customerId || null,
        subtotal: preview.subtotal,
        discountAmount: preview.discount_amount,
        taxAmount: preview.tax_amount,
        total: preview.total,
        paidAmountToUse,
        paymentMethod: base.paymentMethod,
        items: preview.items,
        orderType: binding.orderType,
        tableId: binding.tableId,
        orderId: base.activeOrderId,
        guestCount: base.guestCount, payments,
      });
      if (!saleAttemptRef.current || saleAttemptRef.current.fingerprint !== attemptFingerprint) {
        saleAttemptRef.current = {
          fingerprint: attemptFingerprint,
          operationKey: createSaleOperationKey(),
        };
      }
      const attempt = retry || {
        payload: {
        p_client_operation_key: saleAttemptRef.current.operationKey,
        p_invoice_number: invoiceNumber,
        p_branch_id: input.branchId,
        p_shift_id: input.activeShift.id,
        p_warehouse_id: preview.warehouse_id || null,
        p_customer_id: base.customerId || null,
        p_salesperson_id: null,
        p_subtotal: preview.subtotal,
        p_discount_amount: preview.discount_amount,
        p_discount_type: 'amount',
        p_tax_amount: preview.tax_amount,
        p_bonus_amount: 0,
        p_total: preview.total,
        p_paid_amount: paidAmountToUse,
        p_payment_method: base.paymentMethod,
        p_status: 'completed',
        p_items: preview.items,
        p_order_type: binding.orderType,
        p_table_id: binding.tableId,
        p_order_id: base.activeOrderId,
        p_guest_count: base.guestCount,
      },
        payments: payments?.map(entry=>({...entry})), preview,
        receipt: buildSettlementReceipt(preview,invoiceNumber,paidAmountToUse), scope:receiptWorkspace,
      };
      pendingSaleRef.current = attempt;
      const { result, error, diagnostic } = await processSaleForOrder(attempt.payload, attempt.payments);

      if (error || !result?.success) {
        if (result?.success === false) pendingSaleRef.current = null;
        // Refresh only an explicit rejection; transport failures can follow a
        // committed sale. Never resubmit a payment automatically.
        if (result?.success === false && result.error === 'KITCHEN_WAREHOUSE_MISMATCH') {
          clearSettlementPreview();
          const refreshed = await loadPaymentPreview();
          if (refreshed && isCurrentSettlementPreview(refreshed)) {
            base.setPaidAmount(base.paymentMethod === 'credit' ? 0 : refreshed.total);
            base.setCheckoutOpen(true);
          }
        }
        show(error || result?.detail || result?.error || (isAr ? 'تعذر تحصيل الأصناف المرسلة' : 'Could not settle sent items'), 'error', { source: diagnostic, action: 'pos_settlement_submit', branchId: input.branchId, entityType: 'order', entityId: base.activeOrderId });
        return false;
      }

      const extended = result as typeof result & {
        order_completed?: boolean;
        remaining_unsent_quantity?: number;
        sale_id?: string;
        invoice_number?: string;
        payments?: Array<{ payment_method: string; amount: number }>;
      };
      const confirmedInvoiceNumber = extended.invoice_number || invoiceNumber;
      pendingSaleRef.current = null;
      const receipt: ReceiptData = {...attempt.receipt,invoice:confirmedInvoiceNumber,saleId:extended.sale_id || undefined,
        payments:(extended.payments || []).map(entry=>({method:entry.payment_method,amount:Number(entry.amount || 0)}))};
      if (receiptWorkspaceRef.current !== attempt.scope) {
        show(t('saleCompleted'), 'success');
        return true;
      }
      setSettlementReceipt(receipt);
      setSettlementReceiptSaleId(extended.sale_id || null);
      setSettlementReceiptOrderCompleted(Boolean(extended.order_completed));
      clearSettlementPreview();
      base.setCheckoutOpen(false);
      base.setPaidAmount(0);
      // The sale is durable and the receipt state is now local. Only now may
      // the next checkout allocate a fresh logical operation identity.
      saleAttemptRef.current = null;

      // Payment is complete independently of the user's decision to print.
      if (receiptWorkspaceRef.current !== receiptWorkspace) return true;
      if (extended.order_completed) {
        base.resetWorkspace();
        show(t('saleCompleted'), 'success');
      } else {
        const remainingUnsent = Number(extended.remaining_unsent_quantity ?? preview.unsent_quantity ?? 0);
        show(
          isAr
            ? `تم تحصيل جزء من الطلب فقط ولم يتم إغلاقه. ما زال هناك ${remainingUnsent} من الأصناف غير المرسلة على الطلب.`
            : `Only part of the order was settled; the order is still open with ${remainingUnsent} unsent item(s).`,
          'warning',
        );
      }
      return true;
    } finally {
      saleMutationLockRef.current = false;
      setOfflineCompleting(false);
    }
  }, [base, buildSettlementReceipt, clearSettlementPreview, input.activeShift?.id, input.branchId, input.effSettings, isAr, isCurrentSettlementPreview, lang, loadPaymentPreview, offlineCompleting, show, t, receiptWorkspace, saleMutationLockRef]);

  const printPaidReceiptBusy = useRef(false);
  const printPaidReceipt = useCallback(async (fromSettlementHistory = false) => {
    if (!perms.canPrint || !input.effSettings || printPaidReceiptBusy.current) return;
    const receipt = fromSettlementHistory
      ? settlementReceipt
      : settlementReceiptSaleId ? settlementReceipt : base.receiptSaleId ? base.lastReceipt : null;
    if (!receipt?.saleId) return;
    printPaidReceiptBusy.current = true;
    try {
      const html = await buildReceiptHtml(receipt, input.effSettings, lang, isAr);
      if (!openPrintWindow(html, APPROVED_FIXED_THERMAL_WIDTH_MM)) {
        show(isAr ? 'تعذر فتح مسار الطباعة' : 'Could not open receipt printing', 'error', posDiagnostic('pos_paid_receipt_print', 'PRINT_WINDOW_UNAVAILABLE'));
      }
    } catch (error) {
      if (error instanceof ReceiptPrintApprovalError && error.code === 'REPRINT_APPROVAL_PENDING') {
        show(isAr ? 'إعادة الطباعة تنتظر موافقة المدير.' : 'Reprint is awaiting manager approval.', 'warning');
      } else {
        show(error instanceof Error ? error.message : String(error), 'error', posDiagnostic('pos_paid_receipt_print', error));
      }
    } finally {
      printPaidReceiptBusy.current = false;
    }
  }, [perms.canPrint, input.effSettings, settlementReceiptSaleId, settlementReceipt, base.receiptSaleId, base.lastReceipt, lang, isAr, show]);

  const printReceipt = useCallback(async () => {
    if (!input.effSettings) return;
    if (base.blockKnownTerminalOrder?.()) return;
    if (base.orderLoading || (base.activeOrderId && !base.activeOrderNumber)
      || (base.tableId && (base.activeTable?.id !== base.tableId || base.activeTable.branch_id !== input.branchId))) {
      show(isAr ? 'انتظر اكتمال تحميل بيانات الطلب والطاولة قبل الطباعة.' : 'Wait for the order and table details to finish loading before printing.', 'warning');
      return;
    }

    if (!base.activeOrderId) {
      if (settlementReceipt && base.cart.length === 0) {
        // The keyboard/header history route shares the explicit paid receipt's
        // authorization, pending approval handling and in-flight mutex.
        await printPaidReceipt(true);
        return;
      }
      await base.printReceipt();
      return;
    }

    if (!base.openCheckPrintStateReady && !perms.canReprint) return;
    if (openCheckPrintLockedOrderId === base.activeOrderId && !perms.canReprint) return;

    const preview = await loadSettlementPreview(false);
    // An active-order preview failure must never print a different, previously paid receipt.
    if (!preview || !isCurrentSettlementPreview(preview) || receiptWorkspaceRef.current !== receiptWorkspace) return;
    const receipt = buildSettlementReceipt(preview, base.activeOrderNumber!, 0);
    receipt.isOpenOrder = true;
    const text = buildReceiptThermalText(receipt, input.effSettings, lang, isAr);
    const template = buildReceiptFixedTemplate(receipt, input.effSettings, lang, isAr);
    const queued = await enqueueCloudOpenOrderPrint({
      orderId: base.activeOrderId,
      payload: {
        text,
        template,
        paperWidthMm: APPROVED_FIXED_THERMAL_WIDTH_MM,
        copies: 1,
      },
      idempotencyKey: `open-check:${base.activeOrderId}:${Date.now()}`,
    });
    if (!queued.accepted) {
      show(
        isAr
          ? `تعذر إرسال الحساب إلى محطة الكاشير: ${queued.error || 'PRINT_QUEUE_FAILED'}`
          : `Could not queue the open check to the cashier station: ${queued.error || 'PRINT_QUEUE_FAILED'}`,
        'error',
      );
      return;
    }
    setOpenCheckPrintLockedOrderId(base.activeOrderId);
    show(isAr ? 'تم إرسال الحساب إلى محطة طباعة الكاشير.' : 'Open check queued to the cashier print station.', 'success');
  }, [base, buildSettlementReceipt, input.effSettings, isAr, lang, loadSettlementPreview, openCheckPrintLockedOrderId, perms.canReprint, settlementReceipt, printPaidReceipt, isCurrentSettlementPreview, receiptWorkspace, input.branchId, show]);

  const settlementTotals = base.checkoutOpen && base.activeOrderId && settlementPreview
    ? {
        subtotal: settlementPreview.subtotal,
        discountValue: settlementPreview.discount_amount,
        taxAmount: settlementPreview.tax_amount,
        total: settlementPreview.total,
        change: Math.max(base.paidAmount - settlementPreview.total, 0),
      }
    : {
        subtotal: base.subtotal,
        discountValue: base.discountValue,
        taxAmount: base.taxAmount,
        total: base.total,
        change: base.change,
      };

  return {
    ...base,
    ...settlementTotals,
    setDiscountAmount: (amount: number) => {
      if (saleMutationLockRef.current) return;
      if (base.activeOrderId) directDiscountDirtyOrderRef.current = base.activeOrderId;
      base.setDiscountAmount(amount);
    },
    setDiscountType: (type: 'amount' | 'percent') => {
      if (saleMutationLockRef.current) return;
      if (base.activeOrderId) directDiscountDirtyOrderRef.current = base.activeOrderId;
      base.setDiscountType(type);
    },
    completing: base.completing || offlineCompleting,
    checkoutOpen: base.checkoutOpen,
    setCheckoutOpen,
    lastReceipt: settlementReceipt || base.lastReceipt,
    receiptSaleId: settlementReceiptSaleId || base.receiptSaleId,
    receiptOrderCompleted: settlementReceipt ? settlementReceiptOrderCompleted : true,
    openCheckPrintLocked: base.openCheckPrintLocked
      || (base.activeOrderId ? openCheckPrintLockedOrderId === base.activeOrderId : false),
    openCheckPrintStateReady: base.openCheckPrintStateReady,
    closeReceipt: () => {
      setSettlementReceiptSaleId(null);
      setSettlementReceiptOrderCompleted(null);
      base.closeReceipt();
    },
    applyItemsTransfer: (result: PosItemTransferResult) => {
      if (!base.applyItemsTransfer(result)) return;
      clearSettlementPreview();
      directDiscountDirtyOrderRef.current = null;
    },
    transferOrderToTable,
    completeSale,
    applyApprovedDiscount,
    printReceipt,
    printPaidReceipt,
  };
}

export type UsePosOrder = ReturnType<typeof usePosOrder>;

void (null as unknown as ActiveShiftInfo | UsePosOrderInput);
