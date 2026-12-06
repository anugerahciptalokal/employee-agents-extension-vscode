import crypto from 'crypto';

export const DEFAULT_CLOUD_SERVER_URL = 'https://employee-agents.com';

export interface IdeDeviceSession {
  serverUrl: string;
  deviceId: string;
  deviceToken: string;
}

export interface IdePairPayload {
  deviceId: string;
  deviceName: string;
  platform: string;
  clientType: 'ide-extension';
  pinCode: string;
}

export interface IdeAgent {
  id: string;
  name: string;
  role?: string;
  avatar?: string;
}

export interface IdeChannel {
  id: string;
  name: string;
  description?: string;
}

export interface IdeInteractiveQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface IdeInteractiveQuestion {
  question: string;
  options: IdeInteractiveQuestionOption[];
  allowCustom?: boolean;
}

export interface IdeMessageAttachment {
  relativePath?: string;
  apiUrl?: string;
  fileName?: string;
}

export interface IdeMessage {
  id: string;
  channelId: string;
  senderId?: string;
  senderName: string;
  senderType: 'user' | 'agent' | 'system';
  content: string;
  attachmentPath?: string;
  attachments?: IdeMessageAttachment[];
  interactiveQuestion?: IdeInteractiveQuestion;
  createdAt: number;
}

export interface IdeThinkingSnapshot {
  turnId?: string;
  agentName?: string;
  status?: 'streaming' | 'done';
  steps?: string[];
  reasoningText?: string;
}

export interface IdeQueuedMessage {
  messageId: string;
  content?: string;
  targetAgentName?: string;
}

export interface IdeWorkspaceSnapshot {
  channels: IdeChannel[];
  agents: IdeAgent[];
  messagesByConversation: Record<string, IdeMessage[]>;
  generatingConversations: Record<string, boolean>;
  thinkingByConversation?: Record<string, IdeThinkingSnapshot | null>;
  queuedMessagesByConversation?: Record<string, IdeQueuedMessage[]>;
}

export interface IdeCloudWorkspace {
  workspaceId: string;
  name: string;
  role: string;
}

export interface CodeContextInput {
  relativePath: string;
  languageId?: string;
  startLine?: number;
  endLine?: number;
  code: string;
  userPrompt?: string;
}

export function normalizeServerUrl(input?: string | null): string {
  const trimmed = (input || '').trim();
  if (!trimmed) return DEFAULT_CLOUD_SERVER_URL;
  return trimmed.replace(/\/+$/, '');
}

export function toWsUrl(serverUrl: string, deviceId: string): string {
  const clean = normalizeServerUrl(serverUrl);
  const wsBase = clean.startsWith('https://')
    ? `wss://${clean.slice('https://'.length)}`
    : clean.startsWith('http://')
      ? `ws://${clean.slice('http://'.length)}`
      : `wss://${clean}`;
  return `${wsBase}/api/ws?deviceId=${encodeURIComponent(deviceId)}`;
}

export function toWorkspaceWsUrl(serverUrl: string, deviceId: string): string {
  const clean = normalizeServerUrl(serverUrl);
  const wsBase = clean.startsWith('https://')
    ? `wss://${clean.slice('https://'.length)}`
    : clean.startsWith('http://')
      ? `ws://${clean.slice('http://'.length)}`
      : `wss://${clean}`;
  return `${wsBase}/api/workspace/ws?deviceId=${encodeURIComponent(deviceId)}`;
}

export function toIdeWsUrl(
  serverUrl: string,
  deviceId: string,
  meta?: { ideName?: string; projectName?: string }
): string {
  const clean = normalizeServerUrl(serverUrl);
  const wsBase = clean.startsWith('https://')
    ? `wss://${clean.slice('https://'.length)}`
    : clean.startsWith('http://')
      ? `ws://${clean.slice('http://'.length)}`
      : `wss://${clean}`;
  const params = new URLSearchParams({ deviceId });
  if (meta?.ideName) params.set('ideName', meta.ideName);
  if (meta?.projectName) params.set('projectName', meta.projectName);
  return `${wsBase}/api/ide/ws?${params.toString()}`;
}

