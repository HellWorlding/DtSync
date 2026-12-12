import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AUTH_STORAGE_KEY, createExtensionClient, type StorageArea } from '../src/auth';
import { registrationKey } from '../src/reminders/register';
import {
  actOnReminder, MIN_ALARM_DELAY_MS, notificationId, occurrenceAlarm, openFromNotification, parseOccurrenceKey, readDeliveryState, reconcile,
  type ChromeReminderApi, type DeliveryDeps, type ReminderNotification,
} from '../src/reminders/delivery';
import { PERMISSION_GUIDE } from '../src/reminders/ActiveReminders';
import { ReminderWindow } from '../entrypoints/reminder/App';
import { Popup } from '../entrypoints/popup/App';
import { fakeServer, fakeSession, memoryArea } from './fakes';

const URL_BASE = 'https://pr22.supabase.example.test';
const KEY = 'sb_publishable_fake';
const WEB = 'https://pr22-web.example.test';
const T0 = Date.parse('2026-12-14T00:00:00Z');
const MIN = 60_000;
const OCC1 = '00000000-0000-4000-8000-000000000001';
const OCC2 = '00000000-0000-4000-8000-000000000002';
const SECRET = 'a'.repeat(64);

afterEach(cleanup);

interface FakeOccurrence {
  id: string; title: string; scheduledFor: number; fireAt: number; seq: number;
  status: 'pending' | 'done'; delivery: 'notification' | 'popup'; target: string;
}

/**
 * reminder_target_due·reminder_act만 서버처럼 흉내 낸다. 서버 시계(now)는 PC 시계와 따로 움직인다.
 * 지정 설치(target)가 아닌 설치에는 목록을 주지 않고, fire_seq가 다르면 처리하지 않는다.
 */
function reminderServer(start = T0) {
  const base = fakeServer();
  const occurrences = new Map<string, FakeOccurrence>();
  const state = { now: start, offline: false, revoked: false, refreshInvalid: false };
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const fail = (status: number, code: string, message: string) => json(status, { code, message, details: null, hint: null });
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname === '/auth/v1/token') {
      // 세션 새로 고침: 끊겼으면 연결 오류, 토큰이 무효면 400, 아니면 새 세션.
      calls.push({ path: url.pathname, body: {} });
      if (state.offline) throw new TypeError('Failed to fetch');
      if (state.refreshInvalid) return json(400, { error: 'invalid_grant', error_description: 'Refresh Token Not Found', code: 'refresh_token_not_found' });
      return json(200, fakeSession('user-a', 'user-a@example.test'));
    }
    if (!['/rest/v1/rpc/reminder_target_due', '/rest/v1/rpc/reminder_act'].includes(url.pathname)) return base.fetch(input, init);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ path: url.pathname, body });
    if (state.offline) throw new TypeError('Failed to fetch');
    if (state.revoked || body.p_secret !== SECRET) return fail(401, '28000', 'TARGET_UNAUTHORIZED');
    const target = String(body.p_target_id);
    if (url.pathname.endsWith('reminder_target_due')) {
      const horizon = Number(body.p_horizon_minutes) * MIN;
      const due = [...occurrences.values()]
        .filter(o => o.target === target && o.status === 'pending' && o.fireAt <= state.now + horizon)
        .sort((a, b) => a.fireAt - b.fireAt)
        .map(o => ({
          occurrence_id: o.id, reminder_id: `rem-${o.id}`, title: o.title, scheduled_for: new Date(o.scheduledFor).toISOString(),
          fire_at: new Date(o.fireAt).toISOString(), fire_seq: o.seq, local_time: '09:00', time_zone: 'Asia/Seoul',
          delivery: o.delivery, overdue: o.fireAt <= state.now,
        }));
      return json(200, due);
    }
    const occ = occurrences.get(String(body.p_occurrence_id));
    if (!occ || occ.target !== target) return fail(404, 'P0002', 'NOT_FOUND');
    let applied = false;
    if (occ.status === 'pending' && occ.seq === body.p_fire_seq) {
      if (occ.fireAt > state.now) return fail(400, '55000', 'NOT_DUE');
      if (body.p_action === 'done') occ.status = 'done';
      else { occ.fireAt = state.now + 10 * MIN; occ.seq += 1; }
      applied = true;
    }
    return json(200, { applied, occurrence: { id: occ.id, status: occ.status, fire_seq: occ.seq }, next: null });
  });
  const add = (id: string, fireAt: number, extra: Partial<FakeOccurrence> = {}) => occurrences.set(id, {
    id, title: '약 먹기', scheduledFor: fireAt, fireAt, seq: 1, status: 'pending', delivery: 'notification', target: 'target-1', ...extra,
  });
  return { fetch: fetchImpl as unknown as typeof fetch, occurrences, state, calls, add };
}

