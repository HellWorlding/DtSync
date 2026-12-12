// 빌드할 때 셸 환경 변수로 넣는다. 공개 키와 공개 주소만 들어가고 비밀값은 쓰지 않는다.
export interface ExtensionConfig {
  supabaseUrl: string;
  publishableKey: string;
  webUrl: string;
}

export function readConfig(env: Record<string, string | undefined> = import.meta.env): ExtensionConfig | null {
  const supabaseUrl = env.VITE_SUPABASE_URL;
  const publishableKey = env.VITE_SUPABASE_PUBLISHABLE_KEY;
  const webUrl = env.VITE_DTSYNC_WEB_URL;
  if (!supabaseUrl || !publishableKey || !webUrl) return null;
  return { supabaseUrl, publishableKey, webUrl };
}
