import { userFacingErrorMessage } from '@/lib/userFacingError';
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { supabase, type SplitTenderInput } from '@/api';
import * as api from '@/api';
import { useLanguage } from '@/context/LanguageContext';
import { useAuth } from '@/context/AuthContext';
import { usePosPermissions } from './usePosPermissions';
import { useToast } from '@/components/Toast';
import { computePosTotals, computeLineDiscount, type PosPaymentMethod } from '@/lib/posMath';
import { logAudit } from '@/lib/audit';
import type { CartItem, Customer, DiningTable, Order, OrderItem, OrderType, Product, RpcResult, Settings } from '@/lib/types';
import { ORDER_TYPE_KEY } from '../utils/orderTypes';
import { resolveOrderBindingForSave } from '../utils/orderBinding';
import { cartLineKey, cartToItems, orderItemLineKey, orderItemsToCart, sameCartConfiguration } from '../utils/cart';
import { APPROVED_FIXED_THERMAL_WIDTH_MM, buildReceiptFixedTemplate, buildReceiptHtml, buildReceiptThermalText, buildKitchenTicketHtml, openPrintWindow, ReceiptPrintApprovalError, type ReceiptData } from '../utils/printing';
import { fetchOrderForWorkspace } from '../services/posOrders';
import { orderLoadDiagnostic } from '../utils/orderLoadDiagnostic';
import { sendOrderToKitchen } from '../services/kitchenHandoff';
import { enqueueCloudOpenOrderPrint, getCloudOpenOrderPrintState } from '../services/cloudPrint';
import { createSaleOperationKey, processSaleForOrder, nextInvoiceNumber, fetchBranchWarehouseId, type ProcessSalePayload } from '../services/payment';
import { applyItemTransferToCart } from '../utils/itemTransfer';
import type { PosItemTransferResult, KitchenSendItem, KitchenStationDispatchSummary } from '../types';

export interface ActiveShiftInfo {
  id: string;
  expected: number;
  opened_at: string;
  opening_amount: number;
}

export interface UsePosOrderInput {
  branchId: string;
  branchName: string;
  orderId: string | null;
  customers: Customer[];
  effSettings: Settings | null;
  activeShift: ActiveShiftInfo | null;
  products: Product[];
  stockMap: Record<string, number>;
  onlineMarkupPercent?: number;
  rawShortageOnly?: Record<string, boolean>;
  onInventoryChanged?: () => void;
}

interface PersistResult {
  ok: boolean;
  orderId: string | null;
  orderNumber: string | null;
}

const EMPTY_CART: CartItem[] = [];

const VALID_PAYMENT_METHODS: PosPaymentMethod[] = ['cash', 'card', 'transfer', 'credit'];

