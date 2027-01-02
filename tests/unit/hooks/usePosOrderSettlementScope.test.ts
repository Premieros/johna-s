import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks=vi.hoisted(()=>({permissions:{canEditOrder:false,canDiscount:false,canPrint:true},discount:vi.fn(),transfer:vi.fn(),fetch:vi.fn(),invoice:vi.fn(),pay:vi.fn(),show:vi.fn(),receiptHtml:vi.fn(),printWindow:vi.fn(),base:{blockKnownTerminalOrder:vi.fn(()=>false),activeOrderId:'a' as string | null,activeTable:null,orderType:'takeaway',tableId:null,cart:[],discountType:'amount' as 'amount'|'percent',discountAmount:0,paidAmount:0,paymentMethod:'cash',checkoutOpen:false,receiptSaleId:null as string | null,resetWorkspace:vi.fn(),setCheckoutOpen:vi.fn(),setPaidAmount:vi.fn(),setDiscountType:vi.fn(),setDiscountAmount:vi.fn(),printReceipt:vi.fn(),closeReceipt:vi.fn()}}));
vi.mock('@/api',()=>({supabase:{rpc:mocks.transfer},floorPlan:{setCheckoutDiscount:mocks.discount}}));
vi.mock('@/context/LanguageContext',()=>({useLanguage:()=>({lang:'en',t:(s:string)=>s})}));
vi.mock('@/components/Toast',()=>({useToast:()=>({show:mocks.show})}));
vi.mock('@/features/pos/hooks/usePosPermissions',()=>({usePosPermissions:()=>mocks.permissions}));
vi.mock('@/features/pos/hooks/usePosOrderBase',()=>({usePosOrder:()=>mocks.base}));
vi.mock('@/features/pos/services/settlementPreview',()=>({fetchOrderSettlementPreview:mocks.fetch}));
vi.mock('@/features/pos/services/payment',()=>({nextInvoiceNumber:mocks.invoice,createSaleOperationKey:()=> 'operation-key',processSaleForOrder:mocks.pay}));
vi.mock('@/features/pos/utils/printing',()=>({
  APPROVED_FIXED_THERMAL_WIDTH_MM:80,
  buildReceiptHtml:mocks.receiptHtml, openPrintWindow:mocks.printWindow,
  buildReceiptFixedTemplate:vi.fn(),buildReceiptThermalText:vi.fn(),
  ReceiptPrintApprovalError:class ReceiptPrintApprovalError extends Error {
    constructor(public code:string, message:string){super(message);}
  },
}));
import { ReceiptPrintApprovalError } from '@/features/pos/utils/printing';
import { usePosOrder, type UsePosOrderInput } from '@/features/pos/hooks/usePosOrder';
const input={branchId:'branch-a',products:[],customers:[],activeShift:{id:'shift-a'}} as unknown as UsePosOrderInput;
const preview=(order:string,branch:string,warehouse:string)=>({preview:{success:true,order_id:order,branch_id:branch,warehouse_id:warehouse,items:[],subtotal:20,discount_amount:0,tax_amount:0,total:20,pending_quantity:1,unsent_quantity:0,has_payable_items:true},error:null});
beforeEach(()=>{vi.clearAllMocks();mocks.base.blockKnownTerminalOrder.mockReset().mockReturnValue(false);mocks.fetch.mockReset();mocks.pay.mockReset();mocks.base.cart=[];mocks.base.activeOrderId='a';mocks.base.discountAmount=0;mocks.base.discountType='amount';mocks.permissions.canDiscount=false;mocks.invoice.mockReset().mockResolvedValue('INV');mocks.pay.mockResolvedValue({result:{success:false,error:'TEST_STOP'},error:null});});
describe('payment confirmation warehouse source',()=>{
  it('re-reads warehouse on confirmation rather than reusing checkout preview',async()=>{
    mocks.fetch.mockResolvedValueOnce(preview('a','branch-a','old-warehouse')).mockResolvedValueOnce(preview('a','branch-a','pinned-warehouse'));
    const {result}=renderHook(()=>usePosOrder(input));
    act(()=>result.current.setCheckoutOpen(true));
    await waitFor(()=>expect(mocks.base.setCheckoutOpen).toHaveBeenCalledWith(true));
    await act(async()=>{await result.current.completeSale();});
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.pay.mock.calls[0][0]).toMatchObject({p_order_id:'a',p_branch_id:'branch-a',p_warehouse_id:'pinned-warehouse'});
  });
  it('preserves original rejection diagnostics without changing payment submission',async()=>{
    const diagnostic={code:'PGRST116',message:'raw API failure'};
    mocks.fetch.mockResolvedValue(preview('a','branch-a','warehouse-a'));
    mocks.pay.mockResolvedValue({result:null,error:'Friendly failure',diagnostic});
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
    expect(mocks.pay).toHaveBeenCalledTimes(1);
    expect(mocks.show).toHaveBeenCalledWith('Friendly failure','error',{source:diagnostic,action:'pos_settlement_submit',branchId:'branch-a',entityType:'order',entityId:'a'});
  });
  it('stops before payment if the branch/order changes while invoice allocation is pending',async()=>{
    let resolve!: (value:string)=>void;
    mocks.invoice.mockReturnValue(new Promise<string>(yes=>{resolve=yes;}));
    mocks.fetch.mockResolvedValue(preview('a','branch-a','warehouse-a'));
    const {result,rerender}=renderHook(({branch})=>usePosOrder({...input,branchId:branch}),{initialProps:{branch:'branch-a'}});
    let completing!: Promise<boolean>;
    act(()=>{completing=result.current.completeSale();});
    await waitFor(()=>expect(mocks.invoice).toHaveBeenCalledTimes(1));
    mocks.base.activeOrderId='b';
    rerender({branch:'branch-b'});
    await act(async()=>{resolve('INV');expect(await completing).toBe(false);});
    expect(mocks.pay).not.toHaveBeenCalled();
  });
  it('never submits a foreign-order/branch preview to process_sale',async()=>{
    mocks.fetch.mockResolvedValue(preview('b','branch-b','foreign-warehouse'));
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
    expect(mocks.pay).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith('SETTLEMENT_PREVIEW_SCOPE_MISMATCH','error',expect.objectContaining({action:'pos_settlement_preview',branchId:'branch-a',entityId:'a'}));
  });
});

