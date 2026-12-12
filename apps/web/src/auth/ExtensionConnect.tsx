import { useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

export const EXTENSION_CONNECT_PATH = '/extension/connect';
const REDIRECT = /^https:\/\/([a-p]{32})\.chromiumapp\.org\/$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const STATE = /^[A-Za-z0-9_-]{16,128}$/;

export interface ConnectRequest {
  redirectUri: string;
  extensionId: string;
  challenge: string;
  state: string;
}

/** /extension/connect?redirect_uri=…&challenge=…&state=… 를 읽는다. 하나라도 모양이 틀리면 null. */
export function parseConnectRequest(search: string): ConnectRequest | null {
  const params = new URLSearchParams(search);
  const redirectUri = params.get('redirect_uri') ?? '';
  const challenge = params.get('challenge') ?? '';
  const state = params.get('state') ?? '';
  const extensionId = REDIRECT.exec(redirectUri)?.[1];
  if (!extensionId || !CHALLENGE.test(challenge) || !STATE.test(state)) return null;
  return { redirectUri, extensionId, challenge, state };
}

const ID_LETTERS = 'abcdefghijklmnop';

/**
 * 돌아갈 주소는 받은 문자열을 그대로 쓰지 않고, 확장 ID를 허용 글자표에서 한 글자씩 다시 만들어 조립한다.
 * 그래서 javascript: 같은 주소나 다른 호스트로는 이동할 수 없다.
 */
export function extensionRedirect(extensionId: string): string {
  const id = Array.from(extensionId, letter => ID_LETTERS.charAt(ID_LETTERS.indexOf(letter))).join('');
  if (id.length !== 32) throw new Error('INVALID_REDIRECT');
  return `https://${id}.chromiumapp.org/`;
}

function back(request: ConnectRequest, values: Record<string, string>) {
  const params = new URLSearchParams({ ...values, state: request.state });
  return `${extensionRedirect(request.extensionId)}?${params}`;
}

/** 웹에 로그인한 사용자가 확장 연결을 직접 확인한다. 확인하면 2분짜리 일회성 코드를 확장에 넘긴다. */
export function ExtensionConnect({ client, email, search, navigate }: {
  client: Pick<SupabaseClient, 'rpc'>;
  email: string | undefined;
  search: string;
  navigate: (url: string) => void;
}) {
  const request = parseConnectRequest(search);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!request) {
    return <section className="panel">
      <p className="eyebrow">Chrome 확장 연결</p>
      <h1>연결 요청을 확인할 수 없습니다.</h1>
      <p className="description">확장 팝업에서 다시 ‘웹에서 연결’을 눌러 주세요.</p>
    </section>;
  }

  async function approve() {
    if (!request || busy) return;
    setBusy(true);
    setError('');
    try {
      const { data, error: rpcError } = await client.rpc('create_extension_link', {
        p_challenge: request.challenge, p_redirect_uri: extensionRedirect(request.extensionId),
      });
      if (rpcError || typeof data !== 'string') throw rpcError ?? new Error('NO_CODE');
      navigate(back(request, { code: data }));
    } catch {
      setError('연결 코드를 만들지 못했습니다. 잠시 후 다시 시도해 주세요.');
      setBusy(false);
    }
  }

  return <section className="panel">
    <p className="eyebrow">Chrome 확장 연결</p>
    <h1>이 확장에 로그인할까요?</h1>
    <p className="description">{email} 계정으로 확장 하나를 연결합니다. 직접 설치한 DTSync 확장이 맞는지 확인해 주세요.</p>
    <p className="description">확장 ID <code>{request.extensionId}</code></p>
    {error && <p role="alert" className="error">{error}</p>}
    <button type="button" onClick={approve} disabled={busy}>{busy ? '연결 중…' : '연결'}</button>
    <button className="secondary" type="button" disabled={busy}
      onClick={() => navigate(back(request, { error: 'access_denied' }))}>취소</button>
  </section>;
}
