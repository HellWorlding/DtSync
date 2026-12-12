// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Inbox } from './Inbox';
import type { LiveEnvironment, LiveHandlers, LiveSource } from './live';

interface Row { id: string; title: string; body: string; at: number }
interface Call { q: string | null; cursor: { ready_at: string; id: string } | null; limit: number; release?: () => void }

/** 가상 서버: list_items의 q·cursor·limit 계약(PR-03)을 메모리에서 흉내 낸다. 응답을 붙잡아 늦게 보낼 수 있다. */
function fakeServer(rows: Row[]) {
  let revision = 1;
  const calls: Call[] = [];
  const holds: Array<(call: Call) => boolean> = [];
  const client = {
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'delete_item') return { data: null, error: null };
      if (name !== 'list_items') return { data: null, error: null };
      const call: Call = { q: args.p_q as string | null, cursor: args.p_cursor as Call['cursor'], limit: args.p_limit as number };
      calls.push(call);
      // 서버는 요청을 받은 시점의 목록으로 답한다.
      const needle = call.q?.toLowerCase() ?? '';
      const matched = rows
        .filter(row => !needle || row.title.toLowerCase().includes(needle) || row.body.toLowerCase().includes(needle))
        .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
        .filter(row => !call.cursor || row.at < Date.parse(call.cursor.ready_at)
          || (row.at === Date.parse(call.cursor.ready_at) && row.id < call.cursor.id));
      const page = matched.slice(0, call.limit);
      const snapshot = {
        items: page.map(row => ({ id: row.id, kind: 'text', title: row.title, preview: row.body, source_label: null,
          ready_at: new Date(row.at).toISOString(), stored_bytes: null })),
        next_cursor: matched.length > call.limit
          ? { ready_at: new Date(page.at(-1)!.at).toISOString(), id: page.at(-1)!.id } : null,
        revision,
      };
      const hold = holds.findIndex(test => test(call));
      if (hold >= 0) {
        holds.splice(hold, 1);
        await new Promise<void>(resolve => { call.release = resolve; });
      }
      return { data: snapshot, error: null };
    }),
  };
  return {
    client: client as unknown as SupabaseClient, calls,
    hold(test: (call: Call) => boolean) { holds.push(test); },
    remove(id: string) { rows.splice(rows.findIndex(row => row.id === id), 1); revision += 1; return revision; },
    add(row: Row) { rows.push(row); revision += 1; return revision; },
  };
}

function rowsOf(count: number, make: (index: number) => Pick<Row, 'title' | 'body'>): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `id-${String(index).padStart(3, '0')}`, at: Date.UTC(2026, 11, 1) + index * 60_000, ...make(index),
  }));
}

function quietLive() {
  let handlers: LiveHandlers | null = null;
  const source: LiveSource = { subscribe(next) { handlers = next; return { close() {} }; } };
  const env: LiveEnvironment = { visible: () => true, onWake: () => () => {}, setInterval: () => 0, clearInterval: () => {} };
  return { source, env, change: (revision: number) => act(() => handlers!.onChange(revision)) };
}

