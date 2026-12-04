import { Capacitor, registerPlugin } from '@capacitor/core';
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type { Alert, DetectionStatus, NotificationKind, NotificationSettings, Period } from '@unresub/core';

const SERVER_KEY = 'unresub.server';
const TOKEN_KEY = 'unresub.session';

/** True inside the Android app (Capacitor WebView), where the server is remote and chosen at sign-in. */
export const isNative = Capacitor.isNativePlatform();

const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string | null) => {
    try {
      v ? localStorage.setItem(k, v) : localStorage.removeItem(k);
    } catch {}
  },
};

/** The browser build talks to its own origin; the app to the server URL the user typed (or a build-time default). */
export const getServer = () => (isNative ? store.get(SERVER_KEY) ?? import.meta.env.VITE_API_BASE ?? '' : import.meta.env.VITE_API_BASE ?? '').replace(/\/$/, '');
export const setServer = (url: string | null) => store.set(SERVER_KEY, url?.trim().replace(/\/$/, '') || null);

// The app keeps a bearer token (cookies don't cross from the WebView's origin); the browser uses an httpOnly cookie plus a CSRF token.
const getToken = () => (isNative ? store.get(TOKEN_KEY) : null);
const setToken = (t: string | null) => {
  if (!isNative) return;
  store.set(TOKEN_KEY, t);
  if (!t) void nativeSession(null);
};
let csrfToken: string | null = null;

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const call = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
  const token = getToken();
  let res: Response;
  try {
    res = await fetch(`${getServer()}/api${path}`, {
      ...init,
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(csrfToken && { 'X-CSRF-Token': csrfToken }),
        ...init.headers,
      },
    });
  } catch {
    throw new ApiError(0, isNative ? `Can't reach ${getServer() || 'the server'}` : "Can't reach the server");
  }
  if (!res.ok) {
    const msg = await res.json().then(b => b.error ?? b.message, () => res.statusText).catch(() => res.statusText);
    throw new ApiError(res.status, msg || res.statusText);
  }
  return res.status === 204 ? (undefined as T) : res.json();
};

const send = <T>(method: string, path: string, body?: unknown) =>
  call<T>(path, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });

export interface User {
  id: string;
  username: string;
  isAdmin: boolean;
  createdAt: number;
  passkeys?: number;
}

export interface AuthStatus {
  setupRequired: boolean;
  legacyData: boolean;
  signup: 'invite' | 'open';
  user: User | null;
  /** Signed in, but must add a passkey before anything else (recovery, re-enrol link, old password account). */
  mustEnrol: boolean;
  csrfToken: string | null;
}

export interface SignedIn {
  user: User;
  mustEnrol: boolean;
  csrfToken: string | null;
  token?: string;
  /** Shown once, right after the account (or its first passkey) is created. */
  recoveryCodes?: string[] | null;
}

export interface Passkey {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  synced: boolean;
}

type Options = { flowId: string; options: Record<string, any> };

// The browser uses WebAuthn directly. The Android app can't (its WebView origin is https://localhost),
// so it goes through the native Credential Manager plugin (MainActivity's PasskeyPlugin).
const NativePasskey = registerPlugin<{
  create(o: { requestJson: string }): Promise<{ responseJson: string }>;
  get(o: { requestJson: string }): Promise<{ responseJson: string }>;
}>('Passkey');

// The app's WebView ignores <a download> with blob URLs, so it writes to Downloads natively (SaveFilePlugin).
const NativeSaveFile = registerPlugin<{
  save(o: { name: string; mime: string; text: string }): Promise<{ saved: boolean; bytes: number; location: string }>;
}>('SaveFile');

/** Saves text as a file: a download in the browser, Downloads in the app. Returns where it went. */
export const saveFile = async (name: string, text: string, mime = 'text/plain') => {
  if (isNative) {
    try {
      return (await NativeSaveFile.save({ name, mime, text })).location;
    } catch (e) {
      if ((e as { code?: string }).code === 'UNIMPLEMENTED') throw new Error('Update the app to save files.');
      throw e;
    }
  }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type: mime })), download: name });
  document.body.append(a);
  a.click();
  a.remove();
  // Revoking right away cancels the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  return 'Downloads';
};

const passkeyError = (e: unknown) => {
  const name = (e as { name?: string })?.name;
  const msg = (e as Error)?.message ?? String(e);
  if (name === 'NotAllowedError' || /cancel/i.test(msg)) return new Error('Passkey request cancelled.');
  if (name === 'InvalidStateError') return new Error('This device already has a passkey for this account.');
  return new Error(msg || "The passkey didn't work. Try again.");
};

