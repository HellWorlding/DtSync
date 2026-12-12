import type { SupabaseClient } from '@supabase/supabase-js';
import { checkSession, type StorageArea } from '../auth';
import { readRegistration } from './register';

/**
 * 알람 띄우기. 무엇을 띄울지는 언제나 서버(reminder_target_due)에 물어 정한다.
 * - 서버가 울릴 시각이 지났다고 한 발생 건(overdue)만 띄운다. 이 PC의 시계가 빨라도 일찍 뜨지 않는다.
 * - 아직 시각 전인 건은 chrome.alarms로 그 시각에 다시 묻는다.
 * - 띄운 발생 건과 fire_seq를 기록해 같은 건은 한 번만 띄운다(알람·시작·메시지가 겹쳐도).
 * - 서버 목록에서 빠졌거나 fire_seq가 바뀐 건(완료·연기·다른 설치로 옮김·삭제)은 알림과 창을 닫는다.
 * - 연결이 끊겨 있으면 아무것도 새로 띄우지 않고, 다시 연결되면 서버가 남긴 최신 미완료 건만 띄운다.
 */

export const SYNC_ALARM = 'dtsync-reminders-sync';
/** 웹에서 시각을 바꾼 알람을 놓치지 않게 이 간격으로 서버에 다시 묻는다. 정시 알람은 발생마다 따로 예약한다. */
export const SYNC_PERIOD_MINUTES = 5;
export const SYNC_MESSAGE = 'dtsync-reminders-sync';
export const OCCURRENCE_ALARM_PREFIX = 'dtsync-reminder:';
export const NOTIFICATION_PREFIX = 'dtsync-reminder:';
export const STATE_KEY = 'dtsync.reminders.delivery';
/** 서버에 다음 하루 치를 묻는다. 그보다 먼 건은 다음 동기화에서 잡힌다. */
export const HORIZON_MINUTES = 1440;
/** 울릴 시각보다 이만큼 늦게 띄우면 ‘놓친 알람’으로 표시한다(절전·Chrome 종료). */
export const LATE_MS = 5 * 60_000;
/** chrome.alarms는 30초보다 짧은 간격을 30초로 늘린다. */
export const MIN_ALARM_DELAY_MS = 30_000;

export type Delivery = 'notification' | 'popup';

export interface DueOccurrence {
  occurrence_id: string;
  reminder_id: string;
  title: string;
  scheduled_for: string;
  fire_at: string;
  fire_seq: number;
  local_time: string;
  time_zone: string;
  delivery: Delivery;
  overdue: boolean;
}

export interface ShownReminder {
  occurrenceId: string;
  seq: number;
  title: string;
  scheduledFor: string;
  fireAt: string;
  timeZone: string;
  late: boolean;
  via: Delivery;
  /** 이 발생을 띄운 창. 창으로 받는 알람이거나, 알림 본문을 눌러 연 창이다. */
  windowId: number | null;
}

export interface DeliveryState {
  userId: string | null;
  shown: ShownReminder[];
  permission: 'granted' | 'denied' | 'unknown';
  syncedAt: number | null;
  /** 마지막 동기화가 실패한 이유. 성공하면 null. */
  error: 'offline' | 'revoked' | null;
}

export interface ReminderNotification {
  type: 'basic';
  iconUrl: string;
  title: string;
  message: string;
  buttons: Array<{ title: string }>;
  requireInteraction: boolean;
  priority: number;
}

export interface ChromeReminderApi {
  alarms: {
    create(name: string, info: { when?: number; periodInMinutes?: number }): Promise<void> | void;
    clear(name: string): Promise<boolean>;
    getAll(): Promise<Array<{ name: string; scheduledTime?: number }>>;
  };
  notifications: {
    create(id: string, options: ReminderNotification): Promise<string>;
    clear(id: string): Promise<boolean>;
    getPermissionLevel(): Promise<'granted' | 'denied'>;
  };
  windows: {
    create(options: { url: string; type: 'popup'; width: number; height: number; focused: boolean }): Promise<{ id?: number } | undefined>;
    /** 이미 연 창을 앞으로 가져온다. 사용자가 닫은 창이면 실패한다. */
    update(id: number, info: { focused: true }): Promise<unknown>;
    remove(id: number): Promise<void>;
  };
  /** 알람 창 주소. chrome.runtime.getURL('/reminder.html?…') */
  windowUrl(occurrenceId: string, seq: number): string;
  iconUrl: string;
}

