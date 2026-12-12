// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DeleteAccount, type DeleteAccountApi } from './DeleteAccount';
import { BACKUP_RETENTION_DAYS } from './erasurePolicy';

afterEach(() => cleanup());

const receipt = { objects: 3, requested_at: '2026-12-12T08:00:00+00:00' };

function setup(overrides: Partial<DeleteAccountApi> = {}) {
  const calls: string[] = [];
  const api: DeleteAccountApi = {
    reauthenticate: vi.fn(async (password: string) => {
      calls.push(`reauth:${password}`);
      if (password !== 'correct-horse') throw new Error('Invalid login credentials');
    }),
    erase: vi.fn(async () => { calls.push('erase'); return receipt; }),
    ...overrides,
  };
  const onErased = vi.fn();
  render(<DeleteAccount email="person@example.test" api={api} onErased={onErased} />);
  return { api, onErased, calls };
}

function open() {
  fireEvent.click(screen.getByRole('button', { name: '계정 삭제' }));
}

function submit(password: string) {
  fireEvent.change(screen.getByLabelText('비밀번호 다시 입력'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: '계정 영구 삭제' }));
}

describe('계정 삭제', () => {
  it('바로 지워지는 것과 늦게 사라지는 것을 알리고, 취소하면 아무것도 부르지 않는다', () => {
    const { api } = setup();
    expect(screen.queryByLabelText('비밀번호 다시 입력')).toBeNull();
    open();
    expect(screen.getByText(/person@example\.test 계정과 아래 내용이 바로 지워지고/)).toBeTruthy();
    expect(screen.getByText(/파일 원본은 정리 작업이/)).toBeTruthy();
    expect(screen.getByText(new RegExp(`최대 ${BACKUP_RETENTION_DAYS}일 동안`))).toBeTruthy();
    expect(screen.getByText(/다음에 연결할 때 로그아웃됩니다/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    expect(screen.queryByLabelText('비밀번호 다시 입력')).toBeNull();
    expect(api.reauthenticate).not.toHaveBeenCalled();
    expect(api.erase).not.toHaveBeenCalled();
  });

  it('비밀번호를 다시 확인한 뒤에만 지운다', async () => {
    const { calls, onErased } = setup();
    open();
    fireEvent.click(screen.getByRole('button', { name: '계정 영구 삭제' }));
    expect(screen.getByRole('alert').textContent).toBe('비밀번호를 입력해 주세요.');

    submit('wrong');
    expect((await screen.findByRole('alert')).textContent).toBe('비밀번호가 맞지 않습니다. 다시 입력해 주세요.');
    expect(calls).toEqual(['reauth:wrong']);
    expect(onErased).not.toHaveBeenCalled();

    submit('correct-horse');
    await vi.waitFor(() => expect(onErased).toHaveBeenCalledWith(receipt));
    expect(calls).toEqual(['reauth:wrong', 'reauth:correct-horse', 'erase']);
  });

  it('서버가 다시 로그인을 요구하거나 이미 지운 계정이면 이유를 보여 준다', async () => {
    const erase = vi.fn()
      .mockRejectedValueOnce({ message: 'REAUTH_REQUIRED' })
      .mockRejectedValueOnce({ message: 'ACCOUNT_CLOSED' });
    const { onErased } = setup({ erase });
    open();
    submit('correct-horse');
    expect((await screen.findByRole('alert')).textContent).toBe('계정을 지우려면 비밀번호를 다시 입력해 주세요.');
    submit('correct-horse');
    await vi.waitFor(() => expect(screen.getByRole('alert').textContent).toBe('이 계정은 이미 삭제되었습니다.'));
    expect(onErased).not.toHaveBeenCalled();
  });

  it('처리하는 동안에는 다시 누를 수 없다', async () => {
    let release!: () => void;
    const reauthenticate = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const { api, onErased } = setup({ reauthenticate });
    open();
    submit('correct-horse');
    expect((screen.getByRole('button', { name: '삭제하는 중' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(screen.getByLabelText('비밀번호 다시 입력').closest('form')!);
    expect(reauthenticate).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() => expect(onErased).toHaveBeenCalledTimes(1));
    expect(api.erase).toHaveBeenCalledTimes(1);
  });
});
