import { defineConfig } from '@playwright/test';

// 실제 로컬 Supabase(CI의 `supabase start`)에 붙는 두 기기 검사. DTSYNC_IT_* 가 없으면 테스트가 건너뛴다.
// 원격 프로젝트 주소는 받지 않는다(127.0.0.1만 허용).
const nodeEnv = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
const baseURL = 'http://127.0.0.1:5174';
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  use: { baseURL },
  webServer: {
    command: 'npm run dev -- --port 5174 --strictPort',
    url: baseURL,
    env: {
      VITE_SUPABASE_URL: nodeEnv.DTSYNC_IT_URL?.startsWith('http://127.0.0.1') ? nodeEnv.DTSYNC_IT_URL : 'http://127.0.0.1:54321',
      VITE_SUPABASE_PUBLISHABLE_KEY: nodeEnv.DTSYNC_IT_PUBLISHABLE_KEY ?? 'sb_publishable_offline_test',
    },
  },
});
