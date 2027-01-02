import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import type {FiscalOfflineDeviceBarrierList,FiscalOfflineDrainAck} from '@/api/domains/accounting';
import {ensureOperationalDeviceIdentity,readOperationalDeviceIdentity} from '@/core/runtime/deviceIdentity';
import {readFiscalLocalDrainEvidence} from '@/core/offline/fiscalOfflineDrainEvidence';
const int=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
type Device={reference:string;key:string};
type Attempt={p_branch_id:string;p_device_reference:string;p_device_key:string;p_barrier_reference:string;p_request_id:string;p_counts:number[];p_receipt_candidates:string[]};
export function FiscalOfflineDrainReview({branchId,actorId,ar,onClose}:{branchId:string;actorId:string;ar:boolean;onClose:()=>void}){
 const l=(a:string,b:string)=>ar?a:b;const [device,setDevice]=useState<Device|null>(null),[rows,setRows]=useState<NonNullable<FiscalOfflineDeviceBarrierList['rows']>>([]),[selected,setSelected]=useState(''),[ack,setAck]=useState<FiscalOfflineDrainAck|null>(null),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
 const ctrl=useRef<AbortController|null>(null),generation=useRef(0),attempt=useRef<Attempt|null>(null);
 useEffect(()=>()=>{generation.current++;ctrl.current?.abort();},[]);
 async function register(){
  if(busy)return;const token=++generation.current;ctrl.current?.abort();const c=new AbortController();ctrl.current=c;setBusy(true);setMessage('');setAck(null);setRows([]);setSelected('');setDevice(null);attempt.current=null;
  try{
   const identity=ensureOperationalDeviceIdentity({branchId,deviceType:'pos',appVersion:'web'}),stored=readOperationalDeviceIdentity();
   if(!stored||stored.device_id!==identity.device_id||stored.branch_id!==branchId||stored.device_type!=='pos'){setMessage(l('تعذر حفظ هوية الجهاز محليًا.','Device identity could not be persisted locally.'));return;}
   const r=await accounting.registerFiscalOfflineDevice({p_branch_id:branchId,p_device_key:stored.device_id,p_app_version:'web'},c.signal);
   if(token!==generation.current)return;const d=r.data;
   if(r.error||!d?.success||!d.device_reference||d.branch_id!==branchId||d.registered_only!==true||d.offline_lease_enforced!==false||d.ready!==false){setMessage(l('لم يتأكد تسجيل الجهاز.','Device enrollment not confirmed.'));return;}
   setDevice({reference:d.device_reference,key:stored.device_id});
   const list=await accounting.getFiscalOfflineDeviceBarriers({p_branch_id:branchId,p_device_reference:d.device_reference,p_device_key:stored.device_id},c.signal);
   if(token!==generation.current)return;const p=list.data;
   if(list.error||!p?.success||p.branch_id!==branchId||p.ready!==false||p.local_queues_frozen!==false||!Array.isArray(p.rows)||p.rows.length>12||p.rows.some(x=>!x.barrier_reference||typeof x.period_start!=='string'||typeof x.through_date!=='string'||typeof x.roster_changed!=='boolean')){setMessage(l('تعذر عرض فترات الفحص.','Device review periods are unavailable.'));return;}
   setRows(p.rows);if(!p.rows.length)setMessage(l('تم تسجيل الجهاز. اطلب من المالك تجهيز قائمة فحص الأجهزة ثم حدثها هنا.','Device enrolled. Ask the owner to prepare a device roster, then refresh here.'));
  }catch{if(token===generation.current)setMessage(l('تعذر قراءة حالة الجهاز.','Device review unavailable.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 async function submit(){
  if(busy||!device||!selected||!rows.some(x=>x.barrier_reference===selected&&!x.roster_changed))return;
  const token=++generation.current;ctrl.current?.abort();const c=new AbortController();ctrl.current=c;setBusy(true);setMessage('');setAck(null);
  try{
   const evidence=await readFiscalLocalDrainEvidence(branchId,actorId);if(token!==generation.current)return;
   if(!evidence.available||evidence.receiptCandidateKeys.length>500){setMessage(l('تعذر فحص الطوابير المحلية. لا يعتبر الجهاز فارغًا.','Local queues could not be inspected. This device is not considered empty.'));return;}
   const args={p_branch_id:branchId,p_device_reference:device.reference,p_device_key:device.key,p_barrier_reference:selected,p_counts:[evidence.pendingSales,evidence.pendingLegacySales,evidence.unverifiedOrders,evidence.unknownScopeOrShape,evidence.unverifiedSyncedSales],p_receipt_candidates:evidence.receiptCandidateKeys};
   const previous=attempt.current;if(previous&&JSON.stringify({...previous,p_request_id:undefined})!==JSON.stringify(args))attempt.current=null;
   const r=await accounting.ackFiscalOfflineDrain(attempt.current??(attempt.current={...args,p_request_id:crypto.randomUUID()}),c.signal);
   if(token!==generation.current)return;const p=r.data;
   if(r.error||!p?.success||!p.ack_reference||p.ready!==false||p.whole_branch_verified!==false||p.local_queues_frozen!==false||p.receipt_payload_verified!==false||!int(p.unresolved_count)||!int(p.receipt_candidate_count)||!int(p.verified_receipt_count)||p.verified_receipt_count>p.receipt_candidate_count||p.local_candidate_clear!==(p.unresolved_count===0&&p.verified_receipt_count===p.receipt_candidate_count)){
    if(p?.error)attempt.current=null;setMessage(l('لم يتأكد إرسال الفحص. حدث قائمة الأجهزة إذا تغيرت.','Device review not confirmed. Refresh the roster if it changed.'));return;
   }
   attempt.current=null;setAck(p);
  }catch{if(token===generation.current)setMessage(l('لم يتأكد إرسال الفحص.','Device review not confirmed.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 return <div role="dialog" aria-modal="true" aria-label={l('فحص أوفلاين الجهاز','Offline device review')} className="fixed inset-0 z-[100] grid place-items-center bg-black/40 p-4"><section className="w-full max-w-md space-y-3 rounded-xl bg-ui-surface p-4 shadow-ui-xl" data-testid="pos-offline-drain-review">
  <h3 className="font-bold">{l('فحص أوفلاين الجهاز','Offline device review')}</h3><p>{l('الفحص يرسل حالة هذا الجهاز فقط ولا يغير أي فاتورة أو يغلق الفترة.','Review reports this device only; it never changes an invoice or closes the period.')}</p>
  <button type="button" disabled={busy} onClick={()=>void register()} className="rounded border px-3 py-2">{l('تسجيل الجهاز / تحديث الفترات','Register device / refresh periods')}</button>
  {rows.length>0&&<><label>{l('الفترة','Period')} <select aria-label={l('فترة الفحص','Review period')} value={selected} disabled={busy} onChange={e=>{setSelected(e.target.value);attempt.current=null;setAck(null);}}><option value="">{l('اختر الفترة','Choose period')}</option>{rows.map(r=><option key={r.barrier_reference} value={r.barrier_reference} disabled={r.roster_changed}>{r.period_start} → {r.through_date}{r.roster_changed?l(' (قائمة تغيرت)',' (Roster changed)'):''}</option>)}</select></label><button type="button" disabled={busy||!selected||!device} onClick={()=>void submit()} className="rounded border px-3 py-2">{l('فحص الطوابير وإرسال النتيجة','Inspect queues and report')}</button></>}
  {message&&<p role="alert">{message}</p>}{ack&&<p role="status">{l('الحركات المعلقة أو غير المثبتة','Pending or unverified movements')}: {ack.unresolved_count} · {l('مفاتيح الإيصالات المطابقة','Matched receipt keys')}: {ack.verified_receipt_count}/{ack.receipt_candidate_count}. {l('لا يزال اعتماد كل الأجهزة غير مثبت.','Complete device coverage remains unverified.')}</p>}
  <button type="button" onClick={onClose} className="rounded border px-3 py-2">{l('إغلاق النافذة','Close dialog')}</button>
 </section></div>;
}