export function isTransientHttpStatus(statusCode?: number): boolean {
  if (typeof statusCode !== 'number') return true;
  return statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

export function computeReconnectDelayMs(attempt: number, baseMs = 2000, maxMs = 15000): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(maxMs, baseMs * Math.pow(2, Math.min(safeAttempt, 4)));
}

export async function resolveToolApproval(
  session: IdeDeviceSession,
  approvalId: string,
  approved: boolean,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  const res = await fetchImpl(`${cleanUrl}/api/chat/approve-tool`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': session.deviceId
    },
    body: JSON.stringify({ approvalId, approved })
  });
  if (!res.ok) {
    const msg = await parseErrorMessage(res, `Failed to resolve approval (${res.status}).`);
    throw new Error(msg);
  }
}

export function formatCodeContextMessage(input: CodeContextInput): string {
  const lang = (input.languageId || '').trim();
  const lineSuffix =
    typeof input.startLine === 'number' && typeof input.endLine === 'number'
      ? ` (L${input.startLine}-L${input.endLine})`
      : '';
  const header = `Context from \`${input.relativePath}\`${lineSuffix}:`;
  const fenced = `\`\`\`${lang}\n${input.code}\n\`\`\``;
  const prompt = (input.userPrompt || '').trim();
  return prompt ? `${prompt}\n\n${header}\n${fenced}` : `${header}\n${fenced}`;
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { message?: string; error?: string };
    return body.message || body.error || fallback;
  } catch {
    return fallback;
  }
}

export async function pairWithServer(
  serverUrl: string,
  payload: IdePairPayload,
  fetchImpl: typeof fetch = fetch
): Promise<IdeDeviceSession> {
  const cleanUrl = normalizeServerUrl(serverUrl);
  let res = await fetchImpl(`${cleanUrl}/api/mobile/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (res.status === 404) {
    res = await fetchImpl(`${cleanUrl}/api/device/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  }

  if (!res.ok) {
    const msg = await parseErrorMessage(res, `Pairing failed (${res.status}).`);
    throw new Error(msg);
  }

  const data = (await res.json()) as { deviceId?: string; deviceToken?: string };
  return {
    serverUrl: cleanUrl,
    deviceId: data.deviceId || payload.deviceId,
    deviceToken: data.deviceToken || `tok_${Date.now()}`
  };
}

const DEFAULT_SYNC_FETCH_TIMEOUT_MS = 10_000;

export type WsSyncAction = 'immediate' | 'debounced' | 'ignore';

/**
 * Classifies incoming workspace WebSocket event types so high-frequency streaming
 * tokens never trigger HTTP workspace sync floods, while terminal/mutation events
 * trigger an immediate authoritative refresh.
 */
export function classifyWsSyncAction(eventType?: string): WsSyncAction {
  if (!eventType) return 'debounced';
  if (eventType === 'turn:delta' || eventType === 'turn:reasoning') {
    return 'ignore';
  }
  if (eventType === 'turn:done' || eventType === 'workspace:updated') {
    return 'immediate';
  }
  return 'debounced';
}

export function lookupConversationState<T>(
  map: Record<string, T> | undefined | null,
  convId: string | null | undefined
): T | undefined {
  if (!map || !convId) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, convId)) {
    return map[convId];
  }
  const lower = convId.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(map, lower)) {
    return map[lower];
  }
  return undefined;
}

