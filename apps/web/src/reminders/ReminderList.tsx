import { useState } from 'react';
import { ruleOf, type Reminder, type ReminderTarget } from '../../../../packages/shared/src/reminders/api';
import { describeRule, formatInZone } from '../../../../packages/shared/src/reminders/schedule';
import { targetLabel } from './targetLabel';

const DELIVERY_LABEL = { notification: '알림', popup: '팝업 창' } as const;

/** 알람 목록. 다음 시각은 서버가 연 발생 건을 알람의 시간대로 적는다. */
export function ReminderList({ reminders, targets, busyId, onEdit, onDelete }: {
  reminders: Reminder[];
  targets: ReminderTarget[];
  busyId: string | null;
  onEdit(reminder: Reminder): void;
  onDelete(reminder: Reminder): void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  if (reminders.length === 0) return <p className="description">아직 만든 알람이 없습니다.</p>;
  return <ul className="reminder-list">
    {reminders.map(reminder => {
      const target = targets.find(item => item.id === reminder.target_id);
      const next = reminder.next
        ? `다음: ${formatInZone(new Date(reminder.next.fire_at), reminder.time_zone)} (${reminder.time_zone})`
        : reminder.active ? '다음 알람을 준비하는 중입니다.' : '끝난 알람입니다. 날짜를 바꾸면 다시 켜집니다.';
      return <li key={reminder.id} className={reminder.active ? 'reminder' : 'reminder finished'}>
        <div className="reminder-head">
          <strong>{reminder.title}</strong>
          <span>{describeRule(ruleOf(reminder))}</span>
        </div>
        <p className="reminder-detail">{next}</p>
        <p className="reminder-detail">{target ? targetLabel(target, targets) : '해지된 Chrome'} · {DELIVERY_LABEL[reminder.delivery]}</p>
        <div className="reminder-actions">
          <button type="button" className="secondary" disabled={busyId === reminder.id} onClick={() => onEdit(reminder)}
            aria-label={`${reminder.title} 고치기`}>고치기</button>
          {confirming === reminder.id
            ? <>
              <button type="button" className="danger" disabled={busyId === reminder.id}
                onClick={() => { setConfirming(null); onDelete(reminder); }}>정말 지우기</button>
              <button type="button" className="secondary" onClick={() => setConfirming(null)}>그대로 두기</button>
            </>
            : <button type="button" className="secondary" disabled={busyId === reminder.id} onClick={() => setConfirming(reminder.id)}
              aria-label={`${reminder.title} 지우기`}>지우기</button>}
        </div>
      </li>;
    })}
  </ul>;
}