describe('explicit warehouse rejection recovery',()=>{
  it('refreshes only the rejected preview and requires another confirmation, never another payment call',async()=>{
    mocks.fetch.mockResolvedValueOnce(preview('a','branch-a','old')).mockResolvedValueOnce(preview('a','branch-a','new'));
    mocks.pay.mockResolvedValue({result:{success:false,error:'KITCHEN_WAREHOUSE_MISMATCH'},error:'KITCHEN_WAREHOUSE_MISMATCH'});
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
    expect(mocks.pay).toHaveBeenCalledTimes(1);expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.base.setCheckoutOpen).toHaveBeenCalledWith(true);
    expect(mocks.pay.mock.calls[0][0].p_warehouse_id).toBe('old');
  });
  it('does not refresh or retry an ambiguous network failure',async()=>{
    mocks.fetch.mockResolvedValue(preview('a','branch-a','pinned'));
    mocks.pay.mockResolvedValue({result:null,error:'Network timeout'});
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
    expect(mocks.pay).toHaveBeenCalledTimes(1);expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('approved linked-order discount', () => {
  it('persists only the header and refreshes the authoritative amount before payment', async () => {
    mocks.fetch.mockResolvedValueOnce(preview('a','branch-a','warehouse-a'));
    const discounted=preview('a','branch-a','warehouse-a');
    discounted.preview.discount_amount=20; discounted.preview.total=0;
    mocks.fetch.mockResolvedValueOnce(discounted);
    mocks.discount.mockResolvedValue({data:{success:true},error:null});
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{await result.current.applyApprovedDiscount('amount',20,'approval-a');});
    expect(mocks.discount).toHaveBeenCalledWith({p_order_id:'a',p_discount_amount:20,p_approval_request_id:'approval-a'});
    expect(mocks.base.setPaidAmount).toHaveBeenCalledWith(0);
  });
  it('rejects a failed persistence instead of marking a local discount applied', async () => {
    mocks.fetch.mockResolvedValue(preview('a','branch-a','warehouse-a'));
    mocks.discount.mockResolvedValue({data:{success:false,error:'MANAGER_APPROVAL_REQUIRED'},error:null});
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{await expect(result.current.applyApprovedDiscount('amount',20,'expired')).rejects.toThrow('MANAGER_APPROVAL_REQUIRED');});
    expect(mocks.base.setDiscountAmount).not.toHaveBeenCalled();
    expect(mocks.pay).not.toHaveBeenCalled();
  });
});


describe('direct linked-order discount', () => {
  const discounted = () => {
    const value = preview('a','branch-a','warehouse-a');
    value.preview.discount_amount=5; value.preview.total=15;
    return value;
  };
  it('preserves a saved discount when resuming with default local state', async () => {
    mocks.permissions.canDiscount=true;
    mocks.fetch.mockResolvedValue(discounted());
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{await result.current.completeSale();});
    expect(mocks.discount).not.toHaveBeenCalled();
    expect(mocks.pay.mock.calls[0][0]).toMatchObject({p_discount_amount:5});
  });
  it('persists an explicit edit and re-reads the amount before payment', async () => {
    mocks.permissions.canDiscount=true;
    mocks.fetch.mockResolvedValueOnce(preview('a','branch-a','warehouse-a')).mockResolvedValueOnce(discounted());
    mocks.discount.mockResolvedValue({data:{success:true},error:null});
    const {result,rerender}=renderHook(()=>usePosOrder(input));
    act(()=>result.current.setDiscountAmount(5));
    mocks.base.discountAmount=5; rerender();
    await act(async()=>{await result.current.completeSale();});
    expect(mocks.discount).toHaveBeenCalledWith({p_order_id:'a',p_discount_amount:5,p_approval_request_id:null});
    expect(mocks.pay.mock.calls[0][0]).toMatchObject({p_discount_amount:5});
  });
  it('stops payment when saving an explicit discount fails', async () => {
    mocks.permissions.canDiscount=true;
    mocks.fetch.mockResolvedValue(preview('a','branch-a','warehouse-a'));
    mocks.discount.mockResolvedValue({data:{success:false,error:'DISCOUNT_FAILED'},error:null});
    const {result,rerender}=renderHook(()=>usePosOrder(input));
    act(()=>result.current.setDiscountAmount(5));
    mocks.base.discountAmount=5; rerender();
    await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
    expect(mocks.pay).not.toHaveBeenCalled();
  });
  it('stops payment if the saved amount differs from the authoritative preview', async () => {
    mocks.permissions.canDiscount=true;
    mocks.fetch.mockResolvedValue(preview('a','branch-a','warehouse-a'));
    mocks.discount.mockResolvedValue({data:{success:true},error:null});
    const {result,rerender}=renderHook(()=>usePosOrder(input));
    act(()=>result.current.setDiscountAmount(5));
    mocks.base.discountAmount=5; rerender();
    await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
    expect(mocks.pay).not.toHaveBeenCalled();
  });
});


