import {convertPurchaseUnitPrice} from './purchasePriceUnits';

/** Exact supported fiscal base-unit input; never round a materially different
 * amount/quantity or guess non-equivalent product purchase units. */
export function fiscalPurchaseBasis(line:{line_type:'raw'|'product';unit_name:string;quantity:number;unit_cost:number},basis:string){
 const normalize=(v:string)=>v.trim().toLowerCase();
 const pieces=new Set(['قطعة','حبة','each','ea','pcs','pc','piece','pieces']);
 const same=normalize(line.unit_name)===normalize(basis)||(pieces.has(normalize(line.unit_name))&&pieces.has(normalize(basis)));
 let qty=line.quantity,cost=line.unit_cost;
 if(!same){
  if(line.line_type==='product')return null;
  const converted=convertPurchaseUnitPrice(cost,line.unit_name,basis),ratio=convertPurchaseUnitPrice(1,basis,line.unit_name);
  if(converted===null||ratio===null)return null;
  qty*=ratio;cost=converted;
 }
 const precise=(n:number,dec:number)=>Number.isFinite(n)&&Math.abs(n*10**dec-Math.round(n*10**dec))<1e-6;
 if(qty<=0||qty>1000000||cost<=0||cost>1000000||!precise(qty,4)||!precise(cost,2)||!precise(qty*cost,2)
  ||Math.abs(qty*cost-line.quantity*line.unit_cost)>1e-7||qty*cost>=10000000000)return null;
 return {quantity:Math.round(qty*10000)/10000,unit_cost:Math.round(cost*100)/100};
}
