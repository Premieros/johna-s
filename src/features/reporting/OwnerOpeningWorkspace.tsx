import {useState} from 'react';
import {BoundOwnerOpeningReview} from './BoundOwnerOpeningReview';
import {ProspectiveOpeningDraft} from './ProspectiveOpeningDraft';

/** One opening workspace per selected period; independent of saved-day fetch state. */
export function OwnerOpeningWorkspace({branch,periodStart,periodEnd,currency,ar}:{branch:string;periodStart:string;periodEnd:string;currency:string|null;ar:boolean}){
 const [boundDay,setBoundDay]=useState<string|null>(null);
 return <div data-testid="owner-opening-workspace">
  <BoundOwnerOpeningReview branch={branch} periodStart={periodStart} day={periodEnd} ar={ar} onBoundDay={setBoundDay}/>
  {boundDay!==periodEnd&&<ProspectiveOpeningDraft branch={branch} periodEnd={periodEnd} currency={currency} ar={ar} observation={null}/>}
 </div>;
}
