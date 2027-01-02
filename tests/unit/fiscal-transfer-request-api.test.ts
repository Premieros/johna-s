import {webcrypto,randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
const rpc=vi.hoisted(()=>vi.fn());
vi.mock('../../src/api/rpc',()=>({rpc}));
import {inventory} from '../../src/api/domains/inventory';
const p={p_from_warehouse_id:'from',p_to_warehouse_id:'to',p_branch_id:'branch',p_items:[{item_type:'raw_material' as const,item_id:'raw',destination_item_id:'raw',quantity:2,unit_cost:5}],p_reason:null,p_notes:null};
describe('actual transfer API receipt-aware request routing',()=>{
 const map=new Map<string,string>();
 beforeEach(()=>{rpc.mockReset();map.clear();vi.stubGlobal('crypto',{subtle:webcrypto.subtle,randomUUID});vi.stubGlobal('sessionStorage',{getItem:(k:string)=>map.get(k)??null,setItem:(k:string,v:string)=>map.set(k,v),removeItem:(k:string)=>map.delete(k)});});
 afterEach(()=>vi.unstubAllGlobals());
 it('ordinary no-receipt request preserves the existing canonical RPC',async()=>{
  rpc.mockResolvedValueOnce({data:{success:true,mode:'legacy'},error:null}).mockResolvedValueOnce({data:{success:true,transfer_id:'old'},error:null});
  expect((await inventory.createTransfer(p)).data).toMatchObject({success:true,transfer_id:'old'});
  expect(rpc).toHaveBeenLastCalledWith('create_warehouse_transfer',p);expect(map.size).toBe(0);
 });
 it('does not call a writer when preflight is unknown or unsupported',async()=>{
  rpc.mockResolvedValueOnce({data:null,error:{message:'offline'}});
  expect((await inventory.createTransfer(p)).data).toEqual({success:false,error:'FISCAL_TRANSFER_PREFLIGHT_UNAVAILABLE'});
  expect(rpc).toHaveBeenCalledTimes(1);rpc.mockReset();
  rpc.mockResolvedValueOnce({data:{success:true,mode:'fiscal',ready:false,error:'FISCAL_TRANSFER_REQUEST_NOT_READY'},error:null});
  expect((await inventory.createTransfer(p)).data).toMatchObject({success:false,error:'FISCAL_TRANSFER_REQUEST_NOT_READY'});
  expect(rpc).toHaveBeenCalledTimes(1);
 });
 it('persists the same operation UUID and date through a lost response and replays exactly once',async()=>{
  const state={data:{success:true,mode:'fiscal',ready:true,business_date:'2027-01-01'},error:null};
  rpc.mockResolvedValueOnce(state).mockResolvedValueOnce({data:null,error:{message:'connection lost'}});
  expect((await inventory.createTransfer(p)).error).toBeTruthy();expect(map.size).toBe(1);
  const request=rpc.mock.calls[1][1];
  expect(request).toMatchObject({...p,p_operation_id:expect.any(String),p_business_date:'2027-01-01'});
  rpc.mockResolvedValueOnce(state).mockResolvedValueOnce({data:{success:true,transfer_id:'new',replay:true},error:null});
  expect((await inventory.createTransfer(p)).data).toMatchObject({success:true,replay:true,transfer_id:'new'});
  expect(rpc.mock.calls[3]).toEqual(['process_fiscal_transfer_request',request]);expect(map.size).toBe(0);
 });
 it('legacy pending revision and rejection still call their canonical RPCs',async()=>{
  const legacy={data:{success:true,mode:'legacy'},error:null},result={data:{success:true},error:null};
  const revise={p_transfer_id:'t',p_original_items:[{id:'i',quantity:1}],p_items:[{id:'i',quantity:2}]};
  rpc.mockResolvedValueOnce(legacy).mockResolvedValueOnce(result);
  expect((await inventory.revisePendingTransfer(revise)).data?.success).toBe(true);
  expect(rpc).toHaveBeenLastCalledWith('revise_pending_warehouse_transfer',revise);
  rpc.mockResolvedValueOnce(legacy).mockResolvedValueOnce(result);
  expect((await inventory.rejectTransfer({p_transfer_id:'t',p_reason:'reason'})).data?.success).toBe(true);
  expect(rpc).toHaveBeenLastCalledWith('reject_warehouse_transfer',{p_transfer_id:'t',p_reason:'reason'});
 });
 it('receipt pending rejection and retry bind the same original action without hidden mutation',async()=>{
  const state={data:{success:true,mode:'fiscal',ready:true,business_date:'2027-01-01'},error:null},p={p_transfer_id:'t',p_reason:'reason'};
  rpc.mockResolvedValueOnce(state).mockResolvedValueOnce({data:null,error:{message:'lost'}});
  expect((await inventory.rejectTransfer(p)).error).toBeTruthy();
  const sent=rpc.mock.calls[1];expect(sent[0]).toBe('process_fiscal_transfer_pending_action');
  expect(sent[1]).toMatchObject({...p,p_action:'reject',p_original_items:null,p_items:null,p_business_date:'2027-01-01',p_operation_id:expect.any(String)});
  rpc.mockResolvedValueOnce(state).mockResolvedValueOnce({data:{success:true,replay:true},error:null});
  expect((await inventory.rejectTransfer(p)).data).toMatchObject({success:true,replay:true});
  expect(rpc.mock.calls[3]).toEqual(sent);expect(map.size).toBe(0);
 });

});