const createPasskey = async (options: Record<string, any>) => {
  try {
    if (isNative) return JSON.parse((await NativePasskey.create({ requestJson: JSON.stringify(options) })).responseJson);
    return await startRegistration({ optionsJSON: options as any });
  } catch (e) {
    throw passkeyError(e);
  }
};

const usePasskey = async (options: Record<string, any>) => {
  try {
    if (isNative) return JSON.parse((await NativePasskey.get({ requestJson: JSON.stringify(options) })).responseJson);
    return await startAuthentication({ optionsJSON: options as any });
  } catch (e) {
    throw passkeyError(e);
  }
};

export const passkeysSupported = () => isNative || browserSupportsWebAuthn();

const client = isNative ? 'app' : 'web';
const signedIn = (r: SignedIn) => {
  csrfToken = r.csrfToken;
  if (r.token) setToken(r.token);
  void nativeSession(r.user.id);
  return r;
};

export const auth = {
  status: async () => {
    const s = await call<AuthStatus>('/auth/status');
    csrfToken = s.csrfToken;
    if (s.user) void nativeSession(s.user.id);
    return s;
  },
  /** Setup (first admin, with the setup code) or sign-up (open, or with an invite). */
  register: async (b: { username: string; setupCode?: string; invite?: string }) => {
    const { flowId, options } = await send<Options>('POST', '/auth/register/options', b);
    const response = await createPasskey(options);
    return signedIn(await send<SignedIn>('POST', '/auth/register/verify', { flowId, response, client }));
  },
  signIn: async () => {
    const { flowId, options } = await send<Options>('POST', '/auth/login/options', {});
    const response = await usePasskey(options);
    return signedIn(await send<SignedIn>('POST', '/auth/login/verify', { flowId, response, client }));
  },
  recover: (username: string, code: string) => send<SignedIn>('POST', '/auth/recover', { username, code, client }).then(signedIn),
  reenrol: (token: string) => send<SignedIn>('POST', '/auth/reenrol', { token, client }).then(signedIn),
  /** Accounts made before passkeys: one last password sign-in, only to add a passkey. */
  passwordOnce: (username: string, password: string) => send<SignedIn>('POST', '/auth/login', { username, password, client }).then(signedIn),
  logout: async () => {
    // This browser shouldn't keep getting the account's notifications after signing out.
    if (!isNative) await deviceNotifications.disable().catch(() => {});
    await send<void>('POST', '/auth/logout').catch(() => {});
    csrfToken = null;
    setToken(null);
  },
  /** Forget a session the server no longer accepts. */
  forget: () => ((csrfToken = null), setToken(null)),
  me: () => call<User & { recoveryCodesLeft: number }>('/me'),
  passkeys: () => call<Passkey[]>('/me/passkeys'),
  addPasskey: async (name?: string) => {
    const { flowId, options } = await send<Options>('POST', '/me/passkeys/options', {});
    const response = await createPasskey(options);
    return send<{ recoveryCodes: string[] | null }>('POST', '/me/passkeys/verify', { flowId, response, name });
  },
  renamePasskey: (id: string, name: string) => send<void>('PATCH', `/me/passkeys/${encodeURIComponent(id)}`, { name }),
  removePasskey: (id: string) => send<void>('DELETE', `/me/passkeys/${encodeURIComponent(id)}`),
  newRecoveryCodes: () => send<{ recoveryCodes: string[] }>('POST', '/me/recovery-codes', {}),
  deleteAccount: async () => {
    const { flowId, options } = await send<Options>('POST', '/me/confirm', {});
    const response = await usePasskey(options);
    await send<void>('DELETE', '/me', { flowId, response });
    setToken(null);
  },
  exportData: () => call<unknown>('/me/export'),
};

export interface Invite {
  id: number;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  usedBy: string | null;
}

export const admin = {
  users: () => call<User[]>('/admin/users'),
  setAdmin: (id: string, isAdmin: boolean) => send<User>('PATCH', `/admin/users/${id}`, { isAdmin }),
  deleteUser: (id: string) => send<void>('DELETE', `/admin/users/${id}`),
  reenrolLink: (id: string) => send<{ token: string; expiresAt: number }>('POST', `/admin/users/${id}/reenrol`, {}),
  invites: () => call<Invite[]>('/admin/invites'),
  createInvite: () => send<{ code: string; expiresAt: number }>('POST', '/admin/invites', {}),
  deleteInvite: (id: number) => send<void>('DELETE', `/admin/invites/${id}`),
  settings: () => call<{ signup: 'invite' | 'open' }>('/admin/settings'),
  setSignup: (signup: 'invite' | 'open') => send<{ signup: 'invite' | 'open' }>('PUT', '/admin/settings', { signup }),
};

