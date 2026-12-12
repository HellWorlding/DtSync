// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Reminders } from './Reminders';
import { ruleOf, type Reminder, type ReminderInput, type RemindersApi, type ReminderTarget } from '../../../../packages/shared/src/reminders/api';
import { nextOccurrence } from '../../../../packages/shared/src/reminders/schedule';

// 보는 기기(로스앤젤레스)와 알람 시간대(서울)가 달라도 알람 시간대로 보이는지 본다.
(globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.TZ = 'America/Los_Angeles';
afterEach(() => cleanup());

// 2026-12-11 금요일 15:00 서울.
const NOW = new Date('2026-12-11T06:00:00Z');
const target = (id: string, name: string, created: string, seen: string | null = null): ReminderTarget =>
  ({ id, name, created_at: created, last_seen_at: seen });

/** 서버처럼 다음 발생을 계산하는 가상 API. */
function fakeApi(initialTargets: ReminderTarget[], overrides: Partial<RemindersApi> = {}) {
  let targets = [...initialTargets];
  let reminders: Reminder[] = [];
  let seq = 0;
  const build = (id: string, input: ReminderInput, created_at: string): Reminder => {
    const next = nextOccurrence(input.rule, NOW);
    return {
      id, target_id: input.targetId, title: input.title, kind: input.rule.kind,
      once_date: input.rule.kind === 'once' ? input.rule.date : null,
      weekdays: input.rule.kind === 'weekly' ? input.rule.weekdays : [],
      local_time: input.rule.time, time_zone: input.rule.timeZone, delivery: input.delivery,
      active: true, created_at, finished_at: null,
      next: next && { occurrence_id: `occ-${++seq}`, scheduled_for: next.toISOString(), fire_at: next.toISOString() },
    };
  };
  const api = {
    listTargets: vi.fn(async () => targets),
    renameTarget: vi.fn(async (id: string, name: string) => {
      targets = targets.map(item => item.id === id ? { ...item, name } : item);
      return targets.find(item => item.id === id)!;
    }),
    revokeTarget: vi.fn(async (id: string) => { targets = targets.filter(item => item.id !== id); }),
    list: vi.fn(async () => reminders),
    create: vi.fn(async (_requestId: string, input: ReminderInput) => {
      const created = build(`rem-${++seq}`, input, new Date(NOW.getTime() + seq).toISOString());
      reminders = [created, ...reminders];
      return created;
    }),
    update: vi.fn(async (id: string, input: ReminderInput) => {
      const old = reminders.find(item => item.id === id)!;
      const updated = build(id, input, old.created_at);
      reminders = reminders.map(item => item.id === id ? updated : item);
      return updated;
    }),
    remove: vi.fn(async (id: string) => { reminders = reminders.filter(item => item.id !== id); }),
    ...overrides,
  } satisfies RemindersApi;
  return { api, setTargets: (next: ReminderTarget[]) => { targets = next; } };
}

const two = [
  target('t1', 'Chrome', '2026-12-10T01:00:00Z', '2026-12-11T05:58:00Z'),
  target('t2', 'Chrome', '2026-12-11T02:30:00Z'),
];

async function fillWeekly(title: string, time: string, zone = 'Asia/Seoul') {
  fireEvent.change(screen.getByLabelText('제목'), { target: { value: title } });
  fireEvent.change(screen.getByLabelText('시각'), { target: { value: time } });
  fireEvent.change(screen.getByLabelText('시간대'), { target: { value: zone } });
}

describe('알람 편집', () => {
  it('알람 받을 Chrome이 없으면 확장에서 등록하는 방법을 보이고, 등록 뒤 다시 확인하면 만들기 화면이 열린다', async () => {
    const { api, setTargets } = fakeApi([]);
    render(<Reminders api={api} now={() => NOW} />);
    expect(await screen.findByText('알람을 받을 Chrome이 아직 없습니다.')).toBeTruthy();
    expect(screen.getByText('이 Chrome에서 알람 받기')).toBeTruthy();
    expect(screen.queryByRole('form', { name: '새 알람' })).toBeNull();
    setTargets([two[0]]);
    fireEvent.click(screen.getByRole('button', { name: '등록했어요, 다시 확인' }));
    expect(await screen.findByRole('form', { name: '새 알람' })).toBeTruthy();
  });

  it('같은 이름의 Chrome 설치를 등록 시각과 마지막 확인으로 구별하고, 이름을 바꾸면 목록에 바로 보인다', async () => {
    const { api } = fakeApi(two);
    render(<Reminders api={api} now={() => NOW} />);
    const select = await screen.findByLabelText('받을 Chrome') as HTMLSelectElement;
    const labels = [...select.options].map(option => option.textContent);
    expect(new Set(labels).size).toBe(2);
    expect(labels.every(label => label?.startsWith('Chrome (등록 '))).toBe(true);
    expect(screen.getByText(/아직 알람을 확인하지 않음/)).toBeTruthy();
    expect(screen.getAllByText(/마지막 확인/)).toHaveLength(1);

    fireEvent.click(screen.getAllByRole('button', { name: 'Chrome 이름 바꾸기' })[0]);
    fireEvent.change(screen.getByLabelText('설치 이름'), { target: { value: '회사 맥 Chrome' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => expect(api.renameTarget).toHaveBeenCalledWith('t1', '회사 맥 Chrome'));
    expect((await screen.findAllByText('회사 맥 Chrome')).length).toBeGreaterThan(0);
    expect([...(screen.getByLabelText('받을 Chrome') as HTMLSelectElement).options].map(option => option.textContent))
      .toEqual(['회사 맥 Chrome', 'Chrome']);
  });

  it('평일 반복 알람을 만들면 다음 시각을 알람의 시간대로 보이고, 시간을 바꾸면 다음 시각이 바뀐다', async () => {
    const { api } = fakeApi(two);
    render(<Reminders api={api} now={() => NOW} />);
    await screen.findByRole('form', { name: '새 알람' });
    await fillWeekly('스탠드업', '14:00');
    fireEvent.click(screen.getByLabelText('팝업 창'));
    expect(screen.getByText('다음 알람: 12월 14일 (월) 14:00 (Asia/Seoul) · Chrome')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.create).mock.calls[0][1]).toEqual({
      targetId: 't1', title: '스탠드업', delivery: 'popup',
      rule: { kind: 'weekly', weekdays: [1, 2, 3, 4, 5], time: '14:00', timeZone: 'Asia/Seoul' },
    });
    const item = (await screen.findByText('스탠드업')).closest('li')!;
    expect(within(item).getByText('다음: 12월 14일 (월) 14:00 (Asia/Seoul)')).toBeTruthy();
    expect(within(item).getByText('평일 14:00 (Asia/Seoul)')).toBeTruthy();

    // 고치기: 시간을 09:00으로, 받을 Chrome을 두 번째 설치로.
    fireEvent.click(within(item).getByRole('button', { name: '스탠드업 고치기' }));
    const form = await screen.findByRole('form', { name: '알람 고치기' });
    fireEvent.change(within(form).getByLabelText('시각'), { target: { value: '09:00' } });
    fireEvent.change(within(form).getByLabelText('받을 Chrome'), { target: { value: 't2' } });
    fireEvent.click(within(form).getByRole('button', { name: '고친 내용 저장' }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.update).mock.calls[0]).toEqual(['rem-1', {
      targetId: 't2', title: '스탠드업', delivery: 'popup',
      rule: { kind: 'weekly', weekdays: [1, 2, 3, 4, 5], time: '09:00', timeZone: 'Asia/Seoul' },
    }]);
    const changed = (await screen.findByText('다음: 12월 14일 (월) 09:00 (Asia/Seoul)')).closest('li')!;
    expect(within(changed).getByText(/^Chrome \(등록 .*\) · 팝업 창$/)).toBeTruthy();
    expect(await screen.findByText('고친 내용을 저장했습니다.')).toBeTruthy();
  });

  it('일회 알람은 지난 시각을 보내지 않고, 앞으로의 날짜는 그 시간대 기준으로 보인다', async () => {
    const { api } = fakeApi(two);
    render(<Reminders api={api} now={() => NOW} />);
    await screen.findByRole('form', { name: '새 알람' });
    fireEvent.change(screen.getByLabelText('제목'), { target: { value: '약' } });
    fireEvent.click(screen.getByLabelText('한 번'));
    fireEvent.change(screen.getByLabelText('시간대'), { target: { value: 'Asia/Seoul' } });
    fireEvent.change(screen.getByLabelText('날짜'), { target: { value: '2026-12-11' } });
    fireEvent.change(screen.getByLabelText('시각'), { target: { value: '09:00' } });
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    expect(await screen.findByText('지난 시각입니다. 앞으로의 날짜와 시각을 골라 주세요.')).toBeTruthy();
    expect(api.create).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('날짜'), { target: { value: '2026-12-12' } });
    expect(screen.getByText('다음 알람: 12월 12일 (토) 09:00 (Asia/Seoul) · Chrome')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.create).mock.calls[0][1].rule).toEqual({ kind: 'once', date: '2026-12-12', time: '09:00', timeZone: 'Asia/Seoul' });
  });

  it('연결이 끊겨 실패한 알람을 그대로 다시 보내면 같은 요청 ID를, 입력을 바꾸면 새 ID를 쓴다', async () => {
    const base = fakeApi(two);
    const create = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementation(base.api.create);
    const { api } = fakeApi(two, { create });
    render(<Reminders api={api} now={() => NOW} />);
    await screen.findByRole('form', { name: '새 알람' });
    await fillWeekly('물 마시기', '10:00');
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    expect(await screen.findByText(/연결을 확인하고/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    await waitFor(() => expect((screen.getByRole('button', { name: '알람 만들기' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('시각'), { target: { value: '10:30' } });
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    await screen.findByText('알람을 만들었습니다.');
    const ids = create.mock.calls.map(call => call[0]);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[1]);
  });

  it('응답을 못 받은 일회 알람은 그사이 시각이 지나도 같은 입력이면 같은 요청 ID로 다시 보내고, 바꾼 입력은 막는다', async () => {
    const base = fakeApi(two);
    const create = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockImplementation(base.api.create);
    // 실제 서버처럼 다시 읽을 때마다 새 배열을 돌려준다.
    const { api } = fakeApi(two, { create, listTargets: vi.fn(async () => [...two]) });
    let current = NOW;
    render(<Reminders api={api} now={() => current} />);
    await screen.findByRole('form', { name: '새 알람' });
    fireEvent.change(screen.getByLabelText('제목'), { target: { value: '회의' } });
    fireEvent.click(screen.getByLabelText('한 번'));
    fireEvent.change(screen.getByLabelText('시간대'), { target: { value: 'Asia/Seoul' } });
    fireEvent.change(screen.getByLabelText('날짜'), { target: { value: '2026-12-11' } });
    fireEvent.change(screen.getByLabelText('시각'), { target: { value: '15:30' } });
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    expect(await screen.findByText(/연결을 확인하고/)).toBeTruthy();
    // 15:40 서울. 창으로 돌아와 다시 읽으면 폼이 새 시각으로 다시 그려진다.
    current = new Date('2026-12-11T06:40:00Z');
    fireEvent.focus(window);
    await waitFor(() => expect(api.listTargets).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('날짜·요일과 시각을 고르면 다음 알람 시각을 보여 줍니다.')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('제목'), { target: { value: '회의 준비' } });
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    expect(await screen.findByText('지난 시각입니다. 앞으로의 날짜와 시각을 골라 주세요.')).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('제목'), { target: { value: '회의' } });
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1][0]).toBe(create.mock.calls[0][0]);
  });

  it('쓰지 않는 Chrome 설치는 한 번 더 확인한 뒤 해지하고, 목록을 다시 읽어 빼며 그 설치의 알람은 해지된 Chrome으로 보인다', async () => {
    const { api } = fakeApi(two);
    await api.create('seed', { targetId: 't2', title: '물 마시기', rule: { kind: 'weekly', weekdays: [1], time: '10:00', timeZone: 'Asia/Seoul' }, delivery: 'notification' });
    render(<Reminders api={api} now={() => NOW} />);
    await screen.findByRole('form', { name: '새 알람' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Chrome 해지' })[1]);
    const confirm = screen.getByRole('group', { name: 'Chrome 해지 확인' });
    expect(within(confirm).getByText(/켜진 알람 1개는 울리지 않으니 다른 Chrome으로 옮겨 주세요/)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: '취소' }));
    expect(api.revokeTarget).not.toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: 'Chrome 해지 확인' })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Chrome 해지' })[1]);
    fireEvent.click(within(screen.getByRole('group', { name: 'Chrome 해지 확인' })).getByRole('button', { name: '해지' }));
    await waitFor(() => expect(api.revokeTarget).toHaveBeenCalledWith('t2'));
    expect(await screen.findByText('‘Chrome’ 설치를 해지했습니다.')).toBeTruthy();
    await waitFor(() => expect(api.listTargets).toHaveBeenCalledTimes(2));
    expect(screen.getAllByRole('button', { name: 'Chrome 해지' })).toHaveLength(1);
    expect(screen.getByText(/해지된 Chrome/)).toBeTruthy();
  });

  it('늦게 도착한 만들기가 이미 지운 알람이면 알리고, 다시 누르면 새 요청 ID로 만든다', async () => {
    const base = fakeApi(two);
    const create = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(Object.assign(new Error('REMINDER_DELETED'), { code: '55000' }))
      .mockImplementation(base.api.create);
    const { api } = fakeApi(two, { create });
    render(<Reminders api={api} now={() => NOW} />);
    await screen.findByRole('form', { name: '새 알람' });
    await fillWeekly('물 마시기', '10:00');
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    expect(await screen.findByText(/연결을 확인하고/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    expect(await screen.findByText('이 요청의 알람은 이미 지웠습니다. 다시 누르면 새 알람으로 만듭니다.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    await screen.findByText('알람을 만들었습니다.');
    const ids = create.mock.calls.map(call => call[0]);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[1]);
  });

  it('지우기는 한 번 더 확인한 뒤에만 지우고, 지운 알람은 목록에서 빠진다', async () => {
    const { api } = fakeApi(two);
    render(<Reminders api={api} now={() => NOW} />);
    await screen.findByRole('form', { name: '새 알람' });
    await fillWeekly('산책', '18:00');
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    const item = (await screen.findByText('산책')).closest('li')!;
    fireEvent.click(within(item).getByRole('button', { name: '산책 지우기' }));
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(within(item).getByRole('button', { name: '정말 지우기' }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('rem-1'));
    expect(await screen.findByText('‘산책’ 알람을 지웠습니다.')).toBeTruthy();
    expect(screen.queryByText('산책')).toBeNull();
    expect(screen.getByText('아직 만든 알람이 없습니다.')).toBeTruthy();
  });

  it('이미 울린 일회 알람도 제목·보여 줄 방식만 고칠 수 있고, 시각을 바꾸면 앞으로의 시각이어야 한다', async () => {
    const due: Reminder = {
      id: 'rem-due', target_id: 't1', title: '약 먹기', kind: 'once', once_date: '2026-12-11', weekdays: [],
      local_time: '14:50', time_zone: 'Asia/Seoul', delivery: 'notification', active: true,
      created_at: '2026-12-10T00:00:00Z', finished_at: null,
      next: { occurrence_id: 'occ-due', scheduled_for: '2026-12-11T05:50:00Z', fire_at: '2026-12-11T06:00:00Z' },
    };
    const { api } = fakeApi(two, { list: vi.fn(async () => [due]) });
    render(<Reminders api={api} now={() => NOW} />);
    const item = (await screen.findByText('약 먹기')).closest('li')!;
    fireEvent.click(within(item).getByRole('button', { name: '약 먹기 고치기' }));
    const form = await screen.findByRole('form', { name: '알람 고치기' });
    fireEvent.change(within(form).getByLabelText('제목'), { target: { value: '약 먹기(저녁)' } });
    fireEvent.click(within(form).getByLabelText('팝업 창'));
    fireEvent.change(within(form).getByLabelText('시각'), { target: { value: '14:40' } });
    fireEvent.click(within(form).getByRole('button', { name: '고친 내용 저장' }));
    expect(await within(form).findByText(/지난 시각입니다/)).toBeTruthy();
    expect(api.update).not.toHaveBeenCalled();

    fireEvent.change(within(form).getByLabelText('시각'), { target: { value: '14:50' } });
    vi.mocked(api.update).mockResolvedValueOnce({ ...due, title: '약 먹기(저녁)', delivery: 'popup' });
    fireEvent.click(within(form).getByRole('button', { name: '고친 내용 저장' }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.update).mock.calls[0]).toEqual(['rem-due', {
      targetId: 't1', title: '약 먹기(저녁)', delivery: 'popup',
      rule: { kind: 'once', date: '2026-12-11', time: '14:50', timeZone: 'Asia/Seoul' },
    }]);
    expect(await screen.findByText('고친 내용을 저장했습니다.')).toBeTruthy();
  });

  it('만들기·지우기 전에 시작한 다시 읽기가 늦게 와도 결과를 덮지 않는다', async () => {
    const { api } = fakeApi(two);
    render(<Reminders api={api} now={() => NOW} />);
    await screen.findByRole('form', { name: '새 알람' });
    // 창 포커스로 시작한 읽기를 붙잡아 둔다. 그때의 목록은 비어 있다.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(api.list).mockImplementationOnce(async () => { await held; return []; });
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));

    await fillWeekly('스트레칭', '16:00');
    fireEvent.click(screen.getByRole('button', { name: '알람 만들기' }));
    expect(await screen.findByText('알람을 만들었습니다.')).toBeTruthy();
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.getByText('스트레칭')).toBeTruthy();

    // 지우기 전에 시작한 읽기가 지운 알람을 들고 늦게 와도 되살리지 않는다.
    const before = await api.list();
    let releaseAgain!: () => void;
    const heldAgain = new Promise<void>(resolve => { releaseAgain = resolve; });
    vi.mocked(api.list).mockImplementationOnce(async () => { await heldAgain; return before; });
    window.dispatchEvent(new Event('focus'));
    const item = screen.getByText('스트레칭').closest('li')!;
    fireEvent.click(within(item).getByRole('button', { name: '스트레칭 지우기' }));
    fireEvent.click(within(item).getByRole('button', { name: '정말 지우기' }));
    expect(await screen.findByText('‘스트레칭’ 알람을 지웠습니다.')).toBeTruthy();
    releaseAgain();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.queryByText('스트레칭')).toBeNull();
  });

  it('끝난 일회 알람은 끝났다고 보이고, 규칙을 다시 읽어 고칠 수 있다', () => {
    const finished: Reminder = {
      id: 'r', target_id: 't1', title: '지난 약', kind: 'once', once_date: '2026-12-01', weekdays: [], local_time: '08:00',
      time_zone: 'Asia/Seoul', delivery: 'notification', active: false, created_at: '2026-11-30T00:00:00Z',
      finished_at: '2026-12-01T00:00:00Z', next: null,
    };
    expect(ruleOf(finished)).toEqual({ kind: 'once', date: '2026-12-01', time: '08:00', timeZone: 'Asia/Seoul' });
  });
});
