import {beforeEach,describe,expect,it,vi} from 'vitest';
import {loadRawAdjustmentWarehouses,mayUseRawAdjustmentHandoff,rawAdjustmentActorScope,readRawAdjustmentHandoff,verifyRawAdjustmentTarget} from '@/features/inventory/services/rawAdjustmentHandoff';
const m=vi.hoisted(()=>({from:vi.fn(),select:vi.fn(),eq:vi.fn(),order:vi.fn(),maybeSingle:vi.fn(),results:new Map<string,unknown>()}));
vi.mock('@/api',()=>({supabase:{from:m.from}}));
const request={actorScope:'actor',branchId:'a',warehouseId:'w2',materialId:'r'};
beforeEach(()=>{
 vi.clearAllMocks();m.results.clear();
 m.from.mockImplementation((table:string)=>{
  const query={select:(value:string)=>{m.select(table,value);return query;},
    eq:(column:string,value:unknown)=>{m.eq(table,column,value);return query;},
    order:(column:string)=>{m.order(table,column);return Promise.resolve(m.results.get(table));},
    maybeSingle:()=>{m.maybeSingle(table);return Promise.resolve(m.results.get(table));}};
  return query;
 });
});
describe('exact active warehouse handoff evidence',()=>{
 it('only requests the selected branch active warehouse list and rejects returned out-of-scope rows',async()=>{
  m.results.set('warehouses',{data:[{id:'w2',name:'valid',branch_id:'a',is_active:true},{id:'bad',name:'foreign',branch_id:'b',is_active:true},{id:'inactive',branch_id:'a',is_active:false}],error:null});
  expect(await loadRawAdjustmentWarehouses('a')).toEqual([{id:'w2',name:'valid',branch_id:'a',is_active:true}]);
  expect(m.from.mock.calls).toEqual([['warehouses']]);expect(m.eq.mock.calls).toEqual([['warehouses','branch_id','a'],['warehouses','is_active',true]]);
 });
 it('verifies exact branch, warehouse and material identity and active flags; no quantities are guessed',async()=>{
  const branch={id:'a',name:'A',is_active:true},warehouse={id:'w2',name:'W2',branch_id:'a',is_active:true},material={id:'r',name:'R',branch_id:'a',is_active:true};
  m.results.set('branches',{data:branch,error:null});m.results.set('warehouses',{data:warehouse,error:null});m.results.set('raw_materials',{data:material,error:null});
  expect(await verifyRawAdjustmentTarget(request)).toEqual({branch,warehouse,material});
  expect(m.eq.mock.calls).toEqual([['branches','id','a'],['branches','is_active',true],['warehouses','id','w2'],['warehouses','branch_id','a'],['warehouses','is_active',true],['raw_materials','id','r'],['raw_materials','branch_id','a'],['raw_materials','is_active',true]]);
  m.results.set('raw_materials',{data:{...material,branch_id:'b'},error:null});
  expect(await verifyRawAdjustmentTarget(request)).toBeNull();
 });
 it('requires matching active profile/session, current branch and explicit permission; malformed state ignored',()=>{
  expect(rawAdjustmentActorScope({id:'u',role:'r',branch_id:'a',is_active:true},'u')).toBe(JSON.stringify(['u','r','a']));
  expect(rawAdjustmentActorScope({id:'u',is_active:true},'other')).toBeNull();
  expect(rawAdjustmentActorScope({id:'u',is_active:false},'u')).toBeNull();
  expect(readRawAdjustmentHandoff({rawAdjustmentHandoff:request})).toEqual(request);
  expect(readRawAdjustmentHandoff({rawAdjustmentHandoff:{...request,warehouseId:''}})).toBeNull();
  expect(mayUseRawAdjustmentHandoff(request,'actor','a',true)).toBe(true);
  expect(mayUseRawAdjustmentHandoff(request,'actor','a',false)).toBe(false);
  expect(mayUseRawAdjustmentHandoff(request,'actor','b',true)).toBe(false);
  expect(mayUseRawAdjustmentHandoff(request,'other','a',true)).toBe(false);
 });
});
