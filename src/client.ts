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

export interface IdeCredentialsSignInPayload {
  email: string;
  password: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  clientType: 'ide-extension';
}

export interface IdeAgent {
  id: string;
  name: string;
  role?: string;
  avatar?: string;
  lastMessageAt?: number;
  isPinned?: boolean;
}

export interface IdeChannel {
  id: string;
  name: string;
  description?: string;
  lastMessageAt?: number;
  isPinned?: boolean;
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
  allowMultiple?: boolean;
  recommendedLabel?: string;
  optionPrefix?: string;
  customInputLabel?: string;
}

export interface IdeMessageAttachment {
  relativePath?: string;
  apiUrl?: string;
  fileName?: string;
  name?: string;
  mimeType?: string;
  size?: number;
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

export interface IdePendingApproval {
  approvalId: string;
  conversationId: string;
  toolName: string;
  reason?: string;
  argumentsHash?: string;
  expiresAt?: number;
}

export type ParsedToolApprovalEvent =
  | { kind: 'required'; item: IdePendingApproval }
  | { kind: 'resolved'; approvalId: string };

export interface IdeGatewayQuotaSummary {
  label: string;
  remainingPercent: number;
}

export interface IdeWorkspaceSnapshot {
  channels: IdeChannel[];
  agents: IdeAgent[];
  messagesByConversation: Record<string, IdeMessage[]>;
  generatingConversations: Record<string, boolean>;
  thinkingByConversation?: Record<string, IdeThinkingSnapshot | null>;
  queuedMessagesByConversation?: Record<string, IdeQueuedMessage[]>;
  pendingToolApprovals?: IdePendingApproval[];
  pinnedConversationIds?: string[];
  archivedConversationIds?: string[];
  messagePaginationByConversation?: Record<string, { hasMore: boolean; totalCount?: number }>;
}

export interface IdeCloudWorkspace {
  workspaceId: string;
  id?: string;
  name: string;
  role: string;
  mode?: 'cloud' | 'self-hosted' | null;
  deploymentMode?: 'cloud' | 'self-hosted';
  backendUrl?: string;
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

export function shouldResetSessionForServerUrl(
  sessionServerUrl: string | null | undefined,
  configuredServerUrl: string | null | undefined
): boolean {
  if (!sessionServerUrl) return false;
  return normalizeServerUrl(sessionServerUrl) !== normalizeServerUrl(configuredServerUrl);
}

export function resolveActiveEngineSession(
  session: IdeDeviceSession | null,
  workspaces: ReadonlyArray<IdeCloudWorkspace>,
  activeWorkspaceId: string | null | undefined
): IdeDeviceSession | null {
  if (!session) return null;
  const activeWs =
    workspaces.find((w) => (w.workspaceId || w.id) === activeWorkspaceId) || null;
  const customBackend =
    activeWs &&
    (activeWs.mode === 'self-hosted' ||
      activeWs.deploymentMode === 'self-hosted' ||
      Boolean(activeWs.backendUrl?.trim())) &&
    activeWs.backendUrl?.trim()
      ? normalizeServerUrl(activeWs.backendUrl)
      : null;
  if (!customBackend || customBackend === normalizeServerUrl(session.serverUrl)) {
    return session;
  }
  return {
    ...session,
    serverUrl: customBackend
  };
}

export function parseToolApprovalEvent(raw: unknown): ParsedToolApprovalEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = raw as Record<string, unknown>;
  const type = typeof parsed.type === 'string' ? parsed.type : '';
  const data =
    parsed.data && typeof parsed.data === 'object'
      ? (parsed.data as Record<string, unknown>)
      : parsed;

