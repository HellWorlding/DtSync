// Supabase Edge Function: 확장 연결 코드를 확장 전용 새 세션용 일회성 토큰으로 바꾼다.
// 사용자 JWT 없이 부르므로 config.toml에서 verify_jwt = false. 코드·PKCE·확장 출처로 검사한다(exchange.ts).
import { createClient } from 'npm:@supabase/supabase-js@2.120.0';
import { handleExchange } from './exchange.ts';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

Deno.serve(async (request: Request) => {
  try {
    return await handleExchange(request, {
      async redeem(code, verifier, redirectUri) {
        const { data, error } = await admin.rpc('redeem_extension_link', {
          p_code: code, p_verifier: verifier, p_redirect_uri: redirectUri,
        });
        if (error) throw error;
        return (data as string | null) ?? null;
      },
      async emailOf(userId) {
        const { data, error } = await admin.auth.admin.getUserById(userId);
        if (error) throw error;
        return data.user?.email ?? null;
      },
      async issueTokenHash(email) {
        // generateLink는 메일을 보내지 않는다. 링크 대신 해시만 돌려준다.
        const { data, error } = await admin.auth.admin.generateLink({ type: 'magiclink', email });
        if (error) throw error;
        return data.properties.hashed_token;
      },
    });
  } catch (error) {
    // 코드나 토큰은 남기지 않는다.
    console.error('extension exchange failed', error instanceof Error ? error.name : 'unknown');
    return new Response('exchange failed', { status: 500 });
  }
});
