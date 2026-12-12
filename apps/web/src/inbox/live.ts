import type { SupabaseClient } from '@supabase/supabase-js';

/** 실시간 신호 한 갈래. revision을 모르면 null을 넘긴다. */
export interface LiveHandlers {
  onChange(revision: number | null): void;
  onStatus(status: 'ready' | 'lost'): void;
}

export interface LiveSource {
  subscribe(handlers: LiveHandlers): { close(): void };
}

/** 브라우저 환경(보이는지, 깨어남 신호, 타이머). 테스트에서 바꿔 끼운다. */
export interface LiveEnvironment {
  visible(): boolean;
  /** 탭이 다시 보이거나 네트워크가 돌아오면 부른다. 숨겨지면 visible()이 false다. */
  onWake(callback: () => void): () => void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const POLL_MS = 15_000;

export const browserEnvironment: LiveEnvironment = {
  visible: () => document.visibilityState !== 'hidden',
  onWake(callback) {
    document.addEventListener('visibilitychange', callback);
    window.addEventListener('online', callback);
    window.addEventListener('focus', callback);
    return () => {
      document.removeEventListener('visibilitychange', callback);
      window.removeEventListener('online', callback);
      window.removeEventListener('focus', callback);
    };
  },
  setInterval: (callback, ms) => window.setInterval(callback, ms),
  clearInterval: handle => window.clearInterval(handle as number),
};

/**
 * 구독이 성립하면 한 번 다시 읽어 구독 전 저장분을 채운다. 변경 신호마다 다시 읽는다.
 * 연결을 잃으면 보이는 동안 15초마다 읽고, 구독이 돌아오거나 닫히면 타이머를 멈춘다.
 * 돌려준 함수를 부르면(로그아웃·계정 전환) 구독·타이머·리스너를 모두 정리하고 더는 읽지 않는다.
 */
export function startLiveInbox(source: LiveSource, signal: (revision: number | null) => void,
  env: LiveEnvironment = browserEnvironment, pollMs = POLL_MS): () => void {
  let closed = false;
  let connected = false;
  let timer: unknown = null;

  const stopPolling = () => {
    if (timer !== null) env.clearInterval(timer);
    timer = null;
  };
  const startPolling = () => {
    if (timer !== null || !env.visible()) return;
    timer = env.setInterval(() => { if (!closed && env.visible()) signal(null); }, pollMs);
  };

  const channel = source.subscribe({
    onChange(revision) {
      if (!closed) signal(revision);
    },
    onStatus(status) {
      if (closed) return;
      if (status === 'ready') {
        connected = true;
        stopPolling();
        signal(null);
      } else {
        connected = false;
        startPolling();
      }
    },
  });

  const offWake = env.onWake(() => {
    if (closed) return;
    if (!env.visible()) { stopPolling(); return; }
    signal(null);
    if (!connected) startPolling();
  });

  return () => {
    closed = true;
    stopPolling();
    offWake();
    channel.close();
  };
}

/** Supabase Realtime으로 자기 계정의 inbox_versions 변경만 구독한다. */
export function supabaseLiveSource(client: SupabaseClient, userId: string): LiveSource {
  return {
    subscribe(handlers) {
      // wait: 서버가 DB 변경 구독을 실제로 연 뒤에 SUBSCRIBED를 보낸다. 그 전에 저장한 변경을 놓치지 않게 한다.
      // 이 옵션을 모르는 서버도 DB 구독이 열리면 system 메시지를 보내므로, 그때 한 번 더 ready로 알려 다시 읽는다.
      const channel = client.channel(`inbox-versions:${userId}`, { config: { postgres_changes_options: { wait: true } } })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'inbox_versions', filter: `owner_id=eq.${userId}` }, payload => {
          const revision = (payload.new as { revision?: unknown } | null)?.revision;
          handlers.onChange(typeof revision === 'number' ? revision : null);
        })
        .on('system', {}, (payload: { extension?: string; status?: string }) => {
          if (payload?.extension !== 'postgres_changes') return;
          if (payload.status === 'ok') handlers.onStatus('ready');
          else if (payload.status === 'error') handlers.onStatus('lost');
        })
        .subscribe(status => {
          if (status === 'SUBSCRIBED') handlers.onStatus('ready');
          else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') handlers.onStatus('lost');
        });
      return { close() { void client.removeChannel(channel); } };
    },
  };
}