  if (type === 'tool:approval_required' || type === 'tool:approval_request') {
    const rawId = data.approvalId ?? parsed.approvalId;
    const approvalId = typeof rawId === 'string' ? rawId.trim() : '';
    if (!approvalId) return null;
    const conversationId = String(data.conversationId ?? parsed.conversationId ?? '').trim();
    const toolName = String(data.toolName ?? parsed.toolName ?? 'tool').trim() || 'tool';
    const rawReason = data.reason ?? parsed.reason;
    const reason = typeof rawReason === 'string' && rawReason.trim() ? rawReason : undefined;
    const rawHash = data.argumentsHash ?? parsed.argumentsHash;
    const argumentsHash = typeof rawHash === 'string' && rawHash.trim() ? rawHash.trim() : undefined;
    const rawExpires = data.expiresAt ?? parsed.expiresAt;
    const expiresAt =
      typeof rawExpires === 'number' && Number.isFinite(rawExpires) ? rawExpires : undefined;
    return {
      kind: 'required',
      item: {
        approvalId,
        conversationId,
        toolName,
        ...(reason ? { reason } : {}),
        ...(argumentsHash ? { argumentsHash } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {})
      }
    };
  }

  if (type === 'tool:approval_resolved') {
    const rawId = data.approvalId ?? parsed.approvalId;
    const approvalId = typeof rawId === 'string' ? rawId.trim() : '';
    if (!approvalId) return null;
    return { kind: 'resolved', approvalId };
  }