const titles = () => screen.queryAllByRole('listitem').map(item => item.querySelector('strong')?.textContent ?? '');
const search = (value: string) => fireEvent.change(screen.getByLabelText('검색'), { target: { value } });
const more = () => screen.getByRole('button', { name: '더 보기' });

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('검색과 더 보기', () => {
  it('35개 중 첫 30개를 보이고 더 보기로 나머지 5개를 겹치지 않게 붙인다', async () => {
    const server = fakeServer(rowsOf(35, index => ({ title: `메모 ${index}`, body: `본문 ${index}` })));
    render(<Inbox client={server.client} sourceLabel={null} />);
    await waitFor(() => expect(titles()).toHaveLength(30));
    expect(titles()[0]).toBe('메모 34');
    fireEvent.click(more());
    await waitFor(() => expect(titles()).toHaveLength(35));
    expect(new Set(titles()).size).toBe(35);
    expect(titles().at(-1)).toBe('메모 0');
    expect(screen.queryByRole('button', { name: '더 보기' })).toBeNull();
  });

  it('한글 부분 문자열과 기호로 제목·본문을 찾고, 검색 안에서도 다음 쪽을 연다', async () => {
    const server = fakeServer(rowsOf(70, index => index % 2 === 0
      ? { title: `주간 회의록 ${index}`, body: `진행률 100%_완료 [${index}]` }
      : { title: `장보기 ${index}`, body: '우유, 계란' }));
    render(<Inbox client={server.client} sourceLabel={null} />);
    await waitFor(() => expect(titles()).toHaveLength(30));

    search('회의');
    await screen.findByRole('heading', { name: '검색 결과' });
    await waitFor(() => expect(titles()).toHaveLength(30));
    expect(titles().every(title => title.startsWith('주간 회의록'))).toBe(true);
    fireEvent.click(more());
    await waitFor(() => expect(titles()).toHaveLength(35));
    expect(server.calls.at(-1)).toMatchObject({ q: '회의' });

    search('100%_완료');
    await waitFor(() => expect(server.calls.at(-1)?.q).toBe('100%_완료'));
    await waitFor(() => expect(titles()).toHaveLength(30));
    expect(titles().every(title => title.startsWith('주간 회의록'))).toBe(true);
    // 기호는 그대로 문자로 찾는다. '%'나 '_'가 아무 글자나 뜻하지 않는다.
    search('0%_완');
    await waitFor(() => expect(server.calls.at(-1)?.q).toBe('0%_완'));
    await waitFor(() => expect(titles()).toHaveLength(30));

    search('없는말');
    await screen.findByText('‘없는말’와 맞는 항목이 없습니다.');
    fireEvent.click(screen.getByRole('button', { name: '검색 지우기' }));
    await waitFor(() => expect(titles()[0]).toBe('장보기 69'));
  });

  it('검색어를 빠르게 바꾸고 이전 응답이 늦게 와도 현재 검색만 보인다', async () => {
    const server = fakeServer(rowsOf(4, index => ({ title: ['가방', '가나다', '나비', '가나'][index], body: '' })));
    render(<Inbox client={server.client} sourceLabel={null} />);
    await waitFor(() => expect(titles()).toHaveLength(4));

    server.hold(call => call.q === '가');
    search('가');
    await waitFor(() => expect(server.calls.at(-1)?.q).toBe('가'));
    search('가나');
    await waitFor(() => expect(titles()).toEqual(['가나', '가나다']));
    await act(async () => { server.calls.find(call => call.q === '가')!.release!(); });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(titles()).toEqual(['가나', '가나다']);
  });

  it('더 보기를 읽는 사이 검색어를 바꾸면 늦게 온 이전 목록의 다음 쪽을 붙이지 않는다', async () => {
    const server = fakeServer(rowsOf(35, index => ({ title: `메모 ${index}`, body: index === 34 ? '찾는 말' : '' })));
    render(<Inbox client={server.client} sourceLabel={null} />);
    await waitFor(() => expect(titles()).toHaveLength(30));

    server.hold(call => call.cursor !== null);
    fireEvent.click(more());
    await waitFor(() => expect(server.calls.at(-1)?.cursor).not.toBeNull());
    const held = server.calls.at(-1)!;
    search('찾는 말');
    await waitFor(() => expect(titles()).toEqual(['메모 34']));
    await act(async () => { held.release!(); });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(titles()).toEqual(['메모 34']);
  });

  it('더 보기를 읽는 중에 삭제 신호가 오면 없어진 행이 되살아나지 않는다', async () => {
    const server = fakeServer(rowsOf(35, index => ({ title: `메모 ${index}`, body: '' })));
    const live = quietLive();
    render(<Inbox client={server.client} sourceLabel={null} live={live.source} liveEnvironment={live.env} />);
    await waitFor(() => expect(titles()).toHaveLength(30));

    server.hold(call => call.cursor !== null);
    fireEvent.click(more());
    await waitFor(() => expect(server.calls.at(-1)?.cursor).not.toBeNull());
    const held = server.calls.at(-1)!;
    // 둘째 쪽에 있던 '메모 2'를 다른 기기에서 지웠다.
    live.change(server.remove('id-002'));
    await waitFor(() => expect(server.calls.length).toBeGreaterThanOrEqual(3));
    await act(async () => { held.release!(); });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(titles()).not.toContain('메모 2');
    expect(titles()).toHaveLength(30);

    fireEvent.click(more());
    await waitFor(() => expect(titles()).toHaveLength(34));
    expect(titles()).not.toContain('메모 2');
  });

  it('신호가 오기 전에 더 보기 응답이 새 revision이면 붙이지 않고 첫 쪽부터 다시 읽는다', async () => {
    const server = fakeServer(rowsOf(35, index => ({ title: `메모 ${index}`, body: '' })));
    render(<Inbox client={server.client} sourceLabel={null} />);
    await waitFor(() => expect(titles()).toHaveLength(30));

    server.remove('id-003');
    server.add({ id: 'id-999', title: '새 메모', body: '', at: Date.UTC(2026, 11, 2) });
    fireEvent.click(more());
    await waitFor(() => expect(titles()[0]).toBe('새 메모'));
    expect(titles()).toHaveLength(30);
    expect(titles()).not.toContain('메모 3');
    expect(new Set(titles()).size).toBe(titles().length);
  });
});
