import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type ReactNode } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describeFileError } from '../../../../packages/shared/src/inbox/files';
import type { ItemLifetime } from '../../../../packages/shared/src/inbox/types';
import { createFileTransfer } from './upload';

const MAX_FILE_BYTES = 20 * 1024 * 1024;

export function FileComposer({ client, cryptoKey, sourceLabel, ownerId, lifetime = null, onSaved, children }: {
  client: SupabaseClient;
  cryptoKey: CryptoKey;
  sourceLabel: string | null;
  ownerId: string;
  lifetime?: ItemLifetime;
  onSaved: () => Promise<void>;
  children: ReactNode;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const mounted = useRef(true);
  const sending = useRef(false);
  const transfer = useRef<ReturnType<typeof createFileTransfer> | null>(null);
  const transferLifetime = useRef<ItemLifetime>(null);
  const picker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mounted.current = true;
    const preventFileNavigation = (event: globalThis.DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    };
    window.addEventListener('dragover', preventFileNavigation);
    window.addEventListener('drop', preventFileNavigation);
    return () => {
      mounted.current = false;
      transfer.current?.cancel();
      window.removeEventListener('dragover', preventFileNavigation);
      window.removeEventListener('drop', preventFileNavigation);
    };
  }, []);

  function select(files: FileList | File[]) {
    if (sending.current) return;
    if (files.length !== 1) { setError('파일을 한 번에 하나만 선택해 주세요.'); return; }
    const next = files[0];
    if (next.size > MAX_FILE_BYTES) { setError('파일은 20 MiB까지 보낼 수 있습니다.'); return; }
    transfer.current?.cancel();
    transfer.current = null;
    setFile(null);
    setSaved(false);
    setProgress(0);
    setFile(next);
    setError('');
  }

  function drop(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    select(event.dataTransfer.files);
  }

  function paste(event: ClipboardEvent<HTMLElement>) {
    const files = Array.from(event.clipboardData.files);
    if (!files.some(item => item.type.startsWith('image/'))) return;
    event.preventDefault();
    select(files);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!file || sending.current) return;
    // A reservation keeps the lifetime it was made with. Choosing another one
    // before retrying starts a new reservation instead of changing the old one.
    if (transfer.current && transferLifetime.current !== lifetime) {
      transfer.current.cancel();
      transfer.current = null;
    }
    if (!transfer.current) {
      transferLifetime.current = lifetime;
      transfer.current = createFileTransfer(client, {
        file, key: cryptoKey, sourceLabel, ownerId, lifetime, requestId: crypto.randomUUID(),
        supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
        publishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
        onProgress: (uploaded, total) => { if (mounted.current) setProgress(total ? Math.round(uploaded * 100 / total) : 0); },
      });
    }
    sending.current = true;
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      await transfer.current.send();
      if (!mounted.current) return;
      transfer.current = null;
      setFile(null);
      if (picker.current) picker.current.value = '';
      setSaved(true);
      await onSaved();
    } catch (reason) {
      const text = typeof reason === 'object' && reason !== null && 'message' in reason ? String(reason.message) : '';
      // This reservation can never succeed; the next attempt must start a new one.
      if (/SIZE_MISMATCH|REQUEST_CONFLICT|ITEM_DELETED|NOT_FOUND/.test(text)) {
        transfer.current?.cancel();
        transfer.current = null;
      }
      if (mounted.current) setError(describeFileError(reason));
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return <section onPaste={paste} onDragOver={event => {
    if (event.dataTransfer.types.includes('Files')) event.preventDefault();
  }} onDrop={drop}>
    {children}
    <form className="file-composer" onSubmit={submit}>
      <label htmlFor="file-select">파일 선택</label>
      <input id="file-select" ref={picker} type="file" multiple disabled={busy} onChange={event => {
        if (event.target.files?.length) select(event.target.files);
        event.target.value = '';
      }} />
      <p className="hint">파일을 끌어 놓거나 스크린샷을 붙여넣을 수 있습니다.</p>
      {file && <p>{file.name} · {file.size.toLocaleString()} bytes</p>}
      {busy && <label>전송 진행률 <progress max={100} value={progress}>{progress}%</progress> {progress}%</label>}
      <button type="submit" disabled={!file || busy}>{busy ? '파일 보내는 중…' : '파일 보내기'}</button>
      {error && <p className="error" role="alert">{error}</p>}
      {saved && <p className="success" role="status">파일을 저장했습니다.</p>}
    </form>
  </section>;
}
