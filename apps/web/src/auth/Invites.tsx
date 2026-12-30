import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Backend } from '../../../../packages/shared/src/inbox/backend';
import { createInvite, INVITE_LIFETIMES, inviteState, isAdmin, listInvites, normalizeEmailRule, prepareInvite, revokeInvite,
  type InviteLifetime, type InviteSummary, type NewInvite } from '../../../../packages/shared/src/inbox/invites';

const LIFETIME_NAMES: Record<InviteLifetime, string> = { 86400: '하루', 604800: '7일', 2592000: '30일' };
const STATE_NAMES = { active: '사용 가능', used: '모두 사용됨', expired: '기간 만료', revoked: '취소됨' } as const;

function describe(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (message.includes('QUOTA_EXCEEDED')) return '초대가 너무 많습니다. 시간이 지나 정리된 뒤 다시 만들어 주세요.';
  if (message.includes('FORBIDDEN')) return '초대를 관리할 권한이 없습니다.';
  if (message.includes('AUTH_REQUIRED') || message.includes('JWT')) return '로그인이 만료되었습니다. 다시 로그인해 주세요.';
  return '요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}

// Shown only to administrators. A code is displayed once, right after it is made;
// the server keeps a fingerprint of it and cannot show it again.
export function Invites({ client }: { client: Backend }) {
  const [admin, setAdmin] = useState(false);
  const [invites, setInvites] = useState<InviteSummary[]>([]);
  const [maxUses, setMaxUses] = useState(1);
  const [lifetime, setLifetime] = useState<InviteLifetime>(604800);
  const [emailRule, setEmailRule] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [issued, setIssued] = useState<{ code: string; link: string } | null>(null);
  const [copied, setCopied] = useState('');
  const prepared = useRef<{ terms: string; invite: NewInvite } | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const listed = await listInvites(client);
      if (mounted.current) setInvites(listed);
    } catch (reason) {
      if (mounted.current) setError(describe(reason));
    }
  }, [client]);

  useEffect(() => {
    mounted.current = true;
    // A failure here only means the panel stays hidden.
    isAdmin(client).then(allowed => {
      if (!mounted.current || !allowed) return;
      setAdmin(true);
      void refresh();
    }).catch(() => undefined);
    return () => { mounted.current = false; };
  }, [client, refresh]);

  async function issue(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const rule = normalizeEmailRule(emailRule);
    if (rule === null) { setError('주소 조건은 name@example.com 또는 @example.com 형식으로 적어 주세요.'); return; }
    setBusy(true);
    setError('');
    setIssued(null);
    setCopied('');
    try {
      const terms = { maxUses, lifetime, emailRule: rule };
      const signature = JSON.stringify(terms);
      // Made once per set of terms, so a retry after a lost response issues the same invite.
      if (prepared.current?.terms !== signature) prepared.current = { terms: signature, invite: await prepareInvite(terms) };
      const { invite } = prepared.current;
      await createInvite(client, invite);
      prepared.current = null;
      if (!mounted.current) return;
      setIssued({ code: invite.code, link: `${window.location.origin}/#invite=${invite.code}` });
      setEmailRule('');
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describe(reason));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(`${what} 복사했습니다.`);
    } catch {
      setCopied('복사하지 못했습니다. 직접 선택해서 복사해 주세요.');
    }
  }

  async function revoke(id: string) {
    setError('');
    try {
      await revokeInvite(client, id);
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describe(reason));
    }
  }

  if (!admin) return null;
  const now = Date.now();

  return <div className="invites-panel">
    <p className="eyebrow">초대</p>
    <h2>초대 코드</h2>
    <p className="hint">코드를 받은 사람만 가입할 수 있습니다. 코드는 만든 직후 한 번만 보입니다.</p>
    <form onSubmit={issue}>
      <label htmlFor="invite-uses">가입 가능 인원</label>
      <select id="invite-uses" value={maxUses} disabled={busy} onChange={event => setMaxUses(Number(event.target.value))}>
        {[1, 2, 5, 10].map(count => <option key={count} value={count}>{count}명</option>)}
      </select>
      <label htmlFor="invite-lifetime">유효 기간</label>
      <select id="invite-lifetime" value={lifetime} disabled={busy} onChange={event => setLifetime(Number(event.target.value) as InviteLifetime)}>
        {INVITE_LIFETIMES.map(seconds => <option key={seconds} value={seconds}>{LIFETIME_NAMES[seconds]}</option>)}
      </select>
      <label htmlFor="invite-rule">주소 조건 <span className="optional">선택</span></label>
      <p className="hint">특정 주소(name@example.com)나 도메인(@example.com)만 가입하게 제한합니다.</p>
      <input id="invite-rule" value={emailRule} maxLength={254} disabled={busy} autoComplete="off" autoCapitalize="none" spellCheck={false}
        onChange={event => setEmailRule(event.target.value)} />
      <button type="submit" disabled={busy}>{busy ? '만드는 중…' : '초대 코드 만들기'}</button>
    </form>
    {error && <p role="alert" className="error">{error}</p>}
    {issued && <div className="invite-issued">
      <label htmlFor="invite-link">초대 링크</label>
      <input id="invite-link" readOnly value={issued.link} onFocus={event => event.target.select()} />
      <button className="secondary" type="button" onClick={() => void copy(issued.link, '링크를')}>링크 복사</button>
      <button className="secondary" type="button" onClick={() => void copy(issued.code, '코드를')}>코드만 복사</button>
      <p className="hint">이 화면을 벗어나면 다시 볼 수 없습니다. 받는 사람에게만 전달해 주세요.</p>
      {copied && <p role="status" className="success">{copied}</p>}
    </div>}
    {invites.length > 0 && <ul className="invite-list">
      {invites.map(invite => {
        const state = inviteState(invite, now);
        return <li key={invite.id}>
          <span>{STATE_NAMES[state]} · {invite.used_count}/{invite.max_uses}명{invite.email_rule ? ` · ${invite.email_rule}` : ''}</span>
          <span className="hint">{new Date(invite.expires_at).toLocaleDateString()}까지</span>
          {state === 'active' && <button className="secondary" type="button" onClick={() => void revoke(invite.id)}>취소</button>}
        </li>;
      })}
    </ul>}
  </div>;
}
