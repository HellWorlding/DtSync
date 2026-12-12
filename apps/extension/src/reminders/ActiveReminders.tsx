import { useEffect, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { StorageArea } from '../auth';
import {
  actOnReminder, describeActResult, formatFireTime, readDeliveryState, type DeliveryState, type ShownReminder,
} from './delivery';

export const PERMISSION_GUIDE = {
  mac: 'macOS: 시스템 설정 > 알림 > Google Chrome에서 알림을 허용하세요.',
  windows: 'Windows: 설정 > 시스템 > 알림 > Google Chrome을 켜세요.',
};

/**
 * 지금 떠 있는 알람 목록. 확장 팝업과 알람 창이 같이 쓴다.
 * 알림이 꺼져 있거나 창을 닫아 버렸어도 여기서 완료·10분 연기를 할 수 있다.
 */
export function ActiveReminders({ client, area, userId, requestSync, only, onSettled }: {
  client: Pick<SupabaseClient, 'auth' | 'rpc'>;
  area: StorageArea;
  userId: string;
  /** 백그라운드에 동기화를 요청한다. 화면에 띄우고 닫는 일은 백그라운드가 한다. */
  requestSync(): Promise<unknown>;
  /** 알람 창에서는 그 발생 건 하나만 보여 준다. */
  only?: { occurrenceId: string; seq: number };
  onSettled?(): void;
}) {
  const [state, setState] = useState<DeliveryState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const mounted = useRef(true);

  async function load() {
    const next = await readDeliveryState(area).catch(() => null);
    if (mounted.current) setState(next);
  }

  useEffect(() => {
    mounted.current = true;
    void load().then(() => requestSync().catch(() => undefined)).then(load);
    return () => { mounted.current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [area, userId]);

  async function act(shown: ShownReminder, action: 'done' | 'snooze') {
    if (busy) return;
    setBusy(shown.occurrenceId);
    setNotice('');
    const result = await actOnReminder({ client, area, requestSync }, shown.occurrenceId, shown.seq, action);
    if (!mounted.current) return;
    setBusy(null);
    setNotice(describeActResult(result));
    await load();
    if (result !== 'offline' && result !== 'signed-out' && result !== 'not-due') onSettled?.();
  }

  if (!state) return null;
  const mine = state.userId === userId ? state.shown : [];
  const items = only ? mine.filter(item => item.occurrenceId === only.occurrenceId && item.seq === only.seq) : mine;
  return <div className="active-reminders">
    {state.userId === userId && state.permission === 'denied' && <div role="note" className="description">
      <p>Chrome 알림이 꺼져 있어 알람을 작은 창으로 띄웁니다.</p>
      <p>{PERMISSION_GUIDE.mac}</p>
      <p>{PERMISSION_GUIDE.windows}</p>
    </div>}
    {state.userId === userId && state.error === 'offline' && <p className="description">
      서버에 연결하지 못했습니다. 연결되면 놓친 알람을 다시 확인합니다.</p>}
    {only && items.length === 0 && !notice && <p className="description">이미 처리했거나 지금 울릴 알람이 아닙니다.</p>}
    {items.length > 0 && <ul aria-label="울린 알람">
      {items.map(item => <li key={item.occurrenceId}>
        <strong>{item.title}</strong>
        <span className="description">{item.late ? '놓친 알람 · ' : ''}{formatFireTime(item.scheduledFor, item.timeZone)}</span>
        <span className="actions">
          <button type="button" disabled={busy !== null} onClick={() => void act(item, 'done')}>완료</button>
          <button type="button" disabled={busy !== null} onClick={() => void act(item, 'snooze')}>10분 뒤 다시</button>
        </span>
      </li>)}
    </ul>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}
