import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AUTH_STORAGE_KEY, createExtensionClient, type StorageArea } from '../src/auth';
import { newTargetSecret, readRegistration, registerTarget, registrationKey, RegisterError } from '../src/reminders/register';
import { fakeServer, fakeSession, memoryArea } from './fakes';
import { Popup } from '../entrypoints/popup/App';

const URL_BASE = 'https://pr21.supabase.example.test';
const KEY = 'sb_publishable_fake';
const WEB = 'https://pr21-web.example.test';

afterEach(cleanup);

interface RegisterCall { token: string | null; name: string; secret: string }

/**
 * register_reminder_target만 흉내 내고 나머지는 기존 가상 서버로 넘긴다.
 * 서버처럼 같은 비밀값이면 같은 설치를 돌려주고, 해제된 설치면 TARGET_UNAUTHORIZED를 준다.
 */
function reminderServer(options: { failNetwork?: number; revoked?: string[]; tooMany?: boolean; active?: string[]; listFails?: boolean } = {}) {
  const base = fakeServer();
  const calls: RegisterCall[] = [];
  const bySecret = new Map<string, { id: string; name: string }>();
  let failNetwork = options.failNetwork ?? 0;
  let listCalls = 0;
  const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname === '/rest/v1/rpc/list_reminder_targets') {
      listCalls += 1;
      if (options.listFails) throw new TypeError('Failed to fetch');
      const ids = [...(options.active ?? []), ...[...bySecret.values()].map(target => target.id)];
      return json(200, ids.map(id => ({ id, name: id, created_at: '2026-12-12T00:00:00Z', last_seen_at: null })));
    }
    if (url.pathname !== '/rest/v1/rpc/register_reminder_target') return base.fetch(input, init);
    const body = JSON.parse(String(init?.body));
    const token = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? null;
    calls.push({ token, name: body.p_name, secret: body.p_secret });
    if (options.revoked?.includes(body.p_secret)) return json(401, { code: '28000', message: 'TARGET_UNAUTHORIZED' });
    if (options.tooMany) return json(400, { code: '54000', message: 'TOO_MANY_TARGETS' });
    // 서버는 처리했지만 응답이 오지 않은 상황.
    if (!bySecret.has(body.p_secret)) bySecret.set(body.p_secret, { id: `target-${bySecret.size + 1}`, name: body.p_name });
    if (failNetwork > 0) { failNetwork -= 1; throw new TypeError('Failed to fetch'); }
    return json(200, bySecret.get(body.p_secret));
  });
  return { fetch: fetchImpl as unknown as typeof fetch, calls, targets: bySecret, listCalls: () => listCalls };
}

async function signedIn(userId: string) {
  const area = memoryArea();
  await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession(userId, `${userId}@example.test`)) });
  return area;
}

function openPopup(area: StorageArea, server: { fetch: typeof fetch }, options: { reminders?: boolean } = {}) {
  const reminderArea = options.reminders === false ? undefined : area;
  const client = createExtensionClient(URL_BASE, KEY, area, { fetch: server.fetch, autoRefreshToken: false });
  render(<Popup client={client} clipboard={{ writeText: vi.fn() }} webUrl={WEB} openConnect={vi.fn()} reminderArea={reminderArea} />);
  return client;
}

