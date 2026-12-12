import { useEffect, useRef, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { describeConnectError } from '../../src/auth';

type Phase = { kind: 'connecting' } | { kind: 'done'; email: string | undefined } | { kind: 'failed'; message: string };

/**
 * 확장 탭에서 웹 확인 창을 열고 코드 교환·세션 저장까지 끝낸다.
 * 팝업과 달리 이 탭은 웹 창에 포커스가 가도 닫히지 않는다.
 */
export function ConnectPage({ connect, onDone }: { connect(): Promise<Session>; onDone(): void }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'connecting' });
  const started = useRef(false);

  async function run() {
    setPhase({ kind: 'connecting' });
    try {
      const session = await connect();
      setPhase({ kind: 'done', email: session.user.email });
      onDone();
    } catch (reason) {
      setPhase({ kind: 'failed', message: describeConnectError(reason) });
    }
  }

  useEffect(() => {
    // StrictMode의 두 번 실행에도 확인 창은 한 번만 연다.
    if (started.current) return;
    started.current = true;
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <main className="connect">
    <header><strong>DTSync 확장 연결</strong></header>
    {phase.kind === 'connecting' && <p role="status">열린 웹 창에서 연결을 확인해 주세요.</p>}
    {phase.kind === 'done' && <p role="status">{phase.email} 계정으로 연결했습니다. 툴바의 DTSync 아이콘을 눌러 쓰세요.</p>}
    {phase.kind === 'failed' && <>
      <p role="alert" className="error">{phase.message}</p>
      <button type="button" onClick={() => void run()}>다시 연결</button>
    </>}
  </main>;
}