describe('persisted settlement closure', () => {
  it('shows the completed receipt and resets workspace for a closed split order', async () => {
    mocks.fetch.mockResolvedValue(preview('a','branch-a','warehouse-a'));
    mocks.pay.mockResolvedValue({result:{success:true,sale_id:'sale-a',invoice_number:'INV',order_completed:true,remaining_unsent_quantity:0,payments:[{payment_method:'cash',amount:10},{payment_method:'card',amount:10}]},error:null});
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{expect(await result.current.completeSale()).toBe(true);});
    expect(result.current.receiptOrderCompleted).toBe(true);
    expect(mocks.base.resetWorkspace).toHaveBeenCalledOnce();
    expect(mocks.show.mock.calls.some(call=>call[1]==='warning')).toBe(false);
  });
});

it('does not clear a different workspace when an earlier payment completes', async () => {
  mocks.fetch.mockResolvedValue(preview('a','branch-a','warehouse-a'));
  let finish!: (value:unknown)=>void;
  mocks.pay.mockImplementationOnce(()=>new Promise(done=>{finish=done;}));
  const {result,rerender}=renderHook(()=>usePosOrder(input));
  let pending!:Promise<boolean>;
  act(()=>{pending=result.current.completeSale();});
  await waitFor(()=>expect(mocks.pay).toHaveBeenCalledOnce());
  mocks.base.activeOrderId='b';rerender();
  await act(async()=>{finish({result:{success:true,sale_id:'sale-a',order_completed:true},error:null});await pending;});
  expect(mocks.base.activeOrderId).toBe('b');
  expect(mocks.base.resetWorkspace).not.toHaveBeenCalled();
});
it('keeps the known terminal local workspace instead of opening checkout or open-check print',async()=>{
 mocks.base.blockKnownTerminalOrder.mockReturnValue(true);
 const {result}=renderHook(()=>usePosOrder({...input,effSettings:{}} as unknown as UsePosOrderInput));
 await act(async()=>{result.current.setCheckoutOpen(true);await result.current.printReceipt();expect(await result.current.completeSale()).toBe(false);});
 expect(mocks.fetch).not.toHaveBeenCalled();expect(mocks.pay).not.toHaveBeenCalled();expect(mocks.invoice).not.toHaveBeenCalled();expect(mocks.base.resetWorkspace).not.toHaveBeenCalled();
});
it('recovers an ambiguous linked payment with its exact original attempt without a new preview', async () => {
  mocks.fetch.mockResolvedValueOnce(preview('a','branch-a','warehouse-a')).mockResolvedValueOnce({preview:null,error:'ORDER_NOT_EDITABLE'});
  mocks.pay.mockResolvedValueOnce({result:null,error:'Network timeout'}).mockResolvedValueOnce({result:{success:true,sale_id:'sale-a',invoice_number:'INV',idempotent_replay:true,order_completed:true},error:null});
  const {result}=renderHook(()=>usePosOrder(input));
  await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
  mocks.base.blockKnownTerminalOrder.mockReturnValue(true);
  await act(async()=>{expect(await result.current.completeSale()).toBe(true);});
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  expect(mocks.pay).toHaveBeenCalledTimes(2);
  expect(mocks.pay.mock.calls[1]).toEqual(mocks.pay.mock.calls[0]);
  expect(mocks.invoice).toHaveBeenCalledOnce();
  expect(mocks.base.resetWorkspace).toHaveBeenCalledOnce();
});

