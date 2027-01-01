import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import type {FiscalProgramStockPage} from '@/api/domains/accounting';
const size=25;
const amount=(value:unknown)=>value===null||typeof value==='number'&&Number.isFinite(value);
const day=/^\d{4}-\d{2}-\d{2}$/;
export function OwnerProgramStockReview({branch,scopeReference,scopeDigest,bundleReference,bundleDigest,ar}:{branch:string;scopeReference:string;scopeDigest:string;bundleReference:string;bundleDigest:string;ar:boolean}){
 const l=(a:string,b:string)=>ar?a:b;
 const [page,setPage]=useState<FiscalProgramStockPage|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const life=useRef(0),controller=useRef<AbortController|null>(null);
 useEffect(()=>()=>{life.current++;controller.current?.abort();},[]);
 async function load(offset:number){
  const generation=++life.current;controller.current?.abort();const c=new AbortController();controller.current=c;setBusy(true);setError('');setPage(null);
  try{
   const r=await accounting.getFiscalOwnerProgramStockPage({p_branch_id:branch,p_scope_id:scopeReference,p_scope_digest:scopeDigest,p_bundle_id:bundleReference,p_bundle_digest:bundleDigest,p_offset:offset,p_limit:size},c.signal);
   if(generation!==life.current)return;const p=r.data;
   if(r.error||!p?.success||p.branch_id!==branch||p.scope_reference!==scopeReference||p.bundle_reference!==bundleReference||p.bundle_digest!==bundleDigest||p.offset!==offset||p.limit!==size||!Number.isSafeInteger(p.total)||p.total!<0||p.total!>20000||offset>p.total!||!p.terminal_date||!day.test(p.terminal_date)||!p.opening_date||!day.test(p.opening_date)||p.recorded_candidate_only!==true||p.historically_certified!==false||p.current_balance!==false||p.operational_balance_changed!==false||p.ready!==false||!Array.isArray(p.rows)||p.rows.length!==Math.min(size,p.total!-offset)||new Set(p.rows.map(x=>x.key)).size!==p.rows.length||!p.rows.every(x=>/^[0-9a-f]{32}$/.test(x.key)&&['raw','product'].includes(x.kind)&&(x.item_label===null||typeof x.item_label==='string')&&(x.warehouse_label===null||typeof x.warehouse_label==='string')&&typeof x.usable==='boolean'&&(x.recorded_currency===null||typeof x.recorded_currency==='string'&&/^[A-Z]{3}$/.test(x.recorded_currency))&&[x.terminal_quantity,x.terminal_recorded_value,x.new_movement_quantity_as_observed,x.quantity_as_observed].every(amount))){throw Error('STOCK_SOURCE_UNVERIFIED');}
   setPage(p);
  }catch{if(generation===life.current)setError(l('تعذر عرض مصادر المخزون المطابقة.','Could not read the bound stock evidence.'));}
  finally{if(generation===life.current)setBusy(false);}
 }
 return <section className="space-y-2" data-testid="owner-program-stock-review">
  <button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={()=>void load(0)}>{l('عرض تفاصيل المخزون المسجلة','View recorded stock details')}</button>
  {error&&<p role="alert">{error}</p>}
  {page&&<><p>{l('نهاية الفترة','Terminal date')}: {page.terminal_date} · {l('بداية الفترة الجديدة','Next opening date')}: {page.opening_date}</p>
   <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><thead><tr><th>{l('الصنف','Item')}</th><th>{l('المخزن','Warehouse')}</th><th>{l('كمية نهاية الفترة','Terminal quantity')}</th><th>{l('قيمة نهاية الفترة المسجلة','Recorded terminal value')}</th><th>{l('الحركة عند الرصد','Movement at observation')}</th><th>{l('الكمية عند الرصد','Quantity at observation')}</th></tr></thead><tbody>{page.rows!.map(r=><tr key={r.key}><td>{r.item_label??l('اسم غير مثبت','Unknown label')}</td><td>{r.warehouse_label??l('مخزن غير مثبت','Unknown warehouse')}</td><td>{r.terminal_quantity??'—'}</td><td>{r.terminal_recorded_value==null?'—':r.terminal_recorded_value+' '+(r.recorded_currency??l('عملة غير مسجلة','Currency not recorded'))}</td><td>{r.new_movement_quantity_as_observed??'—'}</td><td>{r.quantity_as_observed??'—'}</td></tr>)}</tbody></table></div>
   <p>{l('بيانات مثبتة من المصدر وقت إعداد الأرشيف، وليست رصيد اليوم أو الجرد الفعلي. الناقص لا يعامل كصفر.','Source-bound archive observation, not today’s balance or physical count. Missing values are not zero.')}</p>
   <div className="flex gap-2"><button type="button" disabled={busy||page.offset===0} onClick={()=>void load(Math.max(0,page.offset!-size))}>{l('السابق','Previous')}</button><span>{page.offset!+page.rows!.length}/{page.total}</span><button type="button" disabled={busy||page.offset!+page.rows!.length>=page.total!} onClick={()=>void load(page.offset!+size)}>{l('التالي','Next')}</button></div></>}
 </section>;
}
