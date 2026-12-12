import { useCallback, useEffect, useRef, useState } from 'react';
import {
  describeRemindersError, MAX_TARGET_NAME, type Reminder, type RemindersApi, type ReminderTarget,
} from '../../../../packages/shared/src/reminders/api';
import { ReminderForm } from './ReminderForm';
import { ReminderList } from './ReminderList';
import { shortDateTime } from './targetLabel';
import './reminders.css';

/** 알람: 받을 Chrome 설치, 새 알람, 목록. 창으로 돌아오면 다시 읽어 확장에서 방금 등록한 설치를 보인다. */
export function Reminders({ api, now: fixedNow }: { api: RemindersApi; now?: () => Date }) {
  const clock = fixedNow ?? (() => new Date());
  const [targets, setTargets] = useState<ReminderTarget[] | null>(null);
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [editing, setEditing] = useState<Reminder | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 다시 읽기마다 번호를 매긴다. 늦게 도착한 응답이나, 그 뒤에 만들기·고치기·지우기·설치 변경이 있었다면
  // 그 응답은 낡았으므로 버린다(방금 만든 알람이 사라지거나 지운 알람이 되살아나지 않게).
  const generation = useRef(0);
  const invalidate = () => { generation.current += 1; };

  const reload = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const [nextTargets, nextReminders] = await Promise.all([api.listTargets(), api.list()]);
      if (mine !== generation.current) return;
      setTargets(nextTargets);
      setReminders(nextReminders);
      setError(null);
    } catch (cause) {
      if (mine === generation.current) setError(describeRemindersError(cause));
    }
  }, [api]);

  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    const onFocus = () => { void reload(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [reload]);

  const upsert = (reminder: Reminder) => setReminders(current =>
    [reminder, ...current.filter(item => item.id !== reminder.id)].sort((a, b) => b.created_at.localeCompare(a.created_at)));

  async function remove(reminder: Reminder) {
    setBusyId(reminder.id);
    setNotice(null);
    try {
      await api.remove(reminder.id);
      invalidate();
      setReminders(current => current.filter(item => item.id !== reminder.id));
      if (editing?.id === reminder.id) setEditing(null);
      setNotice(`‘${reminder.title}’ 알람을 지웠습니다.`);
    } catch (cause) {
      setError(describeRemindersError(cause));
    } finally {
      setBusyId(null);
    }
  }

  return <section className="panel reminders-panel">
    <p className="eyebrow">정한 Chrome에서 울리는 알람</p>
    <h2>알람</h2>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p className="notice" role="status">{notice}</p>}
    {targets === null ? <p role="status">알람을 불러오는 중입니다.</p> : <>
      <TargetList api={api} targets={targets} onChange={next => { invalidate(); setTargets(next); }} onError={setError} onReload={() => void reload()}
        reminderCount={id => reminders.filter(item => item.target_id === id && item.active).length}
        onRevoked={target => setNotice(`‘${target.name}’ 설치를 해지했습니다.`)} />
      {targets.length > 0 && <>
        <h3>{editing ? `‘${editing.title}’ 고치기` : '새 알람'}</h3>
        <ReminderForm key={editing?.id ?? 'new'} api={api} targets={targets} editing={editing} now={clock()}
          onCancel={editing ? () => setEditing(null) : undefined}
          onSaved={(saved, created) => {
            invalidate();
            upsert(saved);
            setEditing(null);
            setNotice(created ? '알람을 만들었습니다.' : '고친 내용을 저장했습니다.');
          }} />
      </>}
      <h3>내 알람</h3>
      <ReminderList reminders={reminders} targets={targets} busyId={busyId}
        onEdit={reminder => { setNotice(null); setEditing(reminder); }} onDelete={reminder => void remove(reminder)} />
    </>}
  </section>;
}

