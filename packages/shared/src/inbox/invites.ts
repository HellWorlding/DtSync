import type { Backend } from './backend';

// An invite code is 32 random bytes, written as 43 URL-safe characters. It is made
// on the administrator's device and shown once. The server receives only its
// SHA-256 when the invite is issued, and the code itself only when someone uses it.
export const INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const INVITE_LIFETIMES = [86400, 604800, 2592000] as const;
export type InviteLifetime = typeof INVITE_LIFETIMES[number];

export interface InviteTerms {
  maxUses: number;
  lifetime: InviteLifetime;
  // '' admits any address, 'name@host' one address, '@host' one mail domain.
  emailRule: string;
}

export interface NewInvite {
  code: string;
  hash: string;
  terms: InviteTerms;
}

export interface InviteSummary {
  id: string;
  email_rule: string | null;
  max_uses: number;
  used_count: number;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
}

export function normalizeInviteCode(input: string): string | null {
  // Accepts the bare code or a link that carries it after "#invite=".
  const text = input.trim();
  const code = text.includes('#invite=') ? text.slice(text.indexOf('#invite=') + 8) : text;
  return INVITE_CODE_PATTERN.test(code) ? code : null;
}

export function normalizeEmailRule(input: string): string | null {
  const rule = input.trim().toLowerCase();
  if (rule === '') return '';
  return rule.length >= 4 && rule.length <= 254 && /^[^@\s]*@[^@\s]+\.[^@\s]+$/.test(rule) ? rule : null;
}

export async function hashInviteCode(code: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

// Made once and kept by the caller, so a retry after a lost response issues the
// same invite instead of a second one.
export async function prepareInvite(terms: InviteTerms): Promise<NewInvite> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const code = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  bytes.fill(0);
  return { code, hash: await hashInviteCode(code), terms };
}

export async function isAdmin(client: Backend): Promise<boolean> {
  const { data, error } = await client.rpc('is_admin');
  if (error) throw error;
  return data === true;
}

export async function createInvite(client: Backend, invite: NewInvite): Promise<{ id: string; expires_at: string }> {
  const { data, error } = await client.rpc('create_invite', {
    p_code_hash: invite.hash, p_max_uses: invite.terms.maxUses,
    p_expires_in_seconds: invite.terms.lifetime, p_email_rule: invite.terms.emailRule || null,
  });
  if (error) throw error;
  if (!data || typeof data.id !== 'string') throw new Error('INVALID_INVITE_RESPONSE');
  return data;
}

export async function listInvites(client: Backend): Promise<InviteSummary[]> {
  const { data, error } = await client.rpc('list_invites');
  if (error) throw error;
  return Array.isArray(data) ? data : [];
}

export async function revokeInvite(client: Backend, id: string): Promise<void> {
  const { error } = await client.rpc('revoke_invite', { p_id: id });
  if (error) throw error;
}

export type InviteState = 'active' | 'used' | 'expired' | 'revoked';

export function inviteState(invite: InviteSummary, now: number): InviteState {
  if (invite.revoked_at) return 'revoked';
  if (invite.used_count >= invite.max_uses) return 'used';
  if (Date.parse(invite.expires_at) <= now) return 'expired';
  return 'active';
}
