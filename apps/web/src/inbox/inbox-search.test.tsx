// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { InboxSearch } from './InboxSearch';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('검색 입력과 한글 조합', () => {
  it('앞 글자의 대기 중에 조합이 다시 시작되면 조합이 끝날 때까지 검색하지 않는다', () => {
    vi.useFakeTimers();
    const onSearch = vi.fn();
    render(<InboxSearch onSearch={onSearch} delayMs={250} />);
    const input = screen.getByLabelText('검색');

    fireEvent.change(input, { target: { value: '회' } });
    act(() => { vi.advanceTimersByTime(100); });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '회ㅇ' } });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(onSearch).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '회의' } });
    fireEvent.compositionEnd(input);
    act(() => { vi.advanceTimersByTime(249); });
    expect(onSearch).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(onSearch.mock.calls).toEqual([['회의']]);
  });
});
