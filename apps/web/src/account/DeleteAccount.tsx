import { useState, type FormEvent } from 'react';
import { describeError } from '../../../../packages/shared/src/inbox/text';
import type { ErasureReceipt } from '../../../../packages/shared/src/inbox/account';
import { BACKUP_RETENTION_DAYS, CLEANUP_WITHIN_HOURS } from './erasurePolicy';
import './deleteAccount.css';

export interface DeleteAccountApi {
  /** 지금 로그인한 계정의 비밀번호로 다시 로그인한다. 틀리면 throw한다. */
  reauthenticate(password: string): Promise<void>;
  erase(): Promise<ErasureReceipt>;
}

type Stage = 'closed' | 'confirm' | 'working';

/**
 * 계정 삭제(PR-24). 비밀번호를 다시 확인한 뒤 서버가 계정과 모든 행을 바로 지운다.
 * 원본 파일은 정리 작업이, 백업 사본은 제공자의 보관 기간이 지나면 사라진다는 것을 미리 알린다.
 */
export function DeleteAccount({ email, api, onErased }: {
  email: string;
  api: DeleteAccountApi;
  onErased(receipt: ErasureReceipt): void | Promise<void>;
}) {
  const [stage, setStage] = useState<Stage>('closed');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  function close() {
    setStage('closed');
    setPassword('');
    setError('');
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (stage === 'working') return;
    if (!password) { setError('비밀번호를 입력해 주세요.'); return; }
    setStage('working');
    setError('');
    try {
      await api.reauthenticate(password);
    } catch {
      setStage('confirm');
      setError('비밀번호가 맞지 않습니다. 다시 입력해 주세요.');
      return;
    }
    let receipt: ErasureReceipt;
    try {
      receipt = await api.erase();
    } catch (cause) {
      setStage('confirm');
      setError(describeError(cause));
      return;
    }
    setPassword('');
    await onErased(receipt);
  }

  if (stage === 'closed') {
    return <section className="delete-account" aria-label="계정 삭제">
      <button className="secondary delete-open" type="button" onClick={() => setStage('confirm')}>계정 삭제</button>
    </section>;
  }

  return <section className="delete-account" aria-label="계정 삭제">
    <h2>계정을 삭제할까요?</h2>
    <p>{email} 계정과 아래 내용이 바로 지워지고, 되돌릴 수 없습니다.</p>
    <ul>
      <li>보낸 텍스트와 파일 목록, AI 설명</li>
      <li>연결한 기기·확장 프로그램, 예약 실행, 알람</li>
      <li>사용량 기록</li>
    </ul>
    <p>파일 원본은 정리 작업이 {CLEANUP_WITHIN_HOURS}시간 안팎에 지웁니다. 서비스 제공자의 백업에는 최대 {BACKUP_RETENTION_DAYS}일 동안 남았다가 사라집니다.</p>
    <p>다른 기기와 확장 프로그램은 다음에 연결할 때 로그아웃됩니다. 그 기기에 받아 둔 파일은 지워지지 않습니다.</p>
    <form onSubmit={submit}>
      <label htmlFor="delete-password">비밀번호 다시 입력</label>
      <input id="delete-password" type="password" autoComplete="current-password" value={password}
        disabled={stage === 'working'} onChange={event => setPassword(event.target.value)} />
      {error && <p role="alert" className="error">{error}</p>}
      <button className="danger" type="submit" disabled={stage === 'working'}>
        {stage === 'working' ? '삭제하는 중' : '계정 영구 삭제'}
      </button>
      <button className="secondary" type="button" disabled={stage === 'working'} onClick={close}>취소</button>
    </form>
  </section>;
}
