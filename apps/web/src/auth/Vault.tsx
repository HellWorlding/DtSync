import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { Backend } from '../../../../packages/shared/src/inbox/backend';
import { MIN_PASSPHRASE_LENGTH, type WrappedAccountKey } from '../../../../packages/shared/src/inbox/crypto';
import { describeVaultError, fetchAccountKey, setUpAccountKey, unlockAccountKey } from '../../../../packages/shared/src/inbox/vault';
import { loadRememberedKey, rememberKey } from './keyStore';
import { PassphraseChange } from './PassphraseChange';

// Holds the inbox behind the encryption passphrase. The passphrase never leaves
// this component and is not sent to the server in any form.
export function Vault({ client, ownerId, children }: { client: Backend; ownerId: string; children: (key: CryptoKey) => ReactNode }) {
  const [key, setKey] = useState<CryptoKey | null>(null);
  const [wrapped, setWrapped] = useState<WrappedAccountKey | null | undefined>(undefined);
  const [passphrase, setPassphrase] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    let current = true;
    void (async () => {
      const remembered = await loadRememberedKey(ownerId);
      if (!current) return;
      if (remembered) { setKey(remembered); return; }
      try {
        const stored = await fetchAccountKey(client);
        if (current) setWrapped(stored);
      } catch (reason) {
        // Never offer to create a passphrase when the stored key simply could not be read.
        if (current) { setFailed(true); setError(describeVaultError(reason)); }
      }
    })();
    return () => { current = false; mounted.current = false; };
  }, [client, ownerId, attempt]);

  if (key) return <>{children(key)}<PassphraseChange client={client} ownerId={ownerId} /></>;
  if (failed) return <section className="panel vault-panel">
    <p role="alert" className="error">{error}</p>
    <button type="button" onClick={() => { setFailed(false); setError(''); setAttempt(attempt + 1); }}>다시 시도</button>
  </section>;
  if (wrapped === undefined) return <p role="status">암호화 키를 확인하는 중입니다.</p>;
  const creating = wrapped === null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (creating && passphrase.normalize('NFKC').length < MIN_PASSPHRASE_LENGTH) { setError(`암호화 문구는 ${MIN_PASSPHRASE_LENGTH}자 이상이어야 합니다.`); return; }
    if (creating && passphrase !== confirmation) { setError('두 암호화 문구가 서로 다릅니다.'); return; }
    setBusy(true);
    setError('');
    try {
      // Re-read before creating: another device may have set the passphrase meanwhile.
      const stored = creating ? await fetchAccountKey(client) : wrapped;
      const opened = stored ? await unlockAccountKey(passphrase, ownerId, stored) : await setUpAccountKey(client, passphrase, ownerId);
      if (remember) {
        try { await rememberKey(ownerId, opened); } catch { /* Storage refused; the key stays in memory only. */ }
      }
      if (!mounted.current) return;
      setPassphrase('');
      setConfirmation('');
      setKey(opened);
    } catch (reason) {
      if (mounted.current) setError(describeVaultError(reason));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return <section className="panel vault-panel">
    <p className="eyebrow">종단간 암호화</p>
    <h1>{creating ? '암호화 문구 만들기' : '인박스 잠금 해제'}</h1>
    <p className="description">{creating
      ? '보내는 글과 파일은 이 문구로 이 기기에서 암호화됩니다. 서버는 문구도 내용도 알 수 없습니다. 로그인 비밀번호와 반드시 다른 문구를 쓰세요. 같으면 암호화가 의미를 잃습니다. 문구를 잊으면 저장한 항목을 복구할 수 없습니다.'
      : '다른 기기에서 정한 암호화 문구를 입력하세요. 문구는 서버로 전송되지 않습니다.'}</p>
    <form onSubmit={submit}>
      <label htmlFor="passphrase">암호화 문구</label>
      <input id="passphrase" type="password" autoComplete="off" value={passphrase} minLength={creating ? MIN_PASSPHRASE_LENGTH : undefined}
        onChange={event => setPassphrase(event.target.value)} required />
      {creating && <>
        <label htmlFor="passphrase-confirm">문구 다시 입력</label>
        <input id="passphrase-confirm" type="password" autoComplete="off" value={confirmation}
          onChange={event => setConfirmation(event.target.value)} required />
      </>}
      <label className="check"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} /> 이 기기에서 잠금 해제 유지</label>
      <p className="hint">공용 PC에서는 선택하지 마세요. 로그아웃하면 이 기기에 남긴 키도 지워집니다.</p>
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" disabled={busy}>{busy ? '확인 중…' : creating ? '암호화 시작' : '잠금 해제'}</button>
    </form>
  </section>;
}
