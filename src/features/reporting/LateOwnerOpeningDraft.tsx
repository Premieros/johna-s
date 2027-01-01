import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import {useBranches} from '@/hooks/useBranches';
import {proposedMinor} from './ProspectiveOpeningDraft';
import {formatFinancialCurrency} from '@/lib/format';
import {LateOwnerCoordinateDraft} from './LateOwnerCoordinateDraft';

type Basis=NonNullable<Awaited<ReturnType<typeof accounting.getFiscalLateOpeningBasis>>['data']>;
type Saved=NonNullable<Awaited<ReturnType<typeof accounting.saveFiscalLateOpeningProposal>>['data']>;
type Row={mode:string;amount:string;reference:string};
const categories=[['cash','النقدي','Cash'],['bank','البنك','Bank'],['card','الفيزا','Card']] as const;
const blank:Row={mode:'defer_unverified',amount:'',reference:''};

export function LateOwnerOpeningDraft({branch,archiveReference,sourceDigest,ar}:{branch:string;archiveReference:string;sourceDigest:string;ar:boolean}){
 const {branches}=useBranches();
 const [basis,setBasis]=useState<Basis|null>(null),[saved,setSaved]=useState<Saved|null>(null);
 const [input,setInput]=useState<Record<string,Record<string,Row>>>({});
 const [busy,setBusy]=useState(false),[error,setError]=useState(false);
 const generation=useRef(0),controller=useRef<AbortController|null>(null),pending=useRef<{id:string;packet:string}|null>(null);
 const label=(a:string,b:string)=>ar?a:b;
 useEffect(()=>{generation.current++;controller.current?.abort();setBasis(null);setSaved(null);setInput({});setError(false);setBusy(false);pending.current=null;return()=>{generation.current++;controller.current?.abort();};},[branch,archiveReference,sourceDigest]);
 function start(){const token=++generation.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;setBusy(true);setError(false);return {token,abort};}
 async function review(){
  if(busy)return;const {token,abort}=start();setSaved(null);
  try{
   const r=await accounting.getFiscalLateOpeningBasis({p_branch_id:branch,p_archive_id:archiveReference,p_source_digest:sourceDigest},abort.signal);
   if(token!==generation.current)return;
   const p=r.data;
   if(r.error||p?.success!==true||p.archive_reference!==archiveReference||p.source_digest!==sourceDigest||p.archive_class!=='late_observed_saved_closes'||!p.opening_date
   ||p.ready!==false||p.historically_certified!==false||p.whole_holdings_assessed!==false||p.owner_confirmation_available!==false||p.opening_applied!==false||p.receipt_created!==false
   ||!p.branches?.[branch]||Object.entries(p.branches).some(([id,row])=>!branches.some(b=>b.id===id&&b.is_active)||row.historical_holdings_assessed!==false||row.operational_obligations_protected!==true
      ||![row.expected_days,row.consistent_days,row.missing_days,row.unresolved_days].every(n=>Number.isInteger(n)&&n>=0)||row.expected_days!==row.consistent_days+row.missing_days+row.unresolved_days)){
    setBasis(null);setError(true);return;
   }
   const next:Record<string,Record<string,Row>>={};
   for(const id of Object.keys(p.branches)){
    next[id]={};
    for(const [category] of categories){
     const choice=p.previous_choices?.[id]?.[category];
     next[id][category]=choice?{mode:choice.mode,amount:typeof choice.amount==='number'?String(choice.amount):'',reference:choice.reference??choice.reason??''}:{...blank};
    }
   }
   setInput(next);setBasis(p);
  }catch{if(token===generation.current){setBasis(null);setError(true);}}
  finally{if(token===generation.current)setBusy(false);}
 }
 function edit(id:string,category:string,patch:Partial<Row>){setSaved(null);setError(false);setInput(old=>({...old,[id]:{...old[id],[category]:{...(old[id]?.[category]??blank),...patch}}}));}
 async function submit(){
  if(busy||!basis?.branches||!basis.opening_date)return;
  const packet:Record<string,Record<string,unknown>>={};
  for(const [id,row] of Object.entries(basis.branches)){
   packet[id]={};
   for(const [category] of categories){
    const choice=input[id]?.[category]??blank;
    if(choice.mode==='carry_known'||choice.mode==='defer_unverified')packet[id][category]={mode:choice.mode};
    else if(choice.mode==='owner_document_candidate'){
     const minor=proposedMinor(choice.amount),reference=choice.reference.trim();
     if(minor===null||minor<0||reference.length<3||reference.length>512){setError(true);return;}
     packet[id][category]={mode:choice.mode,amount:minor/100,opening_date:basis.opening_date,reference};
    }else if(choice.mode==='default_zero_unverified'&&category==='cash'&&row.terminal_status==='missing'){
     const reason=choice.reference.trim();if(reason.length<3||reason.length>512){setError(true);return;}
     packet[id][category]={mode:choice.mode,amount:0,reason};
    }else{setError(true);return;}
   }
  }
  const serialized=JSON.stringify(packet);
  const request=pending.current?.packet===serialized?pending.current:{id:crypto.randomUUID(),packet:serialized};pending.current=request;
  const id=request.id,{token,abort}=start();setSaved(null);
  try{
   const r=await accounting.saveFiscalLateOpeningProposal({p_branch_id:branch,p_archive_id:archiveReference,p_source_digest:sourceDigest,p_request_id:id,p_choices:packet},abort.signal);
   if(token!==generation.current)return;
   const p=r.data,counts=[p?.document_candidates,p?.deferred_unknown,p?.preserve_known,p?.explicit_reporting_zero_candidates];
   if(r.error||p?.success!==true||!counts.every(n=>typeof n==='number'&&Number.isInteger(n)&&n>=0)||counts.reduce<number>((sum,n)=>sum+(n??0),0)!==Object.keys(basis.branches).length*3||!p.proposal_digest||!p.submitted_at||p.opening_date!==basis.opening_date||p.operational_obligations_protected!==true||p.owner_document_candidates_verified!==false
   ||p.ready!==false||p.historically_certified!==false||p.whole_holdings_assessed!==false||p.owner_confirmation_available!==false||p.opening_applied!==false||p.receipt_created!==false){setError(true);return;}
   setSaved(p);
  }catch{if(token===generation.current)setError(true);}
  finally{if(token===generation.current)setBusy(false);}
 }
 const amount=(n:number|null)=>typeof n==='number'&&Number.isFinite(n)?formatFinancialCurrency(n,'',ar?'ar':'en').trim():label('غير مسجل','Not recorded');
 return <section data-testid="late-owner-opening-draft" className="space-y-2 rounded border border-ui-border p-3">
  <button type="button" disabled={busy} onClick={()=>void review()} className="rounded border px-3 py-2">{label('مراجعة اقتراح أرصدة الافتتاح من الأرشيف','Review opening proposals from archive')}</button>
  {error&&<p role="alert">{label('تعذر تأكيد مصدر الاقتراح أو المدخلات. لم يُفتح أي رصيد.','The proposal or its source could not be verified. No opening was applied.')}</p>}
  {basis&&<>
   <p>{label('هذه اقتراحات موثقة يقدّمها المالك لبداية','These are owner-documented opening proposals for')} {basis.opening_date}. {label('لا تُثبت الأرصدة الفعلية القديمة، ولا تغيّر المخزون أو المديونيات أو الفيزا غير المسواة.','They do not certify historical holdings or change stock, debts or unsettled card balances.')}</p>
   {Object.entries(basis.branches??{}).map(([id,row])=><section key={id} className="space-y-2 rounded border p-2">
    <h4 className="font-bold">{branches.find(b=>b.id===id)?.name??label('الفرع','Branch')}</h4>
    <p>{label('آخر قفلة محفوظة: صافي حركة الكاش','Last saved close: net cash movement')} {amount(row.recorded_terminal_cash_net)} · {label('مبيعات الفيزا المسجلة','Recorded card sales')} {amount(row.recorded_terminal_card_sales)}. {label('ليسا رصيدًا فعليًا للخزينة.','These are not physical treasury balances.')}</p>
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><tbody>{categories.map(([category,a,b])=>{
     const choice=input[id]?.[category]??blank,name=label(a,b);return <tr key={category}>
      <th scope="row" className="p-2 text-start">{name}</th>
      <td><select aria-label={name+' '+label('اختيار الافتتاح المتأخر','late opening choice')} value={choice.mode} disabled={busy} onChange={e=>edit(id,category,{mode:e.target.value,amount:'',reference:''})}>
       <option value="defer_unverified">{label('ترك الرصيد غير المثبت دون تغيير','Leave unverified amount unchanged')}</option>
       <option value="carry_known">{label('الاحتفاظ بالمثبت دون تعديل','Keep existing evidence unchanged')}</option>
       <option value="owner_document_candidate">{label('اقتراح مبلغ بمستند افتتاحي','Propose amount with opening document')}</option>
       {category==='cash'&&row.terminal_status==='missing'&&<option value="default_zero_unverified">{label('اقتراح صفر تقريري جديد غير مثبت','Propose unverified new reporting zero')}</option>}
      </select></td>
      <td>{choice.mode==='owner_document_candidate'&&<input aria-label={name+' '+label('المبلغ المقترح','proposed amount')} inputMode="decimal" value={choice.amount} disabled={busy} onChange={e=>edit(id,category,{amount:e.target.value})}/>}</td>
      <td>{(choice.mode==='owner_document_candidate'||choice.mode==='default_zero_unverified')&&<input aria-label={name+' '+label('مرجع المستند أو السبب','document reference or reason')} maxLength={512} value={choice.reference} disabled={busy} onChange={e=>edit(id,category,{reference:e.target.value})}/>}</td>
     </tr>})}</tbody></table></div>
   </section>)}
   <p>{label('المفقود لا يصبح صفرًا تلقائيًا. كل اقتراح يحتاج أدلة وفحصًا قبل الاعتماد.','Missing is never automatically zero. Every proposal requires evidence and review before approval.')}</p>
   <button type="button" disabled={busy} onClick={()=>void submit()} className="rounded border px-3 py-2">{label('حفظ اقتراح الافتتاح فقط','Save opening proposal only')}</button>
   {saved&&<p role="status" data-testid="late-owner-proposal-saved">{label('حُفظ اقتراح المالك للمراجعة فقط؛ لم يُعتمد أي افتتاح أو يُغلق النظام.','Owner proposal saved for review only; no opening was approved and no period was sealed.')} · {label('مستندات مقترحة غير مثبتة','Unverified document candidates')}: {saved.document_candidates} · {label('صفر تقريري مقترح غير مثبت','Unverified reporting zero candidates')}: {saved.explicit_reporting_zero_candidates}</p>}
   <LateOwnerCoordinateDraft branch={branch} archiveReference={archiveReference} sourceDigest={sourceDigest} ar={ar}/>
  </>}
 </section>;
}
