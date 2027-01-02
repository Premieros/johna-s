import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {costing} from '@/api/domains/costing';
const mocks=vi.hoisted(()=>({rpc:vi.fn(),session:vi.fn()}));
vi.mock('@/api/rpc',()=>({rpc:mocks.rpc}));
vi.mock('@/lib/supabase',()=>({supabase:{auth:{getSession:mocks.session}}}));
const input={p_raw_material_id:'raw-a',p_branch_id:'branch-a',p_unit_cost:8.123456,p_note:'confirmed'};
const refusal={data:null,error:{message:'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT',code:'P0001'}};
beforeEach(()=>{
 vi.stubGlobal('crypto',webcrypto);sessionStorage.clear();mocks.rpc.mockReset();
 mocks.session.mockReset().mockResolvedValue({data:{session:{user:{id:'actor-a'}}},error:null});
});
afterEach(()=>{vi.unstubAllGlobals();sessionStorage.clear();});
describe('receipt-bound raw approved price transport',()=>{
 it('keeps ordinary no-receipt pricing on the exact legacy RPC without another lookup',async()=>{
  const result={data:{success:true,event_id:'ordinary'},error:null};mocks.rpc.mockResolvedValue(result);
  expect(await costing.setRawMaterialPrice(input)).toEqual(result);
  expect(mocks.rpc.mock.calls).toEqual([['set_raw_material_price',input]]);
  expect(mocks.session).not.toHaveBeenCalled();
 });
 it('retains exact authenticated operation and original date across a lost response',async()=>{
  mocks.rpc.mockResolvedValueOnce(refusal).mockResolvedValueOnce({data:{success:true,mode:'fiscal',ready:true,business_date:'2027-01-02',source_digest:'a'.repeat(32)},error:null}).mockResolvedValueOnce({data:null,error:{message:'network timeout'}});
  expect((await costing.setRawMaterialPrice(input)).error?.message).toBe('network timeout');
  const first=mocks.rpc.mock.calls[2][1];
  expect(first).toMatchObject({p_branch_id:'branch-a',p_raw_material_id:'raw-a',p_business_date:'2027-01-02',p_source_digest:'a'.repeat(32),p_unit_cost:8.123456,p_operation_id:expect.any(String)});
  expect(sessionStorage.length).toBe(1);
  mocks.rpc.mockResolvedValueOnce(refusal).mockResolvedValueOnce({data:{success:true,event_id:'exact',replay:true},error:null});
  expect((await costing.setRawMaterialPrice(input)).data).toEqual({success:true,event_id:'exact',replay:true});
  expect(mocks.rpc.mock.calls[4]).toEqual(['process_fiscal_raw_price',first]);
  expect(sessionStorage.length).toBe(0);
 });
 it('does not post when readiness is absent or an operation belongs to a different actor',async()=>{
  mocks.rpc.mockResolvedValueOnce(refusal).mockResolvedValueOnce({data:{success:true,mode:'fiscal',ready:false,error:'FISCAL_RAW_PRICE_NOT_READY'},error:null});
  expect((await costing.setRawMaterialPrice(input)).data).toEqual({success:false,error:'FISCAL_RAW_PRICE_NOT_READY'});
  expect(mocks.rpc.mock.calls.some(c=>c[0]==='process_fiscal_raw_price')).toBe(false);
  mocks.rpc.mockResolvedValueOnce(refusal).mockResolvedValueOnce({data:{success:true,mode:'fiscal',ready:true,business_date:'2027-01-02',source_digest:'a'.repeat(32)},error:null}).mockResolvedValueOnce({data:null,error:{message:'network timeout'}});
  await costing.setRawMaterialPrice(input);const old=mocks.rpc.mock.calls[4][1];
  mocks.session.mockResolvedValue({data:{session:{user:{id:'actor-b'}}},error:null});
  mocks.rpc.mockResolvedValueOnce(refusal).mockResolvedValueOnce({data:{success:true,mode:'fiscal',ready:true,business_date:'2027-01-02',source_digest:'b'.repeat(32)},error:null}).mockResolvedValueOnce({data:{success:true,event_id:'other'},error:null});
  await costing.setRawMaterialPrice(input);
  expect(mocks.rpc.mock.lastCall?.[1].p_operation_id).not.toBe(old.p_operation_id);
  expect(sessionStorage.length).toBe(1);
 });
});
