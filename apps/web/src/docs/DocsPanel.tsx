import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Backend } from '../../../../packages/shared/src/inbox/backend';
import { createDoc, deleteDoc, listDocs, prepareDoc, type DocSummary, type NewDoc } from '../../../../packages/shared/src/inbox/docs';
import { shareFingerprint, unshareDoc, type ShareKeys } from '../../../../packages/shared/src/inbox/sharing';
import { DocEditor } from './DocEditor';
import { SharePanel } from './SharePanel';
import { loadShareKeys } from './shareKeys';
import './docs.css';

function describe(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (message.includes('QUOTA_EXCEEDED')) return '문서는 500개까지 만들 수 있습니다. 필요 없는 문서를 지워 주세요.';
  if (message.includes('ACCOUNT_CHANGED') || message.includes('AUTH_REQUIRED') || message.includes('JWT')) return '로그인이 변경되었거나 만료되었습니다. 다시 확인해 주세요.';
  return '요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}

// Documents that every device of the account can edit at the same time, and that
// can be shared one by one with other accounts.
export function DocsPanel({ client, accountKey, ownerId, openId, onOpen, onClose, deviceName = '' }: { client: Backend; accountKey: CryptoKey; ownerId: string; openId: string | null; onOpen: (id: string) => void; onClose: () => void; deviceName?: string }) {
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [shareKeys, setShareKeys] = useState<ShareKeys | null>(null);
  const [keysTried, setKeysTried] = useState(false);
  const [sharingId, setSharingId] = useState<string | null>(null);
  const [fingerprint, setFingerprint] = useState('');
  const prepared = useRef<{ title: string; doc: NewDoc } | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      // Without the pair, own documents still list; shared ones show as unreadable.
      const keys = await loadShareKeys(client, accountKey, ownerId).catch(() => null);
      if (mounted.current) {
        setShareKeys(keys);
        setKeysTried(true);
        if (keys) void shareFingerprint(keys.publicKey).then(value => { if (mounted.current) setFingerprint(value); }).catch(() => undefined);
      }
      const listed = await listDocs(client, accountKey, ownerId, keys);
      if (mounted.current) { setDocs(listed); setError(''); }
    } catch (reason) {
      if (mounted.current) setError(describe(reason));
    }
  }, [client, accountKey, ownerId]);

  // Coming back from a document: its title or position in the list may have changed.
  const wasOpen = useRef(openId !== null);
  useEffect(() => {
    if (wasOpen.current && openId === null) void refresh();
    wasOpen.current = openId !== null;
  }, [openId, refresh]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; };
  }, [refresh]);

  async function create(event: FormEvent) {
    event.preventDefault();
    const name = title.trim();
    if (busy) return;
    if (!name) { setError('문서 제목을 입력해 주세요.'); return; }
    setBusy(true);
    setError('');
    try {
      // Sealed once per title so a retry after a lost response creates no second document.
      if (prepared.current?.title !== name) prepared.current = { title: name, doc: await prepareDoc(accountKey, ownerId, name) };
      const { doc } = prepared.current;
      await createDoc(client, doc, ownerId);
      prepared.current = null;
      if (!mounted.current) return;
      setTitle('');
      onOpen(doc.id);
    } catch (reason) {
      if (mounted.current) setError(describe(reason));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function remove(id: string) {
    setError('');
    try {
      await deleteDoc(client, id);
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describe(reason));
    }
  }

  async function leave(id: string) {
    setError('');
    try {
      await unshareDoc(client, id, ownerId);
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describe(reason));
    }
  }

  // A document opened from the inbox may start before the pair has been looked up.
  if (openId && !keysTried) return <p className="hint" role="status">문서를 여는 중…</p>;
  if (openId) return <DocEditor client={client} accountKey={accountKey} ownerId={ownerId} docId={openId} shareKeys={shareKeys}
    deviceName={deviceName} ownerEmail={docs?.find(doc => doc.id === openId)?.owner_email ?? null}
    onClose={onClose} />;

  return <section className="inbox docs">
    <div className="inbox-heading"><div><p className="eyebrow">함께 고치는 문서</p><h2>글과 필기</h2></div>
      <button className="inbox-refresh" type="button" onClick={() => void refresh()}>문서 새로고침</button></div>
    <form className="inbox-composer" onSubmit={create}>
      <label htmlFor="doc-title">새 문서 제목</label>
      <input id="doc-title" maxLength={200} value={title} disabled={busy} onChange={event => setTitle(event.target.value)} />
      <button type="submit" disabled={busy}>{busy ? '만드는 중…' : '문서 만들기'}</button>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
    {docs === null && <p className="hint" role="status">문서를 불러오는 중…</p>}
    {docs?.length === 0 && <p className="hint">아직 문서가 없습니다.</p>}
    <ul className="inbox-list doc-list">
      {docs?.map(doc => <li key={doc.id}>
        <div className="item-meta"><span>{doc.role === 'owner' ? '문서' : `공유받음 · ${doc.owner_email ?? '알 수 없는 계정'} · ${doc.role === 'edit' ? '편집' : '보기'}`}</span><time dateTime={doc.updated_at}>{new Date(doc.updated_at).toLocaleString()}</time></div>
        <strong>{doc.unreadable ? '이 기기의 키로 열 수 없는 문서' : doc.title}</strong>
        <div className="item-actions">
          {!doc.unreadable && <button type="button" onClick={() => onOpen(doc.id)}>열기</button>}
          {doc.role === 'owner' && !doc.unreadable && shareKeys && <button type="button" aria-expanded={sharingId === doc.id}
            onClick={() => setSharingId(sharingId === doc.id ? null : doc.id)}>공유</button>}
          {doc.role === 'owner'
            ? <button type="button" onClick={() => void remove(doc.id)}>문서 삭제</button>
            : <button type="button" onClick={() => void leave(doc.id)}>공유 나가기</button>}
        </div>
        {sharingId === doc.id && shareKeys && <SharePanel client={client} accountKey={accountKey} shareKeys={shareKeys} ownerId={ownerId} docId={doc.id}
          onClose={() => setSharingId(null)} />}
      </li>)}
    </ul>
    {fingerprint && <p className="hint">내 키 확인값 <code>{fingerprint}</code> · 문서를 공유받을 때 상대 화면의 값과 비교할 수 있습니다.</p>}
  </section>;
}