export async function fetchWorkspaceSnapshot(
  session: IdeDeviceSession,
  fetchImpl: typeof fetch = fetch
): Promise<IdeWorkspaceSnapshot> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_SYNC_FETCH_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchImpl(`${cleanUrl}/api/workspace`, {
      cache: 'no-store',
      headers: {
        'X-Device-Id': session.deviceId,
        'Cache-Control': 'no-cache'
      },
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const msg = await parseErrorMessage(res, `Workspace sync failed (${res.status}).`);
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as Partial<IdeWorkspaceSnapshot>;
  return {
    channels: Array.isArray(data.channels) ? data.channels : [],
    agents: Array.isArray(data.agents) ? data.agents : [],
    messagesByConversation: data.messagesByConversation || {},
    generatingConversations: data.generatingConversations || {},
    thinkingByConversation:
      data.thinkingByConversation && typeof data.thinkingByConversation === 'object'
        ? data.thinkingByConversation
        : {},
    queuedMessagesByConversation:
      data.queuedMessagesByConversation && typeof data.queuedMessagesByConversation === 'object'
        ? data.queuedMessagesByConversation
        : {}
  };
}

export async function fetchConversationMessages(
  session: IdeDeviceSession,
  conversationId: string,
  limit = 50,
  fetchImpl: typeof fetch = fetch
): Promise<IdeMessage[] | null> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_SYNC_FETCH_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchImpl(
      `${cleanUrl}/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=${limit}`,
      {
        cache: 'no-store',
        headers: {
          'X-Device-Id': session.deviceId,
          'Cache-Control': 'no-cache'
        },
        signal: controller.signal
      }
    );
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    return null;
  }
  const payload = (await res.json()) as { messages?: Array<Record<string, unknown>> };
  const rawList = Array.isArray(payload?.messages) ? payload.messages : [];
  return rawList
    .map((m) => {
      const createdAt =
        typeof m.createdAt === 'number'
          ? m.createdAt
          : typeof m.created_at === 'number'
            ? m.created_at
            : Date.now();
      const senderType: 'user' | 'agent' | 'system' =
        m.senderType === 'agent' ? 'agent' : m.senderType === 'system' ? 'system' : 'user';
      const rawIq = m.interactiveQuestion as IdeInteractiveQuestion | undefined;
      const interactiveQuestion =
        rawIq && typeof rawIq === 'object' && Array.isArray(rawIq.options) && rawIq.options.length > 0
          ? rawIq
          : undefined;
      return {
        id: String(m.id || `msg-${createdAt}`),
        channelId: String(m.channelId || conversationId),
        senderId: typeof m.senderId === 'string' ? m.senderId : undefined,
        senderName: String(m.senderName || (senderType === 'user' ? 'You' : 'Agent')),
        senderType,
        content: String(m.content || ''),
        attachmentPath: typeof m.attachmentPath === 'string' ? m.attachmentPath : undefined,
        attachments: Array.isArray(m.attachments) ? (m.attachments as IdeMessageAttachment[]) : undefined,
        interactiveQuestion,
        createdAt
      };
    })
    .sort((a, b) => a.createdAt - b.createdAt);
}

export async function fetchCloudWorkspaces(
  session: IdeDeviceSession,
  fetchImpl: typeof fetch = fetch
): Promise<{ workspaces: IdeCloudWorkspace[]; activeWorkspaceId: string | null }> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  const res = await fetchImpl(`${cleanUrl}/api/cloud/workspaces`, {
    headers: { 'X-Device-Id': session.deviceId }
  });
  if (!res.ok) {
    return { workspaces: [], activeWorkspaceId: null };
  }
  const data = (await res.json()) as {
    workspaces?: IdeCloudWorkspace[];
    activeWorkspaceId?: string;
  };
  return {
    workspaces: Array.isArray(data.workspaces) ? data.workspaces : [],
    activeWorkspaceId: data.activeWorkspaceId || null
  };
}

export function shouldPromptWorkspacePicker(input: {
  workspaces: IdeCloudWorkspace[];
  hasConfirmedWorkspace: boolean;
}): boolean {
  return Array.isArray(input.workspaces) && input.workspaces.length > 0 && !input.hasConfirmedWorkspace;
}

/**
 * When restoring an existing session after an extension update, an unset
 * confirmation flag (`undefined`) means the user was already logged in on an
 * older version and must stay signed in without being forced back to a picker
 * or login screen. Only an explicit `false` (fresh sign-in) triggers the picker.
 */
export function resolveRestoredWorkspaceConfirmed(storedFlag: boolean | undefined): boolean {
  return storedFlag !== false;
}

