import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

export const supabase = url && key ? createClient(url, key) : null;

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
