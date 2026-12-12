import { useState, type DragEvent } from 'react';
import type { PendingFile } from './upload';
import { formatBytes } from './useFileInput';

export function FileComposer({ pending, problem, previewUrl, sending, progress, failed, onChoose, onSend, onClear }: {
  pending: PendingFile | null;
  problem: string;
  previewUrl: string | null;
  sending: boolean;
  progress: number | null;
  failed: boolean;
  onChoose: (files: File[]) => void;
  onSend: () => void;
  onClear: () => void;
}) {
  const [over, setOver] = useState(false);

  function drop(event: DragEvent) {
    event.preventDefault();
    setOver(false);
    if (!sending) onChoose(Array.from(event.dataTransfer?.files ?? []));
  }

  return <div className={over ? 'file-drop over' : 'file-drop'} data-testid="file-drop"
    onDragOver={event => { event.preventDefault(); setOver(true); }}
    onDragLeave={() => setOver(false)}
    onDrop={drop}>
    <label htmlFor="inbox-file">파일 선택</label>
    <input id="inbox-file" type="file" disabled={sending}
      onChange={event => { onChoose(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
    <p className="hint">파일을 여기에 끌어 놓거나 스크린샷을 붙여넣으세요. 20 MiB까지 보낼 수 있습니다.</p>
    {problem && <p className="error" role="alert">{problem}</p>}
    {pending && <div className="file-picked">
      {previewUrl && <img src={previewUrl} alt="보낼 이미지 미리보기" />}
      <p><strong>{pending.file.name}</strong> <span>{formatBytes(pending.file.size)}</span></p>
      {progress !== null && <progress max={100} value={progress} aria-label="전송 진행률">{progress}%</progress>}
      <div className="item-actions">
        <button type="button" onClick={onSend} disabled={sending}>
          {sending ? `전송 중… ${progress ?? 0}%` : failed ? '다시 전송' : '파일 전송'}
        </button>
        <button type="button" onClick={onClear} disabled={sending}>취소</button>
      </div>
    </div>}
  </div>;
}