export interface SubscriptionItem {
  key: string;
  serviceId: string | null;
  name: string;
  detectedName: string;
  period: Period;
  price: number;
  currency: number;
  localPrice: number;
  rate: number;
  monthly: number;
  annual: number;
  monthlyLocal: number;
  annualLocal: number;
  lastChargeAt: number;
  nextChargeAt: number;
  chargeCount: number;
  confidence: number;
  status: DetectionStatus;
  userStatus: 'confirmed' | null;
  /** active: charging; inactive: an expected charge didn't come; archived: by the user or after long silence. */
  lifecycle: 'active' | 'inactive' | 'archived';
  archivedBy: 'user' | 'auto' | null;
  archivedAt: number | null;
  needsDetails: boolean;
  cancelUrl: string | null;
  notes: string | null;
  remindDays: number | null;
  category: string | null;
  account: { id: string; maskedPan: string | null; type: string | null; isSubscriptionCard: boolean } | null;
  onMainCard: boolean;
  groupKey: string;
  /** One merchant may really be several subscriptions: offer "split by price". */
  canSplit: boolean;
  /** Came from a split; undo through groupKey. */
  isSplit: boolean;
  /** Series folded into this one. */
  merged: { key: string; name: string }[];
  periodCorrected: boolean;
  /** Created by hand from a transaction. */
  manual: boolean;
  /** Card it was charged to before the current one, when it moved (e.g. main card to subscriptions card). */
  movedFrom: { id: string; maskedPan: string | null } | null;
  /** Keys folded in automatically because the subscription moved to a card in another currency. */
  autoLinked: string[];
}

export interface TransactionRow {
  id: string;
  accountId: string;
  time: number;
  description: string;
  mcc: number | null;
  amount: number;
  accountCurrency: number;
  operationAmount: number;
  operationCurrency: number;
  counterName?: string | null;
  hold?: boolean;
  subscriptionKey: string | null;
  subscriptionName: string | null;
  /** Unlinked from a subscription by the user */
  excluded?: boolean;
  details?: TransactionDetails;
}

/** The rest of monobank's statement item; null when the bank didn't send it. Amounts in account-currency minor units. */
export interface TransactionDetails {
  bankId: string | null;
  originalMcc: number | null;
  commissionRate: number | null;
  cashbackAmount: number | null;
  /** Card balance right after this operation */
  balance: number | null;
  comment: string | null;
  receiptId: string | null;
  invoiceId: string | null;
  counterEdrpou: string | null;
  counterIban: string | null;
}

export interface HistoryRow {
  id: string;
  time: number;
  description: string;
  /** Merchant currency, positive minor units */
  price: number;
  currency: number;
  /** UAH at this charge's own rate */
  local: number | null;
  rate: number | null;
  hold: boolean;
  card: { id: string; maskedPan: string | null; currency: number } | null;
  /** Set on the first charge after the subscription moved cards */
  movedFrom: { id: string; maskedPan: string | null } | null;
  priceChange: { from: number; delta: number; pct: number } | null;
  currencyChanged: boolean;
}

export interface HistoryResponse {
  key: string;
  count: number;
  totalLocal: number;
  totalByCurrency: Record<string, number>;
  since: number | null;
  items: HistoryRow[];
}

export interface TransactionFilters {
  q?: string;
  account?: string;
  from?: number;
  to?: number;
  min?: number;
  max?: number;
  debit?: boolean;
  unassigned?: boolean;
  limit?: number;
  offset?: number;
}

export interface SimilarResponse {
  transaction: TransactionRow;
  groupKey: string;
  suggested: { name: string; serviceId: string | null };
  items: (TransactionRow & { sameAmount: boolean })[];
}

export interface SubscriptionsResponse {
  items: SubscriptionItem[];
  alerts: Alert[];
  totals: { monthlyLocal: number; annualLocal: number; count: number };
  hasSubscriptionCard: boolean;
}

export interface Source {
  id: string;
  kind: string;
  name: string;
  webhookUrl: string | null;
  sync: SyncStatus;
  progress: AccountProgress[];
}

export interface SyncStatus {
  running: boolean;
  phase: 'idle' | 'incremental' | 'backfill';
  state: 'idle' | 'fetching' | 'waiting_rate_limit' | 'retrying';
  currentAccountId: string | null;
  /** Epoch ms of the next allowed bank request */
  nextRequestAt: number | null;
  /** Requests done / planned in the current run */
  done: number;
  total: number;
  etaSeconds: number | null;
  remainingByAccount: Record<string, number>;
  lastError: string | null;
  lastFinishedAt: number | null;
}

