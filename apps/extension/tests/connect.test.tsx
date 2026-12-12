import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Session } from '@supabase/supabase-js';
import { ConnectError } from '../src/auth';
import { ConnectPage } from '../entrypoints/connect/App';

afterEach(cleanup);

const session = { user: { id: 'user-a', email: 'pr12-a@example.test' } } as Session;

describe('연결 탭', () => {
  it('열리자마자 한 번만 연결을 시작하고, 끝나면 계정을 보여 준다', async () => {
    let finish: (value: Session) => void = () => undefined;
    const connect = vi.fn(() => new Promise<Session>(resolve => { finish = resolve; }));
    const onDone = vi.fn();
    render(<StrictMode><ConnectPage connect={connect} onDone={onDone} /></StrictMode>);
    expect(screen.getByRole('status').textContent).toContain('웹 창에서 연결을 확인');
    expect(connect).toHaveBeenCalledTimes(1);
    finish(session);
    expect(await screen.findByText(/pr12-a@example.test 계정으로 연결했습니다/)).toBeTruthy();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('실패하면 이유를 보이고 다시 연결할 수 있다', async () => {
    const connect = vi.fn()
      .mockRejectedValueOnce(new ConnectError('denied'))
      .mockResolvedValueOnce(session);
    const onDone = vi.fn();
    render(<ConnectPage connect={connect} onDone={onDone} />);
    expect((await screen.findByRole('alert')).textContent).toBe('웹에서 연결을 취소했습니다.');
    expect(onDone).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '다시 연결' }));
    expect(await screen.findByText(/연결했습니다/)).toBeTruthy();
    expect(connect).toHaveBeenCalledTimes(2);
  });
});
