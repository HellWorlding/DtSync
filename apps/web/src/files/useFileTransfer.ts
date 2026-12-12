import { useEffect, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describeError } from '../../../../packages/shared/src/inbox/text';
import { downloadFile } from '../../../../packages/shared/src/inbox/files';
import type { InboxItemDetail } from '../../../../packages/shared/src/inbox/types';
import { createTransferSession, sendFile, type FileTransport, type PendingFile } from './upload';

function describeFileError(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String((reason as { message?: unknown })?.message ?? '');
  if (message === 'UPLOAD_INCOMPLETE') return '업로드가 끝나지 않았습니다. 다시 전송해 주세요.';
  if (message === 'ITEM_DELETED') return '이미 삭제된 전송입니다. 파일을 다시 골라 주세요.';
  return describeError(reason);
}

/** 원래 이름으로 저장하도록 브라우저에 맡긴다. */
export function saveBlob(name: string, blob: Blob) {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = name;
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

/**
 * 파일 전송·받기 상태. 화면이 사라지면(로그아웃·계정 전환) 전송 묶음을 닫아
 * 진행 중 요청의 결과와 진행률 콜백을 버린다.
 */
export function useFileTransfer(client: SupabaseClient, transport: FileTransport, sourceLabel: string | null, onSaved: () => Promise<void>) {
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const [downloading, setDownloading] = useState<string | null>(null);
  const session = useRef(createTransferSession());

  useEffect(() => {
    const current = createTransferSession();
    session.current = current;
    return () => current.close();
  }, []);

  async function send(pending: PendingFile): Promise<boolean> {
    if (sending) return false;
    setSending(true);
    setFailed(false);
    setError('');
    setProgress(0);
    const current = session.current;
    try {
      await current.run(signal => sendFile(transport, pending, {
        sourceLabel,
        signal,
        onProgress: (sent, total) => setProgress(total > 0 ? Math.floor((sent / total) * 100) : 100),
      }));
      await onSaved();
      return true;
    } catch (reason) {
      if (current.closed) return false;
      setFailed(true);
      setError(describeFileError(reason));
      return false;
    } finally {
      if (!current.closed) {
        setSending(false);
        setProgress(null);
      }
    }
  }

  async function download(id: string) {
    setError('');
    setDownloading(id);
    const current = session.current;
    try {
      const { data, error: rpcError } = await client.rpc('get_item', { p_id: id });
      if (rpcError) throw rpcError;
      const file = await downloadFile(client, data as InboxItemDetail);
      if (!current.closed) saveBlob(file.name, file.blob);
    } catch (reason) {
      if (!current.closed) setError(describeFileError(reason));
    } finally {
      if (!current.closed) setDownloading(null);
    }
  }

  /**
   * 보내지 못한 파일을 버린다. 예약을 이미 만들었다면 돌려줘서 저장 공간을 바로 되찾는다.
   * 돌려주기에 실패해도 24시간 뒤 정리 작업이 예약을 만료한다.
   */
  function discard(pending: PendingFile | null) {
    setFailed(false);
    setError('');
    const id = pending?.reservationId;
    if (!id) return;
    pending.reservationId = undefined;
    void session.current.run(() => transport.cancel(id)).catch(() => undefined);
  }

  return { sending, progress, failed, error, downloading, send, download, discard };
}
