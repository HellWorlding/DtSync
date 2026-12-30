// Everything the app needs from its infrastructure, and nothing about which
// infrastructure that is. Screens and the modules in this folder depend only on
// this file; one adapter implements it for a concrete provider. Replacing the
// provider means writing another adapter, not touching the app.
//
// The contract is deliberately small. The server is an untrusted store and relay:
// it never sees inbox or document plaintext, so nothing here carries any. The one
// secret that does pass through is the sign-in password, which is why the
// encryption passphrase must be a different value.

export interface BackendError {
  message: string;
  code?: string;
}

export interface BackendResult<T = any> {
  data: T | null;
  error: BackendError | null;
}

export interface BackendSession {
  userId: string;
  email: string | null;
}

export interface Subscription {
  close(): void;
}

export interface RelayChannel extends Subscription {
  // Dropped silently while the channel is not connected; callers must not rely on delivery.
  send(event: string, payload: unknown): void;
}

// Kept by the caller between attempts so an interrupted upload can continue.
export interface UploadState {
  uploadUrl: string | null;
}

export interface UploadOptions {
  signal: AbortSignal;
  state: UploadState;
  // The upload stops with AUTH_REQUIRED if another account becomes signed in.
  expectedUserId: string;
  onProgress(sent: number, total: number): void | Promise<void>;
}

export interface Backend {
  // --- Server functions -----------------------------------------------------
  // Named operations defined in DOCS/CONTRACTS.md. Failures come back in `error`
  // with the contract's error name inside `message`; nothing is thrown for them.
  // A request that could not be completed (offline, lost response) also arrives in
  // `error`, with a message that is not a contract name. An expired or invalid
  // session is reported with AUTH_REQUIRED in the message, whatever the provider calls it.
  rpc(name: string, args?: Record<string, unknown>): Promise<BackendResult>;

  // --- Accounts -------------------------------------------------------------
  session(): Promise<BackendSession | null>;
  // False when sign-in did not succeed for any reason the provider reports; may throw
  // when the request could not be made at all. Callers treat both as "not signed in".
  signIn(email: string, password: string): Promise<boolean>;
  // Creates an account with an invite code and signs it in. 'invite' means the code
  // was not accepted, for any reason; 'rejected' covers everything else the provider
  // refuses (address already registered, password too weak). May throw when the
  // request could not be made at all.
  signUp(email: string, password: string, inviteCode: string): Promise<'ok' | 'invite' | 'rejected'>;
  // `everywhere` revokes every session of the account. False when it could not be done.
  signOut(everywhere?: boolean): Promise<boolean>;
  // Must call the listener soon after subscribing with the current session, also when
  // there is none (null), and again whenever it changes. Screens wait for that first call.
  onSession(listener: (session: BackendSession | null) => void): Subscription;

  // --- Encrypted objects ----------------------------------------------------
  // Creates the object at `objectKey`; must never overwrite an existing one.
  upload(objectKey: string, data: Blob, options: UploadOptions): Promise<void>;
  download(objectKey: string): Promise<Blob>;

  // --- Change signals and relay ----------------------------------------------
  // Reports updates of one counter row (`inbox_versions`, `doc_versions`). Only the
  // row's own columns are delivered; missed signals are expected and tolerated.
  // `onStatus(false)` means a connection attempt failed or was lost; it must not be
  // called before the first attempt has resolved. Neither callback runs after close().
  watch(table: 'inbox_versions' | 'doc_versions', column: string, value: string,
    onChange: (row: Record<string, unknown>) => void, onStatus: (connected: boolean) => void): Subscription;
  // Passes messages between devices that opened the same topic. Nothing is stored,
  // and only parties the server authorizes for the topic may join.
  relay(topic: string, onMessage: (event: string, payload: unknown) => void, onStatus: (connected: boolean) => void): RelayChannel;
}
