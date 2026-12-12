import { describe, expect, it, vi } from 'vitest';
import { handleExchange, type ExchangeDeps } from './exchange';

const EXT = 'abcdefghijklmnopabcdefghijklmnop';
const REDIRECT = `https://${EXT}.chromiumapp.org/`;
const CODE = 'c'.repeat(43);
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';

function deps(owner: string | null = 'user-a'): ExchangeDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    redeem: vi.fn(async (code, verifier, redirect) => { calls.push(`redeem:${code}:${verifier}:${redirect}`); return owner; }),
    emailOf: vi.fn(async id => (id === 'user-a' ? 'pr12-a@example.test' : null)),
    issueTokenHash: vi.fn(async email => `hash-for-${email}`),
  };
}

function post(body: unknown, origin = `chrome-extension://${EXT}`) {
  return new Request('https://example.test/functions/v1/extension-exchange', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

describe('extension-exchange', () => {
  it('맞는 코드면 확장 출처에만 CORS를 열고 토큰 해시를 준다', async () => {
    const d = deps();
    const response = await handleExchange(post({ code: CODE, verifier: VERIFIER, redirect_uri: REDIRECT }), d);
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(`chrome-extension://${EXT}`);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ token_hash: 'hash-for-pr12-a@example.test' });
    expect(d.calls).toEqual([`redeem:${CODE}:${VERIFIER}:${REDIRECT}`]);
  });

  it('리디렉션과 다른 확장이 보낸 요청은 코드를 쓰지 않고 거절한다', async () => {
    const d = deps();
    const other = `chrome-extension://${'b'.repeat(32)}`;
    const response = await handleExchange(post({ code: CODE, verifier: VERIFIER, redirect_uri: REDIRECT }, other), d);
    expect(response.status).toBe(400);
    expect(response.headers.get('access-control-allow-origin')).toBe(other);
    expect(d.redeem).not.toHaveBeenCalled();
    const web = await handleExchange(post({ code: CODE, verifier: VERIFIER, redirect_uri: REDIRECT }, 'https://evil.example.test'), d);
    expect(web.status).toBe(400);
    expect(web.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('형식이 틀리거나 소모된 코드는 토큰을 만들지 않는다', async () => {
    const d = deps(null);
    for (const body of [{ code: 'short', verifier: VERIFIER, redirect_uri: REDIRECT }, { code: CODE, redirect_uri: REDIRECT }]) {
      expect((await handleExchange(post(body), d)).status).toBe(400);
    }
    const spent = await handleExchange(post({ code: CODE, verifier: VERIFIER, redirect_uri: REDIRECT }), d);
    expect(spent.status).toBe(400);
    expect(await spent.json()).toEqual({ error: 'invalid_grant' });
    expect(d.issueTokenHash).not.toHaveBeenCalled();
  });

  it('사전 요청과 다른 메서드', async () => {
    const preflight = await handleExchange(new Request('https://example.test/', { method: 'OPTIONS', headers: { origin: `chrome-extension://${EXT}` } }), deps());
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
    expect((await handleExchange(new Request('https://example.test/'), deps())).status).toBe(405);
  });
});
