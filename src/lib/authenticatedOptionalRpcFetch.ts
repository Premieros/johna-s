type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

// These two RPCs have authenticated EXECUTE grants only. A missing session
// must not turn the Supabase fallback public key into a network request.
// Other public and protected endpoints keep their existing transport policy.
const protectedPaths = new Set([
  '/rest/v1/rpc/record_user_issue',
  '/rest/v1/rpc/get_pos_order_operator_labels',
]);

export function createAuthenticatedOptionalRpcFetch(baseFetch: FetchLike, projectUrl: string, publicKey: string): FetchLike {
  const origin = new URL(projectUrl).origin;
  return async (input, init) => {
    let request: Request;
    try {
      request = new Request(input instanceof Request ? input.clone() : input, init);
    } catch {
      return baseFetch(input, init);
    }
    const url = new URL(request.url);
    if (url.origin !== origin || !protectedPaths.has(url.pathname)) return baseFetch(input, init);
    const bearer = /^Bearer\s+([^\s]+)$/i.exec(request.headers.get('authorization') || '')?.[1];
    const apiKey = request.headers.get('apikey');
    if (bearer && bearer !== publicKey && bearer !== apiKey) return baseFetch(input, init);
    return new Response(JSON.stringify({ code: 'AUTH_REQUIRED', message: 'Authentication required', details: null, hint: null }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  };
}