function fakeChrome(permission: 'granted' | 'denied' = 'granted') {
  const alarms = new Map<string, number>();
  const notifications = new Map<string, ReminderNotification>();
  const windows = new Map<number, string>();
  let nextWindow = 100;
  const api: ChromeReminderApi = {
    alarms: {
      create: vi.fn(async (name: string, info: { when?: number }) => { alarms.set(name, info.when ?? 0); }),
      clear: vi.fn(async (name: string) => alarms.delete(name)),
      getAll: async () => [...alarms].map(([name, scheduledTime]) => ({ name, scheduledTime })),
    },
    notifications: {
      create: vi.fn(async (id: string, options: ReminderNotification) => {
        await Promise.resolve();
        notifications.set(id, options);
        return id;
      }),
      clear: vi.fn(async (id: string) => notifications.delete(id)),
      getPermissionLevel: async () => permission,
    },
    windows: {
      create: vi.fn(async (options: { url: string }) => { const id = nextWindow++; windows.set(id, options.url); return { id }; }),
      update: vi.fn(async (id: number) => { if (!windows.has(id)) throw new Error(`No window with id: ${id}.`); }),
      remove: vi.fn(async (id: number) => { windows.delete(id); }),
    },
    windowUrl: (occurrenceId, seq) => `chrome-extension://fake/reminder.html?occurrence=${occurrenceId}&seq=${seq}`,
    iconUrl: 'chrome-extension://fake/icon-128.png',
  };
  return { api, alarms, notifications, windows };
}

async function signedIn(area: StorageArea, userId: string, targetId: string | null = 'target-1') {
  await area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession(userId, `${userId}@example.test`)) });
  await area.set({ [registrationKey(userId)]: { secret: SECRET, name: '회사 맥', targetId } });
}

function setup(options: { permission?: 'granted' | 'denied'; localNow?: number } = {}) {
  const area = memoryArea();
  const server = reminderServer();
  const chrome = fakeChrome(options.permission);
  const clock = { now: options.localNow ?? T0 };
  const deps = (): DeliveryDeps => ({
    client: createExtensionClient(URL_BASE, KEY, area, { fetch: server.fetch, autoRefreshToken: false }),
    area, chrome: chrome.api, now: () => clock.now,
  });
  return { area, server, chrome, clock, deps };
}

