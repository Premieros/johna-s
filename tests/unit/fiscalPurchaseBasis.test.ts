import {describe,expect,it} from 'vitest';
import {fiscalPurchaseBasis} from '@/features/trade/services/fiscalPurchaseBasis';
describe('exact fiscal purchase base units',()=>{
 it('keeps an exact same-base quantity and amount',()=>expect(fiscalPurchaseBasis({line_type:'raw',unit_name:'kg',quantity:2,unit_cost:15.25},'كجم')).toEqual({quantity:2,unit_cost:15.25}));
 it('converts only when base quantity/cost and total are exact',()=>{
  expect(fiscalPurchaseBasis({line_type:'raw',unit_name:'kg',quantity:2,unit_cost:20},'g')).toEqual({quantity:2000,unit_cost:0.02});
  expect(fiscalPurchaseBasis({line_type:'raw',unit_name:'kg',quantity:2,unit_cost:15},'g')).toBeNull();
 });
 it('refuses incompatible or non-base product units, preserves piece aliases',()=>{
  expect(fiscalPurchaseBasis({line_type:'product',unit_name:'piece',quantity:1,unit_cost:20},'box')).toBeNull();
  expect(fiscalPurchaseBasis({line_type:'product',unit_name:'piece',quantity:1,unit_cost:20},'قطعة')).toEqual({quantity:1,unit_cost:20});
 });
});
