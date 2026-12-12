export function TextActions({ id, fallbackBody, onCopy, onDelete }: {
  id: string;
  fallbackBody: string | null;
  onCopy: () => void;
  onDelete: () => void;
}) {
  return <>
    <div className="item-actions">
      <button type="button" onClick={onCopy}>복사</button>
      <button type="button" onClick={onDelete}>삭제</button>
    </div>
    {fallbackBody !== null && <div>
      <label htmlFor={`copy-${id}`}>직접 선택해서 복사해 주세요</label>
      <textarea id={`copy-${id}`} readOnly value={fallbackBody} onFocus={event => event.target.select()} />
    </div>}
  </>;
}
