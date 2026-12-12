import { useEffect, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { restoreSession, type StorageArea } from '../../src/auth';
import { ActiveReminders } from '../../src/reminders/ActiveReminders';

/** 창으로 띄운 알람 한 건. 처리하면 창을 닫는다. 백그라운드도 동기화 때 이 창을 닫는다. */
export function ReminderWindow({ client, area, occurrenceId, seq, requestSync, close }: {
  client: Pick<SupabaseClient, 'auth' | 'rpc'>;
  area: StorageArea;
  occurrenceId: string | null;
  seq: number;
  requestSync(): Promise<unknown>;
  close(): void;
}) {
  const [userId, setUserId] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    restoreSession(client).then(session => setUserId(session?.user.id ?? null), () => setUserId(null));
  }, [client]);

  if (userId === undefined) return null;
  return <main>
    <h1>DTSync 알람</h1>
    {userId && occurrenceId && Number.isInteger(seq)
      ? <ActiveReminders client={client} area={area} userId={userId} requestSync={requestSync}
        only={{ occurrenceId, seq }} onSettled={() => { setTimeout(close, 1200); }} />
      : <p className="description">로그인이 필요합니다. DTSync 아이콘을 눌러 웹에서 연결해 주세요.</p>}
  </main>;
}
