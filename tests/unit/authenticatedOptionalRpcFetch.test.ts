import { expect,it,vi } from 'vitest';
import { createAuthenticatedOptionalRpcFetch } from '@/lib/authenticatedOptionalRpcFetch';

const origin = 'https://project.example.test';
const key = 'public-key';
it.each(['record_user_issue','get_pos_order_operator_labels'])('blocks only missing or public fallback bearer for %s', async name => {
 const downstream = vi.fn(async () => new Response('{}'));
 const fetch = createAuthenticatedOptionalRpcFetch(downstream, origin, key);
 const url = origin + '/rest/v1/rpc/' + name;
 const invalidHeaders: HeadersInit[] = [{}, { Authorization: 'Bearer '+key }, { apikey: 'alternate-public', Authorization: 'Bearer alternate-public' }];
 for (const headers of invalidHeaders) {
  const response = await fetch(url, {method:'POST',headers});
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({code:'AUTH_REQUIRED'});
 }
 expect(downstream).not.toHaveBeenCalled();
 const init = {method:'POST', headers:{apikey:key,Authorization:'Bearer valid-user-token'}, body:'{}'};
 expect((await fetch(url, init)).status).toBe(200);
 expect(downstream).toHaveBeenCalledExactlyOnceWith(url, init);
});
it('keeps unrelated RPC/public endpoints and similarly named paths unchanged', async () => {
 const downstream = vi.fn(async () => new Response('{}'));
 const fetch = createAuthenticatedOptionalRpcFetch(downstream, origin, key);
 for (const url of [origin+'/rest/v1/rpc/get_movement_actor_labels',origin+'/rest/v1/rpc/record_user_issue_other',origin+'/auth/v1/token','https://other.example.test/rest/v1/rpc/record_user_issue']) {
  expect((await fetch(url,{headers:{Authorization:'Bearer '+key}})).status).toBe(200);
 }
 expect(downstream).toHaveBeenCalledTimes(4);
});
