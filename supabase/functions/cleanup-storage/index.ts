// Invoked only by a trusted scheduler holding a dedicated trigger secret. The
// service role key never leaves this runtime, so a leaked trigger can do no more
// than start another idempotent cleanup pass.
// No user files, credentials, or object paths are written to logs.
const MIN_SECRET_LENGTH = 32;

async function sameSecret(received: string | null, expected: string): Promise<boolean> {
  if (received === null) return false;
  const encoder = new TextEncoder();
  // Comparing fixed-length digests keeps timing independent of the secret.
  const [a, b] = await Promise.all([received, expected].map(async value =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))));
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a[index] ^ b[index];
  return difference === 0;
}

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const triggerSecret = Deno.env.get('CLEANUP_TRIGGER_SECRET');
  if (!url || !serviceKey || !triggerSecret || triggerSecret.length < MIN_SECRET_LENGTH) {
    return new Response(null, { status: 503 });
  }
  if (!await sameSecret(request.headers.get('authorization'), `Bearer ${triggerSecret}`)) {
    return new Response(null, { status: 401 });
  }
  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
  };
  const rpc = (name: string, body: object) => fetch(`${url}/rest/v1/rpc/${name}`, {
    method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  try {
    // Items whose lifetime has run out are erased first, so their files join this
    // same run's cleanup queue. A failure here is reported but does not stop cleanup.
    let failures = 0;
    try {
      const expired = await rpc('expire_items', { p_limit: 200 });
      if (!expired.ok) failures++;
    } catch {
      failures++;
    }
    const claimed = await rpc('claim_file_cleanup', { p_limit: 50 });
    if (!claimed.ok) return new Response(null, { status: 503 });
    const tasks: Array<{ object_key: string; claim_id: string }> = await claimed.json();
    for (const task of tasks) {
      let success = false;
      try {
        const removed = await fetch(`${url}/storage/v1/object/inbox-files`, {
          method: 'DELETE', headers,
          body: JSON.stringify({ prefixes: [task.object_key] }),
          signal: AbortSignal.timeout(15_000),
        });
        success = removed.ok;
      } catch {
        // A missing response is retried; deletion itself is idempotent.
      }
      try {
        const finished = await rpc('finish_file_cleanup', {
          p_object_key: task.object_key, p_claim_id: task.claim_id, p_success: success,
        });
        if (!finished.ok || await finished.json() !== true || !success) failures++;
      } catch {
        // The lease expires if completion fails, so the task can be retried.
        failures++;
      }
    }
    return Response.json({ claimed: tasks.length, failures }, { status: failures ? 503 : 200 });
  } catch {
    return new Response(null, { status: 503 });
  }
});
