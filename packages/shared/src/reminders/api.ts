// 알람 편집 API(PR-20·21 마이그레이션). 웹과 확장이 같은 타입과 오류 문구를 쓴다.
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ReminderRule } from './schedule';

export type ReminderDelivery = 'notification' | 'popup';

/** 알람을 받을 Chrome 설치 한 곳. 비밀은 확장에만 있고 서버에는 해시만 있다. */
export interface ReminderTarget {
  id: string;
  name: string;
  created_at: string;
  last_seen_at: string | null;
}

export interface Reminder {
  id: string;
  target_id: string;
  title: string;
  kind: 'once' | 'weekly';
  once_date: string | null;
  /** ISO 요일(월=1 … 일=7). */
  weekdays: number[];
  local_time: string;
  time_zone: string;
  delivery: ReminderDelivery;
  active: boolean;
  created_at: string;
  finished_at: string | null;
  next: { occurrence_id: string; scheduled_for: string; fire_at: string } | null;
}

export interface ReminderInput {
  targetId: string;
  title: string;
  rule: ReminderRule;
  delivery: ReminderDelivery;
}

export interface RemindersApi {
  listTargets(): Promise<ReminderTarget[]>;
  renameTarget(id: string, name: string): Promise<ReminderTarget>;
  revokeTarget(id: string): Promise<void>;
  list(): Promise<Reminder[]>;
  /** requestId는 같은 입력을 다시 보내는 동안 유지한다(중복 생성 방지). */
  create(requestId: string, input: ReminderInput): Promise<Reminder>;
  update(id: string, input: ReminderInput): Promise<Reminder>;
  remove(id: string): Promise<void>;
}

export const MAX_TITLE = 80;
export const MAX_TARGET_NAME = 40;

export function ruleOf(reminder: Reminder): ReminderRule {
  return reminder.kind === 'once'
    ? { kind: 'once', date: reminder.once_date ?? '', time: reminder.local_time, timeZone: reminder.time_zone }
    : { kind: 'weekly', weekdays: reminder.weekdays, time: reminder.local_time, timeZone: reminder.time_zone };
}

function ruleArgs(input: ReminderInput) {
  const { rule } = input;
  return {
    p_target_id: input.targetId, p_title: input.title, p_kind: rule.kind, p_local_time: rule.time, p_time_zone: rule.timeZone,
    p_once_date: rule.kind === 'once' ? rule.date : null,
    p_weekdays: rule.kind === 'weekly' ? [...rule.weekdays].sort((a, b) => a - b) : null,
    p_delivery: input.delivery,
  };
}

export function createRemindersApi(client: SupabaseClient): RemindersApi {
  async function call<T>(name: string, args?: Record<string, unknown>): Promise<T> {
    const { data, error } = await client.rpc(name, args);
    if (error) throw error;
    return data as T;
  }
  return {
    listTargets: async () => (await call<ReminderTarget[] | null>('list_reminder_targets')) ?? [],
    renameTarget: (id, name) => call('rename_reminder_target', { p_target_id: id, p_name: name }),
    revokeTarget: async id => { await call('revoke_reminder_target', { p_target_id: id }); },
    list: async () => (await call<Reminder[] | null>('list_reminders')) ?? [],
    create: (requestId, input) => call('create_reminder', { p_request_id: requestId, ...ruleArgs(input) }),
    update: (id, input) => {
      const { p_target_id, ...rest } = ruleArgs(input);
      return call('update_reminder', { p_reminder_id: id, p_target_id, ...rest });
    },
    remove: async id => { await call('delete_reminder', { p_reminder_id: id }); },
  };
}

const MESSAGES: Array<[string, string]> = [
  ['INVALID_TITLE', `제목은 1~${MAX_TITLE}자여야 합니다.`],
  ['INVALID_NAME', `설치 이름은 1~${MAX_TARGET_NAME}자여야 합니다.`],
  ['INVALID_TIME_ZONE', '시간대를 알 수 없습니다. 목록에서 골라 주세요.'],
  ['INVALID_TIME', '시각을 골라 주세요.'],
  ['INVALID_RULE', '날짜나 요일을 골라 주세요.'],
  ['INVALID_DELIVERY', '알림 또는 팝업을 골라 주세요.'],
  ['PAST_TIME', '지난 시각입니다. 앞으로의 날짜와 시각을 골라 주세요.'],
  ['REMINDER_DELETED', '이 요청의 알람은 이미 지웠습니다. 다시 누르면 새 알람으로 만듭니다.'],
  ['TARGET_NOT_FOUND', '고른 Chrome 설치가 해지되었습니다. 목록을 새로 고침해 주세요.'],
  ['TOO_MANY_REMINDERS', '켜 둔 알람이 100개입니다. 쓰지 않는 알람을 지운 뒤 만들어 주세요.'],
  ['NOT_FOUND', '알람이나 설치를 찾을 수 없습니다. 목록을 새로 고침해 주세요.'],
];

export function describeRemindersError(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  const known = MESSAGES.find(([code]) => message === code);
  if (known) return known[1];
  if (message.includes('JWT') || message.includes('UNAUTHENTICATED')) return '로그인이 만료되었습니다. 다시 로그인해 주세요.';
  return '요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}
