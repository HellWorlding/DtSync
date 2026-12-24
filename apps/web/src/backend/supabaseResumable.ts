const CHUNK_BYTES = 6 * 1024 * 1024;

import type { UploadState as ResumableState } from '../../../../packages/shared/src/inbox/backend';

interface UploadOptions {
  endpoint: string;
  bucket: string;
  file: Blob;
  objectKey: string;
  headers: () => Promise<Record<string, string>>;
  signal: AbortSignal;
  onProgress: (uploaded: number, total: number) => Promise<void>;
  state: ResumableState;
}

function metadata(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function request(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`UPLOAD_HTTP_${response.status}`);
  return response;
}

export async function uploadResumable(options: UploadOptions): Promise<void> {
  const { endpoint, bucket, file, objectKey, signal, onProgress, state } = options;
  const base = new URL('/storage/v1/upload/resumable', endpoint);
  const common = async () => ({ ...await options.headers(), 'Tus-Resumable': '1.0.0' });
  let offset = 0;
  if (state.uploadUrl) {
    const response = await fetch(state.uploadUrl, { method: 'HEAD', headers: await common(), signal });
    if (response.status === 404 || response.status === 410) state.uploadUrl = null;
    else {
      if (!response.ok) throw new Error(`UPLOAD_HTTP_${response.status}`);
      const raw = response.headers.get('Upload-Offset');
      if (raw === null) throw new Error('INVALID_UPLOAD_OFFSET');
      offset = Number(raw);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) throw new Error('INVALID_UPLOAD_OFFSET');
    }
  }
  if (!state.uploadUrl) {
    const meta = [
      ['bucketName', bucket], ['objectName', objectKey],
      ['contentType', file.type || 'application/octet-stream'], ['cacheControl', '3600'],
    ].map(([key, value]) => `${key} ${metadata(value)}`).join(',');
    const response = await request(base.href, {
      method: 'POST', signal,
      headers: { ...await common(), 'Upload-Length': String(file.size), 'Upload-Metadata': meta, 'x-upsert': 'false' },
    });
    const location = response.headers.get('Location');
    if (!location) throw new Error('INVALID_UPLOAD_LOCATION');
    const url = new URL(location, base);
    if (url.origin !== base.origin) throw new Error('INVALID_UPLOAD_LOCATION');
    state.uploadUrl = url.href;
  }
  await onProgress(offset, file.size);
  while (offset < file.size) {
    const end = Math.min(offset + CHUNK_BYTES, file.size);
    const response = await request(state.uploadUrl, {
      method: 'PATCH', signal, body: file.slice(offset, end),
      headers: { ...await common(), 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) },
    });
    const next = Number(response.headers.get('Upload-Offset'));
    if (next !== end) throw new Error('INVALID_UPLOAD_OFFSET');
    offset = next;
    await onProgress(offset, file.size);
  }
}