export interface DeliveryDeps {
  client: Pick<SupabaseClient, 'auth' | 'rpc'>;
  area: StorageArea;
  chrome: ChromeReminderApi;
  now(): number;
}

export const emptyState = (): DeliveryState => ({ userId: null, shown: [], permission: 'unknown', syncedAt: null, error: null });

export async function readDeliveryState(area: StorageArea): Promise<DeliveryState> {
  const value = (await area.get(STATE_KEY))[STATE_KEY] as Partial<DeliveryState> | undefined;
  if (!value || typeof value !== 'object' || !Array.isArray(value.shown)) return emptyState();
  return { ...emptyState(), ...value, shown: value.shown };
}

async function saveState(area: StorageArea, state: DeliveryState) {
  await area.set({ [STATE_KEY]: state });
}

export const occurrenceAlarm = (occurrenceId: string, seq: number) => `${OCCURRENCE_ALARM_PREFIX}${occurrenceId}:${seq}`;
export const notificationId = (occurrenceId: string, seq: number) => `${NOTIFICATION_PREFIX}${occurrenceId}:${seq}`;

/** 알림 ID 또는 알람 이름에서 발생 ID와 fire_seq를 꺼낸다. */
export function parseOccurrenceKey(value: string): { occurrenceId: string; seq: number } | null {
  if (!value.startsWith(NOTIFICATION_PREFIX)) return null;
  const match = /^([0-9a-f-]{36}):(\d+)$/.exec(value.slice(NOTIFICATION_PREFIX.length));
  return match ? { occurrenceId: match[1]!, seq: Number(match[2]) } : null;
}

