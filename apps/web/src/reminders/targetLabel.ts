import type { ReminderTarget } from '../../../../packages/shared/src/reminders/api';

/** 보는 기기 시간대 기준 짧은 날짜·시각. 예: "12월 11일 15:04". */
export function shortDateTime(iso: string): string {
  const at = new Date(iso);
  return `${at.getMonth() + 1}월 ${at.getDate()}일 ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

/** 같은 이름의 설치가 여럿이면 등록 시각을 붙여 구별한다. */
export function targetLabel(target: ReminderTarget, all: ReminderTarget[]): string {
  const same = all.filter(item => item.name === target.name).length > 1;
  return same ? `${target.name} (등록 ${shortDateTime(target.created_at)})` : target.name;
}