export async function switchCloudWorkspace(
  session: IdeDeviceSession,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; workspaceId?: string; error?: string }> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  const res = await fetchImpl(`${cleanUrl}/api/cloud/workspaces/switch`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': session.deviceId
    },
    body: JSON.stringify({ workspaceId })
  });
  const data = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    activeWorkspaceId?: string;
    workspaceId?: string;
    error?: string;
  };
  if (!res.ok || data.success === false) {
    return {
      ok: false,
      error: data.error || `Failed to switch workspace (HTTP ${res.status})`
    };
  }
  return {
    ok: true,
    workspaceId: data.activeWorkspaceId || data.workspaceId || workspaceId
  };
}

export function shouldTriggerAutoInstallUpdate(input: {
  autoUpdateEnabled: boolean;
  availableVersion: string | null | undefined;
  installing: boolean;
}): boolean {
  return Boolean(
    input.autoUpdateEnabled &&
      typeof input.availableVersion === 'string' &&
      input.availableVersion.trim().length > 0 &&
      !input.installing
  );
}

export function hasExtensionUpdateIndicator(status: {
  availableVersion?: string | null;
  installedNeedsReload?: boolean;
}): boolean {
  return Boolean(
    status.installedNeedsReload ||
      (typeof status.availableVersion === 'string' && status.availableVersion.trim().length > 0)
  );
}

export function isImageAttachmentFile(file: {
  mimeType?: string;
  fileName?: string;
  name?: string;
  relativePath?: string;
}): boolean {
  if (typeof file.mimeType === 'string' && file.mimeType.toLowerCase().startsWith('image/')) {
    return true;
  }
  const candidate = (file.fileName || file.name || file.relativePath || '').toLowerCase();
  return /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(candidate);
}

export function buildExtensionAttachmentUrl(
  serverUrl: string,
  pathOrUrl: string,
  deviceId: string
): string {
  const cleanBase = normalizeServerUrl(serverUrl);
  const raw = pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')
    ? pathOrUrl
    : `${cleanBase}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
  if (!deviceId) return raw;
  const sep = raw.includes('?') ? '&' : '?';
  return `${raw}${sep}deviceId=${encodeURIComponent(deviceId)}`;
}

export async function uploadChatAttachment(
  session: IdeDeviceSession,
  payload: {
    conversationId: string;
    fileName: string;
    mimeType: string;
    dataUrl: string;
  },
  fetchImpl: typeof fetch = fetch
): Promise<{
  id: string;
  name: string;
  mimeType: string;
  relativePath: string;
  size?: number;
}> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  const res = await fetchImpl(`${cleanUrl}/api/attachments/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': session.deviceId
    },
    body: JSON.stringify({
      conversationId: payload.conversationId,
      name: payload.fileName,
      mimeType: payload.mimeType,
      dataUrl: payload.dataUrl
    })
  });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !data) {
    throw new Error(
      (typeof data?.error === 'string' && data.error) || `Upload failed (${res.status}).`
    );
  }
  const att = (data.attachment && typeof data.attachment === 'object'
    ? data.attachment
    : data) as Record<string, unknown>;
  return {
    id: String(att.id || `att-${Date.now()}`),
    name: String(att.name || payload.fileName),
    mimeType: String(att.mimeType || payload.mimeType),
    relativePath: String(att.relativePath || ''),
    size: typeof att.size === 'number' ? att.size : undefined
  };
}