describe('알람 받을 설치 등록', () => {
  it('비밀값은 64자 16진수이고 부를 때마다 다르다', () => {
    const a = newTargetSecret();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(newTargetSecret()).not.toBe(a);
  });

  it('응답을 받지 못해 다시 눌러도 같은 비밀값을 보내 설치가 하나만 생긴다', async () => {
    const area = await signedIn('user-a');
    const server = reminderServer({ failNetwork: 1 });
    openPopup(area, server);
    const button = await screen.findByRole('button', { name: '이 Chrome에서 알람 받기' });
    fireEvent.change(screen.getByLabelText('이 Chrome의 이름'), { target: { value: '  회사 맥  ' } });
    fireEvent.click(button);
    expect(await screen.findByText('등록하지 못했습니다. 연결을 확인하고 다시 눌러 주세요.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '이 Chrome에서 알람 받기' }));
    expect(await screen.findByText('회사 맥')).toBeTruthy();
    expect(screen.getByText(/알람 받는 중/)).toBeTruthy();

    expect(server.calls).toHaveLength(2);
    expect(server.calls[0]!.secret).toBe(server.calls[1]!.secret);
    expect(server.calls.map(call => [call.token, call.name])).toEqual([['access-user-a', '회사 맥'], ['access-user-a', '회사 맥']]);
    expect(server.targets.size).toBe(1);
    expect(await readRegistration(area, 'user-a')).toEqual({ secret: server.calls[0]!.secret, name: '회사 맥', targetId: 'target-1' });
  });

  it('등록한 설치는 팝업을 다시 열면 다시 등록하지 않고 등록 상태를 보인다', async () => {
    const area = await signedIn('user-a');
    await area.set({ [registrationKey('user-a')]: { secret: 'a'.repeat(64), name: '집 PC', targetId: 'target-9' } });
    const server = reminderServer({ active: ['target-9'] });
    openPopup(area, server);
    expect(await screen.findByText('집 PC')).toBeTruthy();
    await waitFor(() => expect(server.listCalls()).toBe(1));
    expect(screen.queryByRole('button', { name: '이 Chrome에서 알람 받기' })).toBeNull();
    expect(server.calls).toHaveLength(0);
    expect((await readRegistration(area, 'user-a'))?.targetId).toBe('target-9');
  });

  it('등록을 마친 설치를 웹에서 해지하면 팝업이 기록을 지우고 다시 등록할 수 있게 한다', async () => {
    const area = await signedIn('user-a');
    const old = 'c'.repeat(64);
    await area.set({ [registrationKey('user-a')]: { secret: old, name: '집 PC', targetId: 'target-9' } });
    const server = reminderServer({ active: [] });
    openPopup(area, server);
    expect(await screen.findByText(/웹에서 이 Chrome의 알람 받기를 해제했습니다/)).toBeTruthy();
    expect(await readRegistration(area, 'user-a')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '이 Chrome에서 알람 받기' }));
    await screen.findByText(/알람 받는 중/);
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]!.secret).not.toBe(old);
  });

  it('해지 여부를 묻지 못하면 저장한 등록을 그대로 둔다', async () => {
    const area = await signedIn('user-a');
    await area.set({ [registrationKey('user-a')]: { secret: 'a'.repeat(64), name: '집 PC', targetId: 'target-9' } });
    const server = reminderServer({ listFails: true });
    openPopup(area, server);
    expect(await screen.findByText('집 PC')).toBeTruthy();
    await waitFor(() => expect(server.listCalls()).toBe(1));
    expect(screen.queryByRole('alert')).toBeNull();
    expect((await readRegistration(area, 'user-a'))?.targetId).toBe('target-9');
  });

  it('다른 계정으로 로그인하면 앞 계정의 등록을 쓰지 않고 새 비밀값으로 따로 등록한다', async () => {
    const area = await signedIn('user-b');
    await area.set({ [registrationKey('user-a')]: { secret: 'a'.repeat(64), name: 'A의 Chrome', targetId: 'target-a' } });
    const server = reminderServer();
    openPopup(area, server);
    fireEvent.click(await screen.findByRole('button', { name: '이 Chrome에서 알람 받기' }));
    await screen.findByText(/알람 받는 중/);
    expect(screen.queryByText('A의 Chrome')).toBeNull();
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]!.token).toBe('access-user-b');
    expect(server.calls[0]!.secret).not.toBe('a'.repeat(64));
    expect((await readRegistration(area, 'user-a'))?.targetId).toBe('target-a');
  });

  it('웹에서 해제된 설치는 기록을 지우고, 다시 누르면 새 비밀값으로 등록한다', async () => {
    const area = await signedIn('user-a');
    const old = 'b'.repeat(64);
    await area.set({ [registrationKey('user-a')]: { secret: old, name: 'Chrome', targetId: null } });
    const server = reminderServer({ revoked: [old] });
    openPopup(area, server);
    fireEvent.click(await screen.findByRole('button', { name: '이 Chrome에서 알람 받기' }));
    expect(await screen.findByText(/웹에서 이 Chrome의 알람 받기를 해제했습니다/)).toBeTruthy();
    expect(await readRegistration(area, 'user-a')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '이 Chrome에서 알람 받기' }));
    await screen.findByText(/알람 받는 중/);
    expect(server.calls.map(call => call.secret === old)).toEqual([true, false]);
  });

  it('빈 이름은 서버를 부르지 않고, 등록 한도 초과는 웹에서 해제하라고 안내한다', async () => {
    const area = await signedIn('user-a');
    const server = reminderServer({ tooMany: true });
    const client = createExtensionClient(URL_BASE, KEY, area, { fetch: server.fetch, autoRefreshToken: false });
    await expect(registerTarget(client, area, 'user-a', '   ')).rejects.toEqual(new RegisterError('INVALID_NAME'));
    expect(server.calls).toHaveLength(0);
    openPopup(area, server);
    fireEvent.click(await screen.findByRole('button', { name: '이 Chrome에서 알람 받기' }));
    expect(await screen.findByText(/10개까지 등록할 수 있습니다/)).toBeTruthy();
  });

  it('알람 기능을 끈 빌드에서는 등록 영역을 보이지 않는다', async () => {
    const area = await signedIn('user-a');
    const server = reminderServer();
    openPopup(area, server, { reminders: false });
    await screen.findByText('아직 보낸 항목이 없습니다.');
    expect(screen.queryByText('알람')).toBeNull();
    await waitFor(() => expect(server.calls).toHaveLength(0));
  });
});
