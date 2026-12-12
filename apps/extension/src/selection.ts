import type { SupabaseClient } from '@supabase/supabase-js';
import { describeError, sendText } from '../../../packages/shared/src/inbox/text';
import { restoreSession, type StorageArea } from './auth';

export const MENU_ID = 'dtsync-send-selection';
export const SOURCE_LABEL = 'Chrome 확장';
export const PENDING_KEY = 'dtsync-pending-selection';
export const LAST_ACTION_KEY = 'dtsync-last-action';
const MAX_TEXT_BYTES = 131072;
/** 실패한 같은 선택을 이 시간 안에 다시 보내면 같은 요청 ID를 쓴다. */
export const RETRY_WINDOW_MS = 10 * 60 * 1000;

export interface MenuApi {
  removeAll(): Promise<void>;
  create(properties: { id: string; title: string; contexts: ['selection'] }): unknown;
}

/** 작업자가 다시 시작되거나 확장이 업데이트돼도 메뉴가 하나만 남도록 지우고 다시 만든다. */
export async function registerMenus(menus: MenuApi): Promise<void> {
  await menus.removeAll();
  menus.create({ id: MENU_ID, title: '선택한 텍스트를 DTSync로 보내기', contexts: ['selection'] });
}

export type ActionFailure = 'empty' | 'too-large' | 'signed-out' | 'send';
export type ActionResult = { ok: true; message: string } | { ok: false; reason: ActionFailure; message: string };

interface PendingSelection { userId: string; requestId: string; body: string; at: number }

export interface SelectionDeps {
  client: Pick<SupabaseClient, 'auth' | 'rpc'>;
  area: StorageArea;
  /** contextMenus.onClicked의 info.selectionText. 페이지 본문은 읽지 않는다. */
  selectionText: string | undefined;
  now?: () => number;
  newId?: () => string;
}

/** 우클릭 메뉴로 받은 선택 텍스트를 그대로 보낸다. 앞뒤 공백도 바꾸지 않는다. */
export async function sendSelection(deps: SelectionDeps): Promise<ActionResult> {
  const now = deps.now ?? Date.now;
  const body = deps.selectionText ?? '';
  if (!/\S/.test(body)) return { ok: false, reason: 'empty', message: '선택한 텍스트가 없습니다.' };
  if (new TextEncoder().encode(body).length > MAX_TEXT_BYTES) {
    return { ok: false, reason: 'too-large', message: '텍스트는 128 KiB까지 보낼 수 있습니다.' };
  }

  const session = await restoreSession(deps.client);
  if (!session) {
    return { ok: false, reason: 'signed-out', message: '로그인이 필요합니다. DTSync 아이콘을 눌러 웹에서 연결해 주세요.' };
  }

  // 같은 계정이 방금 실패한 같은 선택을 다시 보내면 같은 요청 ID로 중복 저장을 막는다.
  const stored = (await deps.area.get(PENDING_KEY))[PENDING_KEY] as PendingSelection | undefined;
  const reuse = stored && stored.userId === session.user.id && stored.body === body && now() - stored.at < RETRY_WINDOW_MS;
  const pending: PendingSelection = {
    userId: session.user.id, body, at: now(),
    requestId: reuse ? stored.requestId : (deps.newId ?? (() => crypto.randomUUID()))(),
  };
  await deps.area.set({ [PENDING_KEY]: pending });

  try {
    await sendText(deps.client as SupabaseClient, pending.requestId, body, SOURCE_LABEL);
  } catch (error) {
    return { ok: false, reason: 'send', message: describeError(error) };
  }
  await deps.area.remove(PENDING_KEY);
  return { ok: true, message: '선택한 텍스트를 보냈습니다.' };
}

export interface CommandApi {
  getAll(): Promise<Array<{ name?: string; shortcut?: string }>>;
}

/** 단축키가 다른 확장과 겹쳐 지정되지 않았으면 안내 문구를 돌려준다. */
export async function shortcutWarning(commands: CommandApi): Promise<string | null> {
  try {
    const action = (await commands.getAll()).find(command => command.name === '_execute_action');
    if (action?.shortcut) return null;
  } catch {
    // 읽지 못하면 안내를 보여 준다.
  }
  return '단축키가 지정되지 않았습니다. 다른 확장과 겹쳤을 수 있어요. 툴바의 DTSync 아이콘을 쓰거나 chrome://extensions/shortcuts 에서 지정해 주세요.';
}

export interface BadgeApi {
  setBadgeText(details: { text: string }): Promise<void>;
  setBadgeBackgroundColor(details: { color: string }): Promise<void>;
  setTitle(details: { title: string }): Promise<void>;
}

/** 결과를 아이콘 배지·툴팁으로 보이고, 팝업을 열면 다시 볼 수 있게 남긴다. */
export async function showResult(result: ActionResult, badge: BadgeApi, area: StorageArea, now = Date.now): Promise<void> {
  await area.set({ [LAST_ACTION_KEY]: { ok: result.ok, message: result.message, at: now() } });
  await badge.setBadgeBackgroundColor({ color: result.ok ? '#41644e' : '#a03d32' });
  await badge.setBadgeText({ text: result.ok ? '✓' : '!' });
  await badge.setTitle({ title: `DTSync · ${result.message}` });
}

/** 팝업에서 마지막 우클릭 결과를 한 번 읽고 지운다. 배지도 지운다. */
export async function takeLastAction(area: StorageArea, badge: Pick<BadgeApi, 'setBadgeText' | 'setTitle'>,
  now = Date.now): Promise<ActionResult | null> {
  const last = (await area.get(LAST_ACTION_KEY))[LAST_ACTION_KEY] as { ok: boolean; message: string; at: number } | undefined;
  await area.remove(LAST_ACTION_KEY);
  await badge.setBadgeText({ text: '' });
  await badge.setTitle({ title: 'DTSync' });
  if (!last || now() - last.at > RETRY_WINDOW_MS) return null;
  return last.ok ? { ok: true, message: last.message } : { ok: false, reason: 'send', message: last.message };
}
