// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Usage } from './Usage';
import { formatUsageBytes, type Usage as UsageData } from '../../../../packages/shared/src/inbox/usage';

// 하루 경계(UTC 0시)가 서울 09:00으로 보이는지 확인한다.
(globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.TZ = 'Asia/Seoul';
afterEach(() => cleanup());

const GiB = 1024 ** 3;
function usage(overrides: Partial<UsageData> = {}): UsageData {
  return {
    storage: { used: 300 * 1024 * 1024, limit: GiB },
    download: { used: 0, limit: 2 * GiB, resets_at: '2026-12-13T00:00:00+00:00' },
    ai: { used: 3, limit: 20, resets_at: '2026-12-13T00:00:00+00:00' },
    ...overrides,
  };
}

describe('사용량', () => {
  it('저장·받기 사용량과 한도를 사람이 읽는 단위로 보여 주고, AI는 켠 경우에만 보인다', async () => {
    const api = { getUsage: vi.fn(async () => usage()) };
    const view = render(<Usage api={api} showAi={false} />);
    expect(await screen.findByText('300 MiB / 1 GiB')).toBeTruthy();
    expect(screen.getByText('0 B / 2 GiB')).toBeTruthy();
    expect(screen.queryByText('오늘 AI 설명')).toBeNull();
    expect((screen.getByLabelText('저장 공간 사용률') as HTMLProgressElement).value).toBe(29);
    expect(screen.queryByRole('listitem')).toBeNull();
    view.unmount();

    render(<Usage api={api} showAi />);
    expect(await screen.findByText('3 / 20회')).toBeTruthy();
  });

  it('한도를 다 쓰면 이유와 다시 채워지는 시각을 보여 주고 새로고침으로 다시 읽는다', async () => {
    const api = {
      getUsage: vi.fn(async () => usage({
        storage: { used: GiB, limit: GiB },
        download: { used: 2 * GiB, limit: 2 * GiB, resets_at: '2026-12-13T00:00:00+00:00' },
        ai: { used: 20, limit: 20, resets_at: '2026-12-13T00:00:00+00:00' },
      })),
    };
    render(<Usage api={api} showAi />);
    expect(await screen.findByText('저장 공간이 가득 찼습니다. 지난 항목을 지우면 다시 보낼 수 있습니다.')).toBeTruthy();
    expect(screen.getByText('오늘 받기 한도를 다 썼습니다. 12월 13일 09:00부터 다시 받을 수 있습니다.')).toBeTruthy();
    expect(screen.getByText('오늘 AI 설명 한도를 다 썼습니다. 12월 13일 09:00부터 다시 요청할 수 있습니다.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '새로고침' }));
    await screen.findByRole('button', { name: '새로고침' });
    expect(api.getUsage).toHaveBeenCalledTimes(2);
  });

  it('읽지 못하면 이유를 보여 주고 다시 시도하면 읽는다', async () => {
    const api = {
      getUsage: vi.fn()
        .mockRejectedValueOnce(new Error('network'))
        .mockResolvedValueOnce(usage({ storage: { used: 1536, limit: GiB } })),
    };
    render(<Usage api={api} showAi={false} />);
    expect((await screen.findByRole('alert')).textContent).toBe('사용량을 불러오지 못했습니다. 다시 시도해 주세요.');
    fireEvent.click(screen.getByRole('button', { name: '새로고침' }));
    expect(await screen.findByText('1.5 KiB / 1 GiB')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('계정 연결이 바뀌면 늦게 온 이전 응답이 새 결과를 덮지 않는다', async () => {
    let resolveOld: (value: UsageData) => void = () => {};
    const oldApi = { getUsage: () => new Promise<UsageData>(resolve => { resolveOld = resolve; }) };
    const newApi = { getUsage: async () => usage({ storage: { used: 1536, limit: GiB } }) };
    const view = render(<Usage api={oldApi} showAi={false} />);
    view.rerender(<Usage api={newApi} showAi={false} />);
    expect(await screen.findByText('1.5 KiB / 1 GiB')).toBeTruthy();
    resolveOld(usage({ storage: { used: 0, limit: GiB } }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.getByText('1.5 KiB / 1 GiB')).toBeTruthy();
  });

  it('단위는 1024 기준으로 고른다', () => {
    expect([0, 1023, 1024, 1536, 20 * 1024 * 1024, GiB, 1.25 * GiB].map(formatUsageBytes))
      .toEqual(['0 B', '1023 B', '1 KiB', '1.5 KiB', '20 MiB', '1 GiB', '1.3 GiB']);
  });
});
