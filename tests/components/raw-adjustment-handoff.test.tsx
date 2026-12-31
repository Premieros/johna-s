import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { RawMaterialsPage } from '@/features/manufacturing/pages/RawMaterialsPage';
import { StockCountsPage } from '@/features/inventory/pages/StockCountsPage';

const m=vi.hoisted(()=>({
  branch:'branch-a',userId:'user-a',role:'warehouse_manager',permissions:new Set<string>(),
  t:(key:string)=>key,show:vi.fn(),warehouses:vi.fn(),verify:vi.fn(),meta:vi.fn(),countMeta:vi.fn(),
  create:vi.fn(),submit:vi.fn(),approve:vi.fn(),apply:vi.fn(),adjust:vi.fn(),reload:vi.fn(),
}));
vi.mock('@/context/AuthContext',()=>({useAuth:()=>({user:{id:m.userId,role:m.role,branch_id:m.branch,is_active:true},session:{user:{id:m.userId}}})}));
vi.mock('@/context/LanguageContext',()=>({useLanguage:()=>({lang:'en',t:m.t})}));
vi.mock('@/components/Toast',()=>({useToast:()=>({show:m.show})}));
vi.mock('@/lib/useBranchFilter',()=>({useBranchFilter:()=>m.branch}));
vi.mock('@/lib/permissions',()=>({useCan:()=> (permission:string)=>m.permissions.has(permission)}));
vi.mock('@/lib/useHistoryAccess',()=>({useHistoryAccess:()=>({minIso:null})}));
vi.mock('@/lib/audit',()=>({logAudit:vi.fn()}));
vi.mock('@/hooks/usePaginatedRows',()=>({usePaginatedRows:()=>({rows:[],loading:false,error:null,total:0,hasMore:false,loadMore:vi.fn(),refresh:m.reload})}));
vi.mock('@/hooks/useMovementActors',()=>({useMovementActors:()=>({column:(key:string)=>({key,header:key,render:()=>null})})}));
vi.mock('@/api',()=>({supabase:{},inventory:{createStockCount:m.create,submitStockCount:m.submit,approveStockCount:m.approve,applyStockCount:m.apply,adjustRawStock:m.adjust}}));
vi.mock('@/features/manufacturing/services/rawMaterialData',()=>({loadRawMaterialMeta:m.meta,updateRawMaterial:vi.fn(),deleteRawMaterial:vi.fn()}));
vi.mock('@/features/inventory/services/stockCountData',()=>({loadStockCountMetadata:m.countMeta,loadRawMaterialWarehouseSnapshot:vi.fn(),loadStockCountReviewPrices:vi.fn()}));
vi.mock('@/features/inventory/services/rawAdjustmentHandoff',async(importOriginal)=>({
  ...await importOriginal<typeof import('@/features/inventory/services/rawAdjustmentHandoff')>(),
  loadRawAdjustmentWarehouses:m.warehouses,verifyRawAdjustmentTarget:m.verify,
}));

const branch={id:'branch-a',name:'Branch A',is_active:true};
const raw={id:'raw-a',branch_id:branch.id,name:'Flour',code:'RAW-1',is_active:true,unit_id:'unit'};
const one={id:'wh-one',branch_id:branch.id,name:'Warehouse One',is_active:true};
const two={id:'wh-two',branch_id:branch.id,name:'Warehouse Two',is_active:true};
const target={branch,warehouse:two,material:raw};
const request={actorScope:JSON.stringify(['user-a','warehouse_manager','branch-a']),branchId:branch.id,warehouseId:two.id,materialId:raw.id};
const row={id:'aggregate-a',branch_id:branch.id,raw_material_id:raw.id,quantity:16,min_stock:0,raw_material:raw};
function routes(initial: string | {pathname:string;state:unknown}='/raw-materials/stock'){
  return <MemoryRouter initialEntries={[initial]}><Routes>
    <Route path="/raw-materials/stock" element={<RawMaterialsPage view="stock"/>}/>
    <Route path="/stock-counts" element={<StockCountsPage/>}/>
  </Routes></MemoryRouter>;
}
const deferred=<T,>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>((r)=>{resolve=r});return {promise,resolve};};
async function enterHandoff(){
  fireEvent.click((await screen.findAllByTitle('adjustRawStock'))[0]);
  const warehouse=await screen.findByTestId('raw-adjustment-warehouse');
  expect(warehouse).toHaveValue('');
  expect(screen.getByTestId('raw-adjustment-open-count')).toBeDisabled();
  fireEvent.change(warehouse,{target:{value:two.id}});
  fireEvent.click(screen.getByTestId('raw-adjustment-open-count'));
  await screen.findByTestId('raw-adjustment-count-context');
}