export async function sendChatMessage(
  session: IdeDeviceSession,
  payload: {
    conversationId: string;
    conversationType: 'agent' | 'channel';
    content: string;
    senderName?: string;
    messageId?: string;
    attachmentPath?: string;
    visionAttachmentPath?: string;
    attachments?: Array<{
      id: string;
      name: string;
      mimeType?: string;
      relativePath: string;
      size?: number;
    }>;
  },
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  const messageId = payload.messageId || crypto.randomUUID();
  const res = await fetchImpl(`${cleanUrl}/api/chat/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': session.deviceId
    },
    body: JSON.stringify({
      conversationId: payload.conversationId,
      conversationType: payload.conversationType,
      content: payload.content,
      senderName: payload.senderName || 'You',
      messageId,
      requestId: messageId,
      clientSource: 'ide-extension',
      ideDeviceId: session.deviceId,
      ...(payload.attachmentPath ? { attachmentPath: payload.attachmentPath } : {}),
      ...(payload.visionAttachmentPath ? { visionAttachmentPath: payload.visionAttachmentPath } : {}),
      ...(payload.attachments && payload.attachments.length > 0
        ? { attachments: payload.attachments }
        : {})
    })
  });

  if (!res.ok) {
    const msg = await parseErrorMessage(res, `Failed to send message (${res.status}).`);
    throw new Error(msg);
  }
}

export async function cancelChatGeneration(
  session: IdeDeviceSession,
  conversationId: string,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  await fetchImpl(`${cleanUrl}/api/chat/cancel`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': session.deviceId
    },
    body: JSON.stringify({ conversationId })
  });
}

export async function cancelQueuedMessage(
  session: IdeDeviceSession,
  conversationId: string,
  messageId: string,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  await fetchImpl(`${cleanUrl}/api/chat/cancel-queued`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': session.deviceId
    },
    body: JSON.stringify({ conversationId, messageId })
  });
}

export async function revokeDevice(
  session: IdeDeviceSession,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  await fetchImpl(`${cleanUrl}/api/device/revoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': session.deviceId
    },
    body: JSON.stringify({ deviceId: session.deviceId })
  });
}

export function compareSemver(a: string, b: string): number {
  const pa = String(a || '0.0.0')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export async function startBrowserAuth(
  serverUrl: string,
  params: { deviceId: string; deviceName: string; platform?: string },
  fetchImpl: typeof fetch = fetch
): Promise<{ code: string; deviceId: string; authUrl: string; expiresInSeconds: number }> {
  const cleanUrl = normalizeServerUrl(serverUrl);
  const res = await fetchImpl(`${cleanUrl}/api/ide/auth/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      platform: params.platform || 'vscode'
    })
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    code?: string;
    deviceId?: string;
    authUrl?: string;
    expiresInSeconds?: number;
    error?: string;
  };
  if (!res.ok || !data.code || !data.authUrl) {
    throw new Error(data.error || `Could not start browser sign-in (HTTP ${res.status}).`);
  }
  return {
    code: data.code,
    deviceId: data.deviceId || params.deviceId,
    authUrl: data.authUrl,
    expiresInSeconds: data.expiresInSeconds || 300
  };
}

export async function pollBrowserAuth(
  serverUrl: string,
  code: string,
  fetchImpl: typeof fetch = fetch
): Promise<
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'approved'; session: IdeDeviceSession }
> {
  const cleanUrl = normalizeServerUrl(serverUrl);
  const res = await fetchImpl(
    `${cleanUrl}/api/ide/auth/poll?code=${encodeURIComponent(code)}`
  );
  if (!res.ok) return { status: 'pending' };
  const data = (await res.json().catch(() => ({}))) as {
    status?: string;
    deviceId?: string;
    deviceToken?: string;
    serverName?: string;
    pairedAt?: number;
  };
  if (data.status === 'expired') return { status: 'expired' };
  if (data.status === 'approved' && data.deviceId && data.deviceToken) {
    return {
      status: 'approved',
      session: {
        serverUrl: cleanUrl,
        deviceId: data.deviceId,
        deviceToken: data.deviceToken
      }
    };
  }
  return { status: 'pending' };
}

export async function fetchExtensionUpdateMeta(
  serverUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ version: string; vsixUrl: string } | null> {
  const cleanUrl = normalizeServerUrl(serverUrl);
  try {
    const res = await fetchImpl(`${cleanUrl}/downloads/ide-extension-meta.json?t=${Date.now()}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { version?: string; vsixUrl?: string };
    if (!data?.version) return null;
    const rawUrl = data.vsixUrl || '/downloads/employee-agents-extension.vsix';
    return {
      version: String(data.version).trim(),
      vsixUrl: rawUrl.startsWith('http') ? rawUrl : `${cleanUrl}${rawUrl}`
    };
  } catch {
    return null;
  }
}
