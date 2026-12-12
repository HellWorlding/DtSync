import { createClient, isAuthRetryableFetchError, type Session, type SupabaseClient, type SupportedStorage } from '@supabase/supabase-js';

/** chrome.storage.local과 같은 모양. 테스트에서는 메모리로 바꾼다. */
export interface StorageArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

export const AUTH_STORAGE_KEY = 'dtsync-extension-auth';

/** 확장 세션을 chrome.storage.local에 둔다. 팝업을 닫았다 열어도 같은 세션을 복원한다. */
export function extensionAuthStorage(area: StorageArea): SupportedStorage {
  return {
    async getItem(key) {
      const value = (await area.get(key))[key];
      return typeof value === 'string' ? value : null;
    },
    async setItem(key, value) { await area.set({ [key]: value }); },
    async removeItem(key) { await area.remove(key); },
  };
}

export function createExtensionClient(url: string, key: string, area: StorageArea,
  options: { fetch?: typeof fetch; autoRefreshToken?: boolean } = {}): SupabaseClient {
  return createClient(url, key, {
    auth: {
      storage: extensionAuthStorage(area),
      storageKey: AUTH_STORAGE_KEY,
      persistSession: true,
      autoRefreshToken: options.autoRefreshToken ?? true,
      detectSessionInUrl: false,
    },
    global: options.fetch ? { fetch: options.fetch } : undefined,
  });
}

export function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomToken(byteLength = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

/** PKCE S256 challenge. */
export async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export type ConnectFailure = 'cancelled' | 'denied' | 'mismatch' | 'exchange' | 'session';

export class ConnectError extends Error {
  constructor(readonly reason: ConnectFailure) {
    super(reason);
  }
}

export interface ConnectDeps {
  client: Pick<SupabaseClient, 'auth'>;
  webUrl: string;
  supabaseUrl: string;
  publishableKey: string;
  /** chrome.identity.getRedirectURL() */
  redirectUrl: string;
  /** chrome.identity.launchWebAuthFlow({ url, interactive: true }) */
  launch(url: string): Promise<string | undefined>;
  fetch?: typeof fetch;
}

/**
 * 웹에서 사용자가 연결을 확인하면 일회성 코드를 받아, 교환 함수에서 확장 전용 새 세션을 만든다.
 * 웹 세션 토큰은 확장으로 넘어오지 않는다.
 */
export async function connect(deps: ConnectDeps): Promise<Session> {
  const verifier = randomToken();
  const state = randomToken(16);
  const url = new URL('/extension/connect', deps.webUrl);
  url.search = new URLSearchParams({
    redirect_uri: deps.redirectUrl, challenge: await challengeOf(verifier), state,
  }).toString();

  let responseUrl: string | undefined;
  try {
    responseUrl = await deps.launch(url.toString());
  } catch {
    throw new ConnectError('cancelled');
  }
  if (!responseUrl) throw new ConnectError('cancelled');
  const result = new URL(responseUrl);
  if (`${result.origin}${result.pathname}` !== deps.redirectUrl || result.searchParams.get('state') !== state) {
    throw new ConnectError('mismatch');
  }
  if (result.searchParams.get('error')) throw new ConnectError('denied');
  const code = result.searchParams.get('code');
  if (!code) throw new ConnectError('mismatch');

  const doFetch = deps.fetch ?? fetch;
  let tokenHash: unknown;
  try {
    const response = await doFetch(`${deps.supabaseUrl}/functions/v1/extension-exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: deps.publishableKey },
      body: JSON.stringify({ code, verifier, redirect_uri: deps.redirectUrl }),
    });
    if (!response.ok) throw new Error(String(response.status));
    tokenHash = ((await response.json()) as { token_hash?: unknown }).token_hash;
  } catch {
    throw new ConnectError('exchange');
  }
  if (typeof tokenHash !== 'string') throw new ConnectError('exchange');

  const { data, error } = await deps.client.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
  if (error || !data.session) throw new ConnectError('session');
  return data.session;
}

/** 저장된 세션을 읽는다. 만료됐으면 새로 고치고, 새로 고칠 수 없으면 지우고 null을 돌려준다. */
export async function restoreSession(client: Pick<SupabaseClient, 'auth'>): Promise<Session | null> {
  try {
    const { data, error } = await client.auth.getSession();
    return error ? null : data.session;
  } catch {
    return null;
  }
}

export type SessionCheck =
  | { state: 'signed-in'; session: Session }
  | { state: 'signed-out' }
  /** 저장된 세션은 있지만 지금은 새로 고칠 수 없다(오프라인·서버 오류). 로그아웃으로 보지 않는다. */
  | { state: 'unavailable' };

/**
 * restoreSession과 같지만, 다시 시도하면 될 실패(연결 끊김·서버 5xx)를 로그아웃과 구분한다.
 * supabase-js는 이런 실패에서 저장된 세션을 지우지 않으므로 다음 시도에서 이어서 쓸 수 있다.
 */
export async function checkSession(client: Pick<SupabaseClient, 'auth'>): Promise<SessionCheck> {
  try {
    const { data, error } = await client.auth.getSession();
    if (data.session) return { state: 'signed-in', session: data.session };
    if (error && isAuthRetryableFetchError(error)) return { state: 'unavailable' };
    return { state: 'signed-out' };
  } catch {
    // 저장소를 읽지 못한 경우도 로그아웃으로 단정하지 않는다.
    return { state: 'unavailable' };
  }
}

/**
 * 이 확장에서만 로그아웃한다. 웹이나 다른 기기의 세션은 그대로 둔다.
 * scope 'local'은 서버에 요청하기 전에 저장된 세션부터 지운다. 서버 취소가 실패해 { error }가 와도
 * 이 브라우저에는 세션이 남지 않으므로 반환값은 무시한다. 저장소를 지우지 못한 경우만 예외로 올라온다.
 */
export async function signOutExtension(client: Pick<SupabaseClient, 'auth'>): Promise<void> {
  await client.auth.signOut({ scope: 'local' });
}

export function describeConnectError(error: unknown): string {
  const reason = error instanceof ConnectError ? error.reason : 'exchange';
  if (reason === 'cancelled') return '연결 창을 닫았습니다. 다시 연결해 주세요.';
  if (reason === 'denied') return '웹에서 연결을 취소했습니다.';
  if (reason === 'mismatch') return '연결 요청이 맞지 않습니다. 다시 연결해 주세요.';
  return '로그인하지 못했습니다. 잠시 후 다시 연결해 주세요.';
}
