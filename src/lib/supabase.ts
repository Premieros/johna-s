import { createClient } from '@supabase/supabase-js';
import { reportCachingFetch as cachedFetch } from './reportRequestCache';
import { createAuthenticatedOptionalRpcFetch } from './authenticatedOptionalRpcFetch';

const supabaseUrl =
  (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim() ||
  'https://azzdesuowpdcoflmyezn.supabase.co';
const supabaseAnonKey =
  (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim() ||
  '';

if (!supabaseUrl) {
  throw new Error('Supabase URL is missing. Please set VITE_SUPABASE_URL.');
}

const clientPublicKey = supabaseAnonKey || 'placeholder-anon-key-for-build';
const reportCachingFetch = createAuthenticatedOptionalRpcFetch(cachedFetch, supabaseUrl, clientPublicKey);

export const supabase = createClient(supabaseUrl, clientPublicKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
  global: {
    fetch: reportCachingFetch,
  },
});

