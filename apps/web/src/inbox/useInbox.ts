import { useCallback, useEffect, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { deleteItem, describeError, getText, listItems, sendText, type InboxItem } from '../../../../packages/shared/src/inbox/text';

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

  const refresh = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    try {
      const page = await listItems(client);
      if (mounted.current && sequence === loadSequence.current) {
        setItems(page.items);
        setLoadError('');
      }
    } catch (reason) {
      if (mounted.current && sequence === loadSequence.current) setLoadError(describeError(reason));
    } finally {
      if (mounted.current && sequence === loadSequence.current) setLoading(false);
    }
  }, [client]);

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

  return { draft, setDraft, send, sending, items, loading, refresh, error, loadError, notice, announce, clearNotice, fallback, copy, remove };
}
