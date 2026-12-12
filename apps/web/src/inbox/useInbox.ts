import { useCallback, useEffect, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { deleteItem, describeError, getText, listItems, sendText, type InboxItem } from '../../../../packages/shared/src/inbox/text';
import type { InboxCursor } from '../../../../packages/shared/src/inbox/types';

export const MAX_TEXT_BYTES = 128 * 1024;

interface PendingRequest { id: string; body: string; sourceLabel: string | null }

/**
 * 인박스 화면의 상태. 계정이 바뀌면 화면이 다시 마운트되어 초안과 요청 키가 함께 사라진다.
 * 보내기 한 건의 요청 키는 재시도까지 유지하고, 초안을 고치면 새 요청이 된다.
 */
export function useInbox(client: SupabaseClient, sourceLabel: string | null) {
  const [draft, setDraftState] = useState('');
  const [items, setItems] = useState<InboxItem[]>([]);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [fallback, setFallback] = useState<{ id: string; body: string } | null>(null);
  const request = useRef<PendingRequest | null>(null);
  const inFlight = useRef(false);
  const loadSequence = useRef(0);
  const mounted = useRef(true);

  // 화면에 반영한 목록의 revision, 그리고 이미 다시 읽기를 시작한 가장 높은 revision.
  const appliedRevision = useRef(-1);
  const requestedRevision = useRef(-1);

  // 지금 검색어와 다음 쪽 커서. 검색어가 바뀌거나 새 revision이 오면 첫 쪽부터 다시 읽는다.
  const [query, setQuery] = useState('');
  const queryRef = useRef('');
  const [nextCursor, setNextCursor] = useState<InboxCursor | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const moreSequence = useRef(0);

  const refresh = useCallback(async () => {
    const sequence = ++loadSequence.current;
    // 첫 쪽을 다시 읽으면 진행 중인 '더 보기'는 버린다.
    moreSequence.current++;
    setLoadingMore(false);
    setLoading(true);
    try {
      const page = await listItems(client, { q: queryRef.current });
      // 겹친 조회는 마지막에 시작한 것만 반영하고, 이미 반영한 것보다 오래된 목록은 버린다.
      if (mounted.current && sequence === loadSequence.current && page.revision >= appliedRevision.current) {
        appliedRevision.current = page.revision;
        setItems(page.items);
        setNextCursor(page.next_cursor);
        setLoadError('');
      }
    } catch (reason) {
      if (mounted.current && sequence === loadSequence.current) {
        requestedRevision.current = appliedRevision.current;
        setLoadError(describeError(reason));
      }
    } finally {
      if (mounted.current && sequence === loadSequence.current) setLoading(false);
    }
  }, [client]);

  /** 검색어를 바꾼다. 지난 검색의 쪽과 늦게 오는 응답은 버리고 첫 쪽부터 읽는다. */
  const search = useCallback((next: string) => {
    if (next === queryRef.current) return;
    queryRef.current = next;
    setQuery(next);
    setItems([]);
    setNextCursor(null);
    void refresh();
  }, [refresh]);

  /**
   * 다음 쪽을 붙인다. 읽는 사이에 첫 쪽을 다시 읽기 시작했거나(검색 변경·새 revision),
   * 응답의 revision이 화면보다 새로우면(그 사이 추가·삭제) 붙이지 않고 첫 쪽부터 다시 읽는다.
   */
  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    const generation = loadSequence.current;
    const sequence = ++moreSequence.current;
    const cursor = nextCursor;
    setLoadingMore(true);
    try {
      const page = await listItems(client, { q: queryRef.current, cursor });
      if (!mounted.current || sequence !== moreSequence.current || generation !== loadSequence.current) return;
      if (page.revision !== appliedRevision.current) {
        requestedRevision.current = Math.max(requestedRevision.current, page.revision);
        void refresh();
        return;
      }
      setItems(current => {
        const seen = new Set(current.map(item => item.id));
        return [...current, ...page.items.filter(item => !seen.has(item.id))];
      });
      setNextCursor(page.next_cursor);
      setLoadError('');
    } catch (reason) {
      if (mounted.current && sequence === moreSequence.current) setLoadError(describeError(reason));
    } finally {
      if (mounted.current && sequence === moreSequence.current) setLoadingMore(false);
    }
  }, [client, nextCursor, loadingMore, refresh]);

  /**
   * 실시간 신호·폴링·포커스 때 부른다. 이미 반영했거나 읽는 중인 revision의 신호(중복·늦게 온 신호)는 건너뛴다.
   * revision을 모르면(null) 항상 다시 읽는다.
   */
  const signal = useCallback((revision: number | null) => {
    if (revision !== null) {
      if (revision <= Math.max(appliedRevision.current, requestedRevision.current)) return;
      requestedRevision.current = revision;
    }
    void refresh();
  }, [refresh]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; loadSequence.current++; };
  }, [refresh]);

  function setDraft(next: string) {
    request.current = null;
    setDraftState(next);
    setNotice('');
  }

  async function send() {
    if (inFlight.current) return;
    if (!draft.trim()) { setError('내용을 입력해 주세요.'); return; }
    if (new TextEncoder().encode(draft).length > MAX_TEXT_BYTES) {
      setError('텍스트는 128 KiB까지 보낼 수 있습니다.');
      return;
    }
    if (!request.current || request.current.body !== draft) {
      request.current = { id: crypto.randomUUID(), body: draft, sourceLabel };
    }
    const current = request.current;
    inFlight.current = true;
    setSending(true);
    setError('');
    setNotice('');
    try {
      await sendText(client, current.id, current.body, current.sourceLabel);
      if (!mounted.current) return;
      setDraftState('');
      request.current = null;
      setNotice('저장했습니다.');
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describeError(reason));
    } finally {
      inFlight.current = false;
      if (mounted.current) setSending(false);
    }
  }

  async function copy(id: string) {
    setError('');
    setFallback(null);
    try {
      const { body } = await getText(client, id);
      if (!mounted.current) return;
      // 파일 항목은 본문이 없다. 파일은 내려받기로 받는다.
      if (body === null) throw new Error('NOT_FOUND');
      try {
        await navigator.clipboard.writeText(body);
        if (mounted.current) setNotice('복사했습니다.');
      } catch {
        if (mounted.current) setFallback({ id, body });
      }
    } catch (reason) {
      if (mounted.current) setError(describeError(reason));
    }
  }

  async function remove(id: string) {
    setError('');
    try {
      await deleteItem(client, id);
      if (!mounted.current) return;
      setFallback(null);
      setNotice('삭제했습니다.');
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describeError(reason));
    }
  }

  /** 파일 전송처럼 다른 흐름이 끝났을 때 알림을 띄운다. */
  function announce(message: string) {
    setError('');
    setNotice(message);
  }

  /** 새 작업을 시작하면 지난 성공 알림을 지워 이번 결과로 오해하지 않게 한다. */
  function clearNotice() {
    setNotice('');
  }

  return { draft, setDraft, send, sending, items, loading, refresh, signal, query, search, nextCursor, loadingMore, loadMore, error, loadError, notice, announce, clearNotice, fallback, copy, remove };
}
