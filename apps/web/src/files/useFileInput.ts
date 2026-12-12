import { useEffect, useState } from 'react';
import { MAX_FILE_BYTES } from '../../../../packages/shared/src/inbox/files';
import { createPendingFile, type PendingFile } from './upload';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/** 붙여넣기 이벤트에서 파일(주로 스크린샷)을 꺼낸다. 텍스트만 있으면 빈 배열이다. */
export function filesFromClipboard(data: Pick<DataTransfer, 'files' | 'items'> | null): File[] {
  if (!data) return [];
  const files = Array.from(data.files ?? []);
  if (files.length > 0) return files;
  return Array.from(data.items ?? [])
    .filter(item => item.kind === 'file')
    .map(item => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/**
 * 보낼 파일 하나를 고른다. 여러 개나 상한 초과는 보내기 전에 이유를 보여 준다.
 * 고른 파일과 요청 키는 성공할 때까지 유지해서 같은 예약으로 다시 보낸다.
 */
export function useFileInput() {
  const [pending, setPending] = useState<PendingFile | null>(null);
  const [problem, setProblem] = useState('');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    const file = pending?.file;
    if (!file || !file.type.startsWith('image/')) { setPreviewUrl(null); return; }
    const objectUrl = URL.createObjectURL(file);
    setPreviewUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [pending]);

  /**
   * 고른 파일을 보낼 준비를 한다. 원래 이름은 그대로 지키고, 붙여넣은 스크린샷(fromClipboard)만
   * 이름이 비거나 브라우저 기본값 image.png로 겹치므로 시각을 붙인 이름으로 바꾼다.
   */
  function choose(files: File[], options: { fromClipboard?: boolean } = {}) {
    if (files.length === 0) return;
    if (files.length > 1) {
      setPending(null);
      setProblem('한 번에 파일 하나만 보낼 수 있습니다.');
      return;
    }
    const [file] = files;
    if (file.size > MAX_FILE_BYTES) {
      setPending(null);
      setProblem(`파일은 20 MiB까지 보낼 수 있습니다. 고른 파일은 ${formatBytes(file.size)}입니다.`);
      return;
    }
    setProblem('');
    const needsName = !file.name || (options.fromClipboard && file.name === 'image.png');
    const named = needsName
      ? new File([file], `스크린샷 ${new Date().toISOString().replace(/[:.]/g, '-')}.png`, { type: file.type || 'image/png' })
      : file;
    setPending(createPendingFile(named));
  }

  function clear() {
    setPending(null);
    setProblem('');
  }

  return { pending, problem, previewUrl, choose, clear };
}