export function usePosOrder(input: UsePosOrderInput) {
  const { branchId, branchName, orderId, customers, effSettings, activeShift, onInventoryChanged } = input;
  const { t, lang } = useLanguage();
  const isAr = lang === 'ar';
  const { user } = useAuth();
  const perms = usePosPermissions();
  const { show } = useToast();

  const [cart, setCartState] = useState<CartItem[]>(EMPTY_CART);
  const cartRevisionRef = useRef(0);
  const setCart = useCallback<Dispatch<SetStateAction<CartItem[]>>>((next) => {
    cartRevisionRef.current += 1;
    setCartState(next);
  }, []);
  const workspaceFeedbackRef = useRef({ t, show, isAr });
  useEffect(() => { workspaceFeedbackRef.current = { t, show, isAr }; }, [t, show, isAr]);
  const [customerId, setCustomerId] = useState('');
  const [orderNotes, setOrderNotes] = useState('');
  const paymentTouched = useRef(false);
  const defaultPayment = VALID_PAYMENT_METHODS.includes(effSettings?.pos_default_payment_method as PosPaymentMethod)
    ? (effSettings?.pos_default_payment_method as PosPaymentMethod)
    : 'cash';
  const [paymentMethod, setPaymentMethod] = useState<PosPaymentMethod>(defaultPayment);
  const setPaymentMethodSafe = useCallback((m: PosPaymentMethod) => {
    paymentTouched.current = true;
    setPaymentMethod(m);
  }, []);
  const [discountAmount, setDiscountAmount] = useState(0);
  const [discountType, setDiscountType] = useState<'amount' | 'percent'>('amount');
  const [paidAmount, setPaidAmount] = useState(0);

  const [orderType, setOrderType] = useState<OrderType>('takeaway');
  const [frozenOnlineMarkup, setFrozenOnlineMarkup] = useState<number | null>(null);
  const [tableId, setTableId] = useState<string | null>(null);
  const [guestCount, setGuestCount] = useState<number | null>(null);
  const [activeOrderId, setActiveOrderId] = useState<string | null>(orderId);
  const transferScopeRef = useRef({ orderId: activeOrderId, branchId });
  transferScopeRef.current = { orderId: activeOrderId, branchId };
  const [activeOrderNumber, setActiveOrderNumber] = useState<string | null>(null);
  const [activeTable, setActiveTable] = useState<DiningTable | null>(null);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [completing, setCompleting] = useState(false);
  const saleMutationLockRef = useRef(false);
  const workspaceEpochRef = useRef(0);
  // A confirmed terminal update belongs only to this exact mounted workspace.
  // Keep the local cart (including unsaved additions), but do not retry a
  // known closed order or silently turn its cart into a new order.
  const persistenceIdentityRef = useRef({ orderId: activeOrderId, branchId, actorId: user?.id ?? null });
  const identity = persistenceIdentityRef.current;
  if (identity.orderId !== activeOrderId || identity.branchId !== branchId || identity.actorId !== (user?.id ?? null)) {
    persistenceIdentityRef.current = { orderId: activeOrderId, branchId, actorId: user?.id ?? null };
  }
  type TerminalPersistenceScope = { identity: typeof identity; epoch: number };
  const terminalScopeRef = useRef<TerminalPersistenceScope | null>(null);
  const [terminalScope, setTerminalScope] = useState<TerminalPersistenceScope | null>(null);
  const terminalMessage = isAr
    ? 'انتهى هذا الطلب ولم يكتمل الإجراء. الأصناف المحلية ما زالت موجودة؛ ارجع للطلبات الحالية أو ابدأ طلبًا جديدًا بعد مراجعتها.'
    : 'This order has ended; the action did not complete. Your local items are retained. Return to active orders or review them before starting a new order.';
  const knownTerminalOrder = terminalScope !== null && terminalScope.identity === persistenceIdentityRef.current && terminalScope.epoch === workspaceEpochRef.current;
  const blockKnownTerminalOrder = useCallback(() => {
    const blocked = terminalScopeRef.current;
    if (!blocked || blocked.identity !== persistenceIdentityRef.current || blocked.epoch !== workspaceEpochRef.current) return false;
    show(terminalMessage, 'warning');
    return true;
  }, [show, terminalMessage]);
  const rememberTerminalOrder = useCallback((scope: TerminalPersistenceScope, source: unknown, action: string) => {
    if (scope.identity !== persistenceIdentityRef.current || scope.epoch !== workspaceEpochRef.current || !scope.identity.actorId || !scope.identity.orderId) return;
    terminalScopeRef.current = scope;
    setTerminalScope(scope);
    show(terminalMessage, 'error', { source, action, branchId: scope.identity.branchId, entityType: 'order', entityId: scope.identity.orderId });
  }, [show, terminalMessage]);
  const pendingSaleRef = useRef<{payload: ProcessSalePayload; payments?: SplitTenderInput[]; receipt: ReceiptData; cartRevision:number} | null>(null);
  const saleAttemptRef = useRef<{ fingerprint: string; operationKey: string } | null>(null);
  const [orderLoading, setOrderLoading] = useState(false);
  const [kitchenSending, setKitchenSending] = useState(false);
  const [kitchenSentItems, setKitchenSentItems] = useState<KitchenSendItem[]>([]);
  const [kitchenDispatch, setKitchenDispatch] = useState<KitchenStationDispatchSummary | null>(null);
  const [lastReceipt, setLastReceipt] = useState<ReceiptData | null>(null);
  const [receiptSaleId, setReceiptSaleId] = useState<string | null>(null);
  const [openCheckPrintLocked, setOpenCheckPrintLocked] = useState(false);
  const [openCheckPrintStateReady, setOpenCheckPrintStateReady] = useState(orderId === null);

  const effCurrency = effSettings?.currency || 'EGP';

  const showReceiptPrintError = useCallback((error: unknown) => {
    if (error instanceof ReceiptPrintApprovalError && error.code === 'REPRINT_APPROVAL_PENDING') {
      show(
        isAr
          ? 'طلب إعادة الطباعة أُرسل للمدير أو ما زال قيد المراجعة. بعد الموافقة اضغط طباعة مرة أخرى.'
          : 'The reprint request was sent to the manager or is still pending. After approval, press Print again.',
        'success',
      );
      return;
    }
    show(
      error instanceof Error ? error.message : (isAr ? 'تعذر طباعة الإيصال' : 'Could not print the receipt'),
      'error',
    );
  }, [isAr, show]);

  useEffect(() => {
    if (paymentTouched.current) return;
    const dm = effSettings?.pos_default_payment_method as PosPaymentMethod;
    if (VALID_PAYMENT_METHODS.includes(dm)) setPaymentMethod(dm);
  }, [effSettings?.pos_default_payment_method]);

  useEffect(() => {
    workspaceEpochRef.current += 1;
    pendingSaleRef.current = null;
    setCartState(EMPTY_CART);
    setCustomerId('');
    setDiscountAmount(0);
    setPaidAmount(0);
    setOrderNotes('');
    setKitchenSentItems([]);
    setKitchenDispatch(null);
    setActiveOrderId(orderId);
    setTableId(null);
    setActiveOrderNumber(null);
    setActiveTable(null);
    setOpenCheckPrintLocked(false);
    setOpenCheckPrintStateReady(!orderId);
    if (!orderId) {
      setActiveOrderNumber(null);
      setTableId(null);
      setGuestCount(null);
      setOrderType('takeaway');
    setFrozenOnlineMarkup(null);
      setCart(EMPTY_CART);
      setOrderNotes('');
      return;
    }
    let cancelled = false;
    const requestedCartRevision = cartRevisionRef.current;
    const requestedWorkspaceEpoch = workspaceEpochRef.current;
    const requestedActorId = user?.id ?? null;
    setOrderLoading(true);

    void getCloudOpenOrderPrintState(orderId).then((printState) => {
      if (cancelled) return;
      setOpenCheckPrintLocked(printState.locked);
      setOpenCheckPrintStateReady(printState.known);
    });

    fetchOrderForWorkspace(orderId)
      .then(({ order, items, products: orderProducts }) => {
        if (cancelled) return;
        if (cartRevisionRef.current !== requestedCartRevision) {
          setOrderLoading(false);
          return;
        }
        if (!order) throw new Error('ORDER_NOT_FOUND');
        if (order.status !== 'open' && order.status !== 'held') {
          const feedback = workspaceFeedbackRef.current;
          feedback.show(feedback.isAr ? 'لا يمكن استئناف طلب منتهي' : 'Cannot resume a completed order', 'error');
          setActiveOrderId(null);
          setActiveOrderNumber(null);
          setOrderLoading(false);
          return;
        }
        setOrderType(order.order_type as OrderType);
        setTableId(order.table_id);
        setActiveTable(order.table?.id === order.table_id && order.table?.branch_id === branchId ? order.table : null);
        setActiveOrderId(order.id);
        setActiveOrderNumber(order.order_number);
        setGuestCount(order.guest_count);
        setCustomerId(order.customer_id || '');
        setDiscountType('amount');
        setDiscountAmount(Number(order.discount_amount || 0));
        setOrderNotes(order.notes || '');
        setFrozenOnlineMarkup(order.order_type === 'online' ? (order.online_markup_percent ?? null) : null);
        const hasEffectiveItems = items.some((item) => Number(item.quantity || 0) > 0);
        if (order.table_id && hasEffectiveItems) {
          supabase.from('dining_tables').select('status').eq('id', order.table_id).maybeSingle().then(({ data: tbl }) => {
            if (!cancelled && tbl && (tbl as { status: string }).status === 'vacant') {
              api.floorPlan.setTableStatus({ p_table_id: order.table_id as string, p_status: 'occupied' }).catch(() => {});
            }
          });
        }
        const cartItems = orderItemsToCart(items, orderProducts);
        setCartState(cartItems);
        const feedback = workspaceFeedbackRef.current;
        feedback.show(feedback.t('orderResumed'), 'success');
        setOrderLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const diagnostic = orderLoadDiagnostic(error);
        const terminal = diagnostic.context.issueKind === 'expected'
          && ['ORDER_CLOSED', 'ORDER_CANCELLED', 'ORDER_NOT_EDITABLE'].includes(diagnostic.context.source);
        const identity = persistenceIdentityRef.current;
        if (terminal) {
          // This is the same confirmed terminal refusal as a rejected update,
          // only observed earlier during hydration. Never retire a different
          // actor/order/branch or a workspace explicitly reset in the meantime.
          if (requestedWorkspaceEpoch !== workspaceEpochRef.current || identity.actorId !== requestedActorId) {
            setOrderLoading(false);
            return;
          }
          if (requestedActorId && identity.orderId === orderId && identity.branchId === branchId) {
            const scope = { identity, epoch: requestedWorkspaceEpoch };
            terminalScopeRef.current = scope;
            setTerminalScope(scope);
          }
          // The previous workspace was cleared at load start. Do not discard
          // local staging performed while this terminal result was in flight.
          if (cartRevisionRef.current === requestedCartRevision) setCartState(EMPTY_CART);
        } else {
          setCartState(EMPTY_CART);
        }
        setOrderLoading(false);
        workspaceFeedbackRef.current.show(diagnostic.message, 'error', diagnostic.context);
      });
    return () => { cancelled = true; };
  }, [orderId, branchId, user?.id, setCart]);

  useEffect(() => {
    if (!tableId) { setActiveTable(null); return; }
    if (activeTable?.id === tableId && activeTable.branch_id === branchId) return;
    let cancelled = false;
    supabase.from('dining_tables').select('*').eq('id', tableId).eq('branch_id', branchId).maybeSingle().then(({ data }) => {
      if (!cancelled) setActiveTable((data as DiningTable | null) || null);
    });
    return () => { cancelled = true; };
  }, [tableId, branchId, activeTable?.id, activeTable?.branch_id]);

  const effectiveOnlineMarkup = activeOrderId && frozenOnlineMarkup != null
    ? frozenOnlineMarkup : (input.onlineMarkupPercent ?? 0);
  const priceForOrder = useCallback((base: number) => orderType === 'online'
    ? Math.round((Math.max(0, base) * (1 + effectiveOnlineMarkup / 100) + Number.EPSILON) * 100) / 100
    : base, [orderType, effectiveOnlineMarkup]);

  const addToCart = useCallback((
    product: Product,
    quantity = 1,
    modifiers: NonNullable<CartItem['modifiers']> = [],
    discount = 0,
    modifierOptionIds: string[] = [],
    unitPrice?: number,
    itemNote?: string,
  ) => {
    if (product.staff_only && (orderType !== 'staff' || !perms.canOperateType('staff', null))) {
      show(isAr ? 'هذا الصنف مخصص لطلبات الموظفين فقط.' : 'This product is reserved for employee orders.', 'error');
      return;
    }
    // POS does not preflight stock; the server kitchen/sale RPC owns deduction.
    const incoming: CartItem = {
      product,
      unit_name: 'piece',
      quantity,
      unit_price: priceForOrder(unitPrice ?? product.sale_price),
      discount_amount: discount,
      bonus_quantity: 0,
      modifier_option_ids: modifierOptionIds,
      modifiers,
      item_note: itemNote,
    };
    setCart((prev) => {
      // Resumed order lines have an order_item_id while a freshly selected
      // product does not. Match by business configuration here so adding the
      // same product increments the persisted line instead of creating a
      // second identical line that can be re-sent to the kitchen.
      const existing = prev.find((i) => sameCartConfiguration(i, incoming));
      if (existing) {
        const existingKey = cartLineKey(existing);
        return prev.map((i) => cartLineKey(i) === existingKey
          ? { ...i, quantity: i.quantity + quantity }
          : i);
      }
      return [...prev, incoming];
    });
  }, [setCart, priceForOrder, orderType, perms, show, isAr]);

  const updateQty = useCallback((lineKey: string, delta: number) => {
    const target = cart.find((i) => cartLineKey(i) === lineKey);
    if (!target) return;
    setCart((prev) => prev
      .map((i) => cartLineKey(i) === lineKey ? { ...i, quantity: Math.max(0, i.quantity + delta) } : i)
      .filter((i) => i.quantity > 0));
  }, [setCart, cart]);

  const setQty = useCallback((lineKey: string, qty: number) => {
    const target = cart.find((i) => cartLineKey(i) === lineKey);
    if (!target) return;
    setCart((prev) => prev
      .map((i) => cartLineKey(i) === lineKey ? { ...i, quantity: Math.max(1, qty) } : i));
  }, [setCart, cart]);

  const removeFromCart = useCallback((lineKey: string) => setCart((prev) => prev.filter((i) => cartLineKey(i) !== lineKey)), [setCart]);
  const clearCart = useCallback(() => setCart(EMPTY_CART), [setCart]);

  const setItemDiscount = useCallback((lineKey: string, discount: number) => {
    const item = cart.find((i) => cartLineKey(i) === lineKey);
    if (!item) return;
    const lineTotal = item.quantity * item.unit_price;
    const d = computeLineDiscount(lineTotal, discount || 0);
    setCart((prev) => prev.map((i) => cartLineKey(i) === lineKey ? { ...i, discount_amount: d } : i));
  }, [setCart, cart]);

  const replaceCartLine = useCallback((lineKey: string, nextItem: CartItem) => {
    const pricedItem = { ...nextItem, unit_price: priceForOrder(nextItem.unit_price) };
    setCart((prev) => {
      const withoutOld = prev.filter((i) => cartLineKey(i) !== lineKey);
      const nextKey = cartLineKey(pricedItem);
      const existing = withoutOld.find((i) => cartLineKey(i) === nextKey);
      if (existing) {
        return withoutOld.map((i) => cartLineKey(i) === nextKey
          ? { ...i, quantity: i.quantity + pricedItem.quantity, discount_amount: i.discount_amount + pricedItem.discount_amount }
          : i);
      }
      return [...withoutOld, pricedItem];
    });
    return true;
  }, [setCart, priceForOrder]);

  const taxRate = effSettings?.tax_enabled ? (effSettings?.tax_rate || 0) : 0;
  const totals = useMemo(
    () => computePosTotals({
      items: cart,
      discountType,
      discountAmount,
      taxRate,
      taxEnabled: !!effSettings?.tax_enabled,
      paidAmount,
      paymentMethod,
    }),
    [cart, discountType, discountAmount, taxRate, effSettings?.tax_enabled, paidAmount, paymentMethod]
  );
  const { subtotal, discountValue, taxAmount, total, change } = totals;

  const switchOrderType = useCallback(async (ot: OrderType) => {
    if (ot === orderType) return;
    if (ot !== 'staff' && cart.some((item) => item.product.staff_only)) {
      show(isAr ? 'أزل أصناف الموظفين قبل تغيير نوع الطلب.' : 'Remove employee-only products before changing order type.', 'error');
      return;
    }
    if (!perms.canOperateType(ot, ot === 'dine_in' ? tableId : null)) {
      show(isAr ? 'لا تملك صلاحية هذا النوع من الطلبات.' : 'You do not have permission for this order type.', 'error');
      return;
    }
    if ((ot === 'online' || orderType === 'online') && cart.length > 0) {
      show(isAr ? 'افرغ السلة قبل تغيير تسعير الأونلاين' : 'Clear the cart before changing online pricing', 'error');
      return;
    }
    if (activeOrderNumber) {
      show(isAr ? `لا يمكن تغيير نوع طلب نشط (${activeOrderNumber})` : `Cannot change order type of active order (${activeOrderNumber})`, 'error');
      return;
    }
    if (ot === 'dine_in' && !tableId && !activeTable) {
      show(isAr ? 'اختر طاولة أولاً لطلب داخل الصالة' : 'Select a table first for dine-in orders', 'error');
      return;
    }
    if (activeTable && ot !== 'dine_in') {
      const ok = window.confirm(isAr
        ? `التبديل إلى ${t(ORDER_TYPE_KEY[ot])} سيفصل الطاولة ${activeTable.name} ويحررها. متابعة؟`
        : `Switching to ${t(ORDER_TYPE_KEY[ot])} will detach and free table ${activeTable.name}. Continue?`);
      if (!ok) return;
      const res = await api.floorPlan.setTableStatus({ p_table_id: tableId || activeTable.id, p_status: 'vacant' });
      if (res.error || !(res.data as RpcResult | null)?.success) {
        const r = res.data as RpcResult | null;
        show(r?.detail || r?.error || res.error?.message || t('error'), 'error');
        return;
      }
      setTableId(null);
      setActiveTable(null);
    }
    setOrderType(ot);
  }, [perms, orderType, activeOrderNumber, tableId, activeTable, cart, show, t, isAr]);

  const performDetach = useCallback(async () => {
    if (activeOrderId) {
      const res = await api.floorPlan.detachOrder({ p_order_id: activeOrderId });
      if (res.error || !(res.data as RpcResult | null)?.success) {
        const r = res.data as RpcResult | null;
        show(r?.detail || r?.error || res.error?.message || t('error'), 'error');
        return;
      }
    } else if (tableId) {
      const res = await api.floorPlan.setTableStatus({ p_table_id: tableId, p_status: 'vacant' });
      if (res.error || !(res.data as RpcResult | null)?.success) {
        const r = res.data as RpcResult | null;
        show(r?.detail || r?.error || res.error?.message || t('error'), 'error');
        return;
      }
    }
    setActiveOrderId(null);
    setActiveOrderNumber(null);
    setTableId(null);
    setActiveTable(null);
    setGuestCount(null);
  }, [activeOrderId, tableId, show, t]);

  const detachTable = useCallback(async () => {
    if (!activeTable) return;
    const ok = window.confirm(isAr
      ? `فصل الطلب عن الطاولة ${activeTable.name}؟ سيتم تحرير الطاولة.`
      : `Detach order from table ${activeTable.name}? The table will be freed.`);
    if (!ok) return;
    await performDetach();
  }, [activeTable, isAr, performDetach]);

  const detachOrder = useCallback(async () => {
    const ok = window.confirm(isAr ? 'فصل الطلب الحالي؟' : 'Detach the current order?');
    if (!ok) return;
    await performDetach();
  }, [isAr, performDetach]);

  const resumeTableOrder = useCallback((order: Order, items: OrderItem[], orderProducts: Product[], table: DiningTable) => {
    setActiveOrderId(order.id);
    setActiveOrderNumber(order.order_number);
    setOrderType(order.order_type as OrderType);
    setTableId(table.id);
    setActiveTable(table);
    setGuestCount(order.guest_count || null);
    setOrderNotes(order.notes || '');
    setCustomerId(order.customer_id || '');
    const cartItems = orderItemsToCart(items, orderProducts);
    setCart(cartItems);
  }, [setCart]);

  const applyItemsTransfer = useCallback((result: PosItemTransferResult): boolean => {
    const scope = transferScopeRef.current;
    const snapshot = result.snapshot;
    const source = snapshot?.orders.find((order) => order.id === result.source_order_id);
    if (!result.success || !snapshot || !source || scope.orderId !== source.id || scope.branchId !== source.branch_id) return false;
    setCart((current) => applyItemTransferToCart(current, result));
    const sourceTable = snapshot.tables.find((table) => table.id === source.table_id);
    if (sourceTable) setActiveTable(sourceTable);
    setDiscountAmount(Number(source.discount_amount || 0));
    setDiscountType('amount');
    setPaidAmount(0);
    setCheckoutOpen(false);
    // Old session deltas must not override the reassigned authoritative sends.
    setKitchenSentItems([]);
    setKitchenDispatch(null);
    if (source.status !== 'open' && source.status !== 'held') {
      setActiveOrderId(null);
      setActiveOrderNumber(null);
    }
    return true;
  }, [setCart]);

  const startTableOrder = useCallback((table: DiningTable, guests = 2) => {
    setCart(EMPTY_CART);
    setActiveOrderId(null);
    setActiveOrderNumber(null);
    setOrderType('dine_in');
    setTableId(table.id);
    setActiveTable(table);
    setGuestCount(guests || table.capacity || 2);
    setOrderNotes('');
    setDiscountAmount(0);
    setPaidAmount(0);
  }, [setCart]);

  const transferOrderToTable = useCallback(async (targetOrderId: string, fromTableId: string, toTableId: string): Promise<boolean> => {
    try {
      const { error: ordErr } = await supabase
        .from('orders')
        .update({ table_id: toTableId, updated_at: new Date().toISOString() })
        .eq('id', targetOrderId);

      if (ordErr) {
        show(ordErr.message, 'error');
        return false;
      }

      await supabase
        .from('dining_tables')
        .update({ status: 'vacant', updated_at: new Date().toISOString() })
        .eq('id', fromTableId);

      await supabase
        .from('dining_tables')
        .update({ status: 'occupied', updated_at: new Date().toISOString() })
        .eq('id', toTableId);

      const { data: newTable } = await supabase
        .from('dining_tables')
        .select('*')
        .eq('id', toTableId)
        .maybeSingle();

      if (activeOrderId === targetOrderId) {
        setTableId(toTableId);
        setActiveTable((newTable as DiningTable) || null);
      }

      show(isAr ? 'تم تحويل الطلب إلى الطاولة الجديدة بنجاح' : 'Order transferred successfully', 'success');
      return true;
    } catch (err) {
      show(err instanceof Error ? err.message : 'Transfer failed', 'error');
      return false;
    }
  }, [activeOrderId, isAr, show]);

  const transferOrderItemToTable = useCallback(async (lineKey: string, targetTableId: string): Promise<boolean> => {
    if (saleMutationLockRef.current) return false;
    if (!activeOrderId || !activeTable) return false;
    const item = cart.find((entry) => cartLineKey(entry) === lineKey);
    if (!item) return false;

    try {
      const { data: orderRows, error: orderRowsError } = await supabase
        .from('order_items')
        .select('id,product_id,modifier_option_ids,notes')
        .eq('order_id', activeOrderId)
        .eq('product_id', item.product.id);
      if (orderRowsError) {
        show(orderRowsError.message, 'error');
        return false;
      }

      const matches = ((orderRows || []) as Pick<OrderItem, 'id' | 'product_id' | 'modifier_option_ids' | 'notes'>[])
        .filter((row) => item.order_item_id ? row.id === item.order_item_id : orderItemLineKey(row) === lineKey);
      if (matches.length !== 1) {
        show(
          isAr
            ? 'تعذر تحديد سطر الصنف بدقة. حدّث الطلب وحاول مرة أخرى.'
            : 'Could not identify the exact order line. Refresh and try again.',
          'error',
        );
        return false;
      }

      const { data, error } = await api.pos.transferOrderItemToTable({
        p_order_id: activeOrderId,
        p_order_item_id: matches[0].id,
        p_target_table_id: targetTableId,
      });
      if (error) {
        show(error.message, 'error');
        return false;
      }

      const result = data as (RpcResult & { source_order_empty?: boolean }) | null;
      if (!result?.success) {
        const message = result?.error === 'ITEM_ALREADY_SENT'
          ? (isAr ? 'لا يمكن نقل صنف تم إرساله للمطبخ.' : 'A line already sent to kitchen cannot be moved.')
          : result?.detail || result?.error || t('error');
        show(message, 'error');
        return false;
      }

      setCart((prev) => prev.filter((entry) => cartLineKey(entry) !== lineKey));
      if (result.source_order_empty) {
        setActiveOrderId(null);
        setActiveOrderNumber(null);
        setTableId(null);
        setActiveTable(null);
        setGuestCount(null);
      }

      show(
        isAr ? `تم نقل ${item.product.name} إلى الطاولة الأخرى` : `${item.product.name} moved to the other table`,
        'success',
      );
      return true;
    } catch (err) {
      show(err instanceof Error ? err.message : (isAr ? 'تعذر نقل الصنف' : 'Could not move item'), 'error');
      return false;
    }
  }, [setCart, activeOrderId, activeTable, cart, isAr, show, t]);

  const voidSentItem = useCallback(async (lineKey: string, voidQuantity: number, reason: string): Promise<boolean> => {
    if (saleMutationLockRef.current) return false;
    if (!activeOrderId) return false;
    try {
      const item = cart.find((i) => cartLineKey(i) === lineKey);
      if (!item) return false;
      const productId = item.product.id;

      const { data: orderRows, error: orderRowsError } = await supabase
        .from('order_items')
        .select('id,product_id,modifier_option_ids,notes')
        .eq('order_id', activeOrderId)
        .eq('product_id', productId);
      if (orderRowsError) {
        show(orderRowsError.message, 'error');
        return false;
      }
      const matchingOrderItems = ((orderRows || []) as Pick<OrderItem, 'id' | 'product_id' | 'modifier_option_ids' | 'notes'>[])
        .filter((orderItem) => item.order_item_id ? orderItem.id === item.order_item_id : orderItemLineKey(orderItem) === lineKey);
      if (matchingOrderItems.length !== 1) {
        show(
          isAr
            ? 'تعذر تحديد سطر الطلب المرسل بدقة. حدّث الطلب وحاول مرة أخرى.'
            : 'Could not identify the exact sent order line. Refresh the order and try again.',
          'error'
        );
        return false;
      }
      const orderItemId = matchingOrderItems[0].id;

      const { data, error } = await supabase.rpc('cancel_sent_order_item_exact', {
        p_order_id: activeOrderId,
        p_order_item_id: orderItemId,
        p_quantity: voidQuantity,
        p_reason: reason,
      });

      if (error) {
        show(error.message, 'error');
        return false;
      }

      const result = (data ?? {}) as RpcResult & {
        remaining_quantity?: number;
        voided_quantity?: number;
        inventory_changed?: boolean;
        request_id?: string;
        status?: string;
        action?: string;
      };

      if (!result.success) {
        if (result.error === 'MANAGER_APPROVAL_REQUIRED') {
          show(
            isAr
              ? 'تم إرسال طلب إلغاء الصنف للمدير. بعد الموافقة أعد تنفيذ الإلغاء.'
              : 'Manager approval request sent. Retry the void after approval.',
            'success'
          );
          return false;
        }
        show(result.detail || result.error || (isAr ? 'تعذر إلغاء الصنف' : 'Failed to void item'), 'error');
        return false;
      }

      const remaining = Number(result.remaining_quantity ?? Math.max(0, item.quantity - voidQuantity));
      setCart((prev) =>
        remaining <= 0
          ? prev.filter((i) => cartLineKey(i) !== lineKey)
          : prev.map((i) => cartLineKey(i) === lineKey ? { ...i, quantity: remaining } : i)
      );

      setKitchenSentItems((prev) =>
        prev
          .map((i) => {
            if (i.order_item_id !== orderItemId) return i;
            const qty = Number(i.quantity || 0) - voidQuantity;
            return { ...i, quantity: Math.max(0, qty) };
          })
          .filter((i) => Number(i.quantity || 0) > 0)
      );

      const cancelNote = `[إلغاء مطبخ: ${voidQuantity} × ${item.product.name} - السبب: ${reason}]`;
      setOrderNotes((prev) => (prev ? `${prev}\n${cancelNote}` : cancelNote));

      if (result.inventory_changed) onInventoryChanged?.();

      show(
        isAr
          ? `تم إلغاء الصنف (${item.product.name}) وإرجاع كميته المخصومة للمخزون`
          : `Item voided and its deducted quantity was restored to inventory`,
        'success'
      );
      return true;
    } catch (err) {
      show(err instanceof Error ? err.message : 'Failed to void item', 'error');
      return false;
    }
  }, [setCart, activeOrderId, cart, isAr, onInventoryChanged, show]);

  const persistCart = useCallback(async (status: 'open' | 'held'): Promise<PersistResult> => {
    if (!branchId) { show(t('selectBranchFirst'), 'error'); return { ok: false, orderId: null, orderNumber: null }; }
    if (!activeOrderId && !perms.canOperateType(orderType, tableId)) {
      show(isAr ? 'لا تملك صلاحية هذا النوع من الطلبات.' : 'You do not have permission for this order type.', 'error');
      return { ok: false, orderId: null, orderNumber: null };
    }
    if (activeOrderId && blockKnownTerminalOrder()) return { ok: false, orderId: null, orderNumber: null };
    const epoch = workspaceEpochRef.current;
    const persistenceIdentity = persistenceIdentityRef.current;
    if (activeOrderId && (persistenceIdentity.orderId !== activeOrderId || persistenceIdentity.branchId !== branchId || persistenceIdentity.actorId !== (user?.id ?? null))) return { ok: false, orderId: null, orderNumber: null };
    const itemRows = cartToItems(cart);
    const binding = resolveOrderBindingForSave({
      activeOrderId,
      orderType,
      tableId,
      activeTableId: activeTable?.id ?? null,
    });

    if (activeOrderId) {
      const { data, error } = await api.floorPlan.updateOrder({
        p_order_id: activeOrderId,
        p_order_type: binding.orderType,
        p_table_id: binding.tableId,
        p_customer_id: customerId || null,
        p_guest_count: guestCount,
        p_notes: orderNotes || null,
        p_items: itemRows,
        p_subtotal: subtotal,
        p_discount_amount: discountValue,
        p_discount_type: discountType === 'percent' ? 'percent' : 'amount',
        p_tax_amount: taxAmount,
        p_total: total,
        p_status: status,
      });
      if (error) { show(error.message, 'error', { source: error, action: 'pos_update_order', branchId, entityType: 'order', entityId: activeOrderId }); return { ok: false, orderId: null, orderNumber: null }; }
      const r = data as RpcResult | null;
      if (!r?.success) {
        if (r?.error === 'ORDER_NOT_EDITABLE' || r?.error === 'ORDER_CLOSED') {
          rememberTerminalOrder({ identity: persistenceIdentity, epoch }, r, 'pos_update_order');
          return { ok: false, orderId: null, orderNumber: null };
        }
        show(userFacingErrorMessage(r ?? 'POS_EMPTY_RESPONSE', isAr ? 'ar' : 'en'), 'error', { source: r ?? 'POS_EMPTY_RESPONSE', action: 'pos_update_order', branchId, entityType: 'order', entityId: activeOrderId });
        return { ok: false, orderId: null, orderNumber: null };
      }
      if (epoch !== workspaceEpochRef.current || persistenceIdentity !== persistenceIdentityRef.current) return { ok: false, orderId: null, orderNumber: null };
      return { ok: true, orderId: activeOrderId, orderNumber: activeOrderNumber };
    }

    const { data, error } = await api.floorPlan.createOrder({
      p_branch_id: branchId,
      p_order_type: binding.orderType,
      p_table_id: binding.tableId,
      p_customer_id: customerId || null,
      p_guest_count: guestCount,
      p_notes: orderNotes || null,
      p_items: itemRows,
      p_subtotal: subtotal,
      p_discount_amount: discountValue,
      p_discount_type: discountType === 'percent' ? 'percent' : 'amount',
      p_tax_amount: taxAmount,
      p_total: total,
      p_cashier_id: user?.id || null,
    });
    if (error) { show(error.message, 'error', { source: error, action: 'pos_create_order', branchId }); return { ok: false, orderId: null, orderNumber: null }; }
    const r = data as RpcResult | null;
    if (!r?.success) { show(userFacingErrorMessage(r ?? 'POS_EMPTY_RESPONSE', isAr ? 'ar' : 'en'), 'error', { source: r ?? 'POS_EMPTY_RESPONSE', action: 'pos_create_order', branchId }); return { ok: false, orderId: null, orderNumber: null }; }
    if (epoch !== workspaceEpochRef.current) return { ok: false, orderId: null, orderNumber: null };
    if (r.order_id) {
      setActiveOrderId(r.order_id);
      setActiveOrderNumber((r as RpcResult & { order_number?: string }).order_number || null);
    }
    return { ok: true, orderId: r.order_id || null, orderNumber: (r as RpcResult & { order_number?: string }).order_number || null };
  }, [perms, isAr, branchId, activeOrderId, activeOrderNumber, activeTable?.id, orderType, tableId, customerId, guestCount, orderNotes, cart, subtotal, discountValue, discountType, taxAmount, total, user?.id, show, t, blockKnownTerminalOrder, rememberTerminalOrder]);

  const holdOrder = useCallback(async (): Promise<boolean> => {
    if (saleMutationLockRef.current || cart.length === 0 || completing || orderLoading) return false;
    if (!branchId) { show(t('selectBranchFirst'), 'error'); return false; }
    if (orderType === 'dine_in' && !tableId) {
      show(isAr ? 'اختر طاولة لطلب داخل الصالة' : 'Select a table for dine-in orders', 'error');
      return false;
    }

    // React state updates are asynchronous. Hold a synchronous mutex before the
    // first await so a same-tick double click cannot start a second financial write.
    saleMutationLockRef.current = true;
    setCompleting(true);
    try {
      if (activeOrderId) {
        const { ok } = await persistCart('held');
        if (!ok) return false;
      } else {
        const { ok, orderId: newId, orderNumber: newNum } = await persistCart('open');
        if (!ok) return false;
        if (newId) {
          const heldRes = await api.floorPlan.setOrderStatus({ p_order_id: newId, p_status: 'held' });
          if (heldRes.error || !(heldRes.data as RpcResult | null)?.success) {
            show(t('orderHeld') + ': ' + (heldRes.error?.message || (heldRes.data as RpcResult | null)?.detail || (heldRes.data as RpcResult | null)?.error || ''), 'error');
            setActiveOrderId(newId);
            setActiveOrderNumber(newNum);
            return false;
          }
        }
      }
      show(t('orderHeld'), 'success');
      return true;
    } finally {
      saleMutationLockRef.current = false;
      setCompleting(false);
    }
  }, [cart.length, completing, orderLoading, branchId, orderType, tableId, activeOrderId, persistCart, show, t, isAr]);

  const sendToKitchen = useCallback(async (): Promise<boolean> => {
    if (blockKnownTerminalOrder()) return false;
    if (!perms.canOperateType(orderType, tableId)) {
      show(isAr ? 'لا تملك صلاحية إنشاء وإرسال هذا النوع من الطلبات.' : 'You do not have create and send permission for this order type.', 'error');
      return false;
    }
    if (saleMutationLockRef.current || cart.length === 0 || completing || orderLoading || kitchenSending) return false;
    if (!branchId) { show(t('selectBranchFirst'), 'error'); return false; }
    if (orderType === 'dine_in' && !tableId) {
      show(isAr ? 'اختر طاولة لطلب داخل الصالة' : 'Select a table for dine-in orders', 'error');
      return false;
    }
    saleMutationLockRef.current = true;
    const epoch = workspaceEpochRef.current;
    const sendIdentity = persistenceIdentityRef.current;
    setKitchenSending(true);
    try {
      // A sender without edit capability sends the saved server order as-is.
      const { ok, orderId: targetOrderId, orderNumber: targetOrderNumber } = activeOrderId && !perms.canEditOrder
        ? { ok: true, orderId: activeOrderId, orderNumber: activeOrderNumber }
        : await persistCart('open');
      if (!ok || !targetOrderId) return false;

      const res = await sendOrderToKitchen({ p_order_id: targetOrderId, p_sent_by: null, p_branch_id: branchId, p_is_ar: isAr });
      if (!res.success) {
        // Only an already bound order is eligible: a newly created order may
        // not have reached this render's identity yet. No status inference.
        if (activeOrderId && targetOrderId === activeOrderId && (res.error === 'ORDER_NOT_EDITABLE' || res.error === 'ORDER_CLOSED')) {
          rememberTerminalOrder({ identity: sendIdentity, epoch }, res, 'pos_send_kitchen');
          return false;
        }
        if (res.error === 'ORDER_OPERATOR_REQUIRED') {
          show(
            isAr
              ? 'الطلب مسجل على مستخدم آخر. انقل مسؤولية الطلب إلى المستخدم الصحيح ثم أعد الإرسال للمطبخ.'
              : 'This order belongs to another operator. Transfer the order to the correct user, then send it to the kitchen again.',
            'error',
          );
        } else if (res.error === 'PERMISSION_DENIED' && res.detail?.includes('pos.order.')) {
          show(isAr ? 'لا تملك صلاحية إنشاء وإرسال هذا النوع من الطلبات.' : 'You do not have create and send permission for this order type.', 'error');
        } else {
          show(res.detail || res.error || t('error'), 'error');
        }
        return false;
      }
      if (epoch !== workspaceEpochRef.current) return true;
      setActiveOrderId(targetOrderId);
      if (targetOrderNumber) setActiveOrderNumber(targetOrderNumber);
      setKitchenSentItems(res.sent || []);
      setKitchenDispatch(res.dispatch || null);
      const sentCount = res.items_sent_count || 0;
      if (sentCount > 0) {
        onInventoryChanged?.();
        const dispatchStatus = res.dispatch?.status;
        if (dispatchStatus === 'failed' || dispatchStatus === 'partial') {
          const failedStations = res.dispatch?.failed_stations?.join('، ') || (isAr ? 'محطة غير محددة' : 'Unknown station');
          const missing = Number(res.dispatch?.missing_station_items || 0);
          const suffix = missing > 0
            ? (isAr ? ` — ${missing} صنف بلا محطة` : ` — ${missing} item(s) without station`)
            : '';
          show(
            isAr
              ? `تم تسجيل إرسال المطبخ، لكن توجيه المحطات غير مكتمل: ${failedStations}${suffix}`
              : `Kitchen send was recorded, but station dispatch is incomplete: ${failedStations}${suffix}`,
            'warning',
          );
        } else {
          show(`${t('sendToKitchen')} (${sentCount})`, 'success');
        }
        // A server-queued or ambiguous print outcome must never open another ticket.
        if (effSettings && !res.suppress_kitchen_browser_popup) {
          const html = buildKitchenTicketHtml({
            orderNumber: targetOrderNumber || activeOrderNumber,
            tableName: activeTable?.name || null,
            orderTypeLabel: t(ORDER_TYPE_KEY[orderType]),
            guestCount,
            orderNote: orderNotes || null,
            items: (res.sent || []).map((i) => ({ name: i.product_name || '—', qty: Number(i.quantity), unit_name: i.unit_name, note: i.notes || null })),
            s: effSettings,
            isAr,
          });
          openPrintWindow(html, APPROVED_FIXED_THERMAL_WIDTH_MM);
        }
      } else {
        show(isAr ? 'تم إرسال جميع الأصناف مسبقاً' : 'All items already sent to kitchen', 'success');
      }
      return true;
    } finally {
      saleMutationLockRef.current = false;
      setKitchenSending(false);
    }
  }, [perms, activeOrderId, cart.length, completing, orderLoading, kitchenSending, branchId, orderType, tableId, activeOrderNumber, persistCart, effSettings, activeTable, guestCount, orderNotes, t, isAr, onInventoryChanged, show, blockKnownTerminalOrder, rememberTerminalOrder]);

  const printKitchenTicket = useCallback(() => {
    if (cart.length === 0 || !effSettings) return;
    const html = buildKitchenTicketHtml({
      orderNumber: activeOrderNumber,
      tableName: activeTable?.name || null,
      orderTypeLabel: t(ORDER_TYPE_KEY[orderType]),
      guestCount,
      orderNote: orderNotes || null,
      items: cart.map((i) => ({ name: i.product.name, qty: i.quantity, unit_name: i.unit_name, note: i.item_note || null })),
      s: effSettings,
      isAr,
    });
    openPrintWindow(html, APPROVED_FIXED_THERMAL_WIDTH_MM);
  }, [cart, effSettings, activeOrderNumber, activeTable, orderType, guestCount, orderNotes, t, isAr]);

  const completeSale = useCallback(async (payments?: SplitTenderInput[]): Promise<boolean> => {
    if (saleMutationLockRef.current || cart.length === 0 || completing) return false;
    if (!branchId) { show(t('selectBranchFirst'), 'error'); return false; }
    if (!activeShift) { show(t('shiftRequired'), 'error'); return false; }
    if (paymentMethod === 'credit') {
      const creditCustomer = customers.find((customer) =>
        customer.id === customerId
        && customer.branch_id === branchId
        && customer.customer_type === 'employee'
      );
      if (!creditCustomer) {
        show(
          isAr
            ? 'الدفع الآجل مسموح للموظفين فقط. اختر حساب عميل مصنف كموظف.'
            : 'Credit payment is allowed for employees only. Select a customer classified as Employee.',
          'error',
        );
        return false;
      }
    }
    if (orderType === 'dine_in' && !tableId) {
      show(isAr ? 'اختر طاولة لطلب داخل الصالة' : 'Select a table for dine-in orders', 'error');
      return false;
    }
    saleMutationLockRef.current = true;
    const epoch = workspaceEpochRef.current;
    setCompleting(true);
    try {
      // Stock authorization and deductions belong to the server RPC, including direct sales.
      const warehouseId = pendingSaleRef.current?.payload.p_warehouse_id ?? await fetchBranchWarehouseId(branchId, activeOrderId);
      const invoiceNumber = pendingSaleRef.current?.payload.p_invoice_number ?? await nextInvoiceNumber();
      if (epoch !== workspaceEpochRef.current) return false;
      const itemsPayload = cartToItems(cart);
      const paidAmountToUse = paymentMethod === 'credit' ? 0 : paidAmount || total;
      const binding = resolveOrderBindingForSave({
        activeOrderId,
        orderType,
        tableId,
        activeTableId: activeTable?.id ?? null,
      });
      const attemptFingerprint = JSON.stringify({
        branchId,
        warehouseId,
        shiftId: activeShift.id,
        customerId: customerId || null,
        subtotal,
        discountValue,
        discountType,
        taxAmount,
        total,
        paidAmountToUse,
        paymentMethod,
        items: itemsPayload,
        orderType: binding.orderType,
        tableId: binding.tableId,
        orderId: activeOrderId,
        guestCount, payments,
      });
      if (!saleAttemptRef.current || saleAttemptRef.current.fingerprint !== attemptFingerprint) {
        saleAttemptRef.current = {
          fingerprint: attemptFingerprint,
          operationKey: createSaleOperationKey(),
        };
      }
      const clientOperationKey = saleAttemptRef.current.operationKey;

      const receiptSnapshot: ReceiptData = {
        invoice: invoiceNumber, branchName,
        items: cart.map(i => ({name:[i.product.name,i.modifiers?.map(m=>m.name).join(' · ')].filter(Boolean).join(' — '),qty:i.quantity,price:i.unit_price,total:i.quantity*i.unit_price-i.discount_amount})),
        subtotal, discount:discountValue, tax:taxAmount, total, paid:paidAmountToUse, change,
        date:new Date().toISOString(), customerName:customers.find(c=>c.id===customerId)?.name || '',
        orderNumber:activeOrderNumber || undefined,tableName:activeTable?.name || undefined,
        orderTypeLabel:t(ORDER_TYPE_KEY[orderType]),guestCount:guestCount || undefined,
        operatorName:user?.full_name || user?.username || user?.email || null,
      };
      const attempt = pendingSaleRef.current || {payload: {
        p_client_operation_key: clientOperationKey,
        p_invoice_number: invoiceNumber,
        p_branch_id: branchId,
        p_shift_id: activeShift?.id || null,
        p_warehouse_id: warehouseId,
        p_customer_id: customerId || null,
        p_salesperson_id: null,
        p_subtotal: subtotal,
        p_discount_amount: discountValue,
        p_discount_type: discountType === 'percent' ? 'percent' : 'amount',
        p_tax_amount: taxAmount,
        p_bonus_amount: 0,
        p_total: total,
        p_paid_amount: paidAmountToUse,
        p_payment_method: paymentMethod,
        p_status: 'completed',
        p_items: itemsPayload,
        p_order_type: binding.orderType,
        p_table_id: binding.tableId,
        p_order_id: activeOrderId,
        p_guest_count: guestCount,
      }, payments: payments?.map(entry=>({...entry})),receipt:receiptSnapshot, cartRevision:cartRevisionRef.current};
      pendingSaleRef.current = attempt;
      const { result, error: saleError } = await processSaleForOrder(attempt.payload, attempt.payments);
      if (saleError || !result?.success) {
        if (result?.success === false) pendingSaleRef.current = null;
        show(saleError || result?.detail || result?.error || t('error'), 'error');
        return false;
      }
      pendingSaleRef.current = null;
      if (epoch !== workspaceEpochRef.current || cartRevisionRef.current !== attempt.cartRevision) {
        show(t('saleCompleted'), 'success');
        return true;
      }
      const saleId = result.sale_id || '';
      const confirmedInvoiceNumber = result.invoice_number || invoiceNumber;

      // Audit logging must not strand a server-confirmed sale in the cart.
      void Promise.resolve(logAudit('create', 'sales', saleId, { invoice: confirmedInvoiceNumber, total: attempt.receipt.total })).catch(() => {});

      const receiptPayload: ReceiptData = {
        ...attempt.receipt, invoice:confirmedInvoiceNumber, saleId,
        payments: (result.payments || []).map(payment=>({method:payment.payment_method,amount:Number(payment.amount || 0)})),
      };
      setLastReceipt(receiptPayload);
      setReceiptSaleId(saleId);
      setCheckoutOpen(false);
      setCart(EMPTY_CART);
      setDiscountAmount(0);
      setPaidAmount(0);
      setCustomerId('');
      setOrderNotes('');
      setActiveOrderId(null);
      setActiveOrderNumber(null);
      setTableId(null);
      setActiveTable(null);
      setGuestCount(null);
      // Clear retry identity only after the confirmed sale has been reflected
      // into local workspace state. Any earlier local failure must replay the
      // same server operation instead of allocating a second sale.
      saleAttemptRef.current = null;
      show(t('saleCompleted'), 'success');

      // The saved receipt is offered in the success dialog; printing requires a user action.
      return true;
    } finally {
      saleMutationLockRef.current = false;
      setCompleting(false);
    }
  }, [setCart, cart, completing, branchId, branchName, activeShift, orderType, tableId, paymentMethod, total, paidAmount, customerId, subtotal, discountValue, discountType, taxAmount, change, activeOrderId, activeOrderNumber, guestCount, customers, activeTable, isAr, show, t, user]);

  const printReceipt = useCallback(async () => {
    if (!effSettings) return;
    if (blockKnownTerminalOrder()) return;
    try {
      if (cart.length > 0) {
        const persisted = await persistCart('open');
        if (!persisted.ok || !persisted.orderId) {
          if (terminalScopeRef.current?.identity === persistenceIdentityRef.current && terminalScopeRef.current?.epoch === workspaceEpochRef.current) return;
          show(isAr ? 'تعذر حفظ الطلب قبل الطباعة.' : 'Could not save the order before printing.', 'error');
          return;
        }

        const openOrderReceipt: ReceiptData = {
          invoice: persisted.orderNumber || activeOrderNumber || `ORDER-${Date.now()}`,
          branchName,
          items: cart.map((i) => ({
            name: [i.product.name, i.modifiers?.map((m) => m.name).join(' · ')].filter(Boolean).join(' — '),
            qty: i.quantity,
            price: i.unit_price,
            total: i.quantity * i.unit_price - i.discount_amount,
          })),
          subtotal,
          discount: discountValue,
          tax: taxAmount,
          total,
          paid: 0,
          change: 0,
          date: new Date().toISOString(),
          customerName: customers.find((c) => c.id === customerId)?.name || '',
          orderNumber: persisted.orderNumber || activeOrderNumber || undefined,
          tableName: activeTable?.name || undefined,
          orderTypeLabel: t(ORDER_TYPE_KEY[orderType]),
          guestCount: guestCount || undefined,
          operatorName: user?.full_name || user?.username || user?.email || null,
          isOpenOrder: true,
        };
        const text = buildReceiptThermalText(openOrderReceipt, effSettings, lang, isAr);
        const template = buildReceiptFixedTemplate(openOrderReceipt, effSettings, lang, isAr);
        const queued = await enqueueCloudOpenOrderPrint({
          orderId: persisted.orderId,
          payload: {
            text,
            template,
            paperWidthMm: APPROVED_FIXED_THERMAL_WIDTH_MM,
            copies: 1,
          },
          idempotencyKey: `open-check:${persisted.orderId}:${Date.now()}`,
        });
        if (!queued.accepted) {
          show(
            isAr
              ? `تعذر إرسال الطباعة إلى محطة الكاشير: ${queued.error || 'PRINT_QUEUE_FAILED'}`
              : `Could not queue printing to the cashier station: ${queued.error || 'PRINT_QUEUE_FAILED'}`,
            'error',
          );
          return;
        }
        setOpenCheckPrintLocked(true);
        show(isAr ? 'تم إرسال الحساب إلى محطة طباعة الكاشير.' : 'Open check queued to the cashier print station.', 'success');
        return;
      }
      if (!lastReceipt) return;
      const html = await buildReceiptHtml(lastReceipt, effSettings, lang, isAr);
      openPrintWindow(html, APPROVED_FIXED_THERMAL_WIDTH_MM);
    } catch (error) {
      showReceiptPrintError(error);
    }
  }, [cart, lastReceipt, effSettings, activeOrderNumber, branchName, subtotal, discountValue, taxAmount, total, customers, customerId, activeTable, orderType, guestCount, user, t, lang, isAr, showReceiptPrintError, persistCart, show, openCheckPrintStateReady, blockKnownTerminalOrder]);

  const closeReceipt = useCallback(() => setReceiptSaleId(null), []);

  const resetWorkspace = useCallback(() => {
    workspaceEpochRef.current += 1;
    pendingSaleRef.current = null;
    saleAttemptRef.current = null;
    setCart(EMPTY_CART);
    setCustomerId('');
    setOrderNotes('');
    setDiscountAmount(0);
    setPaidAmount(0);
    setOrderType('takeaway');
    setTableId(null);
    setGuestCount(null);
    setActiveOrderId(null);
    setActiveOrderNumber(null);
    setActiveTable(null);
    setCheckoutOpen(false);
    setKitchenSentItems([]);
    setKitchenDispatch(null);
    setOpenCheckPrintLocked(false);
    setOpenCheckPrintStateReady(true);
  }, [setCart]);

  return {
    mutationLockRef: saleMutationLockRef,
    knownTerminalOrder, blockKnownTerminalOrder, terminalMessage,
    cart,
    customerId, setCustomerId,
    orderNotes, setOrderNotes,
    paymentMethod, setPaymentMethod: setPaymentMethodSafe,
    discountAmount, setDiscountAmount,
    discountType, setDiscountType,
    paidAmount, setPaidAmount,
    orderType, setOrderType,
    effectiveOnlineMarkup,
    tableId, setTableId,
    guestCount, setGuestCount,
    activeOrderId, activeOrderNumber, activeTable,
    checkoutOpen, setCheckoutOpen,
    completing, orderLoading, kitchenSending, kitchenSentItems, kitchenDispatch,
    lastReceipt, receiptSaleId, openCheckPrintLocked, openCheckPrintStateReady, closeReceipt,
    subtotal, discountValue, taxAmount, total, change,
    effCurrency,
    addToCart, updateQty, setQty, removeFromCart, clearCart, setItemDiscount, replaceCartLine,
    switchOrderType, holdOrder, sendToKitchen, printKitchenTicket, completeSale, printReceipt,
    detachTable, detachOrder, resetWorkspace,
    applyItemsTransfer, resumeTableOrder, startTableOrder, transferOrderToTable, transferOrderItemToTable, voidSentItem,
  };
}

export type UsePosOrder = ReturnType<typeof usePosOrder>;
