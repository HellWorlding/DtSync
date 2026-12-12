import { useEffect, useMemo, type ClipboardEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { useInbox } from './useInbox';
import { TextComposer } from './TextComposer';
import { InboxList } from './InboxList';
import { InboxSearch } from './InboxSearch';
import { FileComposer } from '../files/FileComposer';
import { filesFromClipboard, useFileInput } from '../files/useFileInput';
import { useFileTransfer } from '../files/useFileTransfer';
import { createSupabaseTransport, type FileTransport } from '../files/upload';
import { startLiveInbox, type LiveEnvironment, type LiveSource } from './live';
import { createSummaryApi, type SummaryApi } from '../../../../packages/shared/src/inbox/summary';
import './inbox.css';

export function Inbox({ client, sourceLabel, transport, live, liveEnvironment, summary }: {
  client: SupabaseClient;
  sourceLabel: string | null;
  /** 테스트에서 가짜 전송을 넣는다. 없으면 Supabase Storage를 쓴다. */
  transport?: FileTransport;
  /** 다른 기기의 변경 신호. 없으면 새로고침 버튼으로만 다시 읽는다. */
  live?: LiveSource;
  liveEnvironment?: LiveEnvironment;
  /** 설명 요청 기능. 넘기지 않으면 VITE_SUMMARY_ENABLED가 'true'일 때만 켠다(처리기는 PR-15). */
  summary?: SummaryApi | null;
}) {
  const inbox = useInbox(client, sourceLabel);
  const summaryApi = useMemo(() => summary !== undefined ? summary
    : import.meta.env.VITE_SUMMARY_ENABLED === 'true' ? createSummaryApi(client) : null, [client, summary]);
  const { signal } = inbox;
  // 화면이 사라지면(로그아웃·계정 전환) 구독과 폴링을 함께 멈춘다.
  useEffect(() => live ? startLiveInbox(live, signal, liveEnvironment) : undefined, [live, signal, liveEnvironment]);
  const fileTransport = useMemo(() => transport ?? createSupabaseTransport(client, {
    url: import.meta.env.VITE_SUPABASE_URL ?? '',
    apiKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? '',
  }), [client, transport]);
  const input = useFileInput();
  const files = useFileTransfer(client, fileTransport, sourceLabel, async () => {
    input.clear();
    inbox.announce('저장했습니다.');
    await inbox.refresh();
  });

  // 스크린샷처럼 파일이 붙여넣어지면 파일로 고른다. 텍스트 붙여넣기는 그대로 둔다.
  function paste(event: ClipboardEvent) {
    const pasted = filesFromClipboard(event.clipboardData);
    if (pasted.length === 0 || files.sending) return;
    event.preventDefault();
    chooseFiles(pasted, { fromClipboard: true });
  }

  function chooseFiles(chosen: File[], options?: { fromClipboard?: boolean }) {
    if (chosen.length === 0) return;
    inbox.clearNotice();
    // 보내지 못한 이전 파일 대신 새 파일을 고르면 이전 예약을 돌려준다.
    files.discard(input.pending);
    input.choose(chosen, options);
  }

  function clearChosen() {
    files.discard(input.pending);
    input.clear();
  }

  function sendChosen() {
    if (!input.pending) return;
    inbox.clearNotice();
    void files.send(input.pending);
  }

  return <section className="inbox" onPaste={paste}>
    <div className="inbox-heading">
      <div><p className="eyebrow">내 인박스</p><h2>어디서든 이어서</h2></div>
      <button className="inbox-refresh" type="button" onClick={() => void inbox.refresh()} disabled={inbox.loading}>새로고침</button>
    </div>
    <TextComposer draft={inbox.draft} sending={inbox.sending} onChange={inbox.setDraft} onSend={() => void inbox.send()} />
    <FileComposer pending={input.pending} problem={input.problem} previewUrl={input.previewUrl}
      sending={files.sending} progress={files.progress} failed={files.failed}
      onChoose={chosen => chooseFiles(chosen)} onClear={clearChosen}
      onSend={sendChosen} />
    {inbox.error && <p className="error" role="alert">{inbox.error}</p>}
    {files.error && <p className="error" role="alert">{files.error}</p>}
    {inbox.loadError && <p className="error" role="alert">{inbox.loadError}</p>}
    {inbox.notice && <p className="success" role="status">{inbox.notice}</p>}
    <InboxSearch onSearch={inbox.search} />
    <InboxList items={inbox.items} loading={inbox.loading} fallback={inbox.fallback} downloading={files.downloading}
      query={inbox.query} hasMore={inbox.nextCursor !== null} loadingMore={inbox.loadingMore} onMore={() => void inbox.loadMore()}
      onCopy={id => void inbox.copy(id)} onDelete={id => void inbox.remove(id)} onDownload={id => void files.download(id)} summary={summaryApi} />
  </section>;
}