/** 알람을 받을 Chrome 설치. 같은 계정에 여러 설치가 있으면 이름·등록 시각·마지막 확인으로 구별한다. */
function TargetList({ api, targets, onChange, onError, onReload, reminderCount, onRevoked }: {
  api: RemindersApi;
  targets: ReminderTarget[];
  onChange(targets: ReminderTarget[]): void;
  onError(message: string | null): void;
  onReload(): void;
  reminderCount(targetId: string): number;
  onRevoked(target: ReminderTarget): void;
}) {
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (targets.length === 0) {
    return <div className="reminder-empty">
      <p>알람을 받을 Chrome이 아직 없습니다.</p>
      <ol>
        <li>알람을 받을 컴퓨터의 Chrome에서 주소창 오른쪽의 DTSync 확장 아이콘을 눌러 팝업을 엽니다.</li>
        <li>연결하지 않았다면 <strong>웹에서 연결</strong>을 눌러 이 계정으로 연결합니다.</li>
        <li>팝업의 <strong>이 Chrome에서 알람 받기</strong>를 누릅니다.</li>
      </ol>
      <button type="button" className="secondary" onClick={onReload}>등록했어요, 다시 확인</button>
    </div>;
  }

  async function rename(event: React.FormEvent) {
    event.preventDefault();
    if (!renaming || busy) return;
    setBusy(true);
    try {
      const saved = await api.renameTarget(renaming.id, renaming.name.trim());
      onChange(targets.map(item => item.id === saved.id ? { ...item, ...saved } : item));
      setRenaming(null);
      onError(null);
    } catch (cause) {
      onError(describeRemindersError(cause));
    } finally {
      setBusy(false);
    }
  }

  // 해지한 설치는 목록과 등록 한도(10개)에서 빠진다. 그 설치로 정한 알람은 남지만 더 울리지 않는다.
  async function revoke(target: ReminderTarget) {
    if (busy) return;
    setBusy(true);
    try {
      await api.revokeTarget(target.id);
      setRevoking(null);
      onChange(targets.filter(item => item.id !== target.id));
      onError(null);
      onRevoked(target);
      onReload();
    } catch (cause) {
      onError(describeRemindersError(cause));
    } finally {
      setBusy(false);
    }
  }

  return <div className="reminder-targets">
    <div className="reminder-toolbar"><h3>알람 받을 Chrome</h3>
      <button type="button" className="secondary" onClick={onReload}>새로 고침</button></div>
    <ul>
      {targets.map(target => <li key={target.id}>
        {renaming?.id === target.id
          ? <form onSubmit={rename} className="target-rename">
            <input aria-label="설치 이름" value={renaming.name} maxLength={MAX_TARGET_NAME} disabled={busy}
              onChange={event => setRenaming({ id: target.id, name: event.target.value })} />
            <button type="submit" disabled={busy}>저장</button>
            <button type="button" className="secondary" onClick={() => setRenaming(null)} disabled={busy}>취소</button>
          </form>
          : <>
            <strong>{target.name}</strong>
            <span className="reminder-detail">등록 {shortDateTime(target.created_at)} · {target.last_seen_at
              ? `마지막 확인 ${shortDateTime(target.last_seen_at)}` : '아직 알람을 확인하지 않음'}</span>
            <button type="button" className="link" onClick={() => setRenaming({ id: target.id, name: target.name })}
              aria-label={`${target.name} 이름 바꾸기`} disabled={busy}>이름 바꾸기</button>
            <button type="button" className="link" onClick={() => setRevoking(target.id)}
              aria-label={`${target.name} 해지`} disabled={busy}>해지</button>
            {revoking === target.id && <div className="target-revoke" role="group" aria-label={`${target.name} 해지 확인`}>
              <p>이 Chrome에서 더는 알람을 받지 않습니다.{reminderCount(target.id) > 0
                ? ` 이 Chrome으로 정한 켜진 알람 ${reminderCount(target.id)}개는 울리지 않으니 다른 Chrome으로 옮겨 주세요.` : ''}
                {' '}다시 받으려면 그 Chrome의 확장 팝업에서 다시 등록하면 됩니다.</p>
              <button type="button" className="danger" onClick={() => void revoke(target)} disabled={busy}>해지</button>
              <button type="button" className="secondary" onClick={() => setRevoking(null)} disabled={busy}>취소</button>
            </div>}
          </>}
      </li>)}
    </ul>
  </div>;
}