describe('알람 띄우기', () => {
  it('울릴 시각 전인 발생은 띄우지 않고 그 시각에 다시 묻도록 예약한다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0 + 30 * MIN);
    expect(await reconcile(t.deps())).toBe('synced');
    expect(t.chrome.notifications.size).toBe(0);
    expect(t.chrome.alarms.get(occurrenceAlarm(OCC1, 1))).toBe(T0 + 30 * MIN);
    expect(t.server.calls[0]!.body).toMatchObject({ p_target_id: 'target-1', p_secret: SECRET, p_horizon_minutes: 1440 });
  });

  it('시각이 되면 알림을 한 번만 띄운다. 알람·시작·메시지가 겹쳐도 같다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0 - MIN);
    await Promise.all([reconcile(t.deps()), reconcile(t.deps()), reconcile(t.deps())]);
    await reconcile(t.deps());
    expect(t.chrome.api.notifications.create).toHaveBeenCalledTimes(1);
    const shown = t.chrome.notifications.get(notificationId(OCC1, 1))!;
    expect(shown).toMatchObject({ title: '약 먹기', requireInteraction: true, buttons: [{ title: '완료' }, { title: '10분 뒤 다시' }] });
    expect(shown.message).toBe('12월 14일 (월) 08:59');
    expect((await readDeliveryState(t.area)).shown.map(item => [item.occurrenceId, item.seq, item.via]))
      .toEqual([[OCC1, 1, 'notification']]);
  });

  it('창으로 받기를 고른 알람은 창을 띄우고, 완료하면 창을 닫고 다시 띄우지 않는다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0, { delivery: 'popup' });
    await reconcile(t.deps());
    expect([...t.chrome.windows.values()]).toEqual([`chrome-extension://fake/reminder.html?occurrence=${OCC1}&seq=1`]);
    expect(t.chrome.notifications.size).toBe(0);

    const deps = t.deps();
    expect(await actOnReminder({ ...deps, requestSync: () => reconcile(deps) }, OCC1, 1, 'done')).toBe('done');
    expect(t.chrome.windows.size).toBe(0);
    expect((await readDeliveryState(t.area)).shown).toEqual([]);
    await reconcile(t.deps());
    expect(t.chrome.api.windows.create).toHaveBeenCalledTimes(1);
  });

  it('10분 뒤 다시를 누르면 알림을 닫고 10분 뒤 새 순번으로 한 번 더 띄운다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0);
    await reconcile(t.deps());
    const deps = t.deps();
    expect(await actOnReminder({ ...deps, requestSync: () => reconcile(deps) }, OCC1, 1, 'snooze')).toBe('snoozed');
    expect(t.chrome.notifications.size).toBe(0);
    expect(t.chrome.alarms.get(occurrenceAlarm(OCC1, 2))).toBe(T0 + 10 * MIN);

    // 이전 알림의 버튼을 한 번 더 눌러도 서버가 받지 않는다.
    expect(await actOnReminder({ ...deps, requestSync: () => reconcile(deps) }, OCC1, 1, 'snooze')).toBe('stale');
    expect(t.server.occurrences.get(OCC1)!.seq).toBe(2);

    t.server.state.now = T0 + 10 * MIN;
    t.clock.now = T0 + 10 * MIN;
    await reconcile(t.deps());
    expect([...t.chrome.notifications.keys()]).toEqual([notificationId(OCC1, 2)]);
    expect(t.chrome.alarms.has(occurrenceAlarm(OCC1, 2))).toBe(false);
  });

  it('연기 뒤 동기화를 못 한 채 다시 시각이 지나면 이전 순번 알림을 새 순번으로 바꿔 띄운다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0);
    await reconcile(t.deps());
    expect(await actOnReminder({ ...t.deps(), requestSync: async () => undefined }, OCC1, 1, 'snooze')).toBe('snoozed');
    t.server.state.now = T0 + 11 * MIN;
    t.clock.now = T0 + 11 * MIN;
    await reconcile(t.deps());
    expect([...t.chrome.notifications.keys()]).toEqual([notificationId(OCC1, 2)]);
    expect((await readDeliveryState(t.area)).shown.map(item => item.seq)).toEqual([2]);
  });

  it('Chrome 알림 권한이 꺼져 있으면 창으로 띄우고 팝업에 해결 방법을 보여 준다', async () => {
    const t = setup({ permission: 'denied' });
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0);
    await reconcile(t.deps());
    expect(t.chrome.notifications.size).toBe(0);
    expect(t.chrome.windows.size).toBe(1);
    expect((await readDeliveryState(t.area)).permission).toBe('denied');

    const client = createExtensionClient(URL_BASE, KEY, t.area, { fetch: t.server.fetch, autoRefreshToken: false });
    render(<Popup client={client} clipboard={{ writeText: vi.fn() }} webUrl={WEB} openConnect={vi.fn()}
      reminderArea={t.area} requestReminderSync={() => reconcile(t.deps())} />);
    expect(await screen.findByText(PERMISSION_GUIDE.mac)).toBeTruthy();
    expect(screen.getByText(PERMISSION_GUIDE.windows)).toBeTruthy();
    expect(screen.getByText('약 먹기')).toBeTruthy();
  });

  it('알림 본문을 눌러 연 창은 기록해 다시 눌러도 하나만 두고, 다른 곳에서 처리되면 알림과 함께 닫는다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0 - MIN);
    await reconcile(t.deps());
    expect(await openFromNotification(t.deps(), OCC1, 1)).toBe('opened');
    expect(await openFromNotification(t.deps(), OCC1, 1)).toBe('focused');
    expect(t.chrome.api.windows.create).toHaveBeenCalledTimes(1);
    const [windowId] = [...t.chrome.windows.keys()];
    expect((await readDeliveryState(t.area)).shown).toMatchObject([{ occurrenceId: OCC1, seq: 1, via: 'notification', windowId }]);
    // 동기화가 기록을 다시 써도 연 창은 남는다.
    await reconcile(t.deps());
    expect((await readDeliveryState(t.area)).shown[0]!.windowId).toBe(windowId);

    // 사용자가 창을 닫은 뒤 다시 누르면 새로 연다.
    t.chrome.windows.delete(windowId!);
    expect(await openFromNotification(t.deps(), OCC1, 1)).toBe('opened');
    expect(t.chrome.windows.size).toBe(1);

    // 웹이나 다른 Chrome에서 완료하면 다음 동기화가 알림과 창을 모두 닫는다.
    t.server.occurrences.get(OCC1)!.target = 'target-2';
    await reconcile(t.deps());
    expect(t.chrome.notifications.size).toBe(0);
    expect(t.chrome.windows.size).toBe(0);

    // 이미 처리한 건의 알림을 누르면 창을 열지 않고 알림만 닫는다.
    expect(await openFromNotification(t.deps(), OCC1, 1)).toBe('stale');
    expect(t.chrome.windows.size).toBe(0);
    expect(t.chrome.api.notifications.clear).toHaveBeenCalledWith(notificationId(OCC1, 1));
  });

  it('절전·종료로 늦게 띄우는 알람은 놓친 알람으로 표시한다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0 - 3 * 60 * MIN);
    t.server.add(OCC2, T0 - 4 * MIN, { title: '회의 준비' });
    await reconcile(t.deps());
    expect(t.chrome.notifications.get(notificationId(OCC1, 1))!.title).toBe('놓친 알람: 약 먹기');
    expect(t.chrome.notifications.get(notificationId(OCC1, 1))!.message).toBe('12월 14일 (월) 06:00에 울릴 알람이었습니다.');
    expect(t.chrome.notifications.get(notificationId(OCC2, 1))!.title).toBe('회의 준비');
  });

  it('다른 Chrome으로 옮기거나 지운 알람은 닫고, 이 설치가 해제되면 모두 닫는다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0);
    t.server.add(OCC2, T0 + 60 * MIN);
    await reconcile(t.deps());
    t.server.occurrences.get(OCC1)!.target = 'target-2';
    await reconcile(t.deps());
    expect(t.chrome.notifications.size).toBe(0);
    expect(t.chrome.alarms.has(occurrenceAlarm(OCC2, 1))).toBe(true);

    t.server.occurrences.get(OCC1)!.target = 'target-1';
    await reconcile(t.deps());
    t.server.state.revoked = true;
    expect(await reconcile(t.deps())).toBe('revoked');
    expect(t.chrome.notifications.size).toBe(0);
    expect(t.chrome.alarms.size).toBe(0);
    expect((await readDeliveryState(t.area)).error).toBe('revoked');
  });

  it('연결이 끊기면 띄운 것은 두고 새로 띄우지 않으며, 다시 연결되면 남은 건을 띄운다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0);
    await reconcile(t.deps());
    t.server.add(OCC2, T0 + 5 * MIN);
    t.server.state.offline = true;
    t.server.state.now = T0 + 6 * MIN;
    t.clock.now = T0 + 6 * MIN;
    expect(await reconcile(t.deps())).toBe('offline');
    expect([...t.chrome.notifications.keys()]).toEqual([notificationId(OCC1, 1)]);
    expect((await readDeliveryState(t.area)).error).toBe('offline');

    t.server.state.offline = false;
    expect(await reconcile(t.deps())).toBe('synced');
    expect([...t.chrome.notifications.keys()].sort()).toEqual([notificationId(OCC1, 1), notificationId(OCC2, 1)].sort());
    expect((await readDeliveryState(t.area)).error).toBeNull();
  });

  it('끊긴 동안 세션이 만료돼 새로 고치지 못해도 띄운 알람과 기록을 지우지 않고, 다시 연결되면 같은 건을 또 띄우지 않는다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0);
    expect(await reconcile(t.deps())).toBe('synced');
    expect([...t.chrome.notifications.keys()]).toEqual([notificationId(OCC1, 1)]);
    const shownBefore = (await readDeliveryState(t.area)).shown;
    const created = t.chrome.api.notifications.create as unknown as { mock: { calls: unknown[] } };
    const createdBefore = created.mock.calls.length;

    // 저장된 세션이 만료됐고, 새로 고치는 요청은 연결 오류로 실패한다.
    await t.area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-a', 'user-a@example.test', -60)) });
    t.server.state.offline = true;
    // supabase-js는 연결 오류면 간격을 늘려 가며 30초 남짓 다시 시도한다. 그 대기만 앞당긴다.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const offline = reconcile(t.deps());
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await offline).toBe('offline');
      expect([...t.chrome.notifications.keys()]).toEqual([notificationId(OCC1, 1)]);
      expect((await readDeliveryState(t.area)).shown).toEqual(shownBefore);
      const acted = actOnReminder({ ...t.deps(), requestSync: vi.fn(async () => undefined) }, OCC1, 1, 'done');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await acted).toBe('offline');
    } finally {
      vi.useRealTimers();
    }

    t.server.state.offline = false;
    expect(await reconcile(t.deps())).toBe('synced');
    expect(created.mock.calls.length).toBe(createdBefore);
    expect((await readDeliveryState(t.area)).shown).toEqual(shownBefore);
  });

  it('새로 고칠 토큰이 무효면 로그아웃으로 보고 띄운 알람을 닫는다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0);
    await reconcile(t.deps());
    await t.area.set({ [AUTH_STORAGE_KEY]: JSON.stringify(fakeSession('user-a', 'user-a@example.test', -60)) });
    t.server.state.refreshInvalid = true;
    expect(await reconcile(t.deps())).toBe('signed-out');
    expect([...t.chrome.notifications.keys()]).toEqual([]);
  });

  it('계정을 바꾸면 이전 계정의 알람을 닫는다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0);
    await reconcile(t.deps());
    await signedIn(t.area, 'user-b', null);
    expect(await reconcile(t.deps())).toBe('not-registered');
    expect(t.chrome.notifications.size).toBe(0);
    expect((await readDeliveryState(t.area))).toMatchObject({ userId: 'user-b', shown: [] });
  });

  it('PC 시계가 빨라도 서버가 시각 전이라고 하면 띄우지 않고 30초 뒤 다시 묻는다', async () => {
    const t = setup({ localNow: T0 + 2 * MIN });
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0 + MIN);
    await reconcile(t.deps());
    expect(t.chrome.notifications.size).toBe(0);
    expect(t.chrome.alarms.get(occurrenceAlarm(OCC1, 1))).toBe(T0 + 2 * MIN + MIN_ALARM_DELAY_MS);
  });

  it('알림 ID만 발생 ID와 순번으로 읽는다', () => {
    expect(parseOccurrenceKey(notificationId(OCC1, 3))).toEqual({ occurrenceId: OCC1, seq: 3 });
    expect(parseOccurrenceKey('dtsync-reminder:../x:1')).toBeNull();
    expect(parseOccurrenceKey('other:1')).toBeNull();
  });
});

