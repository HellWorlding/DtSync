import { describe, expect, it, vi } from 'vitest';
import { AUTH_STORAGE_KEY, createExtensionClient } from '../src/auth';
import {
  LAST_ACTION_KEY, MENU_ID, PENDING_KEY, RETRY_WINDOW_MS, registerMenus, sendSelection, shortcutWarning, showResult, SOURCE_LABEL, takeLastAction,
  type MenuApi,
} from '../src/selection';
import { fakeServer, fakeSession, memoryArea } from './fakes';

const URL_BASE = 'https://pr13.supabase.example.test';

async function signedIn(user = 'user-a') {
  const area = memoryArea();
  await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession(user, `${user}@example.test`)) });
  return area;
}

function sends(server: ReturnType<typeof fakeServer>) {
  return server.calls.filter(call => call.path === '/rest/v1/rpc/send_text').map(call => call.body!);
}

/** Chrome처럼 같은 ID로 두 번 만들면 오류를 내는 메뉴 저장소. 작업자 재시작에도 남는다. */
function chromeMenus(): MenuApi & { ids: string[] } {
  const ids: string[] = [];
  return {
    ids,
    async removeAll() { ids.length = 0; },
    create({ id }) {
      if (ids.includes(id)) throw new Error(`Cannot create item with duplicate id ${id}`);
      ids.push(id);
    },
  };
}

describe('우클릭 메뉴 등록', () => {
  it('설치·업데이트가 반복돼도 메뉴는 선택 영역용 하나뿐이다', async () => {
    const menus = chromeMenus();
    const create = vi.spyOn(menus, 'create');
    await registerMenus(menus);
    await registerMenus(menus);
    expect(menus.ids).toEqual([MENU_ID]);
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ contexts: ['selection'] }));
  });
});

