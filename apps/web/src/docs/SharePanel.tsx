import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Backend } from '../../../../packages/shared/src/inbox/backend';
import { shareDoc } from '../../../../packages/shared/src/inbox/docs';
import { findShareTarget, listDocMembers, shareFingerprint, unshareDoc, type DocMember, type ShareKeys, type ShareRole } from '../../../../packages/shared/src/inbox/sharing';

const ROLE_NAMES: Record<ShareRole, string> = { view: '보기', edit: '편집' };

function describe(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (message.includes('INVALID_SHARE_KEY')) return '상대의 공유 키를 읽을 수 없습니다.';
  if (message.includes('INVALID_SHARE')) return '자기 자신에게는 공유할 수 없습니다.';
  if (message.includes('QUOTA_EXCEEDED')) return '한 문서는 20명까지 공유할 수 있습니다.';
  if (message.includes('NOT_FOUND')) return '그 주소로 가입한 사람을 찾지 못했습니다. 상대가 한 번 로그인해서 암호화 문구를 입력한 뒤에 공유할 수 있습니다.';
  if (message.includes('AUTH_REQUIRED') || message.includes('JWT')) return '로그인이 만료되었습니다. 다시 로그인해 주세요.';
  return '요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}

// Who else may open one document of this account. The document key is wrapped for
// each member on this device; the server only stores the result.
export function SharePanel({ client, accountKey, shareKeys, ownerId, docId, onClose }: {
  client: Backend; accountKey: CryptoKey; shareKeys: ShareKeys; ownerId: string; docId: string; onClose: () => void;
}) {
  const [members, setMembers] = useState<Array<DocMember & { fingerprint: string }> | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<ShareRole>('edit');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [mine, setMine] = useState('');
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const listed = await listDocMembers(client, docId);
      const shown = await Promise.all(listed.map(async member => ({
        ...member, fingerprint: member.public_key ? await shareFingerprint(member.public_key).catch(() => '') : '',
      })));
      if (mounted.current) setMembers(shown);
    } catch (reason) {
      if (mounted.current) setError(describe(reason));
    }
  }, [client, docId]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    void shareFingerprint(shareKeys.publicKey).then(value => { if (mounted.current) setMine(value); }).catch(() => undefined);
    return () => { mounted.current = false; };
  }, [refresh, shareKeys]);

  async function share(address: string, nextRole: ShareRole) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const target = await findShareTarget(client, address);
      await shareDoc(client, accountKey, shareKeys, ownerId, docId, target, nextRole);
      if (!mounted.current) return;
      setEmail('');
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describe(reason));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function add(event: FormEvent) {
    event.preventDefault();
    if (!email.trim()) { setError('공유할 사람의 이메일을 입력해 주세요.'); return; }
    void share(email, role);
  }

  async function remove(memberId: string) {
    setError('');
    try {
      await unshareDoc(client, docId, memberId);
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describe(reason));
    }
  }

  return <div className="share-panel">
    <form onSubmit={add}>
      <label htmlFor={`share-email-${docId}`}>공유할 사람의 이메일</label>
      <input id={`share-email-${docId}`} type="email" value={email} maxLength={254} disabled={busy} autoComplete="off" autoCapitalize="none" spellCheck={false}
        onChange={event => setEmail(event.target.value)} />
      <label htmlFor={`share-role-${docId}`}>권한</label>
      <select id={`share-role-${docId}`} value={role} disabled={busy} onChange={event => setRole(event.target.value as ShareRole)}>
        <option value="edit">편집</option>
        <option value="view">보기</option>
      </select>
      <button type="submit" disabled={busy}>{busy ? '추가하는 중…' : '추가'}</button>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
    {members === null && <p className="hint" role="status">공유 목록을 불러오는 중…</p>}
    {members?.length === 0 && <p className="hint">아직 아무와도 공유하지 않았습니다.</p>}
    {members && members.length > 0 && <ul className="share-list">
      {members.map(member => <li key={member.member_id}>
        <span>{member.email ?? '알 수 없는 계정'} · {ROLE_NAMES[member.role]}</span>
        {member.fingerprint && <span className="hint">키 확인값 <code>{member.fingerprint}</code></span>}
        <div className="item-actions">
          {member.email && <button type="button" disabled={busy} onClick={() => void share(member.email!, member.role === 'edit' ? 'view' : 'edit')}>
            {member.role === 'edit' ? '보기로 바꾸기' : '편집으로 바꾸기'}</button>}
          <button type="button" onClick={() => void remove(member.member_id)}>제거</button>
        </div>
      </li>)}
    </ul>}
    <p className="hint">공유한 사람만 이 문서를 열 수 있고, 서버는 내용을 읽지 못합니다. 키 확인값은 상대의 문서 화면 아래에 보이는 값과 같아야 합니다. 중요한 문서라면 서로 불러 주어 비교해 보세요.{mine && <> 내 키 확인값은 <code>{mine}</code>입니다.</>}</p>
    <button className="secondary" type="button" onClick={onClose}>공유 닫기</button>
  </div>;
}
