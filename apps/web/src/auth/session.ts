import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

// Only password sign-in is used. Reading a session out of the address bar would let a
// crafted link sign this browser in to someone else's account without any prompt.
export const supabase = url && key ? createClient(url, key, { auth: { detectSessionInUrl: false } }) : null;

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
