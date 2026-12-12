// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Devices } from './Devices';
import type { AgentDevice, DevicesApi } from '../../../../packages/shared/src/automation/devices';

afterEach(() => cleanup());

const device = (extra: Partial<AgentDevice> = {}): AgentDevice => ({
  id: 'device-1', name: '가짜 맥북', created_at: '2026-12-12T00:00:00Z', last_seen_at: null, revoked_at: null,
  projects: [{ id: 'project-1', alias: 'dtsync', created_at: '2026-12-12T00:00:00Z' }], ...extra,
});

function fakeApi(devices: AgentDevice[], overrides: Partial<DevicesApi> = {}) {
  return {
    list: vi.fn(async () => devices),
    createCode: vi.fn(async () => ({ code: 'ABCD-EFGH-JKMN', expires_at: '2026-12-12T00:10:00Z' })),
    revoke: vi.fn(async (id: string) => ({ ...devices.find(d => d.id === id)!, revoked_at: '2026-12-12T00:05:00Z' })),
    ...overrides,
  } satisfies DevicesApi;
}

describe('실행 기기', () => {
  it('등록 코드를 만들어 맥에서 칠 명령과 함께 보여 준다', async () => {
    const api = fakeApi([]);
    render(<Devices api={api} />);
    expect(await screen.findByText('등록한 맥이 없습니다.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '등록 코드 만들기' }));
    expect(await screen.findByText('dtsync-agent pair ABCD-EFGH-JKMN')).toBeTruthy();
    expect(screen.getByText(/한 번만 쓸 수 있습니다/)).toBeTruthy();
  });

  it('기기와 프로젝트 별칭을 보이고, 확인한 뒤에만 해지한다', async () => {
    const api = fakeApi([device()]);
    render(<Devices api={api} />);
    expect(within(await screen.findByRole('list', { name: '가짜 맥북 프로젝트' })).getByText('dtsync')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '가짜 맥북 해지' }));
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    expect(api.revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '가짜 맥북 해지' }));
    fireEvent.click(screen.getByRole('button', { name: '해지' }));
    await waitFor(() => expect(api.revoke).toHaveBeenCalledWith('device-1'));
    expect(await screen.findByText(/해지됨/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '가짜 맥북 해지' })).toBeNull();
  });

  it('코드가 너무 많으면 이유를 알려 준다', async () => {
    const api = fakeApi([], { createCode: vi.fn(async () => { throw Object.assign(new Error('TOO_MANY_CODES'), { message: 'TOO_MANY_CODES' }); }) });
    render(<Devices api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: '등록 코드 만들기' }));
    expect(await screen.findByText(/쓰지 않은 등록 코드가 셋/)).toBeTruthy();
  });
});