it('does not discard newer local cart edits while recovering an earlier ambiguous payment',async()=>{
 mocks.fetch.mockResolvedValue(preview('a','branch-a','warehouse-a'));
 mocks.pay.mockResolvedValueOnce({result:null,error:'Network timeout'}).mockResolvedValueOnce({result:{success:true,sale_id:'sale-a',order_completed:true},error:null});
 const {result,rerender}=renderHook(()=>usePosOrder(input));
 await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
 mocks.base.cart=[];rerender();
 await act(async()=>{expect(await result.current.completeSale()).toBe(true);});
 expect(mocks.base.resetWorkspace).not.toHaveBeenCalled();
 expect(mocks.pay.mock.calls[1]).toEqual(mocks.pay.mock.calls[0]);
});

it('persists an explicit confirmation of the same saved discount amount',async()=>{
 mocks.permissions.canDiscount=true;
 const saved=preview('a','branch-a','warehouse-a');saved.preview.discount_amount=5;saved.preview.total=15;
 mocks.fetch.mockResolvedValue(saved);mocks.discount.mockResolvedValue({data:{success:true},error:null});
 const {result,rerender}=renderHook(()=>usePosOrder(input));
 act(()=>result.current.setDiscountAmount(5));mocks.base.discountAmount=5;rerender();
 await act(async()=>{await result.current.completeSale();});
 expect(mocks.discount).toHaveBeenCalledWith({p_order_id:'a',p_discount_amount:5,p_approval_request_id:null});
});

