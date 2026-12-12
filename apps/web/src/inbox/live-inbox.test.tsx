// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Inbox } from './Inbox';
import { startLiveInbox, supabaseLiveSource, type LiveEnvironment, type LiveHandlers, type LiveSource } from './live';

const USER_A = '70000000-0000-4000-8000-00000000000a';

/** 가상 서버: 계정 하나의 텍스트 목록과 revision. 목록 응답을 붙잡아 순서를 바꿀 수 있다. */
function fakeServer() {
  let revision = 1;
  let items: string[] = [];
  const held: Array<() => void> = [];
  let holdNext = 0;
  const lists = vi.fn();
  const client = {
    rpc: vi.fn(async (name: string) => {
      if (name !== 'list_items') return { data: null, error: null };
      lists();
      const snapshot = { items: items.map(id => ({ id, kind: 'text', title: id, preview: id, source_label: null,
        ready_at: '2026-12-12T00:00:00Z', stored_bytes: null })), next_cursor: null, revision };
      if (holdNext > 0) {
        holdNext -= 1;
        await new Promise<void>(resolve => held.push(resolve));
      }
      return { data: snapshot, error: null };
    }),
  };
  return {
    client: client as unknown as SupabaseClient,
    lists,
    write(next: string[]) { items = next; revision += 1; return revision; },
    holdNextList() { holdNext += 1; },
    releaseHeld() { held.shift()?.(); },
  };
}

function fakeLive() {
  let handlers: LiveHandlers | null = null;
  const closed = vi.fn();
  const source: LiveSource = { subscribe(next) { handlers = next; return { close: closed }; } };
  return {
    source, closed,
    ready() { act(() => handlers!.onStatus('ready')); },
    lost() { act(() => handlers!.onStatus('lost')); },
    change(revision: number | null) { act(() => handlers!.onChange(revision)); },
    raw: () => handlers!,
  };
}

function fakeEnvironment() {
  let visible = true;
  const wakes = new Set<() => void>();
  const timers = new Map<number, () => void>();
  let next = 1;
  const env: LiveEnvironment = {
    visible: () => visible,
    onWake(callback) { wakes.add(callback); return () => wakes.delete(callback); },
    setInterval(callback) { const id = next++; timers.set(id, callback); return id; },
    clearInterval(handle) { timers.delete(handle as number); },
  };
  return {
    env, timers,
    tick() { for (const callback of [...timers.values()]) callback(); },
    setVisible(value: boolean) { visible = value; for (const wake of [...wakes]) wake(); },
    wakeCount: () => wakes.size,
  };
}

/** 화면 목록의 제목들. */
const titles = () => screen.queryAllByRole('listitem').map(item => item.querySelector('strong')?.textContent);
const showsExactly = (expected: string[]) => waitFor(() => expect(titles()).toEqual(expected));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('열려 있는 다른 기기 화면에 실시간 반영', () => {
  it('첫 조회와 구독 사이에 저장한 항목도 구독이 성립하면 보인다', async () => {
    const server = fakeServer();
    const live = fakeLive();
    const env = fakeEnvironment();
    render(<Inbox client={server.client} sourceLabel={null} live={live.source} liveEnvironment={env.env} />);
    await waitFor(() => expect(server.lists).toHaveBeenCalledTimes(1));
    expect(titles()).toEqual([]);

    server.write(['첫 메모']);
    live.ready();
    await showsExactly(['첫 메모']);
  });

  it('같은 신호가 두 번 오거나 순서가 바뀌어도 최신 목록 한 벌만 남는다', async () => {
    const server = fakeServer();
    const live = fakeLive();
    const env = fakeEnvironment();
    render(<Inbox client={server.client} sourceLabel={null} live={live.source} liveEnvironment={env.env} />);
    live.ready();
    await waitFor(() => expect(server.lists).toHaveBeenCalledTimes(2));

    const second = server.write(['하나']);
    live.change(second);
    live.change(second);
    await showsExactly(['하나']);
    expect(server.lists).toHaveBeenCalledTimes(3);

    const third = server.write(['하나', '둘']);
    const fourth = server.write(['둘']);
    live.change(fourth);
    live.change(third);
    await waitFor(() => expect(server.lists).toHaveBeenCalledTimes(4));
    await showsExactly(['둘']);
  });

  it('겹친 조회에서 늦게 도착한 오래된 응답은 버린다', async () => {
    const server = fakeServer();
    const live = fakeLive();
    const env = fakeEnvironment();
    render(<Inbox client={server.client} sourceLabel={null} live={live.source} liveEnvironment={env.env} />);
    await waitFor(() => expect(server.lists).toHaveBeenCalledTimes(1));

    server.write(['예전']);
    server.holdNextList();
    live.change(null);
    await waitFor(() => expect(server.lists).toHaveBeenCalledTimes(2));
    const latest = server.write([]);
    live.change(latest);
    await waitFor(() => expect(server.lists).toHaveBeenCalledTimes(3));
    await act(async () => { server.releaseHeld(); });
    await new Promise(resolve => setTimeout(resolve, 0));
    await showsExactly([]);
  });

  it('연결을 잃은 동안 다른 기기에서 추가·삭제해도 다시 보이거나 재연결하면 서버 목록과 같아진다', async () => {
    const server = fakeServer();
    server.write(['남길 것', '지울 것']);
    const live = fakeLive();
    const env = fakeEnvironment();
    render(<Inbox client={server.client} sourceLabel={null} live={live.source} liveEnvironment={env.env} />);
    live.ready();
    await showsExactly(['남길 것', '지울 것']);

    live.lost();
    server.write(['남길 것', '새로 추가']);
    env.setVisible(false);
    expect(env.timers.size).toBe(0);
    const whileHidden = server.lists.mock.calls.length;
    env.tick();
    expect(server.lists.mock.calls.length).toBe(whileHidden);

    env.setVisible(true);
    await showsExactly(['남길 것', '새로 추가']);
    expect(env.timers.size).toBe(1);

    server.write(['새로 추가']);
    await act(async () => { env.tick(); });
    await showsExactly(['새로 추가']);

    live.ready();
    expect(env.timers.size).toBe(0);
  });

  it('화면이 사라지면(로그아웃·계정 전환) 구독과 폴링을 멈추고 더는 읽지 않는다', async () => {
    const server = fakeServer();
    const live = fakeLive();
    const env = fakeEnvironment();
    const view = render(<Inbox client={server.client} sourceLabel={null} live={live.source} liveEnvironment={env.env} />);
    live.lost();
    expect(env.timers.size).toBe(1);
    view.unmount();
    expect(live.closed).toHaveBeenCalledTimes(1);
    expect(env.timers.size).toBe(0);
    expect(env.wakeCount()).toBe(0);
    const before = server.lists.mock.calls.length;
    live.raw().onChange(99);
    live.raw().onStatus('ready');
    expect(server.lists.mock.calls.length).toBe(before);
  });
});

