import { useEffect, useRef, useState } from 'react';

export const SEARCH_DELAY_MS = 250;

/**
 * 검색어 입력. 입력을 멈추고 잠시 뒤에 검색하고, 한글 조합 중에는 기다린다.
 * 지우기를 누르면 바로 전체 목록으로 돌아간다.
 */
export function InboxSearch({ onSearch, delayMs = SEARCH_DELAY_MS }: { onSearch: (query: string) => void; delayMs?: number }) {
  const [value, setValue] = useState('');
  const composing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  function cancel() {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }

  function schedule(next: string) {
    cancel();
    timer.current = setTimeout(() => {
      timer.current = null;
      // 대기 중에 조합이 다시 시작됐으면 조합이 끝날 때 새로 잡는다.
      if (!composing.current) onSearch(next.trim());
    }, delayMs);
  }

  return <form className="inbox-search" role="search" onSubmit={event => {
    event.preventDefault();
    if (timer.current) clearTimeout(timer.current);
    onSearch(value.trim());
  }}>
    <label htmlFor="inbox-search-input">검색</label>
    <input id="inbox-search-input" type="search" value={value} placeholder="제목, 파일 이름, 본문"
      onCompositionStart={() => { composing.current = true; cancel(); }}
      onCompositionEnd={event => { composing.current = false; schedule(event.currentTarget.value); }}
      onChange={event => {
        setValue(event.target.value);
        if (!composing.current) schedule(event.target.value);
      }} />
    {value && <button type="button" className="secondary" onClick={() => {
      if (timer.current) clearTimeout(timer.current);
      setValue('');
      onSearch('');
    }}>검색 지우기</button>}
  </form>;
}