it('rejects checkout and payment when a previously sent order contains an unsent addition', async () => {
  const value=preview('a','branch-a','warehouse-a');value.preview.unsent_quantity=1;
  mocks.fetch.mockResolvedValue(value);
  const {result}=renderHook(()=>usePosOrder(input));
  await act(async()=>{result.current.setCheckoutOpen(true);});
  expect(mocks.base.setCheckoutOpen).not.toHaveBeenCalledWith(true);
  await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
  expect(mocks.pay).not.toHaveBeenCalled();expect(mocks.invoice).not.toHaveBeenCalled();
});

it('clears a terminal server order instead of leaving its closed cart available for checkout',async()=>{
 mocks.fetch.mockResolvedValue({preview:null,error:'ORDER_NOT_EDITABLE',diagnostic:{success:false,error:'ORDER_NOT_EDITABLE'}});
 const {result}=renderHook(()=>usePosOrder(input));
 await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
 expect(mocks.base.resetWorkspace).toHaveBeenCalledOnce();expect(mocks.pay).not.toHaveBeenCalled();
});

describe('explicit paid-receipt entry after confirmed linked sale', () => {
  const printInput={...input,effSettings:{}} as unknown as UsePosOrderInput;
  async function completedLinkedReceipt() {
    mocks.permissions.canPrint=true;
    mocks.receiptHtml.mockReset().mockResolvedValue('receipt-html');
    mocks.printWindow.mockReset().mockReturnValue(true);
    mocks.base.printReceipt.mockReset().mockResolvedValue(undefined);
    mocks.fetch.mockResolvedValue(preview('a','branch-a','warehouse-a'));
    mocks.pay.mockResolvedValue({result:{success:true,sale_id:'sale-a',invoice_number:'INV',order_completed:true},error:null});
    const hook=renderHook(()=>usePosOrder(printInput));
    await act(async()=>{expect(await hook.result.current.completeSale()).toBe(true);});
    mocks.base.activeOrderId=null;hook.rerender();
    expect(hook.result.current.receiptSaleId).toBe('sale-a');
    expect(mocks.pay).toHaveBeenCalledOnce();
    expect(mocks.receiptHtml).not.toHaveBeenCalled();
    return hook;
  }
  it('shares the busy guard across keyboard/header and paid modal requests',async()=>{
    const {result}=await completedLinkedReceipt();
    let finish!: (html:string)=>void;
    mocks.receiptHtml.mockImplementationOnce(()=>new Promise<string>(resolve=>{finish=resolve;}));
    let first!:Promise<void>;
    act(()=>{first=result.current.printReceipt();});
    await waitFor(()=>expect(mocks.receiptHtml).toHaveBeenCalledTimes(1));
    await act(async()=>{await result.current.printPaidReceipt();});
    await act(async()=>{finish('receipt-html');await first;});
    expect(mocks.receiptHtml).toHaveBeenCalledTimes(1);
    expect(mocks.printWindow).toHaveBeenCalledTimes(1);
    expect(mocks.pay).toHaveBeenCalledOnce();
  });
  it('handles a pending approval from the shortcut without an unhandled rejection',async()=>{
    const {result}=await completedLinkedReceipt();
    mocks.receiptHtml.mockRejectedValueOnce(new ReceiptPrintApprovalError('REPRINT_APPROVAL_PENDING','approval pending'));
    await act(async()=>{await expect(result.current.printReceipt()).resolves.toBeUndefined();});
    expect(mocks.show).toHaveBeenCalledWith('Reprint is awaiting manager approval.','warning');
    expect(mocks.printWindow).not.toHaveBeenCalled();
    expect(mocks.pay).toHaveBeenCalledOnce();
  });
  it('handles an unavailable popup from the shortcut without repeating payment',async()=>{
    const {result}=await completedLinkedReceipt();
    mocks.printWindow.mockReturnValueOnce(false);
    await act(async()=>{await result.current.printReceipt();});
    expect(mocks.show).toHaveBeenCalledWith('Could not open receipt printing','error',{
      action:'pos_paid_receipt_print',source:'PRINT_WINDOW_UNAVAILABLE',issueKind:'technical',
    });
    expect(mocks.pay).toHaveBeenCalledOnce();
  });
  it('supports intentional history printing after skipping the success dialog',async()=>{
    const {result}=await completedLinkedReceipt();
    act(()=>result.current.closeReceipt());
    expect(result.current.receiptSaleId).toBeNull();
    await act(async()=>{await result.current.printReceipt();});
    expect(mocks.receiptHtml).toHaveBeenCalledWith(expect.objectContaining({saleId:'sale-a'}),expect.anything(),'en',false);
    expect(mocks.printWindow).toHaveBeenCalledTimes(1);
  });
  it('does not print a prior sale for a new unpersisted cart',async()=>{
    const {result,rerender}=await completedLinkedReceipt();
    act(()=>result.current.closeReceipt());
    mocks.base.cart=[{} as never];rerender();
    await act(async()=>{await result.current.printReceipt();});
    expect(mocks.receiptHtml).not.toHaveBeenCalled();
    expect(mocks.printWindow).not.toHaveBeenCalled();
    expect(mocks.base.printReceipt).toHaveBeenCalledOnce();
    expect(mocks.pay).toHaveBeenCalledOnce();
  });
});