describe('Supabase 구독', () => {
  it('자기 계정의 inbox_versions 행만 걸러 구독하고 상태를 바꿔 알린다', () => {
    const calls: Array<{ topic: string; filter: unknown }> = [];
    let onPayload: ((payload: { new: unknown }) => void) | null = null;
    let onSystem: ((payload: unknown) => void) | null = null;
    let onStatus: ((status: string) => void) | null = null;
    const options: unknown[] = [];
    const removeChannel = vi.fn(async () => 'ok');
    const channel = {
      on(type: string, filter: unknown, callback: (payload: never) => void) {
        if (type === 'system') { onSystem = callback as (payload: unknown) => void; return channel; }
        calls[calls.length - 1].filter = filter;
        onPayload = callback as (payload: { new: unknown }) => void;
        return channel;
      },
      subscribe(callback: (status: string) => void) { onStatus = callback; return channel; },
    };
    const client = { channel: (topic: string, opts: unknown) => { calls.push({ topic, filter: null }); options.push(opts); return channel; }, removeChannel };
    const seen: Array<string | number | null> = [];
    const handle = supabaseLiveSource(client as unknown as SupabaseClient, USER_A).subscribe({
      onChange: revision => seen.push(revision),
      onStatus: status => seen.push(status),
    });
    expect(calls[0]).toEqual({ topic: `inbox-versions:${USER_A}`,
      filter: { event: '*', schema: 'public', table: 'inbox_versions', filter: `owner_id=eq.${USER_A}` } });
    expect(options[0]).toEqual({ config: { postgres_changes_options: { wait: true } } });
    onStatus!('SUBSCRIBED');
    onSystem!({ extension: 'postgres_changes', status: 'ok', message: 'Subscribed to PostgreSQL' });
    onSystem!({ extension: 'broadcast', status: 'ok' });
    onPayload!({ new: { owner_id: USER_A, revision: 7 } });
    onPayload!({ new: {} });
    onSystem!({ extension: 'postgres_changes', status: 'error' });
    onStatus!('CHANNEL_ERROR');
    handle.close();
    expect(seen).toEqual(['ready', 'ready', 7, null, 'lost', 'lost']);
    expect(removeChannel).toHaveBeenCalledWith(channel);
  });

  it('구독이 성립하기 전에 닫아도 타이머와 리스너가 남지 않는다', () => {
    const env = fakeEnvironment();
    const close = vi.fn();
    const stop = startLiveInbox({ subscribe: () => ({ close }) }, () => {}, env.env);
    stop();
    expect(close).toHaveBeenCalled();
    expect(env.wakeCount()).toBe(0);
    expect(env.timers.size).toBe(0);
  });
});
