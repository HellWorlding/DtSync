import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Backend } from '../../../../packages/shared/src/inbox/backend';
import { MIN_PASSPHRASE_LENGTH } from '../../../../packages/shared/src/inbox/crypto';
import { changePassphrase, describeVaultError } from '../../../../packages/shared/src/inbox/vault';

// Shown only while the inbox is unlocked. The form is not in the page until asked
// for, and neither passphrase is sent anywhere: the device re-wraps the same key.
export function PassphraseChange({ client, ownerId }: { client: Backend; ownerId: string }) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function clear() {
    setCurrent('');
    setNext('');
    setConfirmation('');
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (next.normalize('NFKC').length < MIN_PASSPHRASE_LENGTH) { setError(`새 문구는 ${MIN_PASSPHRASE_LENGTH}자 이상이어야 합니다.`); return; }
    if (next !== confirmation) { setError('새 문구와 확인이 서로 다릅니다.'); return; }
    setBusy(true);
    setError('');
    try {
      await changePassphrase(client, current, next, ownerId);
      if (!mounted.current) return;
      clear();
      setOpen(false);
      setDone(true);
    } catch (reason) {
      if (mounted.current) setError(describeVaultError(reason));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return <section className="panel passphrase-panel">
    <button type="button" className="secondary" aria-expanded={open}
      onClick={() => { setOpen(!open); setDone(false); setError(''); clear(); }}>암호화 문구 변경</button>
    {done && <p role="status" className="success">암호화 문구를 바꿨습니다.</p>}
    {open && <form onSubmit={submit}>
      <p className="hint">바꾼 뒤에는 이전 문구로 잠금을 풀 수 없습니다. 저장한 항목은 그대로 열립니다. 잠금 해제를 유지해 둔 기기는 계속 열려 있고, 문구를 입력해 여는 기기는 새 문구가 필요합니다.</p>
      <p className="hint">이전 문구와 예전에 저장된 키 정보를 둘 다 가진 사람은 여전히 키를 알아낼 수 있습니다. 문구와 서버 데이터가 함께 유출된 경우에는 이 변경만으로 충분하지 않습니다.</p>
      <label htmlFor="passphrase-current">현재 문구</label>
      <input id="passphrase-current" type="password" autoComplete="off" value={current}
        onChange={event => setCurrent(event.target.value)} required />
      <label htmlFor="passphrase-new">새 문구</label>
      <input id="passphrase-new" type="password" autoComplete="off" value={next}
        onChange={event => setNext(event.target.value)} required />
      <label htmlFor="passphrase-new-confirm">새 문구 확인</label>
      <input id="passphrase-new-confirm" type="password" autoComplete="off" value={confirmation}
        onChange={event => setConfirmation(event.target.value)} required />
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" disabled={busy}>{busy ? '바꾸는 중…' : '문구 바꾸기'}</button>
    </form>}
  </section>;
}
