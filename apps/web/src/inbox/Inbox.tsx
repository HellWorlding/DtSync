import type { SupabaseClient } from '@supabase/supabase-js';
import { useInbox } from './useInbox';
import { TextComposer } from './TextComposer';
import { InboxList } from './InboxList';
import './inbox.css';

export function Inbox({ client, sourceLabel }: { client: SupabaseClient; sourceLabel: string | null }) {
  const inbox = useInbox(client, sourceLabel);

  return <section className="inbox">
    <div className="inbox-heading">
      <div><p className="eyebrow">내 인박스</p><h2>어디서든 이어서</h2></div>
      <button className="inbox-refresh" type="button" onClick={() => void inbox.refresh()} disabled={inbox.loading}>새로고침</button>
    </div>
    <TextComposer draft={inbox.draft} sending={inbox.sending} onChange={inbox.setDraft} onSend={() => void inbox.send()} />
    {inbox.error && <p className="error" role="alert">{inbox.error}</p>}
    {inbox.loadError && <p className="error" role="alert">{inbox.loadError}</p>}
    {inbox.notice && <p className="success" role="status">{inbox.notice}</p>}
    <InboxList items={inbox.items} loading={inbox.loading} fallback={inbox.fallback}
      onCopy={id => void inbox.copy(id)} onDelete={id => void inbox.remove(id)} />
  </section>;
}
