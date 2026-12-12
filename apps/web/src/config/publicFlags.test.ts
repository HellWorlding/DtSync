import { describe, expect, it } from 'vitest';
import { publicFlagDefines } from './publicFlags';

describe('publicFlagDefines', () => {
  it('설명 기능 플래그를 켜고 끈다', () => {
    expect(publicFlagDefines({ VITE_SUMMARY_ENABLED: 'true' })['import.meta.env.VITE_SUMMARY_ENABLED']).toBe('"true"');
    expect(publicFlagDefines({})['import.meta.env.VITE_SUMMARY_ENABLED']).toBe('"false"');
    expect(publicFlagDefines({ VITE_AUTOMATION_ENABLED: 'true' })['import.meta.env.VITE_AUTOMATION_ENABLED']).toBe('"true"');
  });

  it('플래그 자리에 다른 값이 있어도 그 값은 번들에 넣지 않는다', () => {
    const defines = publicFlagDefines({ VITE_SUMMARY_ENABLED: 'fake-not-a-flag' });
    expect(Object.values(defines).join('')).not.toContain('fake-not-a-flag');
  });
});
