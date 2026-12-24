import type { SupabaseClient } from '@supabase/supabase-js';
import { beginFile, finishFile, sealFile, FILE_BUCKET, type FileReservation, type FinishedFile, type SealedFile } from '../../../../packages/shared/src/inbox/files';
import type { ItemLifetime } from '../../../../packages/shared/src/inbox/types';
import { uploadResumable, type ResumableState } from './resumable';

const RESUMABLE_THRESHOLD = 6 * 1024 * 1024;

interface TransferOptions {
  file: File;
  key: CryptoKey;
  sourceLabel: string | null;
  ownerId: string;
  requestId: string;
  // Fixed for this transfer; every retry of the reservation sends the same value.
  lifetime?: ItemLifetime;
  supabaseUrl: string;
  publishableKey: string;
  onProgress?: (uploaded: number, total: number) => void;
}

function message(error: unknown): string {
  return typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
}

export function createFileTransfer(client: SupabaseClient, options: TransferOptions) {
  const controller = new AbortController();
  const resumable: ResumableState = { uploadUrl: null };
  let reservation: FileReservation | null = null;
  let sealed: SealedFile | null = null;
  let owner: string | null = null;
  let attempted = false;
  let running = false;

  async function sessionHeaders(): Promise<Record<string, string>> {
    if (controller.signal.aborted) throw new Error('UPLOAD_CANCELLED');
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    const session = data.session;
    if (!session || session.user.id !== options.ownerId || (owner && session.user.id !== owner)) throw new Error('AUTH_REQUIRED');
    owner = session.user.id;
    if (controller.signal.aborted) throw new Error('UPLOAD_CANCELLED');
    return { Authorization: `Bearer ${session.access_token}`, apikey: options.publishableKey };
  }

  async function progress(uploaded: number, total: number) {
    await sessionHeaders();
    if (!controller.signal.aborted) options.onProgress?.(uploaded, total);
  }

  async function send(): Promise<FinishedFile> {
    if (running) throw new Error('UPLOAD_IN_PROGRESS');
    running = true;
    try {
      await sessionHeaders();
      // Encrypted once and kept, so a resumed upload continues the same bytes.
      if (!sealed) sealed = await sealFile(options.key, options.ownerId, options.requestId, options.file, options.sourceLabel);
      const total = sealed.blob.size;
      if (!reservation) {
        reservation = await beginFile(client, options.requestId, sealed, options.ownerId, options.lifetime ?? null);
        await sessionHeaders();
        if (reservation.state === 'deleted') throw new Error('ITEM_DELETED');
      }
      if (attempted || reservation.state === 'ready') {
        try {
          const result = await finishFile(client, reservation.id);
          await sessionHeaders();
          await progress(total, total);
          return result;
        } catch (error) {
          if (!message(error).includes('UPLOAD_INCOMPLETE')) throw error;
        }
      }
      attempted = true;
      if (total > RESUMABLE_THRESHOLD) {
        await uploadResumable({ endpoint: options.supabaseUrl, file: sealed.blob, objectKey: reservation.object_key,
          headers: sessionHeaders, signal: controller.signal, onProgress: progress, state: resumable });
      } else {
        const base = new URL(`/storage/v1/object/${FILE_BUCKET}/${reservation.object_key.split('/').map(encodeURIComponent).join('/')}`, options.supabaseUrl);
        const response = await fetch(base, { method: 'POST', signal: controller.signal, body: sealed.blob,
          headers: { ...await sessionHeaders(), 'Content-Type': 'application/octet-stream', 'x-upsert': 'false' } });
        if (!response.ok) throw new Error(`UPLOAD_HTTP_${response.status}`);
        await progress(total, total);
      }
      await sessionHeaders();
      const result = await finishFile(client, reservation.id);
      await sessionHeaders();
      return result;
    } finally {
      running = false;
    }
  }

  return { send, cancel: () => controller.abort() };
}
