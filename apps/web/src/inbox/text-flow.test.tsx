// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Inbox } from './Inbox';

type Call = { name: string; args: Record<string, unknown> };

/** 가상 데이터만 쓰는 RPC 흉내. send_text 응답은 테스트가 정한다. */
function fakeClient(sendResults: Array<'fail' | 'ok' | Promise<void>>) {
  const calls: Call[] = [];
  const stored: Array<{ id: string; body: string }> = [];
  const client = {
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === 'send_text') {
        const next = sendResults.shift() ?? 'ok';
        if (next instanceof Promise) await next;
        else if (next === 'fail') return { data: null, error: { message: 'Failed to fetch' } };
        if (!stored.some(row => row.id === args.p_request_id)) stored.push({ id: String(args.p_request_id), body: String(args.p_body) });
        return { data: { id: args.p_request_id, state: 'ready', revision: stored.length }, error: null };
      }
      if (name === 'list_items') {
        return { data: { items: stored.map(row => ({
          id: row.id, kind: 'text', title: row.body.split('\n').find(line => line.trim()) ?? '', preview: row.body,
          source_label: null, ready_at: '2026-12-12T00:00:00Z', stored_bytes: null,
        })), next_cursor: null, revision: stored.length }, error: null };
      }
      if (name === 'get_item') {
        const row = stored.find(candidate => candidate.id === args.p_id);
        return { data: { id: row?.id, kind: 'text', title: null, body: row?.body ?? null, source_label: null, ready_at: '2026-12-12T00:00:00Z' }, error: null };
      }
      return { data: { id: args.p_id, state: 'deleted' }, error: null };
    }),
  };
  const sends = () => calls.filter(call => call.name === 'send_text');
  return { client: client as unknown as SupabaseClient, sends, stored };
}

const draftBox = () => screen.getByLabelText('텍스트 보내기') as HTMLTextAreaElement;
const sendButton = () => screen.getByRole('button', { name: /보내기|보내는 중/ });
const sample = '  한글\n\n    npm run dev\n';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('텍스트 보내기 흐름', () => {
  it('실패하면 초안을 남기고 재시도에 같은 요청 키를 쓴다', async () => {
    const { client, sends, stored } = fakeClient(['fail', 'ok']);
    render(<Inbox client={client} sourceLabel="맥북" />);
    fireEvent.change(draftBox(), { target: { value: sample } });
    fireEvent.click(sendButton());
    await screen.findByRole('alert');
    expect(draftBox().value).toBe(sample);
    fireEvent.click(sendButton());
    await screen.findByText('저장했습니다.');
    expect(sends()).toHaveLength(2);
    expect(sends()[0].args.p_request_id).toBe(sends()[1].args.p_request_id);
    expect(sends()[1].args).toMatchObject({ p_body: sample, p_source_label: '맥북' });
    expect(stored).toHaveLength(1);
    expect(draftBox().value).toBe('');
  });

  it('실패한 초안을 고쳐 보내면 새 요청이다', async () => {
    const { client, sends } = fakeClient(['fail', 'ok']);
    render(<Inbox client={client} sourceLabel={null} />);
    fireEvent.change(draftBox(), { target: { value: '가상 메모' } });
    fireEvent.click(sendButton());
    await screen.findByRole('alert');
    fireEvent.change(draftBox(), { target: { value: '가상 메모 수정' } });
    fireEvent.click(sendButton());
    await screen.findByText('저장했습니다.');
    expect(sends()[0].args.p_request_id).not.toBe(sends()[1].args.p_request_id);
  });

  it('전송 중 중복 클릭은 한 번만 보낸다', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { client, sends } = fakeClient([gate]);
    render(<Inbox client={client} sourceLabel={null} />);
    fireEvent.change(draftBox(), { target: { value: '가상 메모' } });
    const form = draftBox().closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(sends()).toHaveLength(1));
    await act(async () => { release(); await gate; });
    await screen.findByText('저장했습니다.');
    expect(sends()).toHaveLength(1);
  });

  it('클립보드 권한이 거절되면 선택할 수 있는 원문을 보여 준다', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: () => Promise.reject(new Error('denied')) } });
    const { client } = fakeClient(['ok']);
    render(<Inbox client={client} sourceLabel={null} />);
    fireEvent.change(draftBox(), { target: { value: sample } });
    fireEvent.click(sendButton());
    fireEvent.click(await screen.findByRole('button', { name: '복사' }));
    const fallback = await screen.findByLabelText('직접 선택해서 복사해 주세요') as HTMLTextAreaElement;
    expect(fallback.value).toBe(sample);
  });

  it('다른 계정 화면으로 바뀌면 실패한 초안이 사라진다', async () => {
    const { client } = fakeClient(['fail']);
    const view = render(<Inbox key="user-a" client={client} sourceLabel={null} />);
    fireEvent.change(draftBox(), { target: { value: '가상 비밀 아님' } });
    fireEvent.click(sendButton());
    await screen.findByRole('alert');
    view.rerender(<Inbox key="user-b" client={fakeClient([]).client} sourceLabel={null} />);
    expect(draftBox().value).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
