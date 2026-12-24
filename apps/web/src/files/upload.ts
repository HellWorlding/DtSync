import type { Backend, UploadState } from '../../../../packages/shared/src/inbox/backend';
import { beginFile, finishFile, sealFile, type FileReservation, type FinishedFile, type SealedFile } from '../../../../packages/shared/src/inbox/files';
import type { ItemLifetime } from '../../../../packages/shared/src/inbox/types';

interface TransferOptions {
  file: File;
  key: CryptoKey;
  sourceLabel: string | null;
  ownerId: string;
  requestId: string;
  // Fixed for this transfer; every retry of the reservation sends the same value.
  lifetime?: ItemLifetime;
  onProgress?: (uploaded: number, total: number) => void;
}

function message(error: unknown): string {
  return typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
}

export function createFileTransfer(client: Backend, options: TransferOptions) {
  const controller = new AbortController();
  const resumable: UploadState = { uploadUrl: null };
  let reservation: FileReservation | null = null;
  let sealed: SealedFile | null = null;
  let owner: string | null = null;
  let attempted = false;
  let running = false;

  // The transfer belongs to one account; it stops if another one becomes signed in.
  async function sameAccount(): Promise<void> {
    if (controller.signal.aborted) throw new Error('UPLOAD_CANCELLED');
    const session = await client.session();
    if (!session || session.userId !== options.ownerId || (owner && session.userId !== owner)) throw new Error('AUTH_REQUIRED');
    owner = session.userId;
    if (controller.signal.aborted) throw new Error('UPLOAD_CANCELLED');
  }

  async function progress(uploaded: number, total: number) {
    await sameAccount();
    if (!controller.signal.aborted) options.onProgress?.(uploaded, total);
  }

  async function send(): Promise<FinishedFile> {
    if (running) throw new Error('UPLOAD_IN_PROGRESS');
    running = true;
    try {
      await sameAccount();
      // Encrypted once and kept, so a resumed upload continues the same bytes.
      if (!sealed) sealed = await sealFile(options.key, options.ownerId, options.requestId, options.file, options.sourceLabel);
      const total = sealed.blob.size;
      if (!reservation) {
        reservation = await beginFile(client, options.requestId, sealed, options.ownerId, options.lifetime ?? null);
        await sameAccount();
        if (reservation.state === 'deleted') throw new Error('ITEM_DELETED');
      }
      if (attempted || reservation.state === 'ready') {
        try {
          const result = await finishFile(client, reservation.id);
          await sameAccount();
          await progress(total, total);
          return result;
        } catch (error) {
          if (!message(error).includes('UPLOAD_INCOMPLETE')) throw error;
        }
      }
      attempted = true;
      await client.upload(reservation.object_key, sealed.blob, {
        signal: controller.signal, state: resumable, expectedUserId: options.ownerId, onProgress: progress,
      });
      await sameAccount();
      const result = await finishFile(client, reservation.id);
      await sameAccount();
      return result;
    } finally {
      running = false;
    }
  }

  return { send, cancel: () => controller.abort() };
}
