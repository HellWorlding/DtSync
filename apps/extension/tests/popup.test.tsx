import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AUTH_STORAGE_KEY, challengeOf, connect, ConnectError, createExtensionClient, type StorageArea } from '../src/auth';
import { fakeServer, fakeSession, item, memoryArea } from './fakes';
import { Popup, RECENT_LIMIT, SOURCE_LABEL } from '../entrypoints/popup/App';

const URL_BASE = 'https://pr12.supabase.example.test';
const KEY = 'sb_publishable_fake';
const WEB = 'https://pr12-web.example.test';
const EXT = 'abcdefghijklmnopabcdefghijklmnop';
const REDIRECT = `https://${EXT}.chromiumapp.org/`;

afterEach(cleanup);

function openPopup(area: StorageArea, server: ReturnType<typeof fakeServer>, extra: {
  openConnect?: () => void; clipboard?: Pick<Clipboard, 'writeText'>;
} = {}) {
  const client = createExtensionClient(URL_BASE, KEY, area, { fetch: server.fetch, autoRefreshToken: false });
  const clipboard = extra.clipboard ?? { writeText: vi.fn(async () => undefined) };
  render(<Popup client={client} clipboard={clipboard} webUrl={WEB}
    openConnect={extra.openConnect ?? vi.fn()} />);
  return { client, clipboard };
}