beforeEach(()=>{
  vi.clearAllMocks();
  m.branch='branch-a';m.userId='user-a';m.role='warehouse_manager';m.permissions=new Set(['raw_materials.manage','inventory.view','inventory.count.create']);
  m.meta.mockResolvedValue({inventory:[row],currentPrices:[],batches:[],units:[{id:'unit',name:'kg',code:'kg',symbol:'kg'}],branches:[branch]});
  m.countMeta.mockResolvedValue({branches:[branch],warehouses:[one,two],products:[],rawMaterials:[raw]});
  m.warehouses.mockResolvedValue([one,two]);m.verify.mockResolvedValue(target);m.create.mockResolvedValue({data:{success:true},error:null});
});
describe('warehouse count handoff for unavailable branch-total raw adjustment',()=>{
  it('requires explicit selection and measured quantity; saves only one partial draft using exact scope, not direct adjustment',async()=>{
    render(routes());
    await enterHandoff();
    expect(m.warehouses).toHaveBeenCalledWith('branch-a');
    expect(m.verify).toHaveBeenCalledWith(request);
    expect(m.create).not.toHaveBeenCalled();
    const draft=screen.getByTestId('raw-adjustment-count-context').parentElement!;
    expect(within(draft).getByDisplayValue('Warehouse Two')).toBeDisabled();
    expect(within(draft).getByDisplayValue('Branch A')).toBeDisabled();
    expect(within(draft).getByDisplayValue('Flour')).toBeDisabled();
    const qty=within(draft).getByRole('spinbutton');
    expect(qty).toHaveValue(null);
    fireEvent.click(within(draft).getByRole('button',{name:'Save Draft'}));
    expect(m.create).not.toHaveBeenCalled();
    fireEvent.change(qty,{target:{value:'0'}});
    const check=deferred<typeof target>();m.verify.mockReturnValueOnce(check.promise);
    const save=within(draft).getByRole('button',{name:'Save Draft'});
    fireEvent.click(save);fireEvent.click(save);
    expect(m.create).not.toHaveBeenCalled();
    await act(async()=>check.resolve(target));
    await waitFor(()=>expect(m.create).toHaveBeenCalledTimes(1));
    expect(m.create).toHaveBeenCalledWith({p_branch_id:branch.id,p_warehouse_id:two.id,p_count_type:'partial',p_notes:null,p_items:[{product_id:null,raw_material_id:raw.id,counted_quantity:0,reason:null}]});
    expect(m.adjust).not.toHaveBeenCalled();expect(m.submit).not.toHaveBeenCalled();expect(m.approve).not.toHaveBeenCalled();expect(m.apply).not.toHaveBeenCalled();
  });
  it('keeps explanation visible without count permission and performs no warehouse read',async()=>{
    m.permissions.delete('inventory.count.create');render(routes());
    fireEvent.click((await screen.findAllByTitle('adjustRawStock'))[0]);
    expect(screen.getByText(/Direct adjustment of the branch total is currently unavailable/)).toBeVisible();
    expect(screen.getByText(/do not have permission to open and create/)).toBeVisible();
    expect(screen.queryByTestId('raw-adjustment-open-count')).not.toBeInTheDocument();
    expect(m.warehouses).not.toHaveBeenCalled();expect(m.adjust).not.toHaveBeenCalled();
  });
  it('allows explicit warehouse-read retry but discards its delayed result after scope changes',async()=>{
    m.warehouses.mockRejectedValueOnce(new Error('network'));
    const view=render(routes());
    fireEvent.click((await screen.findAllByTitle('adjustRawStock'))[0]);
    await screen.findByText('Could not load warehouses. No count was created.');
    const delayed=deferred<typeof one[]>();m.warehouses.mockReturnValueOnce(delayed.promise);
    fireEvent.click(screen.getByRole('button',{name:'Retry'}));
    await waitFor(()=>expect(m.warehouses).toHaveBeenCalledTimes(2));
    m.branch='branch-b';view.rerender(routes());
    await act(async()=>delayed.resolve([one,two]));
    expect(screen.queryByTestId('raw-adjustment-handoff')).not.toBeInTheDocument();
    expect(m.verify).not.toHaveBeenCalled();expect(m.create).not.toHaveBeenCalled();
  });
  it('refuses a stale destination actor without verifying/creating any target',async()=>{
    m.userId='user-b';
    render(routes({pathname:'/stock-counts',state:{rawAdjustmentHandoff:request}}));
    await waitFor(()=>expect(m.show).toHaveBeenCalledWith(expect.stringContaining('no longer authorized'),'error'));
    expect(m.verify).not.toHaveBeenCalled();expect(screen.queryByTestId('raw-adjustment-count-context')).not.toBeInTheDocument();expect(m.create).not.toHaveBeenCalled();
  });
  it('retries a failed scoped destination read only on explicit request and does not create a count',async()=>{
    m.verify.mockRejectedValueOnce(new Error('network'));
    render(routes({pathname:'/stock-counts',state:{rawAdjustmentHandoff:request}}));
    await screen.findByTestId('raw-adjustment-target-error');
    expect(m.verify).toHaveBeenCalledTimes(1);
    fireEvent.click(within(screen.getByTestId('raw-adjustment-target-error')).getByRole('button',{name:'Retry'}));
    await screen.findByTestId('raw-adjustment-count-context');
    expect(m.verify).toHaveBeenCalledTimes(2);expect(m.create).not.toHaveBeenCalled();
  });
  it('permission change during pre-save verification blocks a delayed write',async()=>{
    const view=render(routes({pathname:'/stock-counts',state:{rawAdjustmentHandoff:request}}));
    const draft=(await screen.findByTestId('raw-adjustment-count-context')).parentElement!;
    fireEvent.change(within(draft).getByRole('spinbutton'),{target:{value:'3'}});
    const delayed=deferred<typeof target>();m.verify.mockReturnValueOnce(delayed.promise);
    fireEvent.click(within(draft).getByRole('button',{name:'Save Draft'}));
    await waitFor(()=>expect(m.verify).toHaveBeenCalledTimes(2));
    m.permissions.delete('inventory.count.create');view.rerender(routes({pathname:'/stock-counts',state:{rawAdjustmentHandoff:request}}));
    await act(async()=>delayed.resolve(target));
    expect(m.create).not.toHaveBeenCalled();expect(screen.queryByTestId('raw-adjustment-count-context')).not.toBeInTheDocument();
  });
  it('keeps the same-scope draft open through repeated cancel/header/backdrop/Escape during an actual delayed create and refreshes its known outcome',async()=>{
    const delayed=deferred<{data:{success:boolean};error:null}>();
    m.create.mockReturnValueOnce(delayed.promise);
    render(routes({pathname:'/stock-counts',state:{rawAdjustmentHandoff:request}}));
    const context=await screen.findByTestId('raw-adjustment-count-context');
    const dialog=screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByRole('spinbutton'),{target:{value:'3'}});
    fireEvent.click(within(dialog).getByRole('button',{name:'Save Draft'}));
    await waitFor(()=>expect(m.create).toHaveBeenCalledTimes(1));
    const cancel=within(dialog).getByRole('button',{name:'cancel'});
    expect(cancel).toBeDisabled();
    fireEvent.click(cancel);fireEvent.click(cancel);
    fireEvent.click(within(dialog).getByRole('button',{name:'Close'}));
    fireEvent.click(screen.getByTestId('modal-backdrop'));
    fireEvent.keyDown(document,{key:'Escape'});
    expect(context).toBeInTheDocument();
    expect(within(dialog).getByRole('status')).toHaveTextContent('Wait for the result before closing');
    expect(within(dialog).getByRole('button',{name:'Save Draft'})).toBeDisabled();
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(m.reload).not.toHaveBeenCalled();
    await act(async()=>delayed.resolve({data:{success:true},error:null}));
    await waitFor(()=>expect(m.reload).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('raw-adjustment-count-context')).not.toBeInTheDocument();
    expect(m.show).toHaveBeenCalledWith('countSaved','success');
    expect(m.create).toHaveBeenCalledTimes(1);
  });
  it('retires a dispatched old-branch result without refreshing or disclosing it to the new branch',async()=>{
    const response=deferred<{data:{success:boolean};error:null}>();
    m.create.mockReturnValueOnce(response.promise);
    const view=render(routes({pathname:'/stock-counts',state:{rawAdjustmentHandoff:request}}));
    await screen.findByTestId('raw-adjustment-count-context');
    const dialog=screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByRole('spinbutton'),{target:{value:'3'}});
    fireEvent.click(within(dialog).getByRole('button',{name:'Save Draft'}));
    await waitFor(()=>expect(m.create).toHaveBeenCalledTimes(1));
    m.branch='branch-b';m.userId='user-b';
    view.rerender(routes({pathname:'/stock-counts',state:{rawAdjustmentHandoff:request}}));
    await waitFor(()=>expect(screen.queryByTestId('raw-adjustment-count-context')).not.toBeInTheDocument());
    await act(async()=>response.resolve({data:{success:true},error:null}));
    expect(m.show).not.toHaveBeenCalledWith('countSaved','success');
    expect(m.reload).not.toHaveBeenCalled();
    expect(m.create).toHaveBeenCalledTimes(1);
  });
  it('uncertain create response shows recorded-list review and never retries automatically',async()=>{
    m.create.mockResolvedValue({data:null,error:{message:'network'}});
    render(routes({pathname:'/stock-counts',state:{rawAdjustmentHandoff:request}}));
    const draft=(await screen.findByTestId('raw-adjustment-count-context')).parentElement!;
    fireEvent.change(within(draft).getByRole('spinbutton'),{target:{value:'3'}});
    fireEvent.click(within(draft).getByRole('button',{name:'Save Draft'}));
    await waitFor(()=>expect(m.show).toHaveBeenCalledWith(expect.stringContaining('Check the count list before retrying'),'error'));
    expect(m.create).toHaveBeenCalledTimes(1);expect(m.reload).toHaveBeenCalled();
    expect(screen.queryByTestId('raw-adjustment-count-context')).not.toBeInTheDocument();
  });
});
