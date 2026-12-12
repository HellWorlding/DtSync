// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Jobs } from './Jobs';
import type { AgentDevice, DevicesApi } from '../../../../packages/shared/src/automation/devices';
import { describeJobsError, localInputToUtc, type JobAttempt, type JobsApi } from '../../../../packages/shared/src/automation/jobs';
import type { AgentJob } from '../../../../packages/shared/src/automation/jobStatus';

// 현지 시각 → UTC 변환이 실제로 일어나는지 보려고 UTC가 아닌 시간대에서 돌린다.
(globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.TZ = 'Asia/Seoul';
afterEach(() => cleanup());

const device = (extra: Partial<AgentDevice> = {}): AgentDevice => ({
  id: 'device-1', name: '가짜 맥북', created_at: '2026-12-12T00:00:00Z', last_seen_at: null, revoked_at: null,
  projects: [{ id: 'project-1', alias: 'dtsync', created_at: '2026-12-12T00:00:00Z' }, { id: 'project-2', alias: 'notes', created_at: '2026-12-12T00:00:00Z' }],
  ...extra,
});

let seq = 0;
const job = (extra: Partial<AgentJob> = {}): AgentJob => ({
  id: `job-${++seq}`, request_id: `req-${seq}`, device_id: 'device-1', project_id: 'project-1', provider: 'claude',
  prompt: '가짜 프롬프트: README 요약', session_id: null, status: 'queued', not_before: '2026-01-01T00:00:00Z',
  attempt_count: 0, cancel_requested: false, result_summary: null, error_code: null,
  created_at: new Date(Date.now() - seq * 1000).toISOString(), updated_at: '2026-01-01T00:00:00Z', started_at: null, finished_at: null,
  device_name: '가짜 맥북', project_alias: 'dtsync', ...extra,
});

function fakeApis(jobs: AgentJob[], devices: AgentDevice[] = [device()], overrides: Partial<JobsApi> = {}) {
  const api = {
    list: vi.fn(async () => jobs),
    schedule: vi.fn(async input => job({ prompt: input.prompt, project_id: input.projectId, not_before: input.notBefore ?? new Date().toISOString() })),
    cancel: vi.fn(async (id: string) => ({ ...jobs.find(item => item.id === id)!, status: 'canceled' as const })),
    resume: vi.fn(async (id: string) => ({ ...jobs.find(item => item.id === id)!, status: 'queued' as const })),
    attempts: vi.fn(async (): Promise<JobAttempt[]> => []),
    ...overrides,
  } satisfies JobsApi;
  const devicesApi: DevicesApi = { list: vi.fn(async () => devices), createCode: vi.fn(), revoke: vi.fn() };
  return { api, devicesApi };
}

describe('예약 작업', () => {
  it('맥·프로젝트·프롬프트를 골라 바로 예약하면 목록 맨 위에 보이고 입력이 비워진다', async () => {
    const { api, devicesApi } = fakeApis([]);
    render(<Jobs api={api} devicesApi={devicesApi} />);
    expect(await screen.findByText('예약한 작업이 없습니다.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('프로젝트'), { target: { value: 'project-2' } });
    fireEvent.change(screen.getByLabelText('프롬프트'), { target: { value: '설치 순서를 정리해 줘' } });
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    await waitFor(() => expect(api.schedule).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.schedule).mock.calls[0][0]).toMatchObject({ deviceId: 'device-1', projectId: 'project-2', prompt: '설치 순서를 정리해 줘', notBefore: null });
    expect(await screen.findByText('예약했습니다.')).toBeTruthy();
    expect((screen.getByLabelText('프롬프트') as HTMLTextAreaElement).value).toBe('');
  });

  it('연결이 끊겨 실패한 예약을 다시 보내면 같은 요청 ID를 쓰고, 성공 뒤에는 새 ID를 쓴다', async () => {
    const schedule = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementation(async input => job({ prompt: input.prompt }));
    const { api, devicesApi } = fakeApis([], [device()], { schedule });
    render(<Jobs api={api} devicesApi={devicesApi} />);
    await screen.findByText('예약한 작업이 없습니다.');
    fireEvent.change(screen.getByLabelText('프롬프트'), { target: { value: '첫 요청' } });
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    expect(await screen.findByText(/연결을 확인하고/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    await screen.findByText('예약했습니다.');
    fireEvent.change(screen.getByLabelText('프롬프트'), { target: { value: '둘째 요청' } });
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    await waitFor(() => expect(schedule).toHaveBeenCalledTimes(3));
    const ids = schedule.mock.calls.map(call => call[0].requestId);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('실패한 뒤 입력을 바꿔 보내면 새 요청 ID를 쓴다(앞의 예약이 대신 돌아오지 않게)', async () => {
    const schedule = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementation(async input => job({ prompt: input.prompt }));
    const { api, devicesApi } = fakeApis([], [device()], { schedule });
    render(<Jobs api={api} devicesApi={devicesApi} />);
    await screen.findByText('예약한 작업이 없습니다.');
    fireEvent.change(screen.getByLabelText('프롬프트'), { target: { value: '첫 요청' } });
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    await waitFor(() => expect(schedule).toHaveBeenCalledTimes(1));
    await screen.findByText(/연결을 확인하고/);
    fireEvent.change(screen.getByLabelText('프롬프트'), { target: { value: '고친 요청' } });
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    await waitFor(() => expect(schedule).toHaveBeenCalledTimes(2));
    await waitFor(() => expect((screen.getByRole('button', { name: '예약' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('프로젝트'), { target: { value: 'project-2' } });
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    await waitFor(() => expect(schedule).toHaveBeenCalledTimes(3));
    await waitFor(() => expect((screen.getByRole('button', { name: '예약' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    await screen.findByText('예약했습니다.');
    const ids = schedule.mock.calls.map(call => call[0].requestId);
    expect(new Set(ids.slice(0, 3)).size).toBe(3);
    expect(ids[3]).toBe(ids[2]);
    expect(schedule.mock.calls[3][0]).toMatchObject({ projectId: 'project-2', prompt: '고친 요청' });
  });

  it('누르는 동안에는 다시 보내지 않는다', async () => {
    let release!: (value: AgentJob) => void;
    const schedule = vi.fn(() => new Promise<AgentJob>(resolve => { release = resolve; }));
    const { api, devicesApi } = fakeApis([], [device()], { schedule });
    render(<Jobs api={api} devicesApi={devicesApi} />);
    await screen.findByText('예약한 작업이 없습니다.');
    fireEvent.change(screen.getByLabelText('프롬프트'), { target: { value: '한 번만' } });
    const form = screen.getByRole('button', { name: '예약' }).closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(schedule).toHaveBeenCalledTimes(1);
    release(job());
    await screen.findByText('예약했습니다.');
  });

  it('지정 시각은 현지 시각을 UTC로 바꿔 보내고, 지난 시각은 받지 않는다', async () => {
    const { api, devicesApi } = fakeApis([]);
    render(<Jobs api={api} devicesApi={devicesApi} />);
    await screen.findByText('예약한 작업이 없습니다.');
    fireEvent.change(screen.getByLabelText('프롬프트'), { target: { value: '나중에' } });
    fireEvent.click(screen.getByLabelText(/시각 지정/));
    fireEvent.change(screen.getByLabelText('실행 시각'), { target: { value: '2001-01-02T09:30' } });
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    expect(await screen.findByText(/지난 시각입니다/)).toBeTruthy();
    expect(api.schedule).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('실행 시각'), { target: { value: '2099-01-02T09:30' } });
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    await waitFor(() => expect(api.schedule).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.schedule).mock.calls[0][0].notBefore).toBe('2099-01-02T00:30:00.000Z');
  });

  it('응답을 잃은 예약은 지정 시각이 지난 뒤에도 같은 요청 ID로 다시 보낼 수 있다', async () => {
    const schedule = vi.fn<JobsApi['schedule']>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementation(async input => job({ prompt: input.prompt, not_before: input.notBefore }));
    const { api, devicesApi } = fakeApis([], [device()], { schedule });
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2099-01-02T00:29:00Z'));
    try {
      render(<Jobs api={api} devicesApi={devicesApi} />);
      await screen.findByText('예약한 작업이 없습니다.');
      fireEvent.change(screen.getByLabelText('프롬프트'), { target: { value: '곧 실행' } });
      fireEvent.click(screen.getByLabelText(/시각 지정/));
      fireEvent.change(screen.getByLabelText('실행 시각'), { target: { value: '2099-01-02T09:30' } });
      fireEvent.click(screen.getByRole('button', { name: '예약' }));
      await waitFor(() => expect(schedule).toHaveBeenCalledTimes(1));
      expect(await screen.findByRole('alert')).toBeTruthy();

      now.mockReturnValue(Date.parse('2099-01-02T00:31:00Z'));
      fireEvent.click(screen.getByRole('button', { name: '예약' }));
      await screen.findByText('예약했습니다.');
      expect(schedule).toHaveBeenCalledTimes(2);
      expect(schedule.mock.calls[1]![0].requestId).toBe(schedule.mock.calls[0]![0].requestId);

      // 입력이 바뀐 새 요청이면 지난 시각을 받지 않는다.
      fireEvent.change(screen.getByLabelText('프롬프트'), { target: { value: '다른 요청' } });
      fireEvent.click(screen.getByLabelText(/시각 지정/));
      fireEvent.change(screen.getByLabelText('실행 시각'), { target: { value: '2099-01-02T09:30' } });
      fireEvent.click(screen.getByRole('button', { name: '예약' }));
      expect(await screen.findByText(/지난 시각입니다/)).toBeTruthy();
      expect(schedule).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('맥 연결 대기·해제 시각 불명·결과를 상태별로 보인다', async () => {
    const { api, devicesApi } = fakeApis([
      job({ status: 'queued', not_before: '2026-01-01T00:00:00Z' }),
      job({ status: 'waiting_limit', not_before: null, attempt_count: 1, error_code: 'USAGE_LIMIT' }),
      job({ status: 'succeeded', attempt_count: 1, result_summary: '가짜 결과 세 줄', finished_at: '2026-12-12T01:00:00Z' }),
      job({ status: 'failed', attempt_count: 1, error_code: 'AUTH_EXPIRED' }),
    ]);
    render(<Jobs api={api} devicesApi={devicesApi} />);
    expect(await screen.findByText('가짜 맥북 연결 대기')).toBeTruthy();
    expect(screen.getByText('해제 시각을 알 수 없어 재개를 기다립니다.')).toBeTruthy();
    expect(screen.getByText('가짜 결과 세 줄')).toBeTruthy();
    expect(screen.getByText(/CLI 로그인이 만료/)).toBeTruthy();
  });

  it('기다리는 작업을 취소하고, 이미 끝난 작업은 취소하지 않았다고 알린다', async () => {
    const queued = job({ status: 'queued' });
    const running = job({ status: 'running', attempt_count: 1, started_at: '2026-12-12T00:00:00Z' });
    const cancel = vi.fn(async (id: string) => id === queued.id ? { ...queued, status: 'canceled' as const } : { ...running, status: 'succeeded' as const });
    const { api, devicesApi } = fakeApis([queued, running], [device()], { cancel });
    render(<Jobs api={api} devicesApi={devicesApi} />);
    const rows = await screen.findAllByRole('listitem');
    fireEvent.click(within(rows[0]).getByRole('button', { name: '취소' }));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith(queued.id));
    fireEvent.click(within(screen.getAllByRole('listitem').find(row => row.textContent?.includes('실행 중'))!).getByRole('button', { name: '취소' }));
    expect(await screen.findByText('이미 끝난 작업이라 취소하지 않았습니다.')).toBeTruthy();
  });

  it('확인 필요 작업은 실행 기록을 연 뒤에만 다시 실행할 수 있다', async () => {
    const review = job({ status: 'needs_review', attempt_count: 1, error_code: 'LEASE_LOST' });
    const attempts = vi.fn(async (): Promise<JobAttempt[]> => [{
      attempt_no: 1, status: 'lost', device_name: '가짜 맥북', leased_at: '2026-12-12T00:00:00Z',
      started_at: '2026-12-12T00:00:05Z', finished_at: '2026-12-12T00:05:00Z', error_code: 'LEASE_LOST',
    }]);
    const { api, devicesApi } = fakeApis([review], [device()], { attempts });
    render(<Jobs api={api} devicesApi={devicesApi} />);
    const again = await screen.findByRole('button', { name: '다시 실행' });
    expect((again as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '실행 기록' }));
    expect(await screen.findByText(/연결 끊김\(실행 여부 모름\)/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '다시 실행' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '다시 실행' }));
    await waitFor(() => expect(api.resume).toHaveBeenCalledWith(review.id));
  });

  it('예약 전에 시작한 다시 읽기가 늦게 와도 방금 예약한 작업을 지우지 않는다', async () => {
    let release: (jobs: AgentJob[]) => void = () => undefined;
    const scheduled = job({ prompt: '늦은 응답 뒤에도 남아야 하는 예약' });
    const list = vi.fn()
      .mockResolvedValueOnce([])
      .mockImplementationOnce(() => new Promise<AgentJob[]>(resolve => { release = resolve; }))
      .mockResolvedValue([scheduled]);
    const { api, devicesApi } = fakeApis([], [device()], { list, schedule: vi.fn(async () => scheduled) });
    render(<Jobs api={api} devicesApi={devicesApi} />);
    expect(await screen.findByText('예약한 작업이 없습니다.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '새로 고침' })); // 응답이 걸린 채 남는다
    fireEvent.change(screen.getByLabelText('프롬프트'), { target: { value: scheduled.prompt } });
    fireEvent.click(screen.getByRole('button', { name: '예약' }));
    expect(await screen.findByText(scheduled.prompt)).toBeTruthy();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    release([]);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(screen.getByText(scheduled.prompt)).toBeTruthy();
    expect(screen.queryByText('예약한 작업이 없습니다.')).toBeNull();
  });

  it('실행 기록을 연 뒤 작업이 확인 필요로 바뀌면 기록을 다시 읽은 뒤에만 다시 실행할 수 있다', async () => {
    const running = job({ status: 'running', attempt_count: 1 });
    const review = { ...running, status: 'needs_review' as const, error_code: 'LEASE_LOST' };
    const list = vi.fn().mockResolvedValueOnce([running]).mockResolvedValue([review]);
    const attempt = (status: JobAttempt['status']): JobAttempt => ({
      attempt_no: 1, status, device_name: '가짜 맥북', leased_at: '2026-12-12T00:00:00Z',
      started_at: '2026-12-12T00:00:05Z', finished_at: status === 'running' ? null : '2026-12-12T00:05:00Z', error_code: status === 'lost' ? 'LEASE_LOST' : null,
    });
    let releaseSecond: (value: JobAttempt[]) => void = () => undefined;
    const attempts = vi.fn()
      .mockResolvedValueOnce([attempt('running')])
      .mockImplementationOnce(() => new Promise<JobAttempt[]>(resolve => { releaseSecond = resolve; }));
    const { api, devicesApi } = fakeApis([running], [device()], { list, attempts });
    render(<Jobs api={api} devicesApi={devicesApi} pollMs={20} />);
    fireEvent.click(await screen.findByRole('button', { name: '실행 기록' }));
    expect(await screen.findByText(/1회 · 실행 중/)).toBeTruthy();
    // 다음 주기에 확인 필요로 바뀐다. 앞서 읽은 기록(실행 중)으로는 다시 실행할 수 없다.
    const again = await screen.findByRole('button', { name: '다시 실행' });
    expect((again as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/1회 · 실행 중/)).toBeNull();
    await waitFor(() => expect(attempts).toHaveBeenCalledTimes(2));
    releaseSecond([attempt('lost')]);
    expect(await screen.findByText(/연결 끊김\(실행 여부 모름\)/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '다시 실행' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('진행 중인 작업이 있을 때만 주기적으로 다시 읽는다', async () => {
    const quiet = fakeApis([job({ status: 'succeeded', attempt_count: 1 })]);
    render(<Jobs api={quiet.api} devicesApi={quiet.devicesApi} pollMs={20} />);
    await screen.findByText('완료');
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(quiet.api.list).toHaveBeenCalledTimes(1);
    cleanup();
    const busy = fakeApis([job({ status: 'running', attempt_count: 1 })]);
    render(<Jobs api={busy.api} devicesApi={busy.devicesApi} pollMs={20} />);
    await waitFor(() => expect(vi.mocked(busy.api.list).mock.calls.length).toBeGreaterThan(2));
  });

  it('맥이나 프로젝트가 없으면 예약 대신 준비 방법을 알린다', async () => {
    const { api, devicesApi } = fakeApis([], [device({ projects: [] }), device({ id: 'device-2', revoked_at: '2026-12-12T00:00:00Z' })]);
    render(<Jobs api={api} devicesApi={devicesApi} />);
    expect(await screen.findByText(/먼저 맥을 등록하고/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '예약' })).toBeNull();
  });

  it('시각 변환과 오류 문구', () => {
    expect(localInputToUtc('2026-02-30T10:00')).toBeNull();
    expect(localInputToUtc('2026-12-12 10:00')).toBeNull();
    expect(localInputToUtc('2026-12-12T10:00')).toBe('2026-12-12T01:00:00.000Z');
    expect(describeJobsError({ message: 'DEVICE_NOT_FOUND' })).toContain('해지');
    expect(describeJobsError({ message: 'NOT_FOUND' })).toContain('작업을 찾을 수 없습니다');
    expect(describeJobsError({ message: 'TOO_MANY_JOBS' })).toContain('100건');
  });
});
