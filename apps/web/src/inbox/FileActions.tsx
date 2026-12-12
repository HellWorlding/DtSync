export function FileActions({ downloading, onDownload, onDelete }: {
  downloading: boolean;
  onDownload: () => void;
  onDelete: () => void;
}) {
  return <div className="item-actions">
    <button type="button" onClick={onDownload} disabled={downloading}>{downloading ? '받는 중…' : '내려받기'}</button>
    <button type="button" onClick={onDelete}>삭제</button>
  </div>;
}
