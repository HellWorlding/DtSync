import { createClient } from '@supabase/supabase-js';
import type { Backend } from '../../../../packages/shared/src/inbox/backend';
import { createSupabaseBackend } from '../backend/supabase';

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

// The provider is chosen here and nowhere else; the rest of the app sees `Backend`.
// Only password sign-in is used. Reading a session out of the address bar would let a
// crafted link sign this browser in to someone else's account without any prompt.
export const backend: Backend | null = url && key
  ? createSupabaseBackend(createClient(url, key, { auth: { detectSessionInUrl: false } }), { url, publishableKey: key })
  : null;

export function getDeviceName(userId: string): string {
  try {
    return localStorage.getItem(`dtsync:device:${userId}`) ?? '';
  } catch {
    return '';
  }
}

export function setDeviceName(userId: string, name: string): void {
  localStorage.setItem(`dtsync:device:${userId}`, name);
}