describe('bounded POS transfer diagnostics', () => {
  it('keeps a known occupied-table guard separate from technical failures', async () => {
    mocks.transfer.mockResolvedValueOnce({data:{success:false,error:'TARGET_TABLE_OCCUPIED'},error:null});
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{expect(await result.current.transferOrderToTable('order-private','from-private','target-private')).toBe(false);});
    expect(mocks.transfer).toHaveBeenCalledTimes(1);
    expect(mocks.show).toHaveBeenCalledWith('The target table already has an active order.','error',{
      action:'pos_order_transfer',source:'TARGET_TABLE_OCCUPIED',issueKind:'expected',
    });
  });
  it('retains only the API identifier, never additional error payload', async () => {
    mocks.transfer.mockResolvedValueOnce({data:null,error:{code:'PGRST116',message:'Ordinary visible message',details:'private-value',stack:'private-stack'}});
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{expect(await result.current.transferOrderToTable('order-private','from-private','target-private')).toBe(false);});
    expect(mocks.transfer).toHaveBeenCalledTimes(1);
    expect(mocks.show).toHaveBeenCalledWith('Ordinary visible message','error',{
      action:'pos_order_transfer',source:'PGRST116',issueKind:'technical',
    });
  });
  it('keeps an unrecognized value technical and bounded without guessing a cause', async () => {
    mocks.transfer.mockRejectedValueOnce({code:'PRIVATE_CUSTOMER_TOKEN',message:'private customer data'});
    const {result}=renderHook(()=>usePosOrder(input));
    await act(async()=>{expect(await result.current.transferOrderToTable('order-private','from-private','target-private')).toBe(false);});
    expect(mocks.show).toHaveBeenCalledWith('Order transfer failed','error',{
      action:'pos_order_transfer',source:'CLIENT_ERROR',issueKind:'technical',
    });
  });
  it('preserves payment refusal and gives a distinct discount-save phase', async () => {
    mocks.permissions.canDiscount=true;
    mocks.fetch.mockResolvedValue(preview('a','branch-a','warehouse-a'));
    mocks.discount.mockResolvedValueOnce({data:{success:false,error:'MANAGER_APPROVAL_REQUIRED'},error:null});
    const {result,rerender}=renderHook(()=>usePosOrder(input));
    act(()=>result.current.setDiscountAmount(5));
    mocks.base.discountAmount=5; rerender();
    await act(async()=>{expect(await result.current.completeSale()).toBe(false);});
    expect(mocks.pay).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith('MANAGER_APPROVAL_REQUIRED','error',{
      action:'pos_settlement_discount_save',source:'MANAGER_APPROVAL_REQUIRED',issueKind:'expected',
    });
  });
});
