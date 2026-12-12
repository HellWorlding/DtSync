// 확장 연결 코드 교환. 네트워크·Supabase 호출은 deps로 받아 Node 테스트에서도 돌린다.
export interface ExchangeDeps {
  /** service_role로 redeem_extension_link를 부른다. 맞지 않으면 null. */
  redeem(code: string, verifier: string, redirectUri: string): Promise<string | null>;
  /** 사용자 이메일. 없으면 null. */
  emailOf(userId: string): Promise<string | null>;
  /** 이메일을 보내지 않고 일회성 로그인 토큰의 해시를 만든다. */
  issueTokenHash(email: string): Promise<string>;
}

const CHROME_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const REDIRECT = /^https:\/\/([a-p]{32})\.chromiumapp\.org\/$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !CHROME_ORIGIN.test(origin)) return { Vary: 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, apikey, authorization, x-client-info',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function json(status: number, body: unknown, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

/** POST {code, verifier, redirect_uri} → {token_hash}. 실패는 모두 같은 invalid_grant로 답한다. */
export async function handleExchange(request: Request, deps: ExchangeDeps): Promise<Response> {
  const origin = request.headers.get('origin');
  const cors = corsHeaders(origin);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, cors);

  let input: { code?: unknown; verifier?: unknown; redirect_uri?: unknown };
  try {
    input = await request.json();
  } catch {
    return json(400, { error: 'invalid_request' }, cors);
  }
  const { code, verifier, redirect_uri: redirectUri } = input;
  if (typeof code !== 'string' || typeof verifier !== 'string' || typeof redirectUri !== 'string'
    || !TOKEN.test(code) || !TOKEN.test(verifier)) {
    return json(400, { error: 'invalid_request' }, cors);
  }
  // 리디렉션의 확장 ID와 요청을 보낸 확장 ID가 같아야 한다. 다른 확장이 가로챈 코드를 쓰지 못하게 한다.
  const redirectId = REDIRECT.exec(redirectUri)?.[1];
  if (!redirectId || origin !== `chrome-extension://${redirectId}`) {
    return json(400, { error: 'invalid_grant' }, cors);
  }

  const userId = await deps.redeem(code, verifier, redirectUri);
  if (!userId) return json(400, { error: 'invalid_grant' }, cors);
  const email = await deps.emailOf(userId);
  if (!email) return json(400, { error: 'invalid_grant' }, cors);
  return json(200, { token_hash: await deps.issueTokenHash(email) }, cors);
}