/** Per card, derived from stored data, so it survives server restarts. */
export interface AccountProgress {
  accountId: string;
  maskedPan: string | null;
  currency: number;
  type: string | null;
  monthsDone: number;
  monthsTotal: number;
  historyFrom: number | null;
  syncedTo: number | null;
  state: 'syncing' | 'queued' | 'done' | 'error' | 'pending';
}

export interface Account {
  id: string;
  sourceId: string;
  currency: number;
  balance: number;
  maskedPan: string | null;
  iban?: string | null;
  type: string | null;
  isSubscriptionCard: boolean;
}

export interface CatalogEntry {
  id: string;
  name: string;
  category: string;
  cancelUrl: string | null;
}

export type OverridePatch = Partial<{
  archived: boolean;
  name: string | null;
  serviceId: string | null;
  period: Period | null;
  status: 'confirmed' | null;
  cancelUrl: string | null;
  notes: string | null;
  remindDays: number | null;
  mergedInto: string | null;
}>;

export const api = {
  subscriptions: () => call<SubscriptionsResponse>('/subscriptions'),
  updateSubscription: (key: string, patch: OverridePatch) =>
    call<void>(`/subscriptions/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  archive: (key: string, archived = true) => api.updateSubscription(key, { archived }),
  /** "Not a subscription": its charges go back to Transactions and detection stops proposing it. */
  dismiss: (key: string) => call<{ batch: string }>(`/subscriptions/${encodeURIComponent(key)}/dismiss`, { method: 'POST' }),
  undoDismiss: (batch: string) => call<void>(`/suppressions/${encodeURIComponent(batch)}`, { method: 'DELETE' }),
  merge: (key: string, into: string | null) => api.updateSubscription(key, { mergedInto: into }),
  setSplit: (groupKey: string, split: boolean) =>
    call<void>(`/split-groups/${encodeURIComponent(groupKey)}`, { method: split ? 'PUT' : 'DELETE' }),
  transactions: (f: TransactionFilters) => {
    const qs = new URLSearchParams(
      Object.entries(f).flatMap(([k, v]) => (v === undefined || v === '' || v === false ? [] : [[k, v === true ? '1' : String(v)]])),
    );
    return call<{ total: number; items: TransactionRow[] }>(`/transactions?${qs}`);
  },
  history: (key: string) => call<HistoryResponse>(`/subscriptions/${encodeURIComponent(key)}/transactions`),
  /** Moves a charge (and its billing chain, when the subscription mixes two) to a new subscription or one made by hand. */
  move: (key: string, transactionId: string, to?: string) =>
    call<{ key: string; name: string; moved: number }>(`/subscriptions/${encodeURIComponent(key)}/move`, { method: 'POST', body: JSON.stringify({ transactionId, to }) }),
  unlink: (key: string, transactionId: string) =>
    call<void>(`/subscriptions/${encodeURIComponent(key)}/unlink`, { method: 'POST', body: JSON.stringify({ transactionId }) }),
  relink: (transactionId: string) => call<void>(`/excluded-transactions/${encodeURIComponent(transactionId)}`, { method: 'DELETE' }),
  similar: (id: string) => call<SimilarResponse>(`/transactions/${encodeURIComponent(id)}/similar`),
  createManual: (body: { transactionId: string; name: string; serviceId: string | null; period: Period; matchAmount: boolean; attachIds: string[] }) =>
    call<{ key: string }>('/manual-subscriptions', { method: 'POST', body: JSON.stringify(body) }),
  deleteManual: (key: string) => call<void>(`/manual-subscriptions/${encodeURIComponent(key)}`, { method: 'DELETE' }),
  sources: () => call<Source[]>('/sources'),
  connectMonobank: (token: string) =>
    call<{ id: string; name: string; accounts: number; webhook: string }>('/sources/monobank', { method: 'POST', body: JSON.stringify({ token }) }),
  syncSource: (id: string) => call<void>(`/sources/${id}/sync`, { method: 'POST' }),
  deleteSource: (id: string) => call<void>(`/sources/${id}`, { method: 'DELETE' }),
  accounts: () => call<Account[]>('/accounts'),
  setSubscriptionCard: (id: string, isSubscriptionCard: boolean) =>
    call<void>(`/accounts/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ isSubscriptionCard }) }),
  catalog: () => call<CatalogEntry[]>('/catalog'),
};

// --- Notifications ---

