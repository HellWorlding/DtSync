// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ExtensionConnect, extensionRedirect, parseConnectRequest } from './ExtensionConnect';

const EXT = 'abcdefghijklmnopabcdefghijklmnop';
const REDIRECT = `https://${EXT}.chromiumapp.org/`;
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const STATE = 'state-0123456789ab';
const search = `?${new URLSearchParams({ redirect_uri: REDIRECT, challenge: CHALLENGE, state: STATE })}`;

afterEach(cleanup);

describe('확장 연결 확인', () => {
  it('크롬 확장 리디렉션 모양만 받는다', () => {
    expect(parseConnectRequest(search)?.extensionId).toBe(EXT);
    for (const uri of ['https://evil.example.test/', `https://${EXT}.chromiumapp.org.evil.test/`, `https://${EXT}.chromiumapp.org/x`]) {
      expect(parseConnectRequest(`?${new URLSearchParams({ redirect_uri: uri, challenge: CHALLENGE, state: STATE })}`)).toBeNull();
    }
    expect(parseConnectRequest(`?${new URLSearchParams({ redirect_uri: REDIRECT, challenge: 'x', state: STATE })}`)).toBeNull();
  });

  it('돌아갈 주소는 확장 ID 글자만으로 다시 만든다', () => {
    expect(extensionRedirect(EXT)).toBe(REDIRECT);
    expect(() => extensionRedirect('javascript:alert(1)//abcdefghijklmno')).toThrow();
    expect(() => extensionRedirect('abcdefghijklmnopabcdefghijklmnoz')).toThrow();
  });

  it('누르기 전에는 코드를 만들지 않고, 연결을 누르면 코드와 state를 확장으로 돌려준다', async () => {
    const rpc = vi.fn(async () => ({ data: 'C'.repeat(43), error: null }));
    const navigate = vi.fn();
    render(<ExtensionConnect client={{ rpc } as never} email="pr12-a@example.test" search={search} navigate={navigate} />);
    expect(screen.getByText(EXT)).toBeTruthy();
    expect(rpc).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '연결' }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(rpc).toHaveBeenCalledWith('create_extension_link', { p_challenge: CHALLENGE, p_redirect_uri: REDIRECT });
    const url = new URL(navigate.mock.calls[0][0]);
    expect(`${url.origin}/`).toBe(REDIRECT);
    expect(url.searchParams.get('code')).toBe('C'.repeat(43));
    expect(url.searchParams.get('state')).toBe(STATE);
  });

  it('취소하면 코드 없이 거절을 알리고, 코드 생성 실패는 화면에 남긴다', async () => {
    const navigate = vi.fn();
    const rpc = vi.fn(async () => ({ data: null, error: { message: 'TOO_MANY_LINKS' } }));
    render(<ExtensionConnect client={{ rpc } as never} email="pr12-a@example.test" search={search} navigate={navigate} />);
    fireEvent.click(screen.getByRole('button', { name: '연결' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    const url = new URL(navigate.mock.calls[0][0]);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.has('code')).toBe(false);
  });

  it('요청 모양이 틀리면 연결 버튼이 없다', () => {
    render(<ExtensionConnect client={{ rpc: vi.fn() } as never} email="a" search="?redirect_uri=https://evil.example.test/" navigate={vi.fn()} />);
    expect(screen.queryByRole('button', { name: '연결' })).toBeNull();
  });
});
