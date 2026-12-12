import { useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

export function SignIn({ client }: { client: SupabaseClient }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function signIn(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { error: authError } = await client.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (authError) setError('로그인하지 못했습니다. 계정과 비밀번호를 확인해 주세요.');
    } catch {
      setError('연결하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

  return <section className="panel">
    <p className="eyebrow">내 기기를 하나로</p>
    <h1>다시 이어서.</h1>
    <p className="description">어느 기기에서든 같은 공간에 접속하세요.</p>
    <form onSubmit={signIn}>
      <label htmlFor="email">이메일</label>
      <input id="email" type="email" autoComplete="username" value={email}
        onChange={event => setEmail(event.target.value)} required />
      <label htmlFor="password">비밀번호</label>
      <input id="password" type="password" autoComplete="current-password" value={password}
        onChange={event => setPassword(event.target.value)} required />
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" disabled={busy}>{busy ? '로그인 중…' : '로그인'}</button>
    </form>
  </section>;
}
