import type { FormEvent } from 'react';

export function TextComposer({ draft, sending, onChange, onSend }: {
  draft: string;
  sending: boolean;
  onChange: (next: string) => void;
  onSend: () => void;
}) {
  function submit(event: FormEvent) {
    event.preventDefault();
    onSend();
  }

  return <form className="inbox-composer" onSubmit={submit}>
    <label htmlFor="inbox-text">텍스트 보내기</label>
    <textarea id="inbox-text" value={draft} disabled={sending} placeholder="텍스트나 코드를 붙여넣으세요."
      onChange={event => onChange(event.target.value)} />
    <button type="submit" disabled={sending}>{sending ? '보내는 중…' : '보내기'}</button>
  </form>;
}
