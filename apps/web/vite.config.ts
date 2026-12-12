import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';
import { PUBLIC_FLAGS, publicFlagDefines } from './src/config/publicFlags';

const ENV_PREFIX = 'VITE_SUPABASE_';
// 공개 번들에 들어가도 되는 값은 서비스 URL과 publishable key 두 개뿐이다.
const PUBLIC_ENV = new Set(['VITE_SUPABASE_URL', 'VITE_SUPABASE_PUBLISHABLE_KEY']);

export default defineConfig(({ mode }) => {
  const extra = Object.keys(loadEnv(mode, process.cwd(), ENV_PREFIX)).filter(name => !PUBLIC_ENV.has(name));
  if (extra.length) {
    throw new Error(`공개 번들에 넣을 수 없는 환경 변수 이름입니다: ${extra.join(', ')}`);
  }
  // 기능 플래그는 envPrefix 밖에 두고, 정해 둔 이름만 'true'/'false'로 넣는다.
  const flags = Object.fromEntries(PUBLIC_FLAGS.map(name => [name, loadEnv(mode, process.cwd(), name)[name]]));
  return {
    envPrefix: ENV_PREFIX,
    define: publicFlagDefines(flags),
    server: { host: '127.0.0.1', port: 5173, strictPort: true },
    test: {
      include: ['src/**/*.test.{ts,tsx}', '../../supabase/functions/**/*.test.ts'],
      environment: 'node',
    },
  };
});
