import { useMemo, useState } from 'react';
import {
  describeRemindersError, MAX_TITLE, ruleOf, type Reminder, type ReminderDelivery, type ReminderInput, type RemindersApi, type ReminderTarget,
} from '../../../../packages/shared/src/reminders/api';
import { formatInZone, isValidTimeZone, nextOccurrence, type ReminderRule } from '../../../../packages/shared/src/reminders/schedule';
import { targetLabel } from './targetLabel';

const WEEKDAYS: Array<[number, string]> = [[1, '월'], [2, '화'], [3, '수'], [4, '목'], [5, '금'], [6, '토'], [7, '일']];

export function browserTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone && isValidTimeZone(zone) ? zone : 'UTC';
}

function timeZoneOptions(current: string): string[] {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  const zones = supported.filter(isValidTimeZone);
  return zones.includes(current) ? zones : [current, ...zones];
}

/**
 * 알람 만들기·고치기. 시각은 알람의 시간대 기준 현지 시각으로 받고, 다음 울릴 때를 같은 시간대로 미리 보인다.
 * 새로 만들 때 요청 ID는 같은 입력을 다시 보내는 동안만 유지한다(연결이 끊긴 뒤 다시 눌러도 한 개만 생긴다).
 */
export function ReminderForm({ api, targets, editing, now, onSaved, onCancel }: {
  api: RemindersApi;
  targets: ReminderTarget[];
  editing: Reminder | null;
  now: Date;
  onSaved(reminder: Reminder, created: boolean): void;
  onCancel?(): void;
}) {
  const initialRule = editing ? ruleOf(editing) : null;
  const [title, setTitle] = useState(editing?.title ?? '');
  const [targetId, setTargetId] = useState(editing?.target_id ?? targets[0]?.id ?? '');
  const [kind, setKind] = useState<'once' | 'weekly'>(editing?.kind ?? 'weekly');
  const [date, setDate] = useState(initialRule?.kind === 'once' ? initialRule.date : '');
  const [weekdays, setWeekdays] = useState<number[]>(initialRule?.kind === 'weekly' ? initialRule.weekdays : [1, 2, 3, 4, 5]);
  const [time, setTime] = useState(editing?.local_time ?? '09:00');
  const [timeZone, setTimeZone] = useState(editing?.time_zone ?? browserTimeZone);
  const [delivery, setDelivery] = useState<ReminderDelivery>(editing?.delivery ?? 'notification');
  const [pending, setPending] = useState<{ key: string; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const zones = useMemo(() => timeZoneOptions(timeZone), [timeZone]);

  const target = targets.find(item => item.id === targetId) ?? null;
  const rule: ReminderRule | null = !/^\d{2}:\d{2}$/.test(time) || !isValidTimeZone(timeZone) ? null
    : kind === 'once' ? (/^\d{4}-\d{2}-\d{2}$/.test(date) ? { kind, date, time, timeZone } : null)
    : weekdays.length > 0 ? { kind, weekdays: [...weekdays].sort((a, b) => a - b), time, timeZone } : null;
  const preview = rule ? nextOccurrence(rule, now) : null;

  function toggleDay(day: number) {
    setWeekdays(current => current.includes(day) ? current.filter(item => item !== day) : [...current, day]);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    const text = title.trim();
    if (!text) { setError('제목을 입력해 주세요.'); return; }
    if (!target) { setError('알람을 받을 Chrome을 골라 주세요.'); return; }
    if (!rule) { setError(kind === 'once' ? '날짜와 시각을 골라 주세요.' : '요일을 하나 이상 고르고 시각을 정해 주세요.'); return; }
    // 켜진 알람의 제목·보여 줄 방식만 고칠 때는 열린 발생 건(연기 포함)을 그대로 두므로 시각 검사를 하지 않는다.
    // 이미 울린 일회 알람도 이름이나 방식을 바꿀 수 있다. 설치·규칙·시각·시간대를 바꾸면 앞으로의 시각이어야 한다.
    const scheduleKept = editing !== null && editing.active && editing.target_id === target.id
      && JSON.stringify(ruleOf(editing)) === JSON.stringify(rule);
    const input: ReminderInput = { targetId: target.id, title: text, rule, delivery };
    // 응답을 못 받은 만들기를 같은 입력으로 다시 보내는 경우는 그사이 시각이 지나도 보낸다.
    // 서버는 지난 시각을 거절하기 전에 같은 요청 ID를 먼저 찾아 처음 결과를 돌려준다.
    const retrying = editing === null && pending?.key === JSON.stringify(input);
    if (!preview && !scheduleKept && !retrying) { setError('지난 시각입니다. 앞으로의 날짜와 시각을 골라 주세요.'); return; }
    setBusy(true);
    try {
      let saved: Reminder;
      if (editing) {
        saved = await api.update(editing.id, input);
      } else {
        const key = JSON.stringify(input);
        const requestId = pending?.key === key ? pending.id : crypto.randomUUID();
        setPending({ key, id: requestId });
        saved = await api.create(requestId, input);
        setPending(null);
        setTitle('');
      }
      onSaved(saved, !editing);
    } catch (cause) {
      // 같은 요청 ID의 알람을 그사이 지웠다. 다시 누르면 새 요청 ID로 새 알람을 만든다.
      if (cause instanceof Object && 'message' in cause && cause.message === 'REMINDER_DELETED') setPending(null);
      setError(describeRemindersError(cause));
    } finally {
      setBusy(false);
    }
  }

  return <form className="reminder-form" onSubmit={submit} aria-label={editing ? '알람 고치기' : '새 알람'}>
    <label>제목
      <input value={title} maxLength={MAX_TITLE} onChange={event => setTitle(event.target.value)} disabled={busy}
        placeholder="예: 약 먹기" />
    </label>
    <label>받을 Chrome
      <select value={target?.id ?? ''} onChange={event => setTargetId(event.target.value)} disabled={busy}>
        {!target && <option value="">골라 주세요</option>}
        {targets.map(item => <option key={item.id} value={item.id}>{targetLabel(item, targets)}</option>)}
      </select>
    </label>
    <fieldset disabled={busy}>
      <legend>반복</legend>
      <label className="inline"><input type="radio" name="kind" checked={kind === 'weekly'} onChange={() => setKind('weekly')} /> 매주</label>
      <label className="inline"><input type="radio" name="kind" checked={kind === 'once'} onChange={() => setKind('once')} /> 한 번</label>
      {kind === 'once'
        ? <input type="date" aria-label="날짜" value={date} onChange={event => setDate(event.target.value)} />
        : <div className="weekdays" role="group" aria-label="요일">
          {WEEKDAYS.map(([day, label]) => <label key={day} className="inline">
            <input type="checkbox" checked={weekdays.includes(day)} onChange={() => toggleDay(day)} /> {label}</label>)}
        </div>}
    </fieldset>
    <div className="reminder-when">
      <label>시각<input type="time" value={time} onChange={event => setTime(event.target.value)} disabled={busy} /></label>
      <label>시간대
        <select value={timeZone} onChange={event => setTimeZone(event.target.value)} disabled={busy}>
          {zones.map(zone => <option key={zone} value={zone}>{zone}</option>)}
        </select>
      </label>
    </div>
    <fieldset disabled={busy}>
      <legend>보여 줄 방식</legend>
      <label className="inline"><input type="radio" name="delivery" checked={delivery === 'notification'} onChange={() => setDelivery('notification')} /> 알림</label>
      <label className="inline"><input type="radio" name="delivery" checked={delivery === 'popup'} onChange={() => setDelivery('popup')} /> 팝업 창</label>
    </fieldset>
    <p className="hint" role="status">{preview && target
      ? `다음 알람: ${formatInZone(preview, timeZone)} (${timeZone}) · ${target.name}`
      : '날짜·요일과 시각을 고르면 다음 알람 시각을 보여 줍니다.'}</p>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="reminder-actions">
      <button type="submit" disabled={busy}>{busy ? '저장하는 중…' : editing ? '고친 내용 저장' : '알람 만들기'}</button>
      {onCancel && <button type="button" className="secondary" onClick={onCancel} disabled={busy}>취소</button>}
    </div>
  </form>;
}
