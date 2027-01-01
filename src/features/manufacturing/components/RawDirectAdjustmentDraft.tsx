import {useEffect,useRef,useState} from 'react';
import {inventory} from '@/api';
import type {FiscalRawDirectAdjustmentState} from '@/api/domains/inventory';

type Props={branch:string;warehouse:string;raw:string;actorScope:string;isAr:boolean;onSaved:()=>void};
type Payload=Parameters<typeof inventory.processFiscalRawDirectAdjustment>[0];
type Pending={payload:Payload;approvedCost:number};
const digest=/^[0-9a-f]{32}$/;
const date=/^\d{4}-\d{2}-\d{2}$/;
const quantity=/^\d{1,7}(\.\d{1,4})?$/;
export function RawDirectAdjustmentDraft({branch,warehouse,raw,actorScope,isAr,onSaved}:Props){
 const l=(a:string,b:string)=>isAr?a:b;
 const key='fiscal.raw.direct.'+actorScope+':'+branch+':'+warehouse+':'+raw;
 const [basis,setBasis]=useState<FiscalRawDirectAdjustmentState|null>(null),[target,setTarget]=useState(''),[reason,setReason]=useState('');
 const [pending,setPending]=useState<Pending|null>(null),[blocked,setBlocked]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
 const generation=useRef(0),inFlight=useRef(false),abort=useRef<AbortController|null>(null);
 function validPending(x:Pending|null):x is Pending{
  if(!x)return false;const p=x.payload;return !!p&&p.p_branch_id===branch&&p.p_warehouse_id===warehouse&&p.p_raw_material_id===raw&&typeof p.p_operation_id==='string'&&!!p.p_unit_id
   &&date.test(p.p_business_date)&&Number.isFinite(p.p_expected_quantity)&&Number.isFinite(p.p_new_quantity)&&p.p_expected_quantity!==p.p_new_quantity&&p.p_new_quantity>=0
   &&digest.test(p.p_price_source_digest)&&digest.test(p.p_stock_digest)&&typeof p.p_reason==='string'&&p.p_reason.trim().length>=3
   &&typeof x.approvedCost==='number'&&Number.isFinite(x.approvedCost)&&x.approvedCost>0;
 }
 useEffect(()=>{generation.current++;abort.current?.abort();inFlight.current=false;setBasis(null);setPending(null);setBlocked(false);setBusy(false);setTarget('');setReason('');setMessage('');
  try{const p=sessionStorage.getItem(key);if(p){const x=JSON.parse(p) as Pending;if(!validPending(x))throw Error('invalid stored intent');setPending(x);}}
  catch{setBlocked(true);setMessage(l('تعذر التحقق من محاولة تسوية سابقة. لا تنشئ حركة جديدة.','Could not verify a previous adjustment intent. Do not create another movement.'));}
  return()=>{generation.current++;abort.current?.abort();};
  // Exact scope change retires all callbacks; saved intent stays in storage.
  // eslint-disable-next-line react-hooks/exhaustive-deps
 },[key]);
 function start(){const token=++generation.current;abort.current?.abort();const controller=new AbortController();abort.current=controller;inFlight.current=true;setBusy(true);setMessage('');return{token,signal:controller.signal};}
 function done(token:number){if(token===generation.current){inFlight.current=false;setBusy(false);}}
 async function check(){
  if(inFlight.current||pending||blocked)return;
  const {token,signal}=start();setBasis(null);setTarget('');setReason('');
  try{
   const r=await inventory.getFiscalRawDirectAdjustmentState({p_branch_id:branch,p_warehouse_id:warehouse,p_raw_material_id:raw},signal);
   if(token!==generation.current)return;
   const p=r.data;
   if(r.error||!p?.success){setMessage(l('تعذر التحقق من مسار التسوية المباشرة.','Could not verify the direct adjustment route.'));return;}
   if(p.mode==='legacy'){setMessage(l('التسوية المباشرة غير متاحة هنا؛ مسار الجرد المعتمد ما زال متاحاً.','Direct adjustment is not available here; the approved count route remains available.'));return;}
   if(p.mode!=='fiscal'||p.ready!==true||p.branch_id!==branch||p.warehouse_id!==warehouse||p.raw_material_id!==raw||!p.unit_id||!p.unit_name||!p.business_date||!date.test(p.business_date)
     ||typeof p.recorded_quantity!=='number'||!Number.isFinite(p.recorded_quantity)||p.recorded_quantity<0||typeof p.approved_unit_cost!=='number'||!Number.isFinite(p.approved_unit_cost)||p.approved_unit_cost<=0
     ||!p.price_source||!p.price_at||!p.price_source_digest||!digest.test(p.price_source_digest)||!p.stock_digest||!digest.test(p.stock_digest)||typeof p.decrease_supported!=='boolean'){
    setMessage(l('لا يوجد مسار تسوية مباشر مثبت لهذا المخزن والخامة. لم يتغير المخزون.','No verified direct adjustment path for this warehouse and material. Stock was not changed.'));return;
   }
   setBasis(p);
  }catch{if(token===generation.current)setMessage(l('تعذر التحقق من مسار التسوية.','Could not verify the adjustment route.'));}
  finally{done(token);}
 }
 async function send(x:Pending){
  if(inFlight.current||!validPending(x))return;
  const {token,signal}=start();
  try{
   sessionStorage.setItem(key,JSON.stringify(x));setPending(x);
  }catch{if(token===generation.current)setMessage(l('تعذر حفظ معرّف المحاولة؛ لم ترسل حركة.','Could not preserve the operation intent; no movement was sent.'));done(token);return;}
  try{
   const r=await inventory.processFiscalRawDirectAdjustment(x.payload,signal);
   if(token!==generation.current)return;
   if(r.data?.success===true&&r.data.operation_id===x.payload.p_operation_id&&r.data.recorded_quantity===x.payload.p_new_quantity&&r.data.approved_unit_cost===x.approvedCost){
    sessionStorage.removeItem(key);setPending(null);setBasis(null);setTarget('');setReason('');setMessage(l('تمت التسوية المباشرة مرة واحدة بالسعر المعتمد.','Direct adjustment was recorded once at the approved price.'));onSaved();return;
   }
   if(!r.error&&r.data?.success===false&&r.data.error!=='FISCAL_RAW_DIRECT_OPERATION_CONFLICT'){
    sessionStorage.removeItem(key);setPending(null);setBasis(null);setMessage(l('رفض النظام التسوية. أعد التحقق من الرصيد والسعر قبل محاولة جديدة.','The adjustment was refused. Recheck stock and approved price before a new request.'));return;
   }
   setMessage(l('لم تتأكد نتيجة التسوية. أعد نفس المحاولة فقط.','Adjustment result is unverified. Retry the exact same intent only.'));
  }catch{if(token===generation.current)setMessage(l('لم تتأكد نتيجة التسوية. أعد نفس المحاولة فقط.','Adjustment result is unverified. Retry the exact same intent only.'));}
  finally{done(token);}
 }
 function submit(){
  if(!basis||pending||blocked||busy||!quantity.test(target.trim())||reason.trim().length<3||reason.trim().length>500){setMessage(l('أدخل كمية فعلية وسبباً واضحاً.','Enter an actual quantity and clear reason.'));return;}
  const n=Number(target),before=basis.recorded_quantity!;
  if(!Number.isFinite(n)||n>1000000||n===before||(n<before&&!basis.decrease_supported)){setMessage(l('الكمية غير مدعومة في هذا المسار.','This quantity is unsupported in the direct route.'));return;}
  const payload:Payload={p_operation_id:crypto.randomUUID(),p_branch_id:branch,p_warehouse_id:warehouse,p_raw_material_id:raw,p_unit_id:basis.unit_id!,p_business_date:basis.business_date!,
   p_expected_quantity:before,p_new_quantity:n,p_price_source_digest:basis.price_source_digest!,p_stock_digest:basis.stock_digest!,p_reason:reason.trim()};
  void send({payload,approvedCost:basis.approved_unit_cost!});
 }
 return <section className="space-y-2 rounded border border-ui-border p-2 text-sm" data-testid="raw-direct-adjustment-draft">
  <p className="font-semibold">{l('تسوية مباشرة للمخزن','Direct warehouse adjustment')}</p>
  <p>{l('مسار منفصل عن الجرد، بسعر الاعتماد المسجل فقط.','Separate from counts, using only a recorded approved price.')}</p>
  {!pending&&!basis&&<button type="button" disabled={busy||blocked} className="rounded border px-2 py-1" onClick={()=>void check()}>{l('التحقق من التسوية المباشرة','Check direct adjustment')}</button>}
  {basis&&!pending&&<>
   <p>{l('الكمية المسجلة بالمخزن','Recorded warehouse quantity')}: {basis.recorded_quantity} {basis.unit_name} · {l('السعر المعتمد','Approved cost')}: {basis.approved_unit_cost} · {basis.price_source}</p>
   <label className="block">{l('الكمية الفعلية الجديدة','Actual new quantity')}<input aria-label={l('الكمية الفعلية الجديدة','Actual new quantity')} inputMode="decimal" className="w-full rounded border p-2" value={target} disabled={busy} onChange={e=>setTarget(e.target.value)}/></label>
   <label className="block">{l('سبب التسوية','Adjustment reason')}<input aria-label={l('سبب التسوية','Adjustment reason')} maxLength={500} className="w-full rounded border p-2" value={reason} disabled={busy} onChange={e=>setReason(e.target.value)}/></label>
   <button type="button" disabled={busy} onClick={submit} className="rounded border px-2 py-1">{l('اعتماد التسوية المباشرة','Confirm direct adjustment')}</button>
  </>}
  {pending&&<button type="button" disabled={busy} onClick={()=>void send(pending)} className="rounded border px-2 py-1">{l('إعادة نفس المحاولة','Retry exact adjustment')}</button>}
  {message&&<p role="status">{message}</p>}
 </section>;
}