  return null;
}

export function shouldClearPendingQuestion(
  pending: { conversationId: string; createdAt?: number; awaitingTurnDone?: boolean } | null | undefined,
  state: {
    isGenerating?: boolean;
    messages?: ReadonlyArray<{ senderType?: string; createdAt?: number }>;
  }
): boolean {
  if (!pending) return false;
  if (state.isGenerating && !pending.awaitingTurnDone) return true;
  const promptTime = typeof pending.createdAt === 'number' ? pending.createdAt : 0;
  if (promptTime > 0 && Array.isArray(state.messages)) {
    const hasNewerUserMessage = state.messages.some(
      (m) => m.senderType === 'user' && typeof m.createdAt === 'number' && m.createdAt > promptTime
    );
    if (hasNewerUserMessage) return true;
  }
  return false;
}

export function resolveActiveConversationSelection(
  currentId: string | null | undefined,
  currentType: 'agent' | 'channel',
  agents: ReadonlyArray<{ id: string }>,
  channels: ReadonlyArray<{ id: string }>
): { id: string | null; type: 'agent' | 'channel' } {
  if (currentId) {
    if (currentType === 'agent' && agents.some((a) => a.id === currentId)) {
      return { id: currentId, type: 'agent' };
    }
    if (currentType === 'channel' && channels.some((c) => c.id === currentId)) {
      return { id: currentId, type: 'channel' };
    }
  }
  if (agents.length > 0) {
    return { id: agents[0].id, type: 'agent' };
  }
  if (channels.length > 0) {
    return { id: channels[0].id, type: 'channel' };
  }
  return { id: null, type: 'agent' };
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

export interface OrganizeExtensionConversationsInput<
  TAgent extends { id: string; lastMessageAt?: number } = IdeAgent,
  TChannel extends { id: string; lastMessageAt?: number } = IdeChannel
> {
  agents: ReadonlyArray<TAgent>;
  channels: ReadonlyArray<TChannel>;
  archivedConversationIds?: ReadonlyArray<string>;
  pinnedConversationIds?: ReadonlyArray<string>;
}

export function organizeExtensionConversations<
  TAgent extends { id: string; lastMessageAt?: number } = IdeAgent,
  TChannel extends { id: string; lastMessageAt?: number } = IdeChannel
>(
  input: OrganizeExtensionConversationsInput<TAgent, TChannel>
): {
  agents: Array<TAgent & { isPinned: boolean }>;
  channels: Array<TChannel & { isPinned: boolean }>;
} {
  const archivedSet = new Set(
    (input.archivedConversationIds || [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const pinnedSet = new Set(
    (input.pinnedConversationIds || [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean)
  );

  const sortGroup = <T extends { id: string; lastMessageAt?: number }>(
    list: ReadonlyArray<T>
  ): Array<T & { isPinned: boolean }> => {
    const decorated: Array<{ item: T & { isPinned: boolean }; index: number }> = [];
    (Array.isArray(list) ? list : []).forEach((entry, index) => {
      if (!entry || typeof entry !== 'object') return;
      const normId = String(entry.id || '').trim().toLowerCase();
      if (!normId || archivedSet.has(normId)) return;
      decorated.push({
        item: {
          ...entry,
          isPinned: pinnedSet.has(normId)
        },
        index
      });
    });

    decorated.sort((a, b) => {
      if (a.item.isPinned !== b.item.isPinned) {
        return a.item.isPinned ? -1 : 1;
      }
      const aTime =
        typeof a.item.lastMessageAt === 'number' && Number.isFinite(a.item.lastMessageAt)
          ? a.item.lastMessageAt
          : -1;
      const bTime =
        typeof b.item.lastMessageAt === 'number' && Number.isFinite(b.item.lastMessageAt)
          ? b.item.lastMessageAt
          : -1;
      if (aTime !== bTime) {
        return bTime - aTime;
      }
      return a.index - b.index;
    });

    return decorated.map((entry) => entry.item);
  };

  return {
    agents: sortGroup(input.agents || []),
    channels: sortGroup(input.channels || [])
  };
}

export interface ResolveToolApprovalInput {
  approvalId: string;
  approved: boolean;
  conversationId?: string;
  argumentsHash?: string;
  allowForSession?: boolean;
}

export async function resolveToolApproval(
  session: IdeDeviceSession,
  input: ResolveToolApprovalInput,
  fetchImpl?: typeof fetch
): Promise<void>;
export async function resolveToolApproval(
  session: IdeDeviceSession,
  approvalId: string,
  approved: boolean,
  fetchImpl?: typeof fetch,
  argumentsHash?: string,
  allowForSession?: boolean,
  conversationId?: string
): Promise<void>;
export async function resolveToolApproval(
  session: IdeDeviceSession,
  approvalOrInput: string | ResolveToolApprovalInput,
  approvedOrFetch?: boolean | typeof fetch,
  fetchImplArg?: typeof fetch,
  argumentsHashArg?: string,
  allowForSessionArg?: boolean,
  conversationIdArg?: string
): Promise<void> {
  let approvalId: string;
  let approved: boolean;
  let conversationId: string | undefined;
  let argumentsHash: string | undefined;
  let allowForSession: boolean | undefined;
  let fetchImpl: typeof fetch = fetch;

  if (approvalOrInput && typeof approvalOrInput === 'object') {
    approvalId = approvalOrInput.approvalId;
    approved = Boolean(approvalOrInput.approved);
    conversationId = approvalOrInput.conversationId;
    argumentsHash = approvalOrInput.argumentsHash;
    allowForSession = approvalOrInput.allowForSession;
    if (typeof approvedOrFetch === 'function') {
      fetchImpl = approvedOrFetch;
    }
  } else {
    approvalId = String(approvalOrInput || '');
    approved = Boolean(approvedOrFetch);
    if (typeof fetchImplArg === 'function') {
      fetchImpl = fetchImplArg;
    }
    argumentsHash = argumentsHashArg;
    allowForSession = allowForSessionArg;
    conversationId = conversationIdArg;
  }

  const cleanUrl = normalizeServerUrl(session.serverUrl);
  const res = await fetchImpl(`${cleanUrl}/api/chat/approve-tool`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': session.deviceId
    },
    body: JSON.stringify({
      approvalId,
      approved,
      ...(conversationId ? { conversationId } : {}),
      ...(argumentsHash ? { argumentsHash } : {}),
      ...(typeof allowForSession === 'boolean' ? { allowForSession } : {})
    })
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

export async function signInWithCredentials(
  serverUrl: string,
  payload: IdeCredentialsSignInPayload,
  fetchImpl: typeof fetch = fetch
): Promise<IdeDeviceSession> {
  const cleanUrl = normalizeServerUrl(serverUrl);
  const res = await fetchImpl(`${cleanUrl}/api/mobile/login-pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const msg = await parseErrorMessage(res, `Sign-in failed (${res.status}).`);
    throw new Error(msg);
  }

  const data = (await res.json()) as {
    success?: boolean;
    error?: string;
    deviceId?: string;
    deviceToken?: string;
  };
  if (data.success === false || !data.deviceId || !data.deviceToken) {
    throw new Error(data.error || 'Sign-in failed.');
  }

  return {
    serverUrl: cleanUrl,
    deviceId: data.deviceId,
    deviceToken: data.deviceToken
  };
}

const DEFAULT_SYNC_FETCH_TIMEOUT_MS = 10_000;

export type WsSyncAction = 'immediate' | 'debounced' | 'stream' | 'ignore';

/**
 * Classifies incoming workspace WebSocket events so high-frequency streaming
 * tokens update in-memory Webview state ('stream') without triggering HTTP
 * workspace sync floods, while terminal/mutation events trigger an immediate
 * authoritative refresh. Passing a bare event-type string preserves legacy
 * HTTP-sync classification ('ignore' for deltas).
 */
export function classifyWsSyncAction(
  eventOrType?: string | { type?: string; kind?: string; data?: unknown } | null
): WsSyncAction {
  if (!eventOrType) return 'debounced';
  const isObjectEvent = typeof eventOrType === 'object';
  const eventType = isObjectEvent
    ? String(eventOrType.type || eventOrType.kind || '').trim()
    : String(eventOrType).trim();
  if (!eventType) return 'debounced';
  if (eventType === 'turn:delta' || eventType === 'turn:reasoning') {
    return isObjectEvent ? 'stream' : 'ignore';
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
    } as RequestInit);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const msg = await parseErrorMessage(res, `Workspace sync failed (${res.status}).`);
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as Partial<IdeWorkspaceSnapshot> & {
    lastMessageByConversation?: Record<string, { createdAt?: number }>;
  };
  const lastMsgMap =
    data.lastMessageByConversation && typeof data.lastMessageByConversation === 'object'
      ? data.lastMessageByConversation
      : {};

  const attachLastMessageAt = <T extends { id: string; lastMessageAt?: number }>(items: T[]): T[] =>
    items.map((item) => {
      if (typeof item.lastMessageAt === 'number') return item;
      const previewTs = lookupConversationState(lastMsgMap, item.id)?.createdAt;
      return typeof previewTs === 'number' ? { ...item, lastMessageAt: previewTs } : item;
    });

  return {
    channels: Array.isArray(data.channels) ? attachLastMessageAt(data.channels) : [],
    agents: Array.isArray(data.agents) ? attachLastMessageAt(data.agents) : [],
    messagesByConversation: data.messagesByConversation || {},
    generatingConversations: data.generatingConversations || {},
    thinkingByConversation:
      data.thinkingByConversation && typeof data.thinkingByConversation === 'object'
        ? data.thinkingByConversation
        : {},
    queuedMessagesByConversation:
      data.queuedMessagesByConversation && typeof data.queuedMessagesByConversation === 'object'
        ? data.queuedMessagesByConversation
        : {},
    pinnedConversationIds: Array.isArray(data.pinnedConversationIds)
      ? data.pinnedConversationIds.map((id) => String(id || '').trim()).filter(Boolean)
      : [],
    archivedConversationIds: Array.isArray(data.archivedConversationIds)
      ? data.archivedConversationIds.map((id) => String(id || '').trim()).filter(Boolean)
      : [],
    messagePaginationByConversation:
      data.messagePaginationByConversation && typeof data.messagePaginationByConversation === 'object'
        ? data.messagePaginationByConversation
        : {},
    pendingToolApprovals: Array.isArray(data.pendingToolApprovals)
      ? data.pendingToolApprovals
          .filter(
            (a): a is IdePendingApproval =>
              Boolean(a && typeof a === 'object' && typeof a.approvalId === 'string' && a.approvalId.trim())
          )
          .map((a) => ({
            approvalId: a.approvalId.trim(),
            conversationId: String(a.conversationId || '').trim(),
            toolName: String(a.toolName || 'tool').trim() || 'tool',
            ...(typeof a.reason === 'string' && a.reason.trim() ? { reason: a.reason } : {}),
            ...(typeof a.argumentsHash === 'string' && a.argumentsHash.trim()
              ? { argumentsHash: a.argumentsHash.trim() }
              : {}),
            ...(typeof a.expiresAt === 'number' && Number.isFinite(a.expiresAt)
              ? { expiresAt: a.expiresAt }
              : {})
          }))
      : []
  };
}

export async function fetchConversationMessages(
  session: IdeDeviceSession,
  conversationId: string,
  limit = 50,
  beforeOrFetch?: number | typeof fetch,
  maybeFetch?: typeof fetch
): Promise<IdeMessage[] | null> {
  const before =
    typeof beforeOrFetch === 'number' && Number.isFinite(beforeOrFetch)
      ? beforeOrFetch
      : undefined;
  const fetchImpl: typeof fetch =
    typeof beforeOrFetch === 'function'
      ? beforeOrFetch
      : typeof maybeFetch === 'function'
        ? maybeFetch
        : fetch;
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_SYNC_FETCH_TIMEOUT_MS);
  const beforeQuery = before !== undefined ? `&before=${encodeURIComponent(String(before))}` : '';
  let res: Response;
  try {
    res = await fetchImpl(
      `${cleanUrl}/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=${limit}${beforeQuery}`,
      {
        cache: 'no-store',
        headers: {
          'X-Device-Id': session.deviceId,
          'Cache-Control': 'no-cache'
        },
        signal: controller.signal
      } as RequestInit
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

const DEFAULT_SAFE_GATEWAY_WARNING =
  'The AI service is currently unavailable. Please try again in a moment.';

const NO_API_KEY_WARNING =
  'No API key configured. Please configure your model and API key in Settings > AI Models & Gateway.';

export function extractGatewayRef(text?: string | null): string {
  if (!text || typeof text !== 'string') return '';
  const match = /\bGW-[A-Za-z0-9_-]+\b/i.exec(text.trim());
  return match ? match[0].trim().toUpperCase() : '';
}

export function isGatewayWarningMessage(text?: string | null): boolean {
  if (!text || typeof text !== 'string') return false;
  const cleaned = text.trim().replace(/^⚠️\s*(?:\[[^\]]+Error\]:\s*)?/iu, '').trim();
  if (!cleaned) return false;
  if (extractGatewayRef(cleaned)) return true;
  return (
    /(?:the\s+)?ai service (?:is currently unavailable|is temporarily busy|took too long)/i.test(
      cleaned
    ) ||
    /unable to connect to the gateway/i.test(cleaned) ||
    cleaned === 'NO_API_KEY' ||
    /no api key (?:configured|provided)|api key is required/i.test(cleaned) ||
    cleaned === 'TOKEN_QUOTA_EXCEEDED' ||
    /token quota exceeded|rolling token quota exceeded|quota limit reached|token quota for .+ is exhausted|reached platform capacity/i.test(
      cleaned
    ) ||
    /selected employee agents model is unavailable or disabled by administrator|employee agents (?:managed )?ai is not configured/i.test(
      cleaned
    )
  );
}

export function formatExtensionGatewayWarning(
  rawError?: string | null,
  statusCode?: number
): string | null {
  const trimmed = typeof rawError === 'string' ? rawError.trim() : '';
  const cleaned = trimmed.replace(/^⚠️\s*(?:\[[^\]]+Error\]:\s*)?/iu, '').trim();

  if (
    cleaned === 'NO_API_KEY' ||
    /no api key (?:configured|provided)|api key is required/i.test(cleaned)
  ) {
    return `⚠️ ${NO_API_KEY_WARNING}`;
  }

  if (
    cleaned === 'TOKEN_QUOTA_EXCEEDED' ||
    /token quota exceeded|rolling token quota exceeded|quota limit reached|token quota for .+ is exhausted|reached platform capacity/i.test(
      cleaned
    )
  ) {
    return cleaned === 'TOKEN_QUOTA_EXCEEDED'
      ? '⚠️ Token quota exceeded. Please try again after your quota resets.'
      : `⚠️ ${cleaned}`;
  }

  const gwRef = extractGatewayRef(cleaned);
  if (gwRef) {
    const normalizedText = cleaned
      .replace(/\(Ref:\s*GW-[A-Za-z0-9_-]+\s*\)/gi, `(Ref: ${gwRef})`)
      .replace(/\bGW-[A-Za-z0-9_-]+\b/gi, gwRef);
    return `⚠️ ${normalizedText}`;
  }

  if (cleaned && isGatewayWarningMessage(cleaned)) {
    return `⚠️ ${cleaned}`;
  }

  if (
    typeof statusCode === 'number' &&
    (statusCode === 502 ||
      statusCode === 503 ||
      statusCode === 504 ||
      (statusCode >= 520 && statusCode <= 526))
  ) {
    return `⚠️ ${DEFAULT_SAFE_GATEWAY_WARNING}`;
  }

  return null;
}

export async function fetchDefaultGatewayQuotaSummary(
  session: IdeDeviceSession,
  fetchImpl: typeof fetch = fetch
): Promise<IdeGatewayQuotaSummary | null> {
  const cleanUrl = normalizeServerUrl(session.serverUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  try {
    const res = await fetchImpl(`${cleanUrl}/api/vault/gateways/quota`, {
      cache: 'no-store',
      headers: {
        'X-Device-Id': session.deviceId,
        'Cache-Control': 'no-cache'
      },
      signal: controller.signal
    } as RequestInit);
    if (!res.ok) return null;
    const payload = (await res.json().catch(() => null)) as {
      quota?: Record<string, unknown> | null;
      quotasByGatewayId?: Record<string, Record<string, unknown>>;
    } | null;
    if (!payload || typeof payload !== 'object') return null;

    let target: Record<string, unknown> | null =
      payload.quota && typeof payload.quota === 'object' ? payload.quota : null;
    if (!target && payload.quotasByGatewayId && typeof payload.quotasByGatewayId === 'object') {
      const firstKey = Object.keys(payload.quotasByGatewayId)[0];
      if (firstKey && payload.quotasByGatewayId[firstKey]) {
        target = payload.quotasByGatewayId[firstKey];
      }
    }
    if (!target) return null;

    const rawName = String(target.displayName || target.model || 'Quota').trim() || 'Quota';
    let remainingPercent: number | null = null;

    if (typeof target.remainingPercent === 'number' && Number.isFinite(target.remainingPercent)) {
      remainingPercent = target.remainingPercent;
    } else if (typeof target.percentUsed === 'number' && Number.isFinite(target.percentUsed)) {
      remainingPercent = 100 - target.percentUsed;
    } else if (Array.isArray(target.rollingWindows)) {
      for (const win of target.rollingWindows) {
        if (!win || typeof win !== 'object') continue;
        const w = win as Record<string, unknown>;
        if (typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent)) {
          remainingPercent = w.remainingPercent;
          break;
        }
        if (typeof w.percentUsed === 'number' && Number.isFinite(w.percentUsed)) {
          remainingPercent = 100 - w.percentUsed;
          break;
        }
        if (
          typeof w.limit === 'number' &&
          w.limit > 0 &&
          typeof w.used === 'number' &&
          Number.isFinite(w.used)
        ) {
          remainingPercent = 100 - Math.round((w.used / w.limit) * 100);
          break;
        }
      }
    }

    if (remainingPercent === null && target.credits && typeof target.credits === 'object') {
      const c = target.credits as Record<string, unknown>;
      if (
        typeof c.limit === 'number' &&
        c.limit > 0 &&
        typeof c.remaining === 'number' &&
        Number.isFinite(c.remaining)
      ) {
        remainingPercent = Math.round((c.remaining / c.limit) * 100);
      }
    }

    if (remainingPercent === null) return null;
    const clamped = Math.max(0, Math.min(100, Math.round(remainingPercent)));
    return {
      label: `${rawName}: ${clamped}%`,
      remainingPercent: clamped
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const CLIENT_MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
  'image/x-bmp': 'bmp',
  'image/avif': 'avif',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/json': 'json',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/plain': 'txt'
};

export function isImageAttachmentFile(file: {
  mimeType?: string;
  fileName?: string;
  name?: string;
  relativePath?: string;
}): boolean {
  const mime = typeof file.mimeType === 'string' ? file.mimeType.trim().toLowerCase() : '';
  if (mime.startsWith('image/svg')) {
    return false;
  }
  const rawCandidate = (file.fileName || file.name || file.relativePath || '').trim().toLowerCase();
  const cleanCandidate = (rawCandidate.split(/[?#]/)[0] || '').trim();
  if (cleanCandidate.endsWith('.svg') || cleanCandidate.endsWith('.svgz')) {
    return false;
  }
  if (/^image\/(png|jpe?g|pjpeg|webp|gif|bmp|x-ms-bmp|x-bmp)$/i.test(mime)) {
    return true;
  }
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(cleanCandidate);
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
  const rawInputName = String(payload.fileName || '').trim();
  const withoutQuery = (rawInputName.split(/[?#]/)[0] || '').trim();
  const baseSegments = withoutQuery.replace(/\\/g, '/').split('/');
  const cleanBaseName = (baseSegments[baseSegments.length - 1] || '').trim();

  const dataUrlMimeMatch = /^data:([^;,]+)/i.exec(String(payload.dataUrl || '').trim());
  const inferredMime = dataUrlMimeMatch?.[1]?.trim().toLowerCase() || '';
  const explicitMime = String(payload.mimeType || '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  const effectiveMime =
    !explicitMime || explicitMime === 'application/octet-stream'
      ? inferredMime || explicitMime || 'application/octet-stream'
      : explicitMime;

  let name = cleanBaseName || 'attachment';
  if (!/\.[a-z0-9]{1,10}$/i.test(name)) {
    const ext = CLIENT_MIME_EXTENSIONS[effectiveMime];
    if (ext) {
      name = `${name}.${ext}`;
    }
  }

  const res = await fetchImpl(`${cleanUrl}/api/attachments/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': session.deviceId
    },
    body: JSON.stringify({
      conversationId: payload.conversationId,
      name,
      mimeType: effectiveMime,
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
    name: String(att.name || name),
    mimeType: String(att.mimeType || effectiveMime),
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
    skipUserMessagePersist?: boolean;
    replaceErrorMessageId?: string;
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
        : {}),
      ...(payload.skipUserMessagePersist ? { skipUserMessagePersist: true } : {}),
      ...(payload.replaceErrorMessageId ? { replaceErrorMessageId: payload.replaceErrorMessageId } : {})
    })
  });

  if (!res.ok) {
    const rawMsg = await parseErrorMessage(res, `Failed to send message (${res.status}).`);
    const gatewayWarning = formatExtensionGatewayWarning(rawMsg, res.status);
    const err = new Error(gatewayWarning || rawMsg) as Error & { status?: number };
    err.status = res.status;
    throw err;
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
