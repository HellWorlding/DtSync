import type { Backend } from '../../../../packages/shared/src/inbox/backend';
import { ensureShareKeys, type ShareKeys } from '../../../../packages/shared/src/inbox/sharing';

// One request per unlocked account key, shared by every screen that needs the pair.
// A failed attempt is forgotten so the next caller tries again.
const loading = new WeakMap<CryptoKey, Promise<ShareKeys>>();

export function loadShareKeys(client: Backend, accountKey: CryptoKey, ownerId: string): Promise<ShareKeys> {
  let pending = loading.get(accountKey);
  if (!pending) {
    pending = ensureShareKeys(client, accountKey, ownerId);
    pending.catch(() => { if (loading.get(accountKey) === pending) loading.delete(accountKey); });
    loading.set(accountKey, pending);
  }
  return pending;
}
