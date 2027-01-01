import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import {useBranches} from '@/hooks/useBranches';
import {proposedMinor} from './ProspectiveOpeningDraft';

type Plan=NonNullable<Awaited<ReturnType<typeof accounting.previewFiscalOwnerOpening>>['data']>;
type Choice={mode:'carry_known'|'owner_adjusted'|'default_zero_unverified'|'owner_cash_count_candidate'|'owner_external_statement_candidate';reason:string;amount?:number;opening_date?:string};
const categories=[
 ['cash','نقدي','Cash'],['bank','بنك','Bank'],['card','فيزا','Card'],
 ['employee_receivable','مديونيات الموظفين','Employee receivables'],
 ['supplier_payable','مديونيات الموردين','Supplier payables'],['stock','المخزون','Stock']
] as const;
export function BoundOwnerOpeningReview({branch,day,ar,onBoundDay}:{branch:string;day:string;ar:boolean;onBoundDay:(day:string|null)=>void}){
 const {branches}=useBranches();
 const [plan,setPlan]=useState<Plan|null>(null),[error,setError]=useState(false),[busy,setBusy]=useState(false);
 const [choices,setChoices]=useState<Record<string,Record<string,{mode:string;reason:string;amount:string}>>>({});
 const [validated,setValidated]=useState(false);
 const generation=useRef(0);
 const controller=useRef<AbortController|null>(null);
 useEffect(()=>()=>{generation.current++;controller.current?.abort();onBoundDay(null);},[onBoundDay]);
 const label=(a:string,b:string)=>ar?a:b;
 const nextOpeningDay=()=>{const d=new Date(day+'T00:00:00Z');if(!Number.isFinite(d.getTime()))return null;d.setUTCDate(d.getUTCDate()+1);return d.toISOString().slice(0,10);};
 async function request(check:boolean){
  if(busy)return;
  const packet:Record<string,Record<string,Choice>>={};
  if(check){
   if(!plan?.source_digest)return;
   for(const [id,entries] of Object.entries(choices)){
    for(const [category,input] of Object.entries(entries)){
     if(!input.mode)continue;
     const evidence=plan.proposals?.[id]?.[category];
     const reason=input.reason.trim();
     if(!evidence||!reason){setError(true);setValidated(false);return;}
     let choice:Choice;
     if(input.mode==='carry_known'&&evidence.known_evidence_protected)choice={mode:'carry_known',reason};
     else if(category==='bank'&&!evidence.known_evidence_protected&&(input.mode==='owner_adjusted'||input.mode==='default_zero_unverified')){
      const minor=input.mode==='default_zero_unverified'?0:proposedMinor(input.amount);
      if(minor===null||minor<0){setError(true);setValidated(false);return;}
      choice={mode:input.mode,reason,amount:minor/100};
     }else if((category==='cash'&&input.mode==='owner_cash_count_candidate')||((category==='bank'||category==='card')&&input.mode==='owner_external_statement_candidate')){
      const minor=proposedMinor(input.amount),openingDate=nextOpeningDay();
      if(minor===null||minor<0||!openingDate||(input.mode==='owner_external_statement_candidate'&&evidence.known_evidence_protected&&minor===0)){setError(true);setValidated(false);return;}
      choice={mode:input.mode,reason,amount:minor/100,opening_date:openingDate};
     }else{setError(true);setValidated(false);return;}
     (packet[id]??={})[category]=choice;
    }
   }
  }
  const token=++generation.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;
  setBusy(true);setError(false);setValidated(false);
  try{
   const result=await accounting.previewFiscalOwnerOpening({p_branch_id:branch,p_through_date:day,p_expected_digest:check?plan!.source_digest!:null,p_choices:packet},abort.signal);
   if(token!==generation.current)return;
   const p=result.data;
   if(result.error||p?.success!==true||p.through_date!==day||p.ready!==false||p.owner_confirmation_available!==false||p.opening_applied!==false||p.receipt_created!==false||!p.source_digest||!p.proposals?.[branch]||Object.keys(p.proposals).some(id=>!branches.some(b=>b.id===id&&b.is_active))){
    setPlan(null);onBoundDay(null);setChoices({});setError(true);return;
   }
   if(check&&(!p.proposal_digest||p.source_digest!==plan?.source_digest||Object.entries(packet).some(([id,entries])=>Object.entries(entries).some(([category,choice])=>{
    const echoed=p.proposals?.[id]?.[category]?.proposal as Record<string,unknown>|null|undefined;
    return !echoed||Object.keys(echoed).length!==Object.keys(choice).length||Object.entries(choice).some(([key,value])=>echoed[key]!==value);
   })))){
    setPlan(null);onBoundDay(null);setChoices({});setError(true);return;
   }
   setPlan(p);onBoundDay(day);if(!check)setChoices({});else setValidated(true);
  }catch{if(token===generation.current){setPlan(null);onBoundDay(null);setChoices({});setError(true);}}
  finally{if(token===generation.current)setBusy(false);}
 }
 function edit(id:string,category:string,patch:Partial<{mode:string;reason:string;amount:string}>){
  setValidated(false);setError(false);setChoices(old=>({...old,[id]:{...old[id],[category]:{...(old[id]?.[category]??{mode:'',reason:'',amount:''}),...patch}}}));
 }
 return <section data-testid="bound-owner-opening-review" className="space-y-2 rounded border border-ui-border p-3">
  <h3 className="font-bold">{label('مراجعة افتتاح المؤسسة من المصدر','Review organization opening from source')}</h3>
  <p>{label('مراجعة الأرصدة المرتبطة بالمصدر فقط. لا يمكن حفظ أو اعتماد أي إغلاق هنا.','Source-bound review only. No close or opening can be saved or approved here.')}</p>
  <p className="text-sm">{label('يمكن للمالك اقتراح النقدي المجرد عند بداية الفترة أو مبلغ كشف البنك وتسوية الفيزا. الاقتراح لا يغيّر قفلة أو مديونية مثبتة.','The owner may propose counted opening cash or a bank/card statement amount. The proposal never changes a recorded closing or obligation.')}</p>
  <button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={()=>void request(false)}>{label('فحص خطة الافتتاح','Review opening plan')}</button>
  {busy&&<span role="status">{label('جارٍ الفحص','Checking…')}</span>}
  {error&&<p role="alert">{label('المصدر أو النطاق أو الاختيار غير مؤكد. أعد الفحص؛ لم يُعتمد أي رصيد.','Source, scope or choice not verified. Review again; no balance approved.')}</p>}
  {plan&&<><section data-testid="whole-scope-coverage-review" className="rounded border p-3">
   <h4 className="font-bold">{label('تغطية مصادر المؤسسة','Organization source coverage')}</h4>
   {plan.coverage_available===true&&plan.coverage_summary&&plan.coverage_current_certified===false?<>
    <p>{label('رصد محفوظ فقط؛ لا يُثبت اكتمال الأرصدة أو القفل','Stored observation only; does not certify complete holdings or closure')} · {plan.coverage_observed_at??label('وقت غير متاح','Time unavailable')}</p>
    <dl className="grid grid-cols-2 gap-2 text-sm">{([
      ['branch_count','الفروع','Branches'],['coordinate_count','مصادر الحسابات والأصناف','Account/catalog coordinates'],
      ['saved_missing_dates','أيام قفلات مفقودة','Missing saved closing days'],['saved_duplicate_dates','أيام مكررة','Duplicate closing days'],['saved_invalid_dates','أيام متعارضة','Conflicting closing days'],
      ['treasury_coordinates_without_selected_proof','حسابات بلا إثبات محدد','Accounts without selected proof'],['party_documents_without_selected_proof','مستندات أطراف بلا إثبات محدد','Party documents without selected proof'],['current_lots_without_selected_proof','دفعات مخزون بلا إثبات محدد','Lots without selected proof']
    ] as const).map(([key,a,b])=><div key={key}><dt>{label(a,b)}</dt><dd>{typeof plan.coverage_summary?.[key]==='number'?plan.coverage_summary[key]:label('غير متاح','Unavailable')}</dd></div>)}</dl>
   </>:<p role="status">{label('لا يوجد رصد كامل محفوظ للنطاق والإصدار الحالي؛ لا تُفترض أرصدة صفرية.','No stored whole-scope observation for this scope and revision; no zero balances inferred.')}</p>}
   </section><p role="status">{label('المصادر المحددة مرتبطة؛ الرصيد الكلي غير مثبت.','Selected sources bound; complete holdings not verified.')}</p>
   {Object.entries(plan.proposals??{}).map(([id,rows])=><div className="rounded border p-2" key={id}>
    <h4 className="font-bold">{branches.find(b=>b.id===id)?.name??label('الفرع','Branch')}</h4>
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><tbody>{categories.map(([category,arabic,english])=>{
     const row=rows[category];if(!row)return null;
     const input=choices[id]?.[category]??{mode:'',reason:'',amount:''};
     const name=label(arabic,english);
     return <tr key={category}><th scope="row" className="p-2 text-start">{name}</th><td className="p-2">{row.known_evidence_protected?label('دليل موجود؛ يحفظ دون تعديل','Evidence protected; retain unchanged'):label('لم يُثبت','Not established')}</td>
      <td><select aria-label={name+' '+label('اختيار الخطة','plan choice')} value={input.mode} disabled={busy} onChange={e=>edit(id,category,{mode:e.target.value,amount:''})}>
       <option value="">{label('بدون اقتراح','No proposal')}</option>
       {row.known_evidence_protected&&<option value="carry_known">{label('الاحتفاظ بالمثبت','Keep evidence')}</option>}
       {category==='cash'&&<option value="owner_cash_count_candidate">{label('اقتراح جرد افتتاحي فعلي','Propose counted opening cash')}</option>}
       {(category==='bank'||category==='card')&&<option value="owner_external_statement_candidate">{label('اقتراح مبلغ كشف أو تسوية','Propose statement amount')}</option>}
       {!row.known_evidence_protected&&category==='bank'&&<><option value="default_zero_unverified">{label('اقتراح صفر افتتاحي غير مثبت','Propose unverified zero')}</option><option value="owner_adjusted">{label('اقتراح رصيد افتتاحي','Propose opening amount')}</option></>}
      </select></td>
      <td>{['owner_adjusted','owner_cash_count_candidate','owner_external_statement_candidate'].includes(input.mode)&&<input aria-label={name+' amount'} inputMode="decimal" value={input.amount} disabled={busy} onChange={e=>edit(id,category,{amount:e.target.value})}/>}</td>
      <td>{input.mode&&<input aria-label={name+' '+label('السبب','plan reason')} value={input.reason} placeholder={input.mode==='owner_cash_count_candidate'?label('جرد فعلي قبل أول حركة','Counted before first movement'):input.mode==='owner_external_statement_candidate'?label('مرجع الكشف أو التسوية','Statement or settlement reference'):undefined} disabled={busy} onChange={e=>edit(id,category,{reason:e.target.value})}/>}</td>
     </tr>;
    })}</tbody></table></div>
   </div>)}
   <button type="button" disabled={busy} onClick={()=>void request(true)} className="rounded border px-3 py-2">{label('مراجعة الاختيارات مع المصدر','Check choices against source')}</button>
   {validated&&<p role="status">{label('تمت مراجعة الاختيارات؛ لم تُحفظ ولم يُفتح أي رصيد.','Choices checked; nothing saved and no opening applied.')}</p>}
  </>}
 </section>;
}
