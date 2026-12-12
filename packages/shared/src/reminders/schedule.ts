// 알람 일정 계산. 서버(PR-20 마이그레이션의 private.reminder_*)와 같은 규칙을 브라우저에서도 쓴다.
// - 일정은 현지 시각(분)·IANA 시간대·일회 날짜 또는 ISO 요일(월=1 … 일=7)로 둔다. 보는 기기의 시간대와 상관없다.
// - 같은 현지 시각이 두 번 나타나면(서머타임 해제) 앞 시각, 사라지는 시각(서머타임 시작)은 그날의 다음 유효 시각.
// 서버가 발생 건의 기준이다. 이 계산은 화면 표시·미리 보기와 확장의 가까운 알람 등록에 쓴다.

export type ReminderRule =
  | { kind: 'once'; date: string; time: string; timeZone: string }
  | { kind: 'weekly'; weekdays: number[]; time: string; timeZone: string };

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const WEEKDAY_LABELS = ['월', '화', '수', '목', '금', '토', '일'];

const TZ_PATTERN = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(timeZone, found);
  }
  return found;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!TZ_PATTERN.test(timeZone) || /^(posix|right)\//.test(timeZone)) return false;
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** 그 순간 그 시간대의 벽시계 값을 UTC인 것처럼 읽은 ms. */
function wallClock(instant: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(instant))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/** 정확히 그 현지 시각을 가리키는 순간. 두 개면 앞의 것, 없으면 null. */
function exactInstant(local: number, timeZone: string): number | null {
  let best: number | null = null;
  for (const probe of [local - DAY_MS, local, local + DAY_MS]) {
    const candidate = local - (wallClock(probe, timeZone) - probe);
    if (wallClock(candidate, timeZone) === local && (best === null || candidate < best)) best = candidate;
  }
  return best;
}

function parseDate(date: string): [number, number, number] {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error('INVALID_DATE');
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function parseTime(time: string): [number, number] {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw new Error('INVALID_TIME');
  return [Number(match[1]), Number(match[2])];
}

/** 현지 날짜·시각을 UTC 순간으로. */
export function localToUtc(date: string, time: string, timeZone: string): Date {
  const [y, m, d] = parseDate(date);
  const [hh, mm] = parseTime(time);
  const local = Date.UTC(y, m - 1, d, hh, mm);
  for (let shift = 0; shift <= 240; shift += 1) {
    const found = exactInstant(local + shift * MINUTE_MS, timeZone);
    if (found !== null) return new Date(found);
  }
  throw new Error('INVALID_TIME');
}

/** 순간이 그 시간대에서 무슨 날짜인지(YYYY-MM-DD)와 ISO 요일. */
function localDay(instant: number, timeZone: string): { date: string; isoWeekday: number; dayMs: number } {
  const wall = wallClock(instant, timeZone);
  const dayMs = wall - (((wall % DAY_MS) + DAY_MS) % DAY_MS);
  return { date: new Date(dayMs).toISOString().slice(0, 10), isoWeekday: ((new Date(dayMs).getUTCDay() + 6) % 7) + 1, dayMs };
}

function dayAt(dayMs: number) {
  const day = new Date(dayMs);
  return { date: day.toISOString().slice(0, 10), isoWeekday: ((day.getUTCDay() + 6) % 7) + 1 };
}

/** after 뒤(초과)의 첫 발생. 일회 알람이 지났으면 null. */
export function nextOccurrence(rule: ReminderRule, after: Date): Date | null {
  if (rule.kind === 'once') {
    const at = localToUtc(rule.date, rule.time, rule.timeZone);
    return at.getTime() > after.getTime() ? at : null;
  }
  const start = localDay(after.getTime(), rule.timeZone).dayMs - DAY_MS;
  for (let i = 0; i < 10; i += 1) {
    const day = dayAt(start + i * DAY_MS);
    if (!rule.weekdays.includes(day.isoWeekday)) continue;
    const at = localToUtc(day.date, rule.time, rule.timeZone);
    if (at.getTime() > after.getTime()) return at;
  }
  return null;
}

/** at 이전(같은 순간 포함)의 마지막 발생. 놓친 알람을 하나로 모으는 기준. */
export function latestOccurrence(rule: ReminderRule, at: Date): Date | null {
  if (rule.kind === 'once') {
    const when = localToUtc(rule.date, rule.time, rule.timeZone);
    return when.getTime() <= at.getTime() ? when : null;
  }
  const end = localDay(at.getTime(), rule.timeZone).dayMs + DAY_MS;
  for (let i = 0; i < 10; i += 1) {
    const day = dayAt(end - i * DAY_MS);
    if (!rule.weekdays.includes(day.isoWeekday)) continue;
    const when = localToUtc(day.date, rule.time, rule.timeZone);
    if (when.getTime() <= at.getTime()) return when;
  }
  return null;
}

function describeDays(weekdays: number[]): string {
  const days = [...new Set(weekdays)].sort((a, b) => a - b);
  const key = days.join(',');
  if (key === '1,2,3,4,5,6,7') return '매일';
  if (key === '1,2,3,4,5') return '평일';
  if (key === '6,7') return '주말';
  return days.map(d => WEEKDAY_LABELS[d - 1]).join('·');
}

/** 일정을 원래 지역 기준으로 적는다. 예: "평일 14:00 (Asia/Seoul)". */
export function describeRule(rule: ReminderRule): string {
  const when = rule.kind === 'once' ? rule.date : describeDays(rule.weekdays);
  return `${when} ${rule.time} (${rule.timeZone})`;
}

/** 순간을 알람의 시간대 기준으로 적는다. 예: "12월 14일 (월) 14:00". */
export function formatInZone(at: Date, timeZone: string): string {
  const wall = new Date(wallClock(at.getTime(), timeZone));
  const weekday = WEEKDAY_LABELS[(wall.getUTCDay() + 6) % 7];
  const hh = String(wall.getUTCHours()).padStart(2, '0');
  const mm = String(wall.getUTCMinutes()).padStart(2, '0');
  return `${wall.getUTCMonth() + 1}월 ${wall.getUTCDate()}일 (${weekday}) ${hh}:${mm}`;
}