describe('팝업과 알람 창에서 처리', () => {
  it('팝업 목록에서 완료하면 서버에 보내고 알림을 닫는다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0 - 10 * MIN);
    await reconcile(t.deps());
    const sync = vi.fn(() => reconcile(t.deps()));
    const client = createExtensionClient(URL_BASE, KEY, t.area, { fetch: t.server.fetch, autoRefreshToken: false });
    render(<Popup client={client} clipboard={{ writeText: vi.fn() }} webUrl={WEB} openConnect={vi.fn()}
      reminderArea={t.area} requestReminderSync={sync} />);
    expect(await screen.findByText('놓친 알람 · 12월 14일 (월) 08:50')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '완료' }));
    expect(await screen.findByText('완료했습니다.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('약 먹기')).toBeNull());
    expect(t.server.occurrences.get(OCC1)!.status).toBe('done');
    expect(t.chrome.notifications.size).toBe(0);
    expect(t.server.calls.filter(call => call.path.endsWith('reminder_act')).map(call => call.body))
      .toEqual([{ p_target_id: 'target-1', p_secret: SECRET, p_occurrence_id: OCC1, p_fire_seq: 1, p_action: 'done' }]);
  });

  it('알람 창은 그 발생 한 건만 보여 주고, 처리하면 창을 닫는다', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const t = setup({ permission: 'denied' });
      await signedIn(t.area, 'user-a');
      t.server.add(OCC1, T0);
      t.server.add(OCC2, T0, { title: '회의 준비' });
      await reconcile(t.deps());
      const close = vi.fn();
      const client = createExtensionClient(URL_BASE, KEY, t.area, { fetch: t.server.fetch, autoRefreshToken: false });
      render(<ReminderWindow client={client} area={t.area} occurrenceId={OCC2} seq={1}
        requestSync={() => reconcile(t.deps())} close={close} />);
      expect(await screen.findByText('회의 준비')).toBeTruthy();
      expect(screen.queryByText('약 먹기')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '10분 뒤 다시' }));
      expect(await screen.findByText('10분 뒤에 다시 알립니다.')).toBeTruthy();
      await vi.advanceTimersByTimeAsync(1500);
      expect(close).toHaveBeenCalledTimes(1);
      expect(t.chrome.windows.size).toBe(1);
      expect(t.server.occurrences.get(OCC2)!.seq).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('시각 전에 누른 요청은 처리하지 않고 창도 닫지 않는다', async () => {
    const t = setup();
    await signedIn(t.area, 'user-a');
    t.server.add(OCC1, T0 + 5 * MIN);
    const deps = t.deps();
    const sync = vi.fn(async () => undefined);
    expect(await actOnReminder({ ...deps, requestSync: sync }, OCC1, 1, 'done')).toBe('not-due');
    expect(t.server.occurrences.get(OCC1)!.status).toBe('pending');
    t.server.state.offline = true;
    expect(await actOnReminder({ ...deps, requestSync: sync }, OCC1, 1, 'done')).toBe('offline');
    expect(sync).toHaveBeenCalledTimes(1);
  });
});
