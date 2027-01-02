import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Order, OrderItem, Product, DiningTable } from '@/lib/types';
import { usePosOrder, type UsePosOrderInput } from '@/features/pos/hooks/usePosOrderBase';
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), create: vi.fn(), update: vi.fn(), send: vi.fn(), show: vi.fn(), grants: new Set<string>(), actor: 'cashier' }));
vi.mock('@/api', () => ({ supabase: { from: vi.fn(()=>{const query={select:()=>query,eq:()=>query,maybeSingle:()=>Promise.resolve({data:{status:'occupied'},error:null})};return query;}) }, floorPlan: { createOrder: mocks.create, updateOrder: mocks.update } }));
vi.mock('@/context/LanguageContext', () => ({ useLanguage: () => ({ lang: 'en', t: (key: string) => key }) }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: mocks.actor } }) }));
vi.mock('@/lib/permissions', () => ({ useCan: () => (key: string) => mocks.grants.has(key) }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ show: mocks.show }) }));
vi.mock('@/features/pos/services/posOrders', () => ({ fetchOrderForWorkspace: mocks.fetch }));
vi.mock('@/features/pos/services/kitchen', () => ({ sendOrderToKitchen: mocks.send }));
vi.mock('@/features/pos/services/cloudPrint', () => ({ getCloudOpenOrderPrintState: () => Promise.resolve({ known: true, locked: false }), enqueueCloudOpenOrderPrint: vi.fn() }));
vi.mock('@/features/pos/services/payment', () => ({ createSaleOperationKey: vi.fn(), processSaleForOrder: vi.fn(), nextInvoiceNumber: vi.fn(), fetchBranchWarehouseId: vi.fn() }));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
import { fetchBranchWarehouseId, nextInvoiceNumber, processSaleForOrder } from '@/features/pos/services/payment';
const product = { id: 'product', name: 'Coffee', sale_price: 10, is_active: true } as Product;
const snapshot = () => ({ order: { id: 'order', status: 'open', order_type: 'takeaway', table_id: null, order_number: 'O1' } as Order, items: [{ id: 'line', product_id: product.id, quantity: 1, unit_name: 'piece', unit_price: 10, discount_amount: 0, bonus_quantity: 0 }] as OrderItem[], products: [product] });
const input = (orderId: string | null): UsePosOrderInput => ({ branchId: 'branch', branchName: 'Branch', orderId, customers: [], effSettings: null, activeShift: null, products: [product], stockMap: {} });
describe('POS saved-order and cart recovery', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.actor='cashier'; mocks.grants.clear(); mocks.grants.add('pos.order.takeaway'); mocks.grants.add('pos.order.edit'); mocks.fetch.mockResolvedValue(snapshot()); mocks.create.mockResolvedValue({ data: { success: true, order_id: 'saved', order_number: 'O2' }, error: null }); mocks.update.mockResolvedValue({ data: { success: true }, error: null }); });
  it.each(['holdOrder','sendToKitchen','printReceipt'] as const)('retains terminal cart and refuses repeat writes via %s', async (entry) => {
    mocks.update.mockResolvedValue({data:{success:false,error:'ORDER_NOT_EDITABLE'},error:null});
    const {result}=renderHook(()=>usePosOrder({...input('order'),effSettings:{} as UsePosOrderInput['effSettings']}));
    await waitFor(()=>expect(result.current.cart).toHaveLength(1));
    act(()=>result.current.addToCart(product));
    const local=JSON.stringify(result.current.cart);
    await act(async()=>{await result.current[entry]();});
    expect(result.current.knownTerminalOrder).toBe(true);
    expect(result.current.activeOrderId).toBe('order');
    expect(JSON.stringify(result.current.cart)).toBe(local);
    expect(mocks.update).toHaveBeenCalledTimes(1);
    await act(async()=>{await result.current.holdOrder();await result.current.sendToKitchen();await result.current.printReceipt();});
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.create).not.toHaveBeenCalled();expect(mocks.send).not.toHaveBeenCalled();expect(processSaleForOrder).not.toHaveBeenCalled();
    expect(JSON.stringify(result.current.cart)).toBe(local);
    expect(mocks.show).toHaveBeenCalledWith(expect.stringContaining('local items are retained'),'error',expect.objectContaining({action:'pos_update_order'}));
  });
  it.each(['ORDER_CLOSED','ORDER_CANCELLED','ORDER_NOT_EDITABLE'].flatMap(code =>
    (['holdOrder','sendToKitchen','printReceipt'] as const).map(entry => [code, entry] as const)))
  ('blocks %s after known resume refusal before %s writes', async (code, entry) => {
    mocks.fetch.mockRejectedValueOnce(new Error(code));
    mocks.update.mockResolvedValue({data:{success:false,error:'ORDER_NOT_EDITABLE'},error:null});
    const {result}=renderHook(()=>usePosOrder({...input('order'),effSettings:{} as UsePosOrderInput['effSettings']}));
    await waitFor(()=>expect(mocks.show).toHaveBeenCalledWith(code,'error',expect.objectContaining({action:'pos_order_resume_load',issueKind:'expected'})));
    expect(result.current.cart).toHaveLength(0);
    expect(result.current.activeOrderId).toBe('order');
    act(()=>result.current.addToCart(product));
    const local=JSON.stringify(result.current.cart);
    await act(async()=>{await result.current[entry]();});
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();expect(mocks.send).not.toHaveBeenCalled();expect(processSaleForOrder).not.toHaveBeenCalled();
    expect(result.current.knownTerminalOrder).toBe(true);
    expect(JSON.stringify(result.current.cart)).toBe(local);
  });
  it('requires an explicit reset after a terminal resume before creating a new order', async () => {
    mocks.fetch.mockRejectedValueOnce(new Error('ORDER_CLOSED'));
    const {result}=renderHook(()=>usePosOrder(input('order')));
    await waitFor(()=>expect(result.current.knownTerminalOrder).toBe(true));
    act(()=>result.current.addToCart(product));
    await act(async()=>{expect(await result.current.holdOrder()).toBe(false);});
    expect(mocks.update).not.toHaveBeenCalled();
    act(()=>result.current.resetWorkspace());act(()=>result.current.addToCart(product));
    expect(result.current.knownTerminalOrder).toBe(false);
    mocks.send.mockResolvedValue({success:true,items_sent_count:0});
    await act(async()=>{await result.current.sendToKitchen();});
    expect(mocks.create).toHaveBeenCalledTimes(1);expect(mocks.update).not.toHaveBeenCalled();
  });
  it('latches a quickly rejected next route without retaining the previous order cart', async () => {
    const {result,rerender}=renderHook(({id})=>usePosOrder(input(id)),{initialProps:{id:'order'}});
    await waitFor(()=>expect(result.current.cart).toHaveLength(1));
    mocks.fetch.mockRejectedValueOnce(new Error('ORDER_CLOSED'));
    rerender({id:'next-order'});
    await waitFor(()=>expect(result.current.knownTerminalOrder).toBe(true));
    expect(result.current.activeOrderId).toBe('next-order');expect(result.current.cart).toHaveLength(0);
    act(()=>result.current.addToCart(product));
    await act(async()=>{await result.current.holdOrder();});
    expect(mocks.update).not.toHaveBeenCalled();expect(mocks.create).not.toHaveBeenCalled();
  });
  it('keeps new local staging when a terminal hydration refusal arrives late', async () => {
    let refuse!: (e: Error)=>void;
    mocks.fetch.mockImplementationOnce(()=>new Promise((_resolve,reject)=>{refuse=reject;}));
    const {result}=renderHook(()=>usePosOrder(input('order')));
    act(()=>result.current.addToCart(product));
    const local=JSON.stringify(result.current.cart);
    await act(async()=>{refuse(new Error('ORDER_CLOSED'));});
    expect(result.current.knownTerminalOrder).toBe(true);expect(JSON.stringify(result.current.cart)).toBe(local);
    await act(async()=>{await result.current.holdOrder();});
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it.each(['actor','branch','order'] as const)('ignores a late terminal hydration rejection after %s changes',async changed=>{
    let refuse!: (e:Error)=>void;
    mocks.fetch.mockImplementationOnce(()=>new Promise((_resolve,reject)=>{refuse=reject;}));
    const {result,rerender}=renderHook(({branch,id})=>usePosOrder({...input(id),branchId:branch}),{initialProps:{branch:'branch',id:'order'}});
    if(changed==='actor')mocks.actor='other-cashier';
    const nextOrder=changed==='order'?'another-order':'order';
    const nextBranch=changed==='branch'?'other-branch':'branch';
    const nextSnapshot=snapshot();
    mocks.fetch.mockResolvedValueOnce({...nextSnapshot,order:{...nextSnapshot.order,id:nextOrder,branch_id:nextBranch}});
    rerender({branch:nextBranch,id:nextOrder});
    await waitFor(()=>expect(result.current.cart).toHaveLength(1));
    expect(result.current.activeOrderId).toBe(nextOrder);
    const local=JSON.stringify(result.current.cart);
    await act(async()=>{refuse(new Error('ORDER_CLOSED'));});
    expect(result.current.knownTerminalOrder).toBe(false);expect(JSON.stringify(result.current.cart)).toBe(local);
    expect(mocks.show.mock.calls.some(x=>x[0]==='ORDER_CLOSED')).toBe(false);
  });
  it('latches terminal kitchen refusal only after the already bound order update succeeded',async()=>{
    mocks.send.mockResolvedValueOnce({success:false,error:'ORDER_NOT_EDITABLE'});
    const {result}=renderHook(()=>usePosOrder(input('order')));
    await waitFor(()=>expect(result.current.cart).toHaveLength(1));
    const local=JSON.stringify(result.current.cart);
    await act(async()=>{expect(await result.current.sendToKitchen()).toBe(false);});
    expect(mocks.update).toHaveBeenCalledTimes(1);expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(result.current.knownTerminalOrder).toBe(true);expect(JSON.stringify(result.current.cart)).toBe(local);
    await act(async()=>{expect(await result.current.sendToKitchen()).toBe(false);});
    expect(mocks.update).toHaveBeenCalledTimes(1);expect(mocks.send).toHaveBeenCalledTimes(1);expect(mocks.create).not.toHaveBeenCalled();
  });
  it('does not infer terminal scope for a newly created order from late kitchen refusal',async()=>{
    mocks.send.mockResolvedValueOnce({success:false,error:'ORDER_NOT_EDITABLE'});
    const {result}=renderHook(()=>usePosOrder(input(null)));
    act(()=>result.current.addToCart(product));
    await act(async()=>{expect(await result.current.sendToKitchen()).toBe(false);});
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(result.current.knownTerminalOrder).toBe(false);expect(result.current.cart).toHaveLength(1);
  });
  it.each(['actor','branch','order'] as const)('ignores terminal update arriving after %s changed',async changed=>{
    let finish!: (value:unknown)=>void;
    mocks.update.mockImplementationOnce(()=>new Promise(done=>{finish=done;}));
    const {result,rerender}=renderHook(({branch,id})=>usePosOrder({...input(id),branchId:branch}),{initialProps:{branch:'branch',id:'order'}});
    await waitFor(()=>expect(result.current.cart).toHaveLength(1));
    let pending!:Promise<boolean>;act(()=>{pending=result.current.holdOrder();});
    await waitFor(()=>expect(mocks.update).toHaveBeenCalledTimes(1));
    if(changed==='actor')mocks.actor='other-cashier';
    rerender({branch:changed==='branch'?'other-branch':'branch',id:changed==='order'?'other-order':'order'});
    await act(async()=>{finish({data:{success:false,error:'ORDER_CLOSED'},error:null});expect(await pending).toBe(false);});
    await waitFor(()=>expect(result.current.orderLoading).toBe(false));
    expect(result.current.knownTerminalOrder).toBe(false);
    expect(result.current.blockKnownTerminalOrder()).toBe(false);
    expect(mocks.show.mock.calls.some(x=>String(x[0]).includes('local items are retained'))).toBe(false);
  });
  it('does not latch unrelated rejection and only explicit reset permits a new order',async()=>{
    mocks.update.mockResolvedValueOnce({data:{success:false,error:'REJECTED'},error:null}).mockResolvedValueOnce({data:{success:false,error:'ORDER_NOT_EDITABLE'},error:null});
    const {result}=renderHook(()=>usePosOrder(input('order')));
    await waitFor(()=>expect(result.current.cart).toHaveLength(1));
    await act(async()=>{expect(await result.current.holdOrder()).toBe(false);});
    expect(result.current.knownTerminalOrder).toBe(false);
    await act(async()=>{expect(await result.current.holdOrder()).toBe(false);});
    expect(result.current.knownTerminalOrder).toBe(true);expect(mocks.create).not.toHaveBeenCalled();
    act(()=>result.current.resetWorkspace());act(()=>result.current.addToCart(product));
    expect(result.current.knownTerminalOrder).toBe(false);
    mocks.send.mockResolvedValue({success:true,items_sent_count:0});
    await act(async()=>{await result.current.sendToKitchen();});
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
  it('keeps a deleted line deleted when feedback callbacks change on rerender', async () => {
    const { result, rerender } = renderHook(() => usePosOrder(input('order')));
    await waitFor(() => expect(result.current.cart).toHaveLength(1));
    act(() => result.current.removeFromCart('order-item:line'));
    rerender();
    await act(async () => { await Promise.resolve(); });
    expect(result.current.cart).toHaveLength(0);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
  it('does not restore deleted local edits from an older pending load', async () => {
    let resolve!: (value: ReturnType<typeof snapshot>) => void;
    mocks.fetch.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const { result } = renderHook(() => usePosOrder(input('order')));
    act(() => { result.current.addToCart(product); result.current.removeFromCart('product||'); });
    await act(async () => { resolve(snapshot()); });
    expect(result.current.cart).toHaveLength(0);
    expect(result.current.orderLoading).toBe(false);
  });
  it('retains the saved order after kitchen failure and updates it on retry', async () => {
    mocks.send.mockResolvedValue({ success: false, error: 'KITCHEN_SEND_FAILED', detail: 'send failed' });
    const { result } = renderHook(() => usePosOrder(input(null)));
    act(() => result.current.addToCart(product));
    await act(async () => { expect(await result.current.sendToKitchen()).toBe(false); });
    expect(result.current.activeOrderId).toBe('saved');
    act(() => result.current.addToCart(product));
    await act(async () => { await result.current.sendToKitchen(); });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ p_order_id: 'saved' }));
    expect(result.current.cart[0].quantity).toBe(2);
  });
  it('sends the saved order without rewriting it when the sender has no edit permission', async () => {
    mocks.grants.delete('pos.order.edit');
    mocks.send.mockResolvedValue({ success: true, items_sent_count: 0 });
    const { result } = renderHook(() => usePosOrder(input('order')));
    await waitFor(() => expect(result.current.cart).toHaveLength(1));
    await act(async () => { expect(await result.current.sendToKitchen()).toBe(true); });
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it('stops before saving or sending when the current type capability is absent', async () => {
    mocks.grants.delete('pos.order.takeaway');
    const { result } = renderHook(() => usePosOrder(input('order')));
    await waitFor(() => expect(result.current.cart).toHaveLength(1));
    await act(async () => { expect(await result.current.sendToKitchen()).toBe(false); });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('hydrates a resumed table with its items before a separate table read can complete', async () => {
    const table={id:'table-27',branch_id:'branch',name:'27'} as DiningTable;
    mocks.fetch.mockResolvedValue({...snapshot(),order:{...snapshot().order,table_id:table.id,table,order_type:'dine_in'}});
    const {result}=renderHook(()=>usePosOrder(input('order')));
    await waitFor(()=>expect(result.current.orderLoading).toBe(false));
    expect(result.current.activeTable).toEqual(table);
    expect(result.current.activeOrderNumber).toBe('O1');
    expect(result.current.tableId).toBe('table-27');
  });
  it('clears previous table identity while another order is loading', async () => {
    const table={id:'table-28',branch_id:'branch',name:'28'} as DiningTable;
    mocks.fetch.mockResolvedValueOnce({...snapshot(),order:{...snapshot().order,table_id:table.id,table,order_type:'dine_in'}});
    const {result,rerender}=renderHook(({id})=>usePosOrder(input(id)),{initialProps:{id:'order'}});
    await waitFor(()=>expect(result.current.activeTable?.name).toBe('28'));
    let finish!: (value:ReturnType<typeof snapshot>)=>void;
    mocks.fetch.mockImplementationOnce(()=>new Promise(done=>{finish=done;}));
    rerender({id:'second-order'});
    expect(result.current.orderLoading).toBe(true);
    expect(result.current.activeTable).toBeNull();
    expect(result.current.activeOrderNumber).toBeNull();
    await act(async()=>{finish({...snapshot(),order:{...snapshot().order,id:'second-order'}});});
    expect(result.current.activeTable).toBeNull();
    expect(result.current.orderType).toBe('takeaway');
  });

  it('releases the hold mutex on failure and permits a new direct checkout', async () => {
    mocks.update.mockResolvedValue({data:{success:false,error:'REJECTED'},error:null});
    const {result}=renderHook(()=>usePosOrder({...input('order'),activeShift:{id:'shift'}} as UsePosOrderInput));
    await waitFor(()=>expect(result.current.cart).toHaveLength(1));
    await act(async()=>{expect(await result.current.holdOrder()).toBe(false);});
    act(()=>result.current.resetWorkspace());
    act(()=>result.current.addToCart(product));
    expect(result.current.completing).toBe(false);
    vi.mocked(nextInvoiceNumber).mockResolvedValue('INV');
    vi.mocked(processSaleForOrder).mockResolvedValue({result:{success:false,error:'TEST_STOP'},error:'TEST_STOP'});
    await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
    expect(fetchBranchWarehouseId).toHaveBeenCalledOnce();
  });
  it('serializes same-tick first sends before creating the order', async () => {
    mocks.create.mockResolvedValueOnce({data:{success:true,order_id:'saved-1'},error:null}).mockResolvedValueOnce({data:{success:true,order_id:'saved-2'},error:null});
    mocks.send.mockResolvedValue({success:true,items_sent_count:0});
    const {result}=renderHook(()=>usePosOrder(input(null)));
    act(()=>result.current.addToCart(product));
    await act(async()=>{await Promise.all([result.current.sendToKitchen(),result.current.sendToKitchen()]);});
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls.map(c=>c[0].p_order_id)).toEqual(['saved-1']);
  });
  it.each([
    [{ code: 'PGRST116', message: 'private customer email test@example.invalid' }, 'PGRST116'],
    [{ code: '57014', message: 'cancelled statement' }, 'SQLSTATE_57014'],
    [{ message: 'TypeError: Failed to fetch', details: 'private order note' }, 'NETWORK_ERROR'],
    [new TypeError('network request failed'), 'NETWORK_ERROR'],
    [{ message: 'request timed out', details: 'private note' }, 'TIMEOUT_ERROR'],
    [{ message: 'unexpected private note', code: 'NOT_A_KNOWN_CODE' }, 'ORDER_LOAD_FAILED'],
  ] as const)('reports bounded technical cause on real workspace hydration rejection', async (failure, source) => {
    mocks.fetch.mockRejectedValueOnce(failure);
    const { result } = renderHook(() => usePosOrder(input('order')));
    await waitFor(() => expect(mocks.show).toHaveBeenCalledWith('ORDER_LOAD_FAILED', 'error', {
      action: 'pos_order_resume_load', source, issueKind: 'technical', operation: 'read',
    }));
    expect(result.current.orderLoading).toBe(false);
    expect(result.current.cart).toHaveLength(0);
    expect(result.current.knownTerminalOrder).toBe(false);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.show.mock.calls)).not.toContain('private');
    expect(JSON.stringify(mocks.show.mock.calls)).not.toContain('test@example.invalid');
  });
  it.each(['ORDER_CLOSED', 'ORDER_CANCELLED', 'ORDER_NOT_FOUND', 'PERMISSION_DENIED', 'ORDER_OPERATOR_REQUIRED', 'BRANCH_MISMATCH'])(
    'keeps exact business guard %s expected without revealing order details', async (code) => {
      mocks.fetch.mockRejectedValueOnce(new Error(code));
      const { result } = renderHook(() => usePosOrder(input('order')));
      await waitFor(() => expect(mocks.show).toHaveBeenCalledWith(code, 'error', {
        action: 'pos_order_resume_load', source: code, issueKind: 'expected', operation: 'read',
      }));
      expect(result.current.orderLoading).toBe(false);
      expect(result.current.cart).toHaveLength(0);
      expect(result.current.knownTerminalOrder).toBe(['ORDER_CLOSED','ORDER_CANCELLED'].includes(code));
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
    },
  );
  it('clears the old cart when a different order fails to load', async () => {
    const {result,rerender}=renderHook(({id})=>usePosOrder(input(id)),{initialProps:{id:'order'}});
    await waitFor(()=>expect(result.current.cart).toHaveLength(1));
    mocks.fetch.mockRejectedValueOnce(new Error('network unavailable'));
    rerender({id:'second-order'});
    await waitFor(()=>expect(result.current.orderLoading).toBe(false));
    expect(result.current.activeOrderId).toBe('second-order');
    expect(result.current.cart).toHaveLength(0);
    mocks.send.mockResolvedValue({success:true,items_sent_count:0});
    await act(async()=>{await result.current.sendToKitchen();});
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
