import { describe, expect, it } from 'vitest';
import {
  describeRule, formatInZone, isValidTimeZone, latestOccurrence, localToUtc, nextOccurrence, type ReminderRule,
} from '../../../../packages/shared/src/reminders/schedule';

// 보는 기기의 시간대가 달라도 결과가 같아야 한다. 일부러 서울과 다른 시간대에서 돌린다.
(globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.TZ = 'America/Los_Angeles';

const seoulWeekdays: ReminderRule = { kind: 'weekly', weekdays: [1, 2, 3, 4, 5], time: '14:00', timeZone: 'Asia/Seoul' };

describe('알람 일정 계산', () => {
  it('서버와 같은 규칙으로 서머타임 중복 시각은 앞의 것, 사라진 시각은 다음 유효 시각을 쓴다', () => {
    // supabase/tests/reminders.sql 1번과 같은 표.
    const cases: Array<[string, string, string, string]> = [
      ['2027-03-14', '02:30', 'America/New_York', '2027-03-14T07:00:00.000Z'],
      ['2027-03-14', '03:00', 'America/New_York', '2027-03-14T07:00:00.000Z'],
      ['2027-11-07', '01:30', 'America/New_York', '2027-11-07T05:30:00.000Z'],
      ['2027-11-07', '02:00', 'America/New_York', '2027-11-07T07:00:00.000Z'],
      ['2027-03-28', '02:30', 'Europe/Berlin', '2027-03-28T01:00:00.000Z'],
      ['2027-10-31', '02:30', 'Europe/Berlin', '2027-10-31T00:30:00.000Z'],
      ['2027-10-03', '02:15', 'Australia/Lord_Howe', '2027-10-02T15:30:00.000Z'],
      ['2026-12-14', '14:00', 'Asia/Seoul', '2026-12-14T05:00:00.000Z'],
    ];
    for (const [date, time, zone, expected] of cases) {
      expect(localToUtc(date, time, zone).toISOString(), `${date} ${time} ${zone}`).toBe(expected);
    }
  });

  it('서울 평일 14시는 로스앤젤레스의 토요일에 조회해도 월요일 14시(서울)로 보인다', () => {
    const saturdayInLa = new Date('2026-12-12T20:00:00-08:00');
    const next = nextOccurrence(seoulWeekdays, saturdayInLa);
    expect(next?.toISOString()).toBe('2026-12-14T05:00:00.000Z');
    expect(formatInZone(next!, 'Asia/Seoul')).toBe('12월 14일 (월) 14:00');
    expect(describeRule(seoulWeekdays)).toBe('평일 14:00 (Asia/Seoul)');
  });

  it('다음 발생은 지금 시각을 넘는 첫 요일이고, 정각과 같으면 그다음이다', () => {
    expect(nextOccurrence(seoulWeekdays, new Date('2026-12-14T04:59:59Z'))?.toISOString()).toBe('2026-12-14T05:00:00.000Z');
    expect(nextOccurrence(seoulWeekdays, new Date('2026-12-14T05:00:00Z'))?.toISOString()).toBe('2026-12-15T05:00:00.000Z');
    expect(nextOccurrence(seoulWeekdays, new Date('2026-12-18T06:00:00Z'))?.toISOString()).toBe('2026-12-21T05:00:00.000Z');
  });

  it('놓친 알람 기준은 지금까지 지난 마지막 발생 하나다', () => {
    expect(latestOccurrence(seoulWeekdays, new Date('2026-12-17T06:00:00Z'))?.toISOString()).toBe('2026-12-17T05:00:00.000Z');
    expect(latestOccurrence(seoulWeekdays, new Date('2026-12-20T06:00:00Z'))?.toISOString()).toBe('2026-12-18T05:00:00.000Z');
    expect(latestOccurrence(seoulWeekdays, new Date('2026-12-14T05:00:00Z'))?.toISOString()).toBe('2026-12-14T05:00:00.000Z');
  });

  it('일회 알람은 한 번뿐이고, 반복 알람은 서머타임이 바뀌어도 현지 시각을 지킨다', () => {
    const once: ReminderRule = { kind: 'once', date: '2027-01-05', time: '09:30', timeZone: 'Europe/Berlin' };
    expect(nextOccurrence(once, new Date('2027-01-01T00:00:00Z'))?.toISOString()).toBe('2027-01-05T08:30:00.000Z');
    expect(nextOccurrence(once, new Date('2027-01-05T08:30:00Z'))).toBeNull();
    expect(describeRule(once)).toBe('2027-01-05 09:30 (Europe/Berlin)');

    const nySunday: ReminderRule = { kind: 'weekly', weekdays: [7], time: '02:30', timeZone: 'America/New_York' };
    // 서머타임 시작일(02:30이 없음)은 03:00, 그다음 주는 다시 02:30.
    const first = nextOccurrence(nySunday, new Date('2027-03-13T12:00:00Z'))!;
    expect(first.toISOString()).toBe('2027-03-14T07:00:00.000Z');
    expect(nextOccurrence(nySunday, first)?.toISOString()).toBe('2027-03-21T06:30:00.000Z');
    expect(describeRule({ kind: 'weekly', weekdays: [5, 1, 3], time: '07:00', timeZone: 'UTC' })).toBe('월·수·금 07:00 (UTC)');
  });

  it('시간대 이름은 IANA 이름만 받는다', () => {
    expect(isValidTimeZone('Asia/Seoul')).toBe(true);
    expect(isValidTimeZone('America/Argentina/Buenos_Aires')).toBe(true);
    expect(isValidTimeZone('Mars/Base')).toBe(false);
    expect(isValidTimeZone('posix/Asia/Seoul')).toBe(false);
    expect(isValidTimeZone('../etc')).toBe(false);
  });
});