export type { NotificationKind, NotificationSettings };

export interface NotificationItem {
  id: number;
  kind: NotificationKind;
  subscriptionKey: string | null;
  title: string;
  body: string;
  createdAt: number;
}

type SettingsReply = { settings: NotificationSettings; webPushKey: string | null };

export const notificationsApi = {
  settings: () => call<SettingsReply>('/notifications/settings'),
  save: (patch: { kinds?: Partial<Record<NotificationKind, boolean>>; timeZone?: string }) => send<SettingsReply>('PUT', '/notifications/settings', patch),
  list: (after?: number) => call<{ items: NotificationItem[]; latestId: number }>(`/notifications${after != null ? `?after=${after}` : ''}`),
};

/**
 * The Android app shows notifications itself (NotificationsPlugin): a background job polls
 * /api/notifications with the session token, so no Google push service is involved.
 */
const NativeNotifications = registerPlugin<{
  setSession(o: { server: string; token: string | null; userId: string | null }): Promise<void>;
  enable(o: { afterId: number }): Promise<{ permission: 'granted' | 'denied' | 'prompt' }>;
  disable(): Promise<void>;
  status(): Promise<{ enabled: boolean; permission: 'granted' | 'denied' | 'prompt' }>;
}>('UnresubNotifications');

/** Keeps the background job's server, token and user in step with the app's session. */
const nativeSession = async (userId: string | null) => {
  if (!isNative) return;
  await NativeNotifications.setSession({ server: getServer(), token: userId ? getToken() : null, userId }).catch(() => {});
};

export interface DeviceNotifications {
  /** This device can show notifications from UnReSub. */
  supported: boolean;
  enabled: boolean;
  /** The person refused permission; only system or browser settings can undo that. */
  blocked: boolean;
}

const SW_URL = import.meta.env.DEV ? '/src/sw.ts' : '/sw.js';

const pushSupported = () => typeof window !== 'undefined' && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

const keyBytes = (b64url: string) => Uint8Array.from(atob(b64url.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

const sameKey = (a: ArrayBuffer | null | undefined, b: Uint8Array) => !!a && a.byteLength === b.length && new Uint8Array(a).every((v, i) => v === b[i]);

const browserSubscription = async () => (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription() ?? null;

const isUnimplemented = (e: unknown) => (e as { code?: string })?.code === 'UNIMPLEMENTED';

export const deviceNotifications = {
  status: async (): Promise<DeviceNotifications> => {
    if (isNative) {
      try {
        const s = await NativeNotifications.status();
        return { supported: true, enabled: s.enabled && s.permission === 'granted', blocked: s.permission === 'denied' };
      } catch {
        return { supported: false, enabled: false, blocked: false };
      }
    }
    if (!pushSupported()) return { supported: false, enabled: false, blocked: false };
    const blocked = Notification.permission === 'denied';
    const enabled = Notification.permission === 'granted' && !!(await browserSubscription().catch(() => null));
    return { supported: true, enabled, blocked };
  },

  enable: async (): Promise<DeviceNotifications> => {
    if (isNative) {
      const { latestId } = await notificationsApi.list();
      await nativeSession((await auth.me()).id);
      try {
        const { permission } = await NativeNotifications.enable({ afterId: latestId });
        return { supported: true, enabled: permission === 'granted', blocked: permission === 'denied' };
      } catch (e) {
        if (isUnimplemented(e)) throw new Error('Update the app to get notifications.');
        throw e;
      }
    }
    const { webPushKey } = await notificationsApi.settings();
    if (!webPushKey) throw new Error("This server can't send notifications. Update it to the latest version.");
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return { supported: true, enabled: false, blocked: permission === 'denied' };
    const reg = await navigator.serviceWorker.register(SW_URL, { scope: '/', type: import.meta.env.DEV ? 'module' : 'classic' });
    await navigator.serviceWorker.ready;
    const key = keyBytes(webPushKey);
    let sub = await reg.pushManager.getSubscription();
    // A subscription made for another server key can't receive this server's pushes.
    if (sub && !sameKey(sub.options.applicationServerKey, key)) {
      await sub.unsubscribe();
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await send<void>('PUT', '/notifications/push', sub.toJSON());
    return { supported: true, enabled: true, blocked: false };
  },

  disable: async () => {
    if (isNative) {
      await NativeNotifications.disable().catch(e => {
        if (!isUnimplemented(e)) throw e;
      });
      return;
    }
    if (!pushSupported()) return;
    const sub = await browserSubscription();
    if (!sub) return;
    await send<void>('DELETE', '/notifications/push', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe();
  },
};
