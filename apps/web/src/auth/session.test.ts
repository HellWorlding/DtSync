import { describe, expect, it, vi } from 'vitest';
import { DEVICE_NAME_MAX, deviceNameKey, forgetAccountHere, getDeviceName, setDeviceName, signOutHere } from './session';

const one = '00000000-0000-4000-8000-000000000001';
const two = '00000000-0000-4000-8000-000000000002';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    values,
  };
}

describe('계정별 기기 이름', () => {
  it('두 사용자의 별칭을 서로 다른 키에 보관한다', () => {
    const storage = memoryStorage();
    setDeviceName(one, '맥북', storage);
    expect(getDeviceName(one, storage)).toBe('맥북');
    expect(getDeviceName(two, storage)).toBe('');
    setDeviceName(two, '집 Windows', storage);
    expect(getDeviceName(one, storage)).toBe('맥북');
    expect(getDeviceName(two, storage)).toBe('집 Windows');
    expect([...storage.values.keys()].sort()).toEqual([deviceNameKey(one), deviceNameKey(two)]);
  });

  it('앞뒤 공백을 지우고 최대 길이로 자르며 빈 이름은 삭제한다', () => {
    const storage = memoryStorage();
    expect(setDeviceName(one, '  맥북  ', storage)).toBe('맥북');
    expect(setDeviceName(one, 'a'.repeat(DEVICE_NAME_MAX + 5), storage)).toHaveLength(DEVICE_NAME_MAX);
    expect(setDeviceName(one, '   ', storage)).toBe('');
    expect(storage.values.has(deviceNameKey(one))).toBe(false);
  });

  it('저장소를 읽을 수 없으면 빈 이름으로 시작한다', () => {
    const blocked = { getItem: () => { throw new DOMException('Blocked', 'SecurityError'); } };
    expect(getDeviceName(one, blocked)).toBe('');
    expect(getDeviceName(one, null)).toBe('');
  });

  it('저장소에 쓸 수 없으면 실패를 호출자에게 알린다', () => {
    const full = { setItem: () => { throw new DOMException('Full', 'QuotaExceededError'); }, removeItem: () => {} };
    expect(() => setDeviceName(one, '맥북', full)).toThrow();
    expect(() => setDeviceName(one, '맥북', null)).toThrow();
  });
});

describe('이 기기 로그아웃', () => {
  it('실시간 구독을 먼저 끊고 이 기기 세션만 지운다', async () => {
    const calls: string[] = [];
    const client = {
      removeAllChannels: vi.fn(async () => { calls.push('channels'); return []; }),
      auth: { signOut: vi.fn(async (options: { scope: string }) => { calls.push(`signOut:${options.scope}`); return { error: null }; }) },
    };
    await expect(signOutHere(client as never)).resolves.toBe(true);
    expect(calls).toEqual(['channels', 'signOut:local']);
  });

  it('로그아웃이 거부되면 false를 돌려준다', async () => {
    const client = {
      removeAllChannels: async () => [],
      auth: { signOut: async () => ({ error: new Error('network') }) },
    };
    await expect(signOutHere(client as never)).resolves.toBe(false);
  });
});

describe('지운 계정이 이 브라우저에 남긴 값', () => {
  it('그 계정의 기기 이름과 이어 보내기 주소만 지운다', () => {
    const values = new Map<string, string>([
      [deviceNameKey(one), '맥북'],
      [deviceNameKey(two), '집 Windows'],
      [`tus::dtsync-tus:${one}/f1/a.bin::0.1`, 'https://storage.example.test/u/1'],
      [`tus::dtsync-tus:${two}/f2/a.bin::0.2`, 'https://storage.example.test/u/2'],
      ['other-app', 'x'],
    ]);
    const storage = {
      get length() { return values.size; },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
      clear: () => values.clear(),
    } as Storage;
    forgetAccountHere(one, storage);
    expect([...values.keys()].sort()).toEqual([`tus::dtsync-tus:${two}/f2/a.bin::0.2`, deviceNameKey(two), 'other-app'].sort());
    expect(() => forgetAccountHere(one, null)).not.toThrow();
  });
});
