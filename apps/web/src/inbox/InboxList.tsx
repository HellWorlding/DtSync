import type { InboxItem } from '../../../../packages/shared/src/inbox/text';
import { TextActions } from './TextActions';
import { FileActions } from './FileActions';
import { SummaryAction } from './SummaryAction';
import type { SummaryApi } from '../../../../packages/shared/src/inbox/summary';
import { formatBytes } from '../files/useFileInput';

export function InboxList({ items, loading, fallback, downloading = null, query = '', hasMore = false, loadingMore = false,
  summary = null, onCopy, onDelete, onDownload = () => {}, onMore = () => {} }: {
  items: InboxItem[];
  loading: boolean;
  /** 지금 검색어. 비어 있으면 전체 목록이다. */
  query?: string;
  hasMore?: boolean;
  loadingMore?: boolean;
  onMore?: () => void;
  fallback: { id: string; body: string } | null;
  downloading?: string | null;
  /** 설명 요청 기능. 처리기(PR-15)가 붙기 전에는 null이라 보이지 않는다. */
  summary?: SummaryApi | null;
  onCopy: (id: string) => void;
  onDelete: (id: string) => void;
  onDownload?: (id: string) => void;
}) {
  return <>
    <h3>{query ? '검색 결과' : '최근 항목'}</h3>
    {loading && <p className="hint" role="status">불러오는 중…</p>}
    {!loading && items.length === 0 && <p className="hint">{query ? `‘${query}’와 맞는 항목이 없습니다.` : '아직 보낸 항목이 없습니다.'}</p>}
    <ul className="inbox-list">
      {items.map(item => <li key={item.id}>
        <div className="item-meta"><span>{item.source_label || '기기'}</span><time dateTime={item.ready_at}>{new Date(item.ready_at).toLocaleString()}</time></div>
        <strong>{item.title}</strong>
        {item.kind === 'file' && item.stored_bytes !== null && <span className="item-size">{formatBytes(item.stored_bytes)}</span>}
        {item.preview && <p className="item-preview">{item.preview}</p>}
        {item.kind === 'text' && <TextActions id={item.id}
          fallbackBody={fallback?.id === item.id ? fallback.body : null}
          onCopy={() => onCopy(item.id)} onDelete={() => onDelete(item.id)} />}
        {item.kind === 'text' && summary && <SummaryAction itemId={item.id} api={summary} />}
        {item.kind === 'file' && <FileActions downloading={downloading === item.id}
          onDownload={() => onDownload(item.id)} onDelete={() => onDelete(item.id)} />}
      </li>)}
    </ul>
    {hasMore && <button className="secondary inbox-more" type="button" onClick={onMore} disabled={loadingMore || loading}>
      {loadingMore ? '불러오는 중…' : '더 보기'}
    </button>}
  </>;
}
