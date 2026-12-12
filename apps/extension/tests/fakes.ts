import { vi } from 'vitest';
import type { StorageArea } from '../src/auth';

/** chrome.storage.local을 흉내 낸다. 팝업을 닫았다 열어도 남는 저장소다. */
export function memoryArea(): StorageArea & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key) { return data.has(key) ? { [key]: data.get(key) } : {}; },
    async set(items) { for (const [k, v] of Object.entries(items)) data.set(k, v); },
    async remove(key) { data.delete(key); },
  };
}

export function fakeSession(userId: string, email: string, expiresIn = 3600) {
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: `access-${userId}`, refresh_token: `refresh-${userId}`, token_type: 'bearer',
    expires_in: expiresIn, expires_at: now + expiresIn,
    user: { id: userId, email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() },
  };
}

export function item(id: string, title: string, kind: 'text' | 'file' = 'text') {
  return { id, kind, title, preview: title, source_label: '맥북', ready_at: new Date().toISOString(), stored_bytes: null };
}

export interface Call { path: string; token: string | null; body: Record<string, unknown> | null }

/** Supabase REST·Auth를 흉내 내는 가상 서버. 토큰마다 다른 계정의 목록을 준다. */
export function fakeServer(options: {
  lists?: Record<string, ReturnType<typeof item>[]>;
  texts?: Record<string, string>;
  refreshOk?: boolean;
  sendFailures?: number;
  /** 이 본문의 첫 전송만 연결 오류로 실패시킨다. */
  failOnce?: string[];
  verify?: ReturnType<typeof fakeSession>;
  holdList?: string;
  logoutStatus?: number;
} = {}) {
  const calls: Call[] = [];
  let sendFailures = options.sendFailures ?? 0;
  const failOnce = [...(options.failOnce ?? [])];
  let releaseHeld: (() => void) | null = null;
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const headers = new Headers(init?.headers);
    const token = headers.get('authorization')?.replace(/^Bearer /, '') ?? null;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ path: url.pathname + url.search, token, body });
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

    if (url.pathname === '/auth/v1/token') {
      return options.refreshOk ? json(200, fakeSession('user-a', 'pr12-a@example.test'))
        : json(400, { error: 'invalid_grant', error_description: 'Refresh Token Not Found', code: 'refresh_token_not_found' });
    }
    if (url.pathname === '/auth/v1/logout') {
      return options.logoutStatus ? json(options.logoutStatus, { message: 'unavailable' }) : new Response(null, { status: 204 });
    }
    if (url.pathname === '/auth/v1/verify') return options.verify ? json(200, options.verify) : json(400, { error: 'otp_expired' });
    if (url.pathname === '/rest/v1/rpc/list_items') {
      if (options.holdList && token === options.holdList) await new Promise<void>(resolve => { releaseHeld = resolve; });
      return json(200, { items: options.lists?.[token ?? ''] ?? [], next_cursor: null, revision: 1 });
    }
    if (url.pathname === '/rest/v1/rpc/get_item') {
      const id = String(body?.p_id);
      return json(200, { id, kind: 'text', title: id, body: options.texts?.[id] ?? null, source_label: null, ready_at: new Date().toISOString() });
    }
    if (url.pathname === '/rest/v1/rpc/send_text') {
      if (sendFailures > 0) { sendFailures -= 1; throw new TypeError('Failed to fetch'); }
      const failIndex = failOnce.indexOf(String(body?.p_body));
      if (failIndex >= 0) { failOnce.splice(failIndex, 1); throw new TypeError('Failed to fetch'); }
      return json(200, { id: 'new-item', state: 'ready', revision: 2 });
    }
    return json(404, { message: 'not found' });
  });
  return { fetch: fetchImpl as unknown as typeof fetch, calls, release: () => releaseHeld?.() };
}