describe('팝업 세션', () => {
  it('팝업을 닫았다 열면 저장된 세션으로 그 계정의 최근 목록을 다시 읽는다', async () => {
    const area = memoryArea();
    await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-a', 'pr12-a@example.test')) });
    const server = fakeServer({ lists: { 'access-user-a': [item('a1', '다른 PC에서 보낸 메모')] } });

    openPopup(area, server);
    expect(await screen.findByText('다른 PC에서 보낸 메모')).toBeTruthy();
    cleanup();

    // 다시 열기: 새 클라이언트, 같은 저장소.
    const reopened = fakeServer({ lists: { 'access-user-a': [item('a2', '반대편에서 방금 보낸 항목'), item('a1', '다른 PC에서 보낸 메모')] } });
    openPopup(area, reopened);
    expect(await screen.findByText('반대편에서 방금 보낸 항목')).toBeTruthy();
    const list = reopened.calls.find(call => call.path === '/rest/v1/rpc/list_items')!;
    expect(list.token).toBe('access-user-a');
    expect(list.body).toEqual({ p_q: null, p_cursor: null, p_limit: RECENT_LIMIT });
  });

  it('로그인하지 않았으면 웹에서 연결을 눌러 연결 탭을 연다', async () => {
    const openConnect = vi.fn();
    openPopup(memoryArea(), fakeServer(), { openConnect });
    fireEvent.click(await screen.findByRole('button', { name: '웹에서 연결' }));
    expect(openConnect).toHaveBeenCalledTimes(1);
  });

  it('만료된 세션을 새로 고칠 수 없으면 저장소를 비우고 목록을 읽지 않는다', async () => {
    const area = memoryArea();
    await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-a', 'pr12-a@example.test', -60)) });
    const server = fakeServer({ refreshOk: false, lists: { 'access-user-a': [item('a1', '이전 목록')] } });

    openPopup(area, server);
    expect(await screen.findByRole('button', { name: '웹에서 연결' })).toBeTruthy();
    expect(screen.queryByText('이전 목록')).toBeNull();
    expect(area.data.has(AUTH_STORAGE_KEY)).toBe(false);
    expect(server.calls.some(call => call.path.startsWith('/rest/'))).toBe(false);
  });

  it('로그아웃하면 목록이 사라지고 다시 열어도 연결 화면이다', async () => {
    const area = memoryArea();
    await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-a', 'pr12-a@example.test')) });
    const server = fakeServer({ lists: { 'access-user-a': [item('a1', '로그아웃 전 메모')] } });
    openPopup(area, server);
    await screen.findByText('로그아웃 전 메모');

    fireEvent.click(screen.getByRole('button', { name: '이 확장에서 로그아웃' }));
    expect(await screen.findByRole('button', { name: '웹에서 연결' })).toBeTruthy();
    expect(screen.queryByText('로그아웃 전 메모')).toBeNull();
    expect(area.data.has(AUTH_STORAGE_KEY)).toBe(false);

    cleanup();
    openPopup(area, fakeServer());
    expect(await screen.findByRole('button', { name: '웹에서 연결' })).toBeTruthy();
  });

  it('인증 서버가 로그아웃에 실패해도 이 확장의 세션은 지워져 다시 열어도 연결 화면이다', async () => {
    const area = memoryArea();
    await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-a', 'pr12-a@example.test')) });
    const server = fakeServer({ lists: { 'access-user-a': [item('a1', '서버 오류 전 메모')] }, logoutStatus: 503 });
    openPopup(area, server);
    await screen.findByText('서버 오류 전 메모');

    fireEvent.click(screen.getByRole('button', { name: '이 확장에서 로그아웃' }));
    expect(await screen.findByRole('button', { name: '웹에서 연결' })).toBeTruthy();
    expect(server.calls.some(call => call.path.startsWith('/auth/v1/logout'))).toBe(true);
    expect(area.data.has(AUTH_STORAGE_KEY)).toBe(false);

    cleanup();
    openPopup(area, fakeServer());
    expect(await screen.findByRole('button', { name: '웹에서 연결' })).toBeTruthy();
    expect(screen.queryByText('서버 오류 전 메모')).toBeNull();
  });

  it('저장소를 비우지 못해도 화면에서 이전 목록을 지우고 알린다', async () => {
    const area = memoryArea();
    await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-a', 'pr12-a@example.test')) });
    area.remove = async () => { throw new Error('storage unavailable'); };
    openPopup(area, fakeServer({ lists: { 'access-user-a': [item('a1', '지워야 할 목록')] } }));
    await screen.findByText('지워야 할 목록');
    fireEvent.click(screen.getByRole('button', { name: '이 확장에서 로그아웃' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('지워야 할 목록')).toBeNull();
  });

  it('다른 계정으로 연결하면 새 목록이 오기 전에도 이전 계정의 목록을 보여 주지 않는다', async () => {
    const area = memoryArea();
    await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-a', 'pr12-a@example.test')) });
    const sessionB = fakeSession('user-b', 'pr12-b@example.test');
    const server = fakeServer({
      lists: { 'access-user-a': [item('a1', 'A 계정 메모')], 'access-user-b': [item('b1', 'B 계정 메모')] },
      verify: sessionB, holdList: 'access-user-b',
    });
    const { client } = openPopup(area, server);
    await screen.findByText('A 계정 메모');

    // 로그아웃 없이 B로 연결한다. verifyOtp는 실제 클라이언트로 B 세션을 저장하고 팝업에 알린다.
    const { data } = await client.auth.verifyOtp({ token_hash: 'hash-b', type: 'magiclink' });
    expect(data.session?.user.id).toBe('user-b');
    await screen.findByText('pr12-b@example.test');
    expect(screen.queryByText('A 계정 메모')).toBeNull();
    server.release();
    expect(await screen.findByText('B 계정 메모')).toBeTruthy();
    expect(screen.queryByText('A 계정 메모')).toBeNull();
  });
});

describe('팝업 알림', () => {
  it('열 때 마지막 우클릭 결과와 단축키 안내를 연결 화면에도 보여 준다', async () => {
    const client = createExtensionClient(URL_BASE, KEY, memoryArea(), { fetch: fakeServer().fetch, autoRefreshToken: false });
    render(<Popup client={client} clipboard={{ writeText: vi.fn() }} webUrl={WEB}
      openConnect={vi.fn()}
      loadNotices={async () => ['우클릭 전송 실패: 로그인이 필요합니다.', '단축키가 지정되지 않았습니다.']} />);
    expect(await screen.findByText('우클릭 전송 실패: 로그인이 필요합니다.')).toBeTruthy();
    expect(screen.getByText('단축키가 지정되지 않았습니다.')).toBeTruthy();
    expect(screen.getByRole('button', { name: '웹에서 연결' })).toBeTruthy();
  });
});

describe('팝업 보내기와 복사', () => {
  async function signedIn(server: ReturnType<typeof fakeServer>, clipboard?: Pick<Clipboard, 'writeText'>) {
    const area = memoryArea();
    await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-a', 'pr12-a@example.test')) });
    const opened = openPopup(area, server, { clipboard });
    await screen.findByText('최근 항목');
    return opened;
  }

  it('연결이 끊겨 다시 보내면 같은 요청 ID를 쓰고, 내용을 고치면 새 ID를 쓴다', async () => {
    const server = fakeServer({ sendFailures: 2 });
    await signedIn(server);
    const draft = screen.getByLabelText('보낼 텍스트');
    fireEvent.change(draft, { target: { value: '팝업에서 보낸 가상 메모' } });
    fireEvent.click(screen.getByRole('button', { name: '보내기' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '보내기' }));
    await waitFor(() => expect(server.calls.filter(c => c.path === '/rest/v1/rpc/send_text')).toHaveLength(2));
    await waitFor(() => expect((draft as HTMLTextAreaElement).disabled).toBe(false));
    fireEvent.change(draft, { target: { value: '팝업에서 보낸 가상 메모!' } });
    fireEvent.click(screen.getByRole('button', { name: '보내기' }));
    // 응답을 기다리는 동안 입력란을 잠가, 성공 뒤 초안을 비울 때 새로 쓴 내용이 지워지지 않게 한다.
    expect((draft as HTMLTextAreaElement).disabled).toBe(true);
    expect(await screen.findByText('보냈습니다.')).toBeTruthy();

    const sends = server.calls.filter(c => c.path === '/rest/v1/rpc/send_text').map(c => c.body!);
    expect(sends).toHaveLength(3);
    expect(sends[0]!.p_request_id).toBe(sends[1]!.p_request_id);
    expect(sends[2]!.p_request_id).not.toBe(sends[1]!.p_request_id);
    expect(sends[2]).toMatchObject({ p_body: '팝업에서 보낸 가상 메모!', p_source_label: SOURCE_LABEL });
    expect((screen.getByLabelText('보낼 텍스트') as HTMLTextAreaElement).value).toBe('');
  });

  it('원문을 복사하고, 클립보드에 쓰지 못하면 직접 복사할 원문을 보여 준다', async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
    const server = fakeServer({
      lists: { 'access-user-a': [item('t1', '첫 줄')] },
      texts: { t1: '첫 줄\n둘째 줄 원문' },
    });
    await signedIn(server, { writeText });
    fireEvent.click(await screen.findByRole('button', { name: '첫 줄 복사' }));
    expect(await screen.findByText('복사했습니다.')).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith('첫 줄\n둘째 줄 원문');

    fireEvent.click(screen.getByRole('button', { name: '첫 줄 복사' }));
    const fallback = await screen.findByLabelText('복사할 내용') as HTMLTextAreaElement;
    expect(fallback.value).toBe('첫 줄\n둘째 줄 원문');
    expect(screen.queryByText('복사했습니다.')).toBeNull();
  });
});

describe('웹에서 연결', () => {
  function deps(server: ReturnType<typeof fakeServer>, launch: (url: string) => Promise<string | undefined>) {
    const client = createExtensionClient(URL_BASE, KEY, memoryArea(), { fetch: server.fetch, autoRefreshToken: false });
    return { client, webUrl: WEB, supabaseUrl: URL_BASE, publishableKey: KEY, redirectUrl: REDIRECT, launch, fetch: server.fetch };
  }

  it('웹이 돌려준 코드와 처음 만든 verifier로 교환해 확장 전용 세션을 만든다', async () => {
    const server = fakeServer({ verify: fakeSession('user-a', 'pr12-a@example.test') });
    let launched = '';
    const exchange = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/functions/v1/extension-exchange')) {
        const body = JSON.parse(String(init?.body));
        const asked = new URL(launched).searchParams;
        expect(await challengeOf(body.verifier)).toBe(asked.get('challenge'));
        expect(body).toMatchObject({ code: 'C'.repeat(43), redirect_uri: REDIRECT });
        return new Response(JSON.stringify({ token_hash: 'hash-a' }), { status: 200 });
      }
      return server.fetch(input, init);
    }) as unknown as typeof fetch;
    const d = { ...deps(server, async url => {
      launched = url;
      const state = new URL(url).searchParams.get('state')!;
      return `${REDIRECT}?code=${'C'.repeat(43)}&state=${state}`;
    }), fetch: exchange };
    const session = await connect(d);
    expect(session.user.id).toBe('user-a');
    expect(new URL(launched).origin + new URL(launched).pathname).toBe(`${WEB}/extension/connect`);
    expect(new URL(launched).searchParams.get('redirect_uri')).toBe(REDIRECT);
    const verify = server.calls.find(c => c.path.startsWith('/auth/v1/verify'))!;
    expect(verify.body).toMatchObject({ token_hash: 'hash-a', type: 'magiclink' });
  });

  it('state가 다르거나 사용자가 취소하면 교환하지 않는다', async () => {
    const server = fakeServer();
    await expect(connect(deps(server, async () => `${REDIRECT}?code=${'C'.repeat(43)}&state=other`)))
      .rejects.toMatchObject({ reason: 'mismatch' });
    await expect(connect(deps(server, async url => `${REDIRECT}?error=access_denied&state=${new URL(url).searchParams.get('state')}`)))
      .rejects.toMatchObject({ reason: 'denied' });
    await expect(connect(deps(server, async () => { throw new Error('The user did not approve access.'); })))
      .rejects.toMatchObject({ reason: 'cancelled' });
    await expect(connect(deps(server, async url => `https://${'b'.repeat(32)}.chromiumapp.org/?code=x&state=${new URL(url).searchParams.get('state')}`)))
      .rejects.toMatchObject({ reason: 'mismatch' });
    expect(server.calls).toHaveLength(0);
  });
});
