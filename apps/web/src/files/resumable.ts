import { Upload, type UploadOptions, type UrlStorage } from 'tus-js-client';
import { FILE_BUCKET, TUS_THRESHOLD_BYTES } from '../../../../packages/shared/src/inbox/files';

export interface ResumableOptions {
  /** 예: https://<project>.supabase.co/storage/v1/upload/resumable */
  endpoint: string;
  /** 요청마다 새로 읽어 세션 갱신을 따른다. */
  accessToken: () => Promise<string | null>;
  /** 공개 publishable key. API 게이트웨이가 요구한다. */
  apiKey: string;
  objectKey: string;
  contentType: string | null;
  signal: AbortSignal;
  onProgress: (sent: number, total: number) => void;
  /** 이어 보낼 업로드 주소 보관소. 브라우저 기본값은 localStorage다. */
  urlStorage?: UrlStorage;
}

type UploadLike = Pick<Upload, 'start' | 'abort' | 'findPreviousUploads' | 'resumeFromPreviousUpload'>;
export type UploadFactory = (input: unknown, options: UploadOptions) => UploadLike;

const defaultFactory: UploadFactory = (input, options) => new Upload(input as File, options);

/**
 * TUS 업로드. 지문을 객체 키로 고정해 같은 예약에서만 이어 보낸다.
 * 중단(로그아웃 등)되면 ABORTED로 끝나고 이후 진행률 콜백은 버린다.
 */
export function uploadResumable(input: unknown, options: ResumableOptions, factory = defaultFactory): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      options.signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const upload = factory(input, {
      endpoint: options.endpoint,
      chunkSize: TUS_THRESHOLD_BYTES,
      retryDelays: [0, 3000, 5000, 10000, 20000],
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      fingerprint: async () => `dtsync-tus:${options.objectKey}`,
      headers: { apikey: options.apiKey, 'x-upsert': 'false' },
      ...(options.urlStorage ? { urlStorage: options.urlStorage } : {}),
      metadata: {
        bucketName: FILE_BUCKET,
        objectName: options.objectKey,
        contentType: options.contentType ?? 'application/octet-stream',
        cacheControl: '3600',
      },
      onBeforeRequest: async (request) => {
        const token = await options.accessToken();
        if (token) request.setHeader('authorization', `Bearer ${token}`);
      },
      onProgress: (sent, total) => {
        if (!settled) options.onProgress(sent, total);
      },
      onSuccess: () => finish(),
      onError: (error) => finish(error),
    });
    const onAbort = () => {
      void upload.abort(false);
      finish(new Error('ABORTED'));
    };
    options.signal.addEventListener('abort', onAbort);
    upload.findPreviousUploads().then((previous) => {
      if (settled) return;
      if (previous.length > 0) upload.resumeFromPreviousUpload(previous[0]);
      upload.start();
    }, (error) => finish(error));
  });
}
