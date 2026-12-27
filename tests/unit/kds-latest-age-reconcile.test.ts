import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {expect,it} from 'vitest';
const canonical=readFileSync('supabase/migrations/20261102113000_kds_display_latest_send_age.sql','utf8').split('$function$')[1];
const legacy=canonical.replace('COALESCE(oks.sent_at, o.kitchen_sent_at, o.created_at)','COALESCE(o.kitchen_sent_at, MIN(oks.sent_at) OVER (PARTITION BY o.id), o.created_at)').replace(/MAX\(ai\.queue_at\)/g,'MIN(ai.queue_at)');
const hash=(s:string)=>createHash('md5').update(s).digest('hex');
it('reconciles exactly the deployed legacy body to the canonical body without changing the guard or quantity',()=>{
 const m=readFileSync('supabase/migrations/20261227212749_reconcile_kds_latest_send_age.sql','utf8');
 expect(hash(canonical)).toBe('2236c83066982a54977484adf52bbe2f');
 expect(hash(legacy)).toBe('47cc3bad107851d6b2a0719515ee44bf');
 expect(m).toContain(hash(canonical));expect(m).toContain(hash(legacy));
 expect(legacy.replace('COALESCE(o.kitchen_sent_at, MIN(oks.sent_at) OVER (PARTITION BY o.id), o.created_at)','COALESCE(oks.sent_at, o.kitchen_sent_at, o.created_at)').replace(/MIN\(ai\.queue_at\)/g,'MAX(ai.queue_at)')).toBe(canonical);
 expect(m).not.toMatch(/\b(?:UPDATE|DELETE FROM|INSERT INTO) public\./);
});
