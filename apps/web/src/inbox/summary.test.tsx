// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SummaryAction } from './SummaryAction';
import { InboxList } from './InboxList';
import type { SummaryApi, SummaryJob } from '../../../../packages/shared/src/inbox/summary';
import { createSummaryApi } from '../../../../packages/shared/src/inbox/summary';

const job = (status: SummaryJob['status'], extra: Partial<SummaryJob> = {}): SummaryJob => ({
  job_id: 'job-1', item_id: 'item-1', status, title: null, summary: null, tags: [],
  model_id: null, error_code: null, updated_at: '2026-12-12T00:00:00Z', ...extra,
});

/** 가짜 작업 응답. get이 돌려줄 상태를 차례로 꺼낸다. */
function fakeApi(states: Array<SummaryJob | null>, requested: SummaryJob | Error = job('queued')) {
  const api = {
    request: vi.fn(async () => { if (requested instanceof Error) throw requested; return requested; }),
    get: vi.fn(async () => (states.length > 1 ? states.shift() : states[0]) ?? null),
  } satisfies SummaryApi;
  return api;
}

afterEach(() => cleanup());

describe('설명 요청', () => {
  it('원문 전송을 확인하기 전에는 요청하지 않는다', async () => {
    const api = fakeApi([null]);
    render(<SummaryAction itemId="item-1" api={api} pollMs={5} />);
    fireEvent.click(await screen.findByRole('button', { name: '설명 만들기' }));
    expect(screen.getByText(/외부 AI 모델로 전송됩니다/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    expect(api.request).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '설명 만들기' })).toBeTruthy();
  });

  it('대기 중이면 상태를 다시 읽고, 성공하면 제목·설명·태그를 보여준다', async () => {
    const done = job('succeeded', { title: '가짜 회의 정리', summary: '세 줄 요약입니다.', tags: ['회의', '메모'], model_id: 'fake' });
    const api = fakeApi([null, job('running'), done]);
    render(<SummaryAction itemId="item-1" api={api} pollMs={5} />);
    fireEvent.click(await screen.findByRole('button', { name: '설명 만들기' }));
    fireEvent.click(screen.getByRole('button', { name: '보내고 설명 만들기' }));
    expect(await screen.findByText('설명을 만드는 중입니다…')).toBeTruthy();
    expect(await screen.findByText('가짜 회의 정리')).toBeTruthy();
    expect(screen.getByText('세 줄 요약입니다.')).toBeTruthy();
    expect(screen.getByText('회의')).toBeTruthy();
    expect(api.request).toHaveBeenCalledTimes(1);
    expect(api.request).toHaveBeenCalledWith('item-1');
    expect(screen.queryByRole('button', { name: '설명 만들기' })).toBeNull();
  });

  it('실패하면 알리고 다시 요청할 수 있다', async () => {
    const api = fakeApi([job('failed', { error_code: 'FAKE_TIMEOUT' })]);
    render(<SummaryAction itemId="item-1" api={api} pollMs={5} />);
    expect(await screen.findByText('설명을 만들지 못했습니다.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '다시 요청' }));
    fireEvent.click(screen.getByRole('button', { name: '보내고 설명 만들기' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('설명을 만드는 중입니다…')).toBeTruthy();
  });

  it('실패 이유를 사용자 문구로 보여준다', async () => {
    const api = fakeApi([job('failed', { error_code: 'BUDGET_EXHAUSTED' })]);
    render(<SummaryAction itemId="item-1" api={api} pollMs={5} />);
    expect(await screen.findByText('오늘 만들 수 있는 설명을 다 썼습니다. 내일 다시 요청해 주세요.')).toBeTruthy();
    expect(screen.getByRole('button', { name: '다시 요청' })).toBeTruthy();
  });

  it('늦게 온 첫 조회가 새 요청의 상태를 덮지 않는다', async () => {
    let releaseFirst: (value: SummaryJob | null) => void = () => {};
    const done = job('succeeded', { title: '늦은 조회 뒤 결과', summary: '설명입니다.', model_id: 'fake' });
    let calls = 0;
    const api = {
      request: vi.fn(async () => job('queued')),
      get: vi.fn(() => {
        calls += 1;
        if (calls === 1) return new Promise<SummaryJob | null>(resolve => { releaseFirst = resolve; });
        return Promise.resolve(done);
      }),
    } satisfies SummaryApi;
    render(<SummaryAction itemId="item-1" api={api} pollMs={5} />);
    fireEvent.click(screen.getByRole('button', { name: '설명 만들기' }));
    fireEvent.click(screen.getByRole('button', { name: '보내고 설명 만들기' }));
    expect(await screen.findByText('설명을 만드는 중입니다…')).toBeTruthy();
    releaseFirst(job('failed', { error_code: 'FAKE_OLD' }));
    expect(await screen.findByText('늦은 조회 뒤 결과')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '다시 요청' })).toBeNull();
  });

  it('요청이 거절되면 이유를 보여준다', async () => {
    const api = fakeApi([null], Object.assign(new Error('NOT_FOUND'), { message: 'NOT_FOUND' }));
    render(<SummaryAction itemId="item-1" api={api} pollMs={5} />);
    fireEvent.click(await screen.findByRole('button', { name: '설명 만들기' }));
    fireEvent.click(screen.getByRole('button', { name: '보내고 설명 만들기' }));
    expect(await screen.findByText('항목을 찾을 수 없습니다. 목록을 새로고침해 주세요.')).toBeTruthy();
  });

  it('목록에서는 텍스트에만 붙고, 기능이 꺼져 있으면 보이지 않으며 복사는 그대로 된다', async () => {
    const items = [
      { id: 't1', kind: 'text' as const, title: '가짜 메모', preview: '가짜 메모', source_label: null, ready_at: '2026-12-12T00:00:00Z', stored_bytes: null },
      { id: 'f1', kind: 'file' as const, title: 'fake.txt', preview: null, source_label: null, ready_at: '2026-12-12T00:00:00Z', stored_bytes: 3 },
    ];
    const onCopy = vi.fn();
    const { rerender } = render(<InboxList items={items} loading={false} fallback={null} onCopy={onCopy} onDelete={() => {}} />);
    expect(screen.queryByRole('button', { name: '설명 만들기' })).toBeNull();
    const api = fakeApi([job('running')]);
    rerender(<InboxList items={items} loading={false} fallback={null} onCopy={onCopy} onDelete={() => {}} summary={api} />);
    expect(await screen.findByText('설명을 만드는 중입니다…')).toBeTruthy();
    expect(screen.getAllByText('설명을 만드는 중입니다…')).toHaveLength(1);
    expect(api.get).toHaveBeenCalledWith('t1');
    expect(api.get).not.toHaveBeenCalledWith('f1');
    fireEvent.click(screen.getByRole('button', { name: '복사' }));
    expect(onCopy).toHaveBeenCalledWith('t1');
  });

  it('RPC 이름과 인자를 계약대로 쓴다', async () => {
    const rpc = vi.fn(async (name: string) => ({ data: name === 'get_summary' ? null : job('queued'), error: null }));
    const api = createSummaryApi({ rpc } as unknown as SupabaseClient);
    expect(await api.get('item-1')).toBeNull();
    expect((await api.request('item-1')).status).toBe('queued');
    expect(rpc).toHaveBeenNthCalledWith(1, 'get_summary', { p_item_id: 'item-1' });
    expect(rpc).toHaveBeenNthCalledWith(2, 'request_summary', { p_item_id: 'item-1' });
  });
});
