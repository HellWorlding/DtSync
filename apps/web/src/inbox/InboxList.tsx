import type { InboxItem } from '../../../../packages/shared/src/inbox/text';
import { TextActions } from './TextActions';

export function InboxList({ items, loading, fallback, onCopy, onDelete }: {
  items: InboxItem[];
  loading: boolean;
  fallback: { id: string; body: string } | null;
  onCopy: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  return <>
    <h3>최근 항목</h3>
    {loading && <p className="hint" role="status">불러오는 중…</p>}
    {!loading && items.length === 0 && <p className="hint">아직 보낸 항목이 없습니다.</p>}
    <ul className="inbox-list">
      {items.map(item => <li key={item.id}>
        <div className="item-meta"><span>{item.source_label || '기기'}</span><time dateTime={item.ready_at}>{new Date(item.ready_at).toLocaleString()}</time></div>
        <strong>{item.title}</strong>
        {item.preview && <p className="item-preview">{item.preview}</p>}
        {item.kind === 'text' && <TextActions id={item.id}
          fallbackBody={fallback?.id === item.id ? fallback.body : null}
          onCopy={() => onCopy(item.id)} onDelete={() => onDelete(item.id)} />}
      </li>)}
    </ul>
  </>;
}
