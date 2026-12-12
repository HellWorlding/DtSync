/**
 * 공개 번들에 넣는 기능 플래그. 값은 'true'/'false'로만 바꿔 넣어, 플래그 자리에 다른 값을 적어도 번들에 들어가지 않는다.
 * vite.config.ts의 envPrefix(VITE_SUPABASE_)와 따로 다룬다.
 */
export const PUBLIC_FLAGS = ['VITE_SUMMARY_ENABLED', 'VITE_AUTOMATION_ENABLED', 'VITE_REMINDERS_ENABLED'] as const;

export function publicFlagDefines(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(PUBLIC_FLAGS.map(name =>
    [`import.meta.env.${name}`, JSON.stringify(env[name] === 'true' ? 'true' : 'false')]));
}