describe('선택 텍스트 보내기', () => {
  function run(area: ReturnType<typeof memoryArea>, server: ReturnType<typeof fakeServer>, selectionText: string | undefined,
    extra: { now?: () => number } = {}) {
    const client = createExtensionClient(URL_BASE, 'sb_publishable_fake', area, { fetch: server.fetch, autoRefreshToken: false });
    return sendSelection({ client, area, selectionText, ...extra });
  }

  it('이벤트의 선택 텍스트를 공백·줄바꿈까지 그대로 보낸다', async () => {
    const server = fakeServer();
    const selected = '  const 이름 = "가상";\n\t return 이름;  ';
    const result = await run(await signedIn(), server, selected);
    expect(result).toEqual({ ok: true, message: '선택한 텍스트를 보냈습니다.' });
    expect(sends(server)).toEqual([expect.objectContaining({ p_body: selected, p_source_label: SOURCE_LABEL })]);
    expect(server.calls.find(c => c.path === '/rest/v1/rpc/send_text')!.token).toBe('access-user-a');
  });

  it('빈 선택이나 너무 긴 선택은 요청하지 않는다', async () => {
    const server = fakeServer();
    const area = await signedIn();
    for (const text of [undefined, '', ' \n\t ']) {
      expect(await run(area, server, text)).toMatchObject({ ok: false, reason: 'empty' });
    }
    expect(await run(area, server, '가'.repeat(43691))).toMatchObject({ ok: false, reason: 'too-large' });
    expect(server.calls).toHaveLength(0);
  });

  it('로그인하지 않았거나 세션을 새로 고칠 수 없으면 이유를 알리고 보내지 않는다', async () => {
    const empty = fakeServer();
    expect(await run(memoryArea(), empty, '가상 선택')).toMatchObject({ ok: false, reason: 'signed-out' });
    expect(empty.calls).toHaveLength(0);

    const area = memoryArea();
    await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-a', 'a@example.test', -60)) });
    const expired = fakeServer({ refreshOk: false });
    const result = await run(area, expired, '가상 선택');
    expect(result).toMatchObject({ ok: false, reason: 'signed-out' });
    expect(result.message).toContain('웹에서 연결');
    expect(sends(expired)).toHaveLength(0);
    expect(area.data.has(AUTH_STORAGE_KEY)).toBe(false);
  });

  it('실패한 같은 선택을 다시 보내면 같은 요청 ID를 쓰고, 성공한 뒤나 다른 선택은 새 ID를 쓴다', async () => {
    const server = fakeServer({ sendFailures: 1 });
    const area = await signedIn();
    expect(await run(area, server, '가상 선택 A')).toMatchObject({ ok: false, reason: 'send' });
    expect(await run(area, server, '가상 선택 A')).toMatchObject({ ok: true });
    expect(area.data.has(PENDING_KEY)).toBe(false);
    expect(await run(area, server, '가상 선택 A')).toMatchObject({ ok: true });
    expect(await run(area, server, '가상 선택 B')).toMatchObject({ ok: true });
    const ids = sends(server).map(body => body.p_request_id);
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(ids).size).toBe(3);
  });

  it('겹친 전송에서 먼저 끝난 성공이 다른 선택의 재시도 기록을 지우지 않는다', async () => {
    const server = fakeServer({ failOnce: ['가상 선택 B'] });
    const area = await signedIn();
    const [a, b] = await Promise.all([run(area, server, '가상 선택 A'), run(area, server, '가상 선택 B')]);
    expect(a).toMatchObject({ ok: true });
    expect(b).toMatchObject({ ok: false, reason: 'send' });
    expect(await run(area, server, '가상 선택 B')).toMatchObject({ ok: true });
    const [idA, idB1, idB2] = sends(server).map(body => body.p_request_id);
    expect(idB1).toBe(idB2);
    expect(idA).not.toBe(idB1);
    expect(area.data.has(PENDING_KEY)).toBe(false);
  });

  it('겹친 전송이 함께 실패해도 각자 같은 요청 ID로 다시 보낸다', async () => {
    const server = fakeServer({ failOnce: ['가상 선택 A', '가상 선택 B'] });
    const area = await signedIn();
    await Promise.all([run(area, server, '가상 선택 A'), run(area, server, '가상 선택 B')]);
    await run(area, server, '가상 선택 A');
    await run(area, server, '가상 선택 B');
    const byBody = (text: string) => sends(server).filter(body => body.p_body === text).map(body => body.p_request_id);
    expect(new Set(byBody('가상 선택 A')).size).toBe(1);
    expect(new Set(byBody('가상 선택 B')).size).toBe(1);
    expect(byBody('가상 선택 A')).toHaveLength(2);
  });

  it('오래된 실패나 다른 계정의 실패는 이어 쓰지 않는다', async () => {
    let clock = 1_000_000;
    const server = fakeServer({ sendFailures: 1 });
    const area = await signedIn();
    await run(area, server, '가상 선택', { now: () => clock });
    clock += RETRY_WINDOW_MS + 1;
    await run(area, server, '가상 선택', { now: () => clock });

    const other = fakeServer({ sendFailures: 1 });
    const shared = await signedIn('user-a');
    await run(shared, other, '같은 선택');
    await shared.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-b', 'b@example.test')) });
    await run(shared, other, '같은 선택');

    for (const s of [server, other]) {
      const ids = sends(s).map(body => body.p_request_id);
      expect(ids).toHaveLength(2);
      expect(ids[0]).not.toBe(ids[1]);
    }
    expect(other.calls.filter(c => c.path === '/rest/v1/rpc/send_text').map(c => c.token)).toEqual(['access-user-a', 'access-user-b']);
  });
});

describe('결과 표시와 단축키 안내', () => {
  function badge() {
    return { setBadgeText: vi.fn(async () => undefined), setBadgeBackgroundColor: vi.fn(async () => undefined), setTitle: vi.fn(async () => undefined) };
  }

  it('실패 이유를 배지 툴팁과 다음 팝업에 한 번 보여 준다', async () => {
    const area = memoryArea();
    const b = badge();
    await showResult({ ok: false, reason: 'signed-out', message: '로그인이 필요합니다.' }, b, area, () => 5);
    expect(b.setBadgeText).toHaveBeenCalledWith({ text: '!' });
    expect(b.setTitle).toHaveBeenCalledWith({ title: 'DTSync · 로그인이 필요합니다.' });
    expect(await takeLastAction(area, b, () => 10)).toMatchObject({ ok: false, message: '로그인이 필요합니다.' });
    expect(b.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
    expect(area.data.has(LAST_ACTION_KEY)).toBe(false);
    expect(await takeLastAction(area, b, () => 11)).toBeNull();
  });

  it('단축키가 지정되지 않았으면 툴바와 설정 위치를 안내한다', async () => {
    expect(await shortcutWarning({ getAll: async () => [{ name: '_execute_action', shortcut: '⇧⌘Y' }] })).toBeNull();
    for (const getAll of [async () => [{ name: '_execute_action', shortcut: '' }], async () => [], async () => { throw new Error('x'); }]) {
      const warning = await shortcutWarning({ getAll });
      expect(warning).toContain('chrome://extensions/shortcuts');
      expect(warning).toContain('툴바');
    }
  });
});