/** 알람 시간대 기준 ‘12월 14일 (월) 09:00’. */
export function formatFireTime(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('ko-KR', {
    timeZone, month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('month')}월 ${part('day')}일 (${part('weekday')}) ${part('hour')}:${part('minute')}`;
}

const WINDOW_OPTIONS = { type: 'popup', width: 380, height: 280, focused: true } as const;

async function closeDisplay(deps: DeliveryDeps, shown: ShownReminder) {
  // 알림으로 띄운 건도 본문을 눌러 창을 열었을 수 있으므로 알림과 창을 모두 닫는다.
  if (shown.via === 'notification') {
    try { await deps.chrome.notifications.clear(notificationId(shown.occurrenceId, shown.seq)); } catch { /* 이미 닫힘 */ }
  }
  if (shown.windowId !== null) {
    try { await deps.chrome.windows.remove(shown.windowId); } catch { /* 사용자가 이미 닫은 창 */ }
  }
}

async function openDisplay(deps: DeliveryDeps, shown: ShownReminder): Promise<ShownReminder> {
  const when = formatFireTime(shown.scheduledFor, shown.timeZone);
  if (shown.via === 'notification') {
    await deps.chrome.notifications.create(notificationId(shown.occurrenceId, shown.seq), {
      type: 'basic', iconUrl: deps.chrome.iconUrl,
      title: shown.late ? `놓친 알람: ${shown.title}` : shown.title,
      message: shown.late ? `${when}에 울릴 알람이었습니다.` : when,
      buttons: [{ title: '완료' }, { title: '10분 뒤 다시' }],
      requireInteraction: true, priority: 2,
    });
    return shown;
  }
  const created = await deps.chrome.windows.create({ url: deps.chrome.windowUrl(shown.occurrenceId, shown.seq), ...WINDOW_OPTIONS });
  return { ...shown, windowId: created?.id ?? null };
}

async function clearOccurrenceAlarms(deps: DeliveryDeps, keep: Set<string>) {
  for (const alarm of await deps.chrome.alarms.getAll()) {
    if (alarm.name.startsWith(OCCURRENCE_ALARM_PREFIX) && !keep.has(alarm.name)) await deps.chrome.alarms.clear(alarm.name);
  }
}

async function clearEverything(deps: DeliveryDeps, state: DeliveryState, next: DeliveryState) {
  for (const shown of state.shown) await closeDisplay(deps, shown);
  await clearOccurrenceAlarms(deps, new Set());
  await saveState(deps.area, next);
}

function errorCode(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  return /^[A-Z_]+$/.test(message) ? message : 'NETWORK';
}

let queue: Promise<unknown> = Promise.resolve();
/** 동기화와 동작은 한 번에 하나씩 한다. 알람·시작·메시지가 겹쳐도 같은 건을 두 번 띄우지 않는다. */
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work);
  queue = run.catch(() => undefined);
  return run;
}

export type SyncResult = 'signed-out' | 'not-registered' | 'revoked' | 'offline' | 'synced';

export function reconcile(deps: DeliveryDeps): Promise<SyncResult> {
  return serialized(() => reconcileNow(deps));
}

async function reconcileNow(deps: DeliveryDeps): Promise<SyncResult> {
  const now = deps.now();
  const state = await readDeliveryState(deps.area);
  const checked = await checkSession(deps.client);
  if (checked.state === 'unavailable') {
    // 세션을 새로 고치지 못했을 뿐 로그아웃한 것은 아니다. 띄운 것과 기록을 그대로 두어
    // 다시 연결됐을 때 같은 (발생, 순번)을 또 띄우지 않는다.
    await saveState(deps.area, { ...state, error: 'offline' });
    return 'offline';
  }
  if (checked.state === 'signed-out') {
    await clearEverything(deps, state, emptyState());
    return 'signed-out';
  }
  const userId = checked.session.user.id;
  // 다른 계정이 띄운 알람은 이 계정에서 보이지 않게 닫는다.
  const mine = state.userId === userId ? state : { ...emptyState(), userId, shown: [] };
  if (mine !== state) await clearEverything(deps, state, mine);

  const registration = await readRegistration(deps.area, userId);
  if (!registration?.targetId) {
    await clearEverything(deps, mine, { ...emptyState(), userId });
    return 'not-registered';
  }

  const { data, error } = await deps.client.rpc('reminder_target_due', {
    p_target_id: registration.targetId, p_secret: registration.secret, p_horizon_minutes: HORIZON_MINUTES,
  });
  if (error) {
    const code = errorCode(error);
    if (code === 'TARGET_UNAUTHORIZED') {
      await clearEverything(deps, mine, { ...emptyState(), userId, error: 'revoked' });
      return 'revoked';
    }
    // 띄운 것은 그대로 두고, 새로 띄우지도 않는다. 주기 동기화나 다음 시작이 다시 묻는다.
    await saveState(deps.area, { ...mine, error: 'offline' });
    return 'offline';
  }

  const due = (data ?? []) as DueOccurrence[];
  let permission: DeliveryState['permission'] = 'unknown';
  try { permission = await deps.chrome.notifications.getPermissionLevel(); } catch { permission = 'unknown'; }

  const overdue = due.filter(item => item.overdue);
  const keepAlarms = new Set<string>();
  for (const item of due) {
    if (item.overdue) continue;
    const name = occurrenceAlarm(item.occurrence_id, item.fire_seq);
    keepAlarms.add(name);
    // 서버는 아직이라는데 이 PC 시계로는 지났다면(시계가 빠름) 잠시 뒤 다시 묻는다.
    const when = Math.max(Date.parse(item.fire_at), now + MIN_ALARM_DELAY_MS);
    const existing = (await deps.chrome.alarms.getAll()).find(alarm => alarm.name === name);
    // 웹에서 시각을 바꿨으면 같은 이름으로 다시 만들어 덮어쓴다.
    if (!existing || existing.scheduledTime === undefined || Math.abs(existing.scheduledTime - when) > 1000) {
      await deps.chrome.alarms.create(name, { when });
    }
  }
  await clearOccurrenceAlarms(deps, keepAlarms);

  // 서버 목록에서 빠졌거나 fire_seq가 바뀐 표시는 닫는다.
  const kept: ShownReminder[] = [];
  for (const shown of mine.shown) {
    const current = overdue.find(item => item.occurrence_id === shown.occurrenceId);
    if (current && current.fire_seq === shown.seq) kept.push(shown);
    else await closeDisplay(deps, shown);
  }

  // 새로 띄울 건은 먼저 기록하고 띄운다. 띄우다 실패해도 같은 건을 다시 띄우려 하지 않는다(화면 목록에는 남는다).
  const fresh = overdue.filter(item => !kept.some(shown => shown.occurrenceId === item.occurrence_id));
  const planned = fresh.map((item): ShownReminder => ({
    occurrenceId: item.occurrence_id, seq: item.fire_seq, title: item.title, scheduledFor: item.scheduled_for,
    fireAt: item.fire_at, timeZone: item.time_zone, late: now - Date.parse(item.fire_at) > LATE_MS,
    via: item.delivery === 'popup' || permission === 'denied' ? 'popup' : 'notification', windowId: null,
  }));
  let shownList = [...kept, ...planned];
  await saveState(deps.area, { userId, shown: shownList, permission, syncedAt: now, error: null });
  for (const shown of planned) {
    try {
      const opened = await openDisplay(deps, shown);
      shownList = shownList.map(item => item.occurrenceId === opened.occurrenceId ? opened : item);
    } catch {
      // 알림을 띄우지 못해도 확장 팝업의 알람 목록에서 처리할 수 있다.
    }
  }
  await saveState(deps.area, { userId, shown: shownList, permission, syncedAt: now, error: null });
  return 'synced';
}

export type OpenResult = 'opened' | 'focused' | 'stale';

/**
 * 알림 본문을 누르면 그 발생 건의 창을 연다. 연 창은 띄운 기록에 남겨, 완료·연기·삭제·이동 때 동기화가 함께 닫는다.
 * 이미 연 창이 있으면 새로 열지 않고 앞으로 가져온다. 지금 띄운 건이 아닌(이미 처리한) 알림이면 알림만 닫는다.
 */
export function openFromNotification(deps: Pick<DeliveryDeps, 'area' | 'chrome'>, occurrenceId: string, seq: number): Promise<OpenResult> {
  return serialized(async () => {
    const state = await readDeliveryState(deps.area);
    const shown = state.shown.find(item => item.occurrenceId === occurrenceId && item.seq === seq);
    if (!shown) {
      try { await deps.chrome.notifications.clear(notificationId(occurrenceId, seq)); } catch { /* 이미 닫힘 */ }
      return 'stale';
    }
    if (shown.windowId !== null) {
      try {
        await deps.chrome.windows.update(shown.windowId, { focused: true });
        return 'focused';
      } catch {
        // 사용자가 닫은 창이다. 새로 연다.
      }
    }
    const created = await deps.chrome.windows.create({ url: deps.chrome.windowUrl(occurrenceId, seq), ...WINDOW_OPTIONS });
    const windowId = created?.id ?? null;
    // 창을 여는 동안 바뀐 기록을 덮지 않도록 다시 읽고 이 건만 고친다.
    const latest = await readDeliveryState(deps.area);
    await saveState(deps.area, {
      ...latest,
      shown: latest.shown.map(item => item.occurrenceId === occurrenceId && item.seq === seq ? { ...item, windowId } : item),
    });
    return 'opened';
  });
}

export type ActResult = 'done' | 'snoozed' | 'stale' | 'not-due' | 'gone' | 'offline' | 'signed-out';

/**
 * 완료·10분 연기. fire_seq가 지금 값일 때만 서버가 확정한다.
 * 끝나면 requestSync로 동기화를 요청해 이 건의 알림·창을 닫는다(백그라운드가 화면을 맡는다).
 */
export async function actOnReminder(deps: Pick<DeliveryDeps, 'client' | 'area'> & { requestSync(): Promise<unknown> },
  occurrenceId: string, seq: number, action: 'done' | 'snooze'): Promise<ActResult> {
  const checked = await checkSession(deps.client);
  if (checked.state === 'unavailable') return 'offline';
  if (checked.state === 'signed-out') return 'signed-out';
  const registration = await readRegistration(deps.area, checked.session.user.id);
  if (!registration?.targetId) return 'gone';
  const { data, error } = await deps.client.rpc('reminder_act', {
    p_target_id: registration.targetId, p_secret: registration.secret,
    p_occurrence_id: occurrenceId, p_fire_seq: seq, p_action: action,
  });
  let result: ActResult;
  if (error) {
    const code = errorCode(error);
    if (code === 'NETWORK') return 'offline';
    result = code === 'NOT_DUE' ? 'not-due' : 'gone';
  } else {
    const applied = (data as { applied?: boolean } | null)?.applied === true;
    result = !applied ? 'stale' : action === 'done' ? 'done' : 'snoozed';
  }
  await deps.requestSync().catch(() => undefined);
  return result;
}

export function describeActResult(result: ActResult): string {
  switch (result) {
    case 'done': return '완료했습니다.';
    case 'snoozed': return '10분 뒤에 다시 알립니다.';
    case 'stale': return '다른 곳에서 이미 처리한 알람입니다.';
    case 'not-due': return '아직 알람 시각 전입니다. 시각이 되면 다시 알립니다.';
    case 'gone': return '지우거나 다른 Chrome으로 옮긴 알람입니다.';
    case 'offline': return '연결을 확인하고 다시 눌러 주세요.';
    case 'signed-out': return '로그인이 필요합니다. DTSync 아이콘을 눌러 웹에서 연결해 주세요.';
  }
}
