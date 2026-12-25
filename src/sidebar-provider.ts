import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as vscode from 'vscode';
import WebSocket from 'ws';
import extensionPkg from '../package.json';
import {
  DEFAULT_CLOUD_SERVER_URL,
  type CodeContextInput,
  type IdeCloudWorkspace,
  type IdeDeviceSession,
  type IdeGatewayQuotaSummary,
  type IdeInteractiveQuestionOption,
  type IdeMessage,
  type IdeWorkspaceSnapshot,
  cancelChatGeneration,
  cancelQueuedMessage,
  classifyWsSyncAction,
  compareSemver,
  computeReconnectDelayMs,
  extractGatewayRef,
  fetchCloudWorkspaces,
  fetchConversationMessages,
  fetchDefaultGatewayQuotaSummary,
  fetchExtensionUpdateMeta,
  fetchWorkspaceSnapshot,
  formatCodeContextMessage,
  formatExtensionGatewayWarning,
  hasExtensionUpdateIndicator,
  isImageAttachmentFile,
  isTransientHttpStatus,
  lookupConversationState,
  normalizeServerUrl,
  organizeExtensionConversations,
  pairWithServer,
  parseToolApprovalEvent,
  pollBrowserAuth,
  resolveActiveConversationSelection,
  resolveActiveEngineSession,
  resolveRestoredWorkspaceConfirmed,
  resolveToolApproval,
  revokeDevice,
  sendChatMessage,
  shouldClearPendingQuestion,
  shouldPromptWorkspacePicker,
  shouldResetSessionForServerUrl,
  shouldTriggerAutoInstallUpdate,
  signInWithCredentials,
  startBrowserAuth,
  switchCloudWorkspace,
  toIdeWsUrl,
  toWorkspaceWsUrl,
  uploadChatAttachment
} from './client';
import {
  defaultIdeProcessManager,
  executeIdeTool,
  formatMissingFolderError,
  resolvePastedFilePath,
  type RunningIdeProcessInfo
} from './ide-executor';
import {
  DEFAULT_LOCAL_PROFILES,
  normalizeOpenAIBaseUrl,
  probeLocalEndpoint,
  relayLocalLlmChat,
  runLocalDirectTurn,
  type ConnectionMode,
  type LocalModelProfile
} from './local-direct';

const SESSION_SECRET_KEY = 'employeeAgents.ide.session.v1';
const SESSION_BACKUP_STATE_KEY = 'employeeAgents.ide.session.backup.v1';
const APPROVAL_MODE_SECRET_KEY = 'employeeAgents.ide.approvalMode.v1';
const CONNECTION_MODE_STATE_KEY = 'employeeAgents.ide.connectionMode.v1';
const LOCAL_PROFILES_STATE_KEY = 'employeeAgents.ide.localProfiles.v1';
const LOCAL_ACTIVE_PROFILE_STATE_KEY = 'employeeAgents.ide.localActiveProfile.v1';
const LOCAL_API_KEY_SECRET_PREFIX = 'employeeAgents.ide.localApiKey.v1.';

type IdeApprovalMode = 'ask' | 'auto-edits' | 'plan' | 'full';

interface PendingContext {
  relativePath: string;
  languageId: string;
  startLine?: number;
  endLine?: number;
  code: string;
}

type WebviewInboundMessage =
  | { type: 'ready' }
  | { type: 'pair'; pinCode: string }
  | { type: 'signIn'; email: string; password: string }
  | { type: 'startBrowserLogin' }
  | { type: 'cancelBrowserLogin' }
  | { type: 'updateServerUrl'; url: string }
  | { type: 'checkUpdate' }
  | { type: 'installUpdate' }
  | { type: 'reloadWindow' }
  | { type: 'openWeb' }
  | { type: 'openUrl'; url: string }
  | { type: 'signOut' }
  | { type: 'refresh' }
  | { type: 'selectConversation'; conversationId: string; conversationType: 'agent' | 'channel' }
  | { type: 'loadOlderMessages' }
  | { type: 'sendMessage'; text: string }
  | { type: 'retryMessage'; errorMessageId: string }
  | { type: 'cancelGeneration' }
  | { type: 'cancelQueued'; messageId: string }
  | { type: 'attachActiveFile' }
  | { type: 'clearContext' }
  | { type: 'removeContext'; index: number }
  | { type: 'removePendingImage'; id: string }
  | { type: 'removePendingFile'; id: string }
  | { type: 'loadImagePreview'; requestId: string; url: string }
  | { type: 'pasteFile'; fileName: string; content: string; languageId?: string }
  | { type: 'pasteImage'; fileName: string; mimeType: string; dataUrl: string }
  | {
      type: 'uploadFileAttachment';
      fileName: string;
      mimeType: string;
      dataUrl: string;
      size?: number;
    }
  | { type: 'attachmentError'; message: string }
  | { type: 'pasteProbe'; text?: string }
  | { type: 'setAutoUpdate'; enabled: boolean }
  | { type: 'selectWorkspace'; workspaceId: string }
  | { type: 'refreshWorkspaces' }
  | { type: 'copyText'; text: string }
  | { type: 'stopProcess'; processId: string }
  | { type: 'setApprovalMode'; mode: IdeApprovalMode }
  | {
      type: 'resolveApproval';
      approvalId: string;
      approved: boolean;
      allowForSession?: boolean;
    }
  | { type: 'setConnectionMode'; mode: ConnectionMode }
  | {
      type: 'saveLocalProfile';
      profile: {
        id?: string;
        name: string;
        baseUrl: string;
        model: string;
        apiKey?: string;
        clearApiKey?: boolean;
      };
    }
  | { type: 'deleteLocalProfile'; profileId: string }
  | { type: 'testLocalProfile'; baseUrl: string; apiKey?: string; profileId?: string }
  | { type: 'clearLocalChat' };

interface PendingApprovalItem {
  approvalId: string;
  conversationId: string;
  toolName: string;
  reason?: string;
  argumentsHash?: string;
  expiresAt?: number;
}

export class EmployeeAgentsSidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'employeeAgents.chatView';

  private view: vscode.WebviewView | undefined;
  private session: IdeDeviceSession | null = null;
  private snapshot: IdeWorkspaceSnapshot | null = null;
  private cloudWorkspaces: IdeCloudWorkspace[] = [];
  private activeCloudWorkspaceId: string | null = null;
  private workspaceConfirmed = false;
  private switchingWorkspace = false;
  private activeConversationId: string | null = null;
  private activeConversationType: 'agent' | 'channel' = 'agent';
  private pendingContext: PendingContext | null = null;
  private pendingContexts: PendingContext[] = [];
  private pendingImages: Array<{
    id: string;
    name: string;
    mimeType: string;
    relativePath: string;
    size?: number;
    dataUrl?: string;
  }> = [];
  private pendingFiles: Array<{
    id: string;
    name: string;
    mimeType: string;
    relativePath: string;
    size?: number;
  }> = [];
  private imageDataUrlCache = new Map<string, string>();
  private gatewayWarningsByConversation = new Map<string, Map<string, string>>();
  private approvalMode: IdeApprovalMode = 'ask';
  private pendingApprovals: PendingApprovalItem[] = [];
  private pendingQuestion: {
    questionId?: string;
    conversationId: string;
    question: string;
    options: IdeInteractiveQuestionOption[];
    allowCustom?: boolean;
    allowMultiple?: boolean;
    recommendedLabel?: string;
    optionPrefix?: string;
    customInputLabel?: string;
    createdAt: number;
    awaitingTurnDone?: boolean;
  } | null = null;
  private streamingDraftByConversation = new Map<
    string,
    { content: string; agentName?: string; turnId?: string }
  >();
  private liveReasoningByConversation = new Map<
    string,
    { reasoningText: string; steps: string[]; agentName?: string }
  >();
  private streamPushTimer: ReturnType<typeof setTimeout> | null = null;
  private hasMoreMessagesByConversation: Record<string, boolean> = {};
  private loadingOlderMessages = false;
  private activeBrowserSession: {
    url: string;
    title?: string;
    conversationId?: string;
    ts: number;
  } | null = null;
  private quotaSummary: IdeGatewayQuotaSummary | null = null;
  private lastQuotaFetchAt = 0;
  private customServerUrlOverride: string | null = null;
  private liveSyncServerUrl: string | null = null;
  private runningProcesses: RunningIdeProcessInfo[] = defaultIdeProcessManager.listRunning();
  private unsubscribeProcesses: (() => void) | null = null;
  private browserAuthPollTimer: ReturnType<typeof setInterval> | null = null;
  private browserAuthPending = false;
  private syncSeq = 0;
  private syncInFlight = false;
  private syncPending = false;
  private syncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private updateStatus: {
    checking: boolean;
    installing: boolean;
    installedNeedsReload: boolean;
    availableVersion: string | null;
    vsixUrl: string | null;
    message: string | null;
  } = {
    checking: false,
    installing: false,
    installedNeedsReload: false,
    availableVersion: null,
    vsixUrl: null,
    message: null
  };
  private ws: WebSocket | null = null;
  private ideWs: WebSocket | null = null;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private ideWsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private ideWsHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private wsReconnectAttempts = 0;
  private ideWsReconnectAttempts = 0;
  private liveSyncGeneration = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private updatePollTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private connectionMode: ConnectionMode = 'cloud';
  private localProfiles: LocalModelProfile[] = DEFAULT_LOCAL_PROFILES.map((p) => ({ ...p }));
  private activeLocalProfileId: string = DEFAULT_LOCAL_PROFILES[0].id;
  private localMessagesByProfile: Record<string, IdeMessage[]> = {};
  private localGeneratingByProfile: Record<string, boolean> = {};
  private localThinkingByProfile: Record<
    string,
    { agentName?: string; reasoningText?: string; reasoning?: string; steps?: string[] } | null
  > = {};
  private localAbortControllers = new Map<string, AbortController>();
  private ideLlmRelayControllers = new Map<string, AbortController>();
  private localApprovalResolvers = new Map<string, (approved: boolean) => void>();
  private localSessionApprovedToolsByProfile = new Map<string, Set<string>>();
  private localTestStatus: {
    testing: boolean;
    ok?: boolean;
    message?: string;
    models?: string[];
  } | null = null;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.unsubscribeProcesses = defaultIdeProcessManager.onChange((list) => {
      this.runningProcesses = list;
      this.pushState();
    });
    if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
      const folderSub = vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.sendIdeRegisterUpdate();
        this.pushState();
      });
      this.context.subscriptions.push(folderSub);
    }
    if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
      const configSub = vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('employeeAgents.serverUrl')) return;
        const nextUrl = this.getConfiguredServerUrl();
        if (this.session && shouldResetSessionForServerUrl(this.session.serverUrl, nextUrl)) {
          void this.signOut().then(() => {
            this.postError('Server URL changed. Please pair with the new server.');
          });
        } else {
          this.pushState();
        }
      });
      this.context.subscriptions.push(configSub);
    }
  }

  private sendIdeRegisterUpdate(): void {
    if (!this.ideWs || this.ideWs.readyState !== WebSocket.OPEN) return;
    const folder = vscode.workspace.workspaceFolders?.[0];
    try {
      this.ideWs.send(
        JSON.stringify({
          type: 'ide:register',
          ideName: vscode.env.appName || 'IDE',
          projectName: folder?.name || 'workspace',
          rootPath: folder?.uri.fsPath || '',
          approvalMode: this.approvalMode
        })
      );
    } catch {
      // Ignore transient socket send failures
    }
  }

  public getConfiguredServerUrl(): string {
    if (this.customServerUrlOverride && this.customServerUrlOverride.trim()) {
      return normalizeServerUrl(this.customServerUrlOverride);
    }
    const storedOverride = this.context.globalState.get<string>('ea.serverUrlOverride');
    if (storedOverride && storedOverride.trim()) {
      return normalizeServerUrl(storedOverride);
    }
    const raw = vscode.workspace
      .getConfiguration('employeeAgents')
      .get<string>('serverUrl', DEFAULT_CLOUD_SERVER_URL);
    return normalizeServerUrl(raw);
  }

  public async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri]
    };
    webviewView.webview.html = this.renderHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((raw) => {
      void this.handleWebviewMessage(raw as WebviewInboundMessage);
    });

    webviewView.onDidDispose(() => {
      this.view = undefined;
    });

    await this.restoreSession();
    this.syncUpdateIndicators();
    this.pushState();
  }

  private syncPrimaryPendingContext(): void {
    this.pendingContext = this.pendingContexts[0] || null;
  }

  private pushPendingContextItem(ctx: PendingContext): void {
    const filtered = this.pendingContexts.filter(
      (existing) =>
        !(
          existing.relativePath === ctx.relativePath &&
          existing.startLine === ctx.startLine &&
          existing.endLine === ctx.endLine
        )
    );
    this.pendingContexts = [...filtered, ctx].slice(-8);
    this.syncPrimaryPendingContext();
  }

  private clearAllPendingContexts(): void {
    this.pendingContexts = [];
    this.pendingContext = null;
  }

  private scheduleStreamPush(delayMs = 80): void {
    if (this.disposed || !this.view) return;
    if (this.streamPushTimer) return;
    this.streamPushTimer = setTimeout(() => {
      this.streamPushTimer = null;
      this.pushState();
    }, delayMs);
  }

  private clearLiveStreamForConversation(conversationId?: string | null): void {
    const raw = String(conversationId || '').trim();
    if (!raw) return;
    const lower = raw.toLowerCase();
    this.streamingDraftByConversation.delete(raw);
    this.streamingDraftByConversation.delete(lower);
    this.liveReasoningByConversation.delete(raw);
    this.liveReasoningByConversation.delete(lower);
  }

  public async attachCodeContext(ctx: PendingContext): Promise<void> {
    this.pushPendingContextItem(ctx);
    if (this.view) {
      this.view.show(true);
    } else {
      await vscode.commands.executeCommand('employeeAgents.chatView.focus');
    }
    this.pushState();
  }

  public async signOut(): Promise<void> {
    const current = this.session;
    this.closeLiveSync();
    this.session = null;
    this.snapshot = null;
    this.cloudWorkspaces = [];
    this.activeCloudWorkspaceId = null;
    this.workspaceConfirmed = false;
    this.switchingWorkspace = false;
    this.activeConversationId = null;
    this.clearAllPendingContexts();
    this.pendingImages = [];
    this.pendingFiles = [];
    this.streamingDraftByConversation.clear();
    this.liveReasoningByConversation.clear();
    this.hasMoreMessagesByConversation = {};
    this.activeBrowserSession = null;
    this.quotaSummary = null;
    this.lastQuotaFetchAt = 0;
    this.imageDataUrlCache.clear();
    this.gatewayWarningsByConversation.clear();
    await this.context.secrets.delete(SESSION_SECRET_KEY);
    await this.context.globalState.update(SESSION_BACKUP_STATE_KEY, undefined);
    if (current?.deviceId) {
      await this.context.globalState.update(`ea.workspaceConfirmed.${current.deviceId}`, undefined);
    }

    if (current) {
      try {
        await revokeDevice(current);
      } catch {
        // Local disconnect proceeds even if server revocation fails.
      }
    }
    this.pushState();
  }

  public startUpdateWatcher(): void {
    if (this.disposed) return;
    if (this.streamPushTimer) {
      clearTimeout(this.streamPushTimer);
      this.streamPushTimer = null;
    }
    if (this.updatePollTimer) {
      clearInterval(this.updatePollTimer);
      this.updatePollTimer = null;
    }
    void this.checkForUpdates(true);
    this.updatePollTimer = setInterval(() => {
      if (this.disposed) return;
      void this.checkForUpdates(true);
    }, 15 * 60_000);
  }

  private syncUpdateIndicators(): void {
    const hasUpdate = hasExtensionUpdateIndicator(this.updateStatus);
    void vscode.commands.executeCommand('setContext', 'employeeAgents.hasUpdate', hasUpdate);
    if (this.view) {
      this.view.badge = hasUpdate
        ? {
            value: 1,
            tooltip: this.updateStatus.installedNeedsReload
              ? 'Employee Agents updated - reload window to apply'
              : `Employee Agents update available: v${this.updateStatus.availableVersion}`
          }
        : undefined;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.stopBrowserAuthPolling();
    if (this.streamPushTimer) {
      clearTimeout(this.streamPushTimer);
      this.streamPushTimer = null;
    }
    if (this.updatePollTimer) {
      clearInterval(this.updatePollTimer);
      this.updatePollTimer = null;
    }
    if (this.unsubscribeProcesses) {
      this.unsubscribeProcesses();
      this.unsubscribeProcesses = null;
    }
    defaultIdeProcessManager.stopAll();
    this.closeLiveSync();
  }

  private stopBrowserAuthPolling(): void {
    if (this.browserAuthPollTimer) {
      clearInterval(this.browserAuthPollTimer);
      this.browserAuthPollTimer = null;
    }
    this.browserAuthPending = false;
  }

  private isAutoUpdateEnabled(): boolean {
    const stored = this.context.globalState.get<boolean>('ea.autoUpdate');
    if (typeof stored === 'boolean') return stored;
    return vscode.workspace.getConfiguration('employeeAgents').get<boolean>('autoUpdate', true);
  }

  private async checkForUpdates(silent = false): Promise<void> {
    if (this.updateStatus.checking || this.updateStatus.installing) return;
    this.updateStatus.checking = true;
    if (!silent) this.updateStatus.message = 'Checking for updates...';
    this.pushState();
    let shouldAutoInstall = false;
    try {
      const serverUrl = this.session?.serverUrl || this.getConfiguredServerUrl();
      const meta = await fetchExtensionUpdateMeta(serverUrl);
      const currentVersion = extensionPkg.version || '0.1.13';
      if (meta && compareSemver(meta.version, currentVersion) > 0) {
        this.updateStatus.availableVersion = meta.version;
        this.updateStatus.vsixUrl = meta.vsixUrl;
        this.updateStatus.message = `Update available: v${meta.version}`;
        shouldAutoInstall = shouldTriggerAutoInstallUpdate({
          autoUpdateEnabled: this.isAutoUpdateEnabled(),
          availableVersion: meta.version,
          installing: this.updateStatus.installing
        });
      } else {
        this.updateStatus.availableVersion = null;
        this.updateStatus.vsixUrl = meta?.vsixUrl || `${serverUrl.replace(/\/+$/, '')}/downloads/employee-agents-extension.vsix`;
        this.updateStatus.message = silent ? null : `Up to date (v${currentVersion})`;
      }
    } catch {
      if (!silent) this.updateStatus.message = 'Could not check for updates.';
    } finally {
      this.updateStatus.checking = false;
      this.syncUpdateIndicators();
      this.pushState();
    }
    if (shouldAutoInstall) {
      await this.installLatestUpdate();
    }
  }

  private async installLatestUpdate(): Promise<void> {
    if (this.updateStatus.installing) return;
    const serverUrl = this.session?.serverUrl || this.getConfiguredServerUrl();
    const vsixUrl =
      this.updateStatus.vsixUrl || `${serverUrl.replace(/\/+$/, '')}/downloads/employee-agents-extension.vsix`;
    this.updateStatus.installing = true;
    this.updateStatus.message = 'Downloading latest .vsix...';
    this.pushState();
    try {
      const res = await fetch(`${vsixUrl}?t=${Date.now()}`);
      if (!res.ok) {
        throw new Error(`Download failed (HTTP ${res.status}).`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const tmpVsix = path.join(os.tmpdir(), `employee-agents-extension-${Date.now()}.vsix`);
      fs.writeFileSync(tmpVsix, buf);
      this.updateStatus.message = 'Installing extension...';
      this.pushState();
      await vscode.commands.executeCommand(
        'workbench.extensions.installExtension',
        vscode.Uri.file(tmpVsix)
      );
      this.updateStatus.installedNeedsReload = true;
      this.updateStatus.availableVersion = null;
      this.updateStatus.message = 'Updated! Click Reload Window to apply.';
      void vscode.window.showInformationMessage(
        'Employee Agents extension updated. Reload your IDE window to apply.'
      );
    } catch (err) {
      this.updateStatus.message =
        err instanceof Error ? err.message : 'Auto-update failed. Try downloading manually.';
    } finally {
      this.updateStatus.installing = false;
      this.syncUpdateIndicators();
      this.pushState();
    }
  }

  private async restoreSession(): Promise<void> {
    const savedMode = await this.context.secrets.get(APPROVAL_MODE_SECRET_KEY);
    if (
      savedMode === 'ask' ||
      savedMode === 'auto-edits' ||
      savedMode === 'plan' ||
      savedMode === 'full'
    ) {
      this.approvalMode = savedMode;
    }
    await this.restoreLocalDirectState();
    let raw: string | undefined;
    try {
      raw = await this.context.secrets.get(SESSION_SECRET_KEY);
    } catch {
      raw = undefined;
    }
    let parsed: IdeDeviceSession | null = null;
    if (raw) {
      try {
        parsed = JSON.parse(raw) as IdeDeviceSession;
      } catch {
        // Only clear corrupted JSON; never drop a valid session on transient errors.
        await this.context.secrets.delete(SESSION_SECRET_KEY);
      }
    }
    if (!parsed || !parsed.serverUrl || !parsed.deviceId) {
      const backup = this.context.globalState.get<IdeDeviceSession>(SESSION_BACKUP_STATE_KEY);
      if (backup && backup.serverUrl && backup.deviceId) {
        parsed = backup;
        try {
          await this.context.secrets.store(SESSION_SECRET_KEY, JSON.stringify(backup));
        } catch {
          // Non-fatal: globalState backup remains intact
        }
      }
    }
    if (!parsed || !parsed.serverUrl || !parsed.deviceId) return;

    this.session = parsed;
    const storedConfirmed = this.context.globalState.get<boolean>(
      `ea.workspaceConfirmed.${parsed.deviceId}`
    );
    this.workspaceConfirmed = resolveRestoredWorkspaceConfirmed(storedConfirmed);
    await this.loadCloudWorkspaces();
    if (this.workspaceConfirmed || this.cloudWorkspaces.length === 0) {
      await this.syncWorkspace();
      this.startLiveSync();
    }
  }

  private async restoreLocalDirectState(): Promise<void> {
    const storedConn = this.context.globalState.get<string>(CONNECTION_MODE_STATE_KEY);
    if (storedConn === 'local' || storedConn === 'cloud') {
      this.connectionMode = storedConn;
    }
    const storedProfiles = this.context.globalState.get<LocalModelProfile[]>(LOCAL_PROFILES_STATE_KEY);
    if (Array.isArray(storedProfiles) && storedProfiles.length > 0) {
      this.localProfiles = storedProfiles.map((p) => ({
        id: String(p.id || `local-${crypto.randomBytes(4).toString('hex')}`),
        name: String(p.name || 'Local Model'),
        baseUrl: normalizeOpenAIBaseUrl(p.baseUrl || 'http://127.0.0.1:8080/v1'),
        model: String(p.model || 'default')
      }));
    }
    for (const p of this.localProfiles) {
      try {
        const key = await this.context.secrets.get(`${LOCAL_API_KEY_SECRET_PREFIX}${p.id}`);
        p.hasApiKey = Boolean(key && key.trim());
      } catch {
        p.hasApiKey = false;
      }
    }
    const storedActiveId = this.context.globalState.get<string>(LOCAL_ACTIVE_PROFILE_STATE_KEY);
    if (storedActiveId && this.localProfiles.some((p) => p.id === storedActiveId)) {
      this.activeLocalProfileId = storedActiveId;
    } else if (this.localProfiles[0]) {
      this.activeLocalProfileId = this.localProfiles[0].id;
    }
  }

  private getActiveLocalProfile(): LocalModelProfile {
    return (
      this.localProfiles.find((p) => p.id === this.activeLocalProfileId) ||
      this.localProfiles[0] ||
      DEFAULT_LOCAL_PROFILES[0]
    );
  }

  private getEngineSession(): IdeDeviceSession | null {
    return resolveActiveEngineSession(
      this.session,
      this.cloudWorkspaces,
      this.activeCloudWorkspaceId
    );
  }

  private async loadCloudWorkspaces(): Promise<void> {
    if (!this.session) return;
    try {
      const res = await fetchCloudWorkspaces(this.session);
      this.cloudWorkspaces = res.workspaces;
      this.activeCloudWorkspaceId = res.activeWorkspaceId;
    } catch {
      // Keep existing list on transient error
    }
  }

  private async handleSelectWorkspace(workspaceId: string): Promise<void> {
    if (!this.session || !workspaceId || this.switchingWorkspace) return;
    this.switchingWorkspace = true;
    this.postError(null);
    this.pushState();
    try {
      const needsSwitch = workspaceId !== this.activeCloudWorkspaceId;
      if (needsSwitch) {
        const result = await switchCloudWorkspace(this.session, workspaceId);
        if (!result.ok) {
          this.postError(result.error || 'Failed to switch workspace.');
          return;
        }
        this.activeCloudWorkspaceId = result.workspaceId || workspaceId;
      }
      this.workspaceConfirmed = true;
      await this.context.globalState.update(`ea.workspaceConfirmed.${this.session.deviceId}`, true);
      const targetEngineUrl = this.getEngineSession()?.serverUrl || null;
      const engineUrlChanged =
        Boolean(targetEngineUrl) && targetEngineUrl !== this.liveSyncServerUrl;
      if (needsSwitch || !this.snapshot || engineUrlChanged) {
        this.pendingQuestion = null;
        this.activeConversationId = null;
        this.snapshot = null;
        this.gatewayWarningsByConversation.clear();
        this.closeLiveSync();
        await this.loadCloudWorkspaces();
        await this.syncWorkspace();
        this.startLiveSync();
      }
    } catch (err) {
      this.postError(err instanceof Error ? err.message : 'Failed to switch workspace.');
    } finally {
      this.switchingWorkspace = false;
      this.pushState();
    }
  }

  private async persistSession(session: IdeDeviceSession): Promise<void> {
    this.session = session;
    await this.context.secrets.store(SESSION_SECRET_KEY, JSON.stringify(session));
    await this.context.globalState.update(SESSION_BACKUP_STATE_KEY, session);
  }

  private async handleWebviewMessage(msg: WebviewInboundMessage): Promise<void> {
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'ready': {
        this.pushState();
        void this.checkForUpdates(true);
        if (this.session) {
          await this.syncWorkspace();
        }
        return;
      }

      case 'startBrowserLogin': {
        this.stopBrowserAuthPolling();
        const serverUrl = this.getConfiguredServerUrl();
        const deviceId = `ide_${crypto.randomBytes(8).toString('hex')}`;
        const ideName = vscode.env.appName || 'IDE';
        const deviceName = `${ideName} (${os.hostname()})`;

        this.postError(null);
        this.browserAuthPending = true;
        this.pushState();
        try {
          const started = await startBrowserAuth(serverUrl, {
            deviceId,
            deviceName,
            platform: 'vscode'
          });
          await vscode.env.openExternal(vscode.Uri.parse(started.authUrl));

          const startedAt = Date.now();
          this.browserAuthPollTimer = setInterval(() => {
            if (this.disposed) {
              this.stopBrowserAuthPolling();
              return;
            }
            if (Date.now() - startedAt > 5 * 60_000) {
              this.stopBrowserAuthPolling();
              this.postError('Browser sign-in timed out. Please try again.');
              this.pushState();
              return;
            }
            void (async () => {
              try {
                const polled = await pollBrowserAuth(serverUrl, started.code);
                if (polled.status === 'approved') {
                  this.stopBrowserAuthPolling();
                  this.workspaceConfirmed = false;
                  await this.persistSession(polled.session);
                  await this.context.globalState.update(
                    `ea.workspaceConfirmed.${polled.session.deviceId}`,
                    false
                  );
                  await this.loadCloudWorkspaces();
                  if (this.cloudWorkspaces.length === 0) {
                    await this.syncWorkspace();
                    this.startLiveSync();
                  }
                  this.postError(null);
                  this.pushState();
                  void vscode.window.showInformationMessage(
                    'Employee Agents connected successfully!'
                  );
                } else if (polled.status === 'expired') {
                  this.stopBrowserAuthPolling();
                  this.postError('Browser sign-in expired. Please click Sign in with Browser again.');
                  this.pushState();
                }
              } catch {
                // Retry on next poll tick
              }
            })();
          }, 2000);
        } catch (err) {
          this.stopBrowserAuthPolling();
          this.postError(err instanceof Error ? err.message : 'Failed to start browser sign-in.');
          this.pushState();
        }
        return;
      }

      case 'cancelBrowserLogin': {
        this.stopBrowserAuthPolling();
        this.postError(null);
        this.pushState();
        return;
      }

      case 'updateServerUrl': {
        const rawInput = (msg.url || '').trim();
        let candidate = rawInput || DEFAULT_CLOUD_SERVER_URL;
        if (!/^https?:\/\//i.test(candidate)) {
          const isLocal = /^(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(
            candidate
          );
          candidate = `${isLocal ? 'http' : 'https'}://${candidate}`;
        }
        const normalized = normalizeServerUrl(candidate);
        this.stopBrowserAuthPolling();
        this.customServerUrlOverride =
          normalized === DEFAULT_CLOUD_SERVER_URL && !rawInput ? null : normalized;
        await this.context.globalState.update(
          'ea.serverUrlOverride',
          this.customServerUrlOverride || undefined
        );
        try {
          const cfg = vscode.workspace.getConfiguration('employeeAgents');
          if (typeof cfg.update === 'function') {
            await cfg.update('serverUrl', normalized, vscode.ConfigurationTarget.Global);
          }
        } catch {
          // globalState override keeps custom serverUrl active even when settings write is unavailable
        }
        if (this.session && shouldResetSessionForServerUrl(this.session.serverUrl, normalized)) {
          await this.signOut();
        }
        this.postError(null);
        this.pushState();
        return;
      }

      case 'checkUpdate': {
        await this.checkForUpdates(false);
        return;
      }

      case 'installUpdate': {
        await this.installLatestUpdate();
        return;
      }

      case 'reloadWindow': {
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
        return;
      }

      case 'openWeb': {
        const url = this.session?.serverUrl || this.getConfiguredServerUrl();
        await vscode.env.openExternal(vscode.Uri.parse(url));
        return;
      }

      case 'openUrl': {
        if (typeof msg.url === 'string' && msg.url.trim()) {
          await vscode.env.openExternal(vscode.Uri.parse(msg.url.trim()));
        }
        return;
      }

      case 'signIn': {
        const email = (msg.email || '').trim();
        const password = msg.password || '';
        if (!email || !email.includes('@')) {
          this.postError('Enter a valid email address.');
          return;
        }
        if (!password) {
          this.postError('Enter your account password.');
          return;
        }
        const serverUrl = this.getConfiguredServerUrl();
        const deviceId = `ide_${crypto.randomBytes(8).toString('hex')}`;
        const ideName = vscode.env.appName || 'IDE';
        const deviceName = `${ideName} (${os.hostname()})`;

        this.postBusy(true);
        try {
          const signedIn = await signInWithCredentials(serverUrl, {
            email,
            password,
            deviceId,
            deviceName,
            platform: 'vscode',
            clientType: 'ide-extension'
          });
          this.workspaceConfirmed = false;
          await this.persistSession(signedIn);
          await this.context.globalState.update(
            `ea.workspaceConfirmed.${signedIn.deviceId}`,
            false
          );
          await this.loadCloudWorkspaces();
          if (this.cloudWorkspaces.length === 0) {
            await this.syncWorkspace();
            this.startLiveSync();
          }
          this.postError(null);
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Sign-in failed.');
        } finally {
          this.postBusy(false);
          this.pushState();
        }
        return;
      }

      case 'pair': {
        const pin = (msg.pinCode || '').trim().toUpperCase();
        if (!pin) {
          this.postError('Enter the pairing code from Settings > Linked Devices on the web.');
          return;
        }
        const serverUrl = this.getConfiguredServerUrl();
        const deviceId = `ide_${crypto.randomBytes(8).toString('hex')}`;
        const ideName = vscode.env.appName || 'IDE';
        const deviceName = `${ideName} (${os.hostname()})`;

        this.postBusy(true);
        try {
          const paired = await pairWithServer(serverUrl, {
            deviceId,
            deviceName,
            platform: 'vscode',
            clientType: 'ide-extension',
            pinCode: pin
          });
          this.workspaceConfirmed = false;
          await this.persistSession(paired);
          await this.context.globalState.update(
            `ea.workspaceConfirmed.${paired.deviceId}`,
            false
          );
          await this.loadCloudWorkspaces();
          if (this.cloudWorkspaces.length === 0) {
            await this.syncWorkspace();
            this.startLiveSync();
          }
          this.postError(null);
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Pairing failed.');
        } finally {
          this.postBusy(false);
          this.pushState();
        }
        return;
      }

      case 'signOut': {
        await this.signOut();
        return;
      }

      case 'refresh': {
        this.postError(null);
        if (this.connectionMode === 'local') {
          const activeProfile = this.getActiveLocalProfile();
          const apiKey = await this.context.secrets.get(
            `${LOCAL_API_KEY_SECRET_PREFIX}${activeProfile.id}`
          );
          const probe = await probeLocalEndpoint(activeProfile.baseUrl, apiKey || undefined);
          if (!probe.ok) {
            this.postError(`Local endpoint unreachable (${activeProfile.baseUrl}): ${probe.error || 'failed'}`);
          } else {
            this.postError(null);
          }
          this.pushState();
          return;
        }
        await this.loadCloudWorkspaces();
        await this.syncWorkspace();
        const wsClosed = !this.ws || this.ws.readyState !== WebSocket.OPEN;
        const ideWsClosed = !this.ideWs || this.ideWs.readyState !== WebSocket.OPEN;
        const targetEngineUrl = this.getEngineSession()?.serverUrl || null;
        const engineUrlChanged =
          Boolean(targetEngineUrl) && targetEngineUrl !== this.liveSyncServerUrl;
        if (this.session && (wsClosed || ideWsClosed || engineUrlChanged)) {
          this.closeLiveSync();
          this.startLiveSync();
        }
        return;
      }

      case 'selectWorkspace': {
        await this.handleSelectWorkspace(msg.workspaceId);
        return;
      }

      case 'refreshWorkspaces': {
        await this.loadCloudWorkspaces();
        this.pushState();
        return;
      }

      case 'selectConversation': {
        if (this.connectionMode === 'local') {
          if (this.localProfiles.some((p) => p.id === msg.conversationId)) {
            this.activeLocalProfileId = msg.conversationId;
            await this.context.globalState.update(
              LOCAL_ACTIVE_PROFILE_STATE_KEY,
              this.activeLocalProfileId
            );
            this.localTestStatus = null;
            this.pushState();
          }
          return;
        }
        if (this.activeConversationId !== msg.conversationId) {
          this.clearAllPendingContexts();
          this.pendingImages = [];
          this.pendingFiles = [];
          if (
            this.pendingQuestion &&
            this.pendingQuestion.conversationId !== msg.conversationId
          ) {
            this.pendingQuestion = null;
          }
        }
        this.activeConversationId = msg.conversationId;
        this.activeConversationType = msg.conversationType;
        this.pushState();
        await this.syncActiveConversationMessages();
        return;
      }

      case 'loadOlderMessages': {
        if (this.connectionMode === 'local' || this.loadingOlderMessages) return;
        const engineSession = this.getEngineSession();
        const convId = this.activeConversationId;
        if (!engineSession || !convId || !this.snapshot) return;
        const existing = this.snapshot.messagesByConversation[convId] || [];
        if (existing.length === 0) return;
        let oldestCreatedAt = Infinity;
        for (const item of existing) {
          if (typeof item.createdAt === 'number' && item.createdAt < oldestCreatedAt) {
            oldestCreatedAt = item.createdAt;
          }
        }
        if (!Number.isFinite(oldestCreatedAt)) return;
        this.loadingOlderMessages = true;
        this.pushState();
        try {
          const older = await fetchConversationMessages(
            engineSession,
            convId,
            50,
            oldestCreatedAt
          );
          if (Array.isArray(older) && this.snapshot) {
            const current = this.snapshot.messagesByConversation[convId] || [];
            const byId = new Map<string, IdeMessage>();
            for (const m of [...older, ...current]) {
              byId.set(m.id, m);
            }
            const merged = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
            this.hasMoreMessagesByConversation[convId] = older.length >= 50;
            this.snapshot = {
              ...this.snapshot,
              messagesByConversation: {
                ...this.snapshot.messagesByConversation,
                [convId]: merged
              }
            };
          } else {
            this.hasMoreMessagesByConversation[convId] = false;
          }
        } catch {
          // Non-fatal: user can retry loading older history
        } finally {
          this.loadingOlderMessages = false;
          this.pushState();
        }
        return;
      }

      case 'attachActiveFile': {
        const activeEditor = vscode.window.activeTextEditor;
        if (activeEditor && !activeEditor.selection.isEmpty) {
          await vscode.commands.executeCommand('employeeAgents.sendSelection');
        } else {
          await vscode.commands.executeCommand('employeeAgents.sendActiveFile');
        }
        return;
      }

      case 'clearContext': {
        this.clearAllPendingContexts();
        this.pendingImages = [];
        this.pendingFiles = [];
        this.pushState();
        return;
      }

      case 'removeContext': {
        if (typeof msg.index === 'number' && msg.index >= 0 && msg.index < this.pendingContexts.length) {
          this.pendingContexts = this.pendingContexts.filter((_c, idx) => idx !== msg.index);
          this.syncPrimaryPendingContext();
          this.pushState();
        }
        return;
      }

      case 'removePendingImage': {
        this.pendingImages = this.pendingImages.filter((img) => img.id !== msg.id);
        this.pushState();
        return;
      }

      case 'removePendingFile': {
        this.pendingFiles = this.pendingFiles.filter((file) => file.id !== msg.id);
        this.pushState();
        return;
      }

      case 'loadImagePreview': {
        const engineSession = this.getEngineSession();
        if (!engineSession || !msg.url || !msg.requestId) return;
        let parsedTargetUrl: URL;
        let parsedAllowedUrl: URL;
        try {
          parsedTargetUrl = new URL(msg.url);
          parsedAllowedUrl = new URL(normalizeServerUrl(engineSession.serverUrl));
        } catch {
          return;
        }
        if (parsedTargetUrl.origin !== parsedAllowedUrl.origin) {
          return;
        }
        const pathCandidate = `${parsedTargetUrl.pathname} ${parsedTargetUrl.searchParams.get('path') || ''}`.toLowerCase();
        if (/\.svgz?(?:$|[?#\s])/i.test(pathCandidate)) {
          return;
        }
        const cached = this.imageDataUrlCache.get(msg.url);
        if (cached) {
          void this.view?.webview.postMessage({
            type: 'imagePreviewLoaded',
            requestId: msg.requestId,
            dataUrl: cached
          });
          return;
        }
        try {
          const res = await fetch(msg.url, {
            headers: { 'X-Device-Id': engineSession.deviceId }
          });
          if (!res.ok) return;
          const rawContentType = (res.headers.get('content-type') || 'image/png')
            .split(';')[0]
            .trim()
            .toLowerCase();
          if (
            rawContentType.includes('svg') ||
            !/^image\/(png|jpe?g|pjpeg|webp|gif|bmp|x-ms-bmp|x-bmp)$/i.test(rawContentType)
          ) {
            return;
          }
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length === 0 || buf.length > 20 * 1024 * 1024) return;
          const headText = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8');
          if (/<\s*(?:[a-z0-9_.-]+:)?svg[\s>/]|<!doctype\s+svg\b/i.test(headText)) {
            return;
          }
          const normalizedMime =
            rawContentType === 'image/jpg' || rawContentType === 'image/pjpeg'
              ? 'image/jpeg'
              : rawContentType === 'image/x-ms-bmp' || rawContentType === 'image/x-bmp'
                ? 'image/bmp'
                : rawContentType;
          const dataUrl = `data:${normalizedMime};base64,${buf.toString('base64')}`;
          if (this.imageDataUrlCache.size >= 60) {
            const firstKey = this.imageDataUrlCache.keys().next().value;
            if (firstKey) this.imageDataUrlCache.delete(firstKey);
          }
          this.imageDataUrlCache.set(msg.url, dataUrl);
          void this.view?.webview.postMessage({
            type: 'imagePreviewLoaded',
            requestId: msg.requestId,
            dataUrl
          });
        } catch {
          // Non-fatal: leave image fallback
        }
        return;
      }

      case 'setAutoUpdate': {
        await this.context.globalState.update('ea.autoUpdate', Boolean(msg.enabled));
        this.pushState();
        return;
      }

      case 'attachmentError': {
        if (typeof msg.message === 'string' && msg.message.trim()) {
          this.postError(msg.message.trim());
        }
        return;
      }

      case 'pasteImage': {
        if (this.connectionMode === 'local') {
          this.postError(
            'Image attachments require Cloud or Self-Hosted Engine mode. Switch from Local / BYOK mode to send images.'
          );
          return;
        }
        const engineSession = this.getEngineSession();
        if (!engineSession || !this.activeConversationId) {
          this.postError('Connect and select a conversation before attaching images.');
          return;
        }
        try {
          const mimeType = (msg.mimeType || 'image/png').trim();
          const rawFileName = (msg.fileName || 'image.png').trim();
          const cleanFileName = (rawFileName.split(/[?#]/)[0] || '').trim() || 'image.png';
          const rawDataUrl = typeof msg.dataUrl === 'string' ? msg.dataUrl.trim() : '';
          if (
            mimeType.toLowerCase().startsWith('image/svg') ||
            /\.svgz?$/i.test(cleanFileName) ||
            /^data:image\/svg/i.test(rawDataUrl)
          ) {
            this.postError('SVG images are not supported. Use PNG, JPG, WebP, GIF, or BMP.');
            return;
          }
          if (rawDataUrl.includes(',')) {
            const b64Head = rawDataUrl.split(',')[1]?.slice(0, 4096) || '';
            const decodedHead = Buffer.from(b64Head, 'base64').toString('utf8');
            if (/<\s*(?:[a-z0-9_.-]+:)?svg[\s>/]|<!doctype\s+svg\b/i.test(decodedHead)) {
              this.postError('SVG images are not supported. Use PNG, JPG, WebP, GIF, or BMP.');
              return;
            }
          }
          const uploaded = await uploadChatAttachment(engineSession, {
            conversationId: this.activeConversationId,
            fileName: cleanFileName,
            mimeType,
            dataUrl: rawDataUrl
          });
          if (uploaded.relativePath && rawDataUrl) {
            const cachedUrl = `${normalizeServerUrl(engineSession.serverUrl)}/api/attachments/file?path=${encodeURIComponent(uploaded.relativePath)}`;
            this.imageDataUrlCache.set(cachedUrl, rawDataUrl);
          }
          this.pendingImages = [
            ...this.pendingImages,
            { ...uploaded, dataUrl: rawDataUrl }
          ];
          this.postError(null);
          this.pushState();
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Failed to upload image.');
        }
        return;
      }

      case 'uploadFileAttachment': {
        if (this.connectionMode === 'local') {
          this.postError(
            'Binary and large file uploads require Cloud or Self-Hosted Engine mode. In Local / BYOK mode, attach text or code files up to 512 KB.'
          );
          return;
        }
        const engineSession = this.getEngineSession();
        if (!engineSession || !this.activeConversationId) {
          this.postError('Connect and select a conversation before attaching files.');
          return;
        }
        try {
          const rawFileName = (msg.fileName || 'attachment').trim();
          const cleanFileName = (rawFileName.split(/[?#]/)[0] || '').trim() || 'attachment';
          const mimeType = (msg.mimeType || 'application/octet-stream').trim();
          const rawDataUrl = typeof msg.dataUrl === 'string' ? msg.dataUrl.trim() : '';
          if (
            mimeType.toLowerCase().startsWith('image/svg') ||
            /\.svgz?$/i.test(cleanFileName) ||
            /^data:image\/svg/i.test(rawDataUrl)
          ) {
            this.postError('SVG images are not supported. Use PNG, JPG, WebP, GIF, BMP, or document files.');
            return;
          }
          if (typeof msg.size === 'number' && msg.size > 20 * 1024 * 1024) {
            this.postError('Attachment is too large. Maximum allowed size is 20 MB.');
            return;
          }
          const uploaded = await uploadChatAttachment(engineSession, {
            conversationId: this.activeConversationId,
            fileName: cleanFileName,
            mimeType,
            dataUrl: rawDataUrl
          });
          this.pendingFiles = [
            ...this.pendingFiles,
            {
              id: uploaded.id,
              name: uploaded.name,
              mimeType: uploaded.mimeType,
              relativePath: uploaded.relativePath,
              size: uploaded.size ?? msg.size
            }
          ];
          this.postError(null);
          this.pushState();
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Failed to upload file.');
        }
        return;
      }

      case 'pasteFile': {
        const fileName = (msg.fileName || 'pasted-file.txt').trim();
        const rawContent = typeof msg.content === 'string' ? msg.content : '';
        if (rawContent.includes('\0')) {
          this.postError(
            `Binary file "${fileName}" cannot be attached as text in Local / BYOK mode.`
          );
          return;
        }
        const ext = path.extname(fileName).replace(/^\./, '').toLowerCase();
        this.pushPendingContextItem({
          relativePath: fileName,
          languageId: msg.languageId || ext || 'text',
          code: rawContent.slice(0, 24_000)
        });
        this.pushState();
        return;
      }

      case 'pasteProbe': {
        const rootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        let raw = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (!raw) {
          try {
            raw = (await vscode.env.clipboard.readText()).trim();
          } catch {
            raw = '';
          }
        }
        if (!raw) return;

        const firstLine = raw.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() || '';
        const resolved = resolvePastedFilePath(firstLine, rootPath);
        if (!resolved) return;

        try {
          const stat = fs.statSync(resolved);
          const relPath =
            rootPath && resolved.startsWith(`${path.resolve(rootPath)}${path.sep}`)
              ? path.relative(rootPath, resolved).replace(/\\/g, '/')
              : path.basename(resolved);
          const ext = path.extname(resolved).replace(/^\./, '').toLowerCase();
          if (stat.size > 20 * 1024 * 1024) {
            this.postError('Attachment is too large. Maximum allowed size is 20 MB.');
            return;
          }
          const buf = fs.readFileSync(resolved);
          const isBinary = buf.includes(0);
          if (this.connectionMode === 'local') {
            if (isBinary) {
              this.postError(
                `Binary file "${relPath}" requires Cloud or Self-Hosted Engine mode.`
              );
              return;
            }
            if (stat.size > 512 * 1024) {
              this.postError('Local / BYOK mode supports text and code files up to 512 KB.');
              return;
            }
            this.pushPendingContextItem({
              relativePath: relPath,
              languageId: ext || 'text',
              code: buf.toString('utf8').slice(0, 24_000)
            });
          } else if (!isBinary && stat.size <= 256 * 1024) {
            this.pushPendingContextItem({
              relativePath: relPath,
              languageId: ext || 'text',
              code: buf.toString('utf8').slice(0, 24_000)
            });
          } else {
            const engineSession = this.getEngineSession();
            if (!engineSession || !this.activeConversationId) {
              this.postError('Connect and select a conversation before uploading files.');
              return;
            }
            const mimeGuess = isImageAttachmentFile({ fileName: relPath })
              ? `image/${ext === 'jpg' ? 'jpeg' : ext || 'png'}`
              : ext === 'pdf'
                ? 'application/pdf'
                : ext === 'zip'
                  ? 'application/zip'
                  : ext === 'json'
                    ? 'application/json'
                    : ext === 'csv'
                      ? 'text/csv'
                      : 'application/octet-stream';
            const dataUrl = `data:${mimeGuess};base64,${buf.toString('base64')}`;
            const uploaded = await uploadChatAttachment(engineSession, {
              conversationId: this.activeConversationId,
              fileName: path.basename(relPath),
              mimeType: mimeGuess,
              dataUrl
            });
            if (isImageAttachmentFile({ mimeType: uploaded.mimeType, fileName: uploaded.name })) {
              this.pendingImages = [...this.pendingImages, { ...uploaded, dataUrl }];
            } else {
              this.pendingFiles = [...this.pendingFiles, uploaded];
            }
          }
          this.pushState();
          void this.view?.webview.postMessage({
            type: 'clearPastedPath',
            text: firstLine
          });
        } catch {
          // Non-fatal: ignore unreadable pasted path
        }
        return;
      }

      case 'copyText': {
        if (typeof msg.text === 'string') {
          try {
            await vscode.env.clipboard.writeText(msg.text);
          } catch {
            // Ignore clipboard errors
          }
        }
        return;
      }

      case 'stopProcess': {
        if (typeof msg.processId === 'string' && msg.processId.trim()) {
          defaultIdeProcessManager.stopProcess(msg.processId.trim());
        }
        return;
      }

      case 'setApprovalMode': {
        const next = msg.mode;
        if (next === 'ask' || next === 'auto-edits' || next === 'plan' || next === 'full') {
          this.approvalMode = next;
          await this.context.secrets.store(APPROVAL_MODE_SECRET_KEY, next);
          if (this.ideWs && this.ideWs.readyState === 1) {
            this.ideWs.send(
              JSON.stringify({
                type: 'ide:set_approval_mode',
                approvalMode: next
              })
            );
          }
          this.pushState();
        }
        return;
      }

      case 'setConnectionMode': {
        const nextMode: ConnectionMode = msg.mode === 'local' ? 'local' : 'cloud';
        this.connectionMode = nextMode;
        await this.context.globalState.update(CONNECTION_MODE_STATE_KEY, nextMode);
        this.postError(null);
        this.localTestStatus = null;
        this.pushState();
        if (nextMode === 'cloud' && this.session) {
          await this.syncWorkspace();
          if (!this.pollTimer || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
            this.startLiveSync();
          }
        }
        return;
      }

      case 'saveLocalProfile': {
        const raw = msg.profile;
        if (!raw) return;
        const name = (raw.name || '').trim() || 'Local Model';
        const baseUrl = normalizeOpenAIBaseUrl(raw.baseUrl || 'http://127.0.0.1:8080/v1');
        const model = (raw.model || '').trim() || 'default';
        const id = (raw.id || '').trim() || `local-${crypto.randomBytes(4).toString('hex')}`;

        const secretKey = `${LOCAL_API_KEY_SECRET_PREFIX}${id}`;
        if (raw.clearApiKey) {
          await this.context.secrets.delete(secretKey);
        } else if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) {
          await this.context.secrets.store(secretKey, raw.apiKey.trim());
        }
        const storedKey = await this.context.secrets.get(secretKey);
        const nextProfile: LocalModelProfile = {
          id,
          name,
          baseUrl,
          model,
          hasApiKey: Boolean(storedKey && storedKey.trim())
        };

        const idx = this.localProfiles.findIndex((p) => p.id === id);
        if (idx >= 0) {
          this.localProfiles[idx] = nextProfile;
        } else {
          this.localProfiles.push(nextProfile);
        }
        this.activeLocalProfileId = id;
        await this.context.globalState.update(
          LOCAL_PROFILES_STATE_KEY,
          this.localProfiles.map(({ id: pid, name: pname, baseUrl: pUrl, model: pModel }) => ({
            id: pid,
            name: pname,
            baseUrl: pUrl,
            model: pModel
          }))
        );
        await this.context.globalState.update(LOCAL_ACTIVE_PROFILE_STATE_KEY, id);
        this.localTestStatus = { testing: false, ok: true, message: `Saved "${name}".` };
        this.postError(null);
        this.pushState();
        return;
      }

      case 'deleteLocalProfile': {
        const targetId = (msg.profileId || '').trim();
        if (!targetId || this.localProfiles.length <= 1) return;
        this.localProfiles = this.localProfiles.filter((p) => p.id !== targetId);
        await this.context.secrets.delete(`${LOCAL_API_KEY_SECRET_PREFIX}${targetId}`);
        delete this.localMessagesByProfile[targetId];
        if (this.activeLocalProfileId === targetId && this.localProfiles[0]) {
          this.activeLocalProfileId = this.localProfiles[0].id;
        }
        await this.context.globalState.update(
          LOCAL_PROFILES_STATE_KEY,
          this.localProfiles.map(({ id: pid, name: pname, baseUrl: pUrl, model: pModel }) => ({
            id: pid,
            name: pname,
            baseUrl: pUrl,
            model: pModel
          }))
        );
        await this.context.globalState.update(
          LOCAL_ACTIVE_PROFILE_STATE_KEY,
          this.activeLocalProfileId
        );
        this.localTestStatus = null;
        this.pushState();
        return;
      }

      case 'testLocalProfile': {
        const baseUrl = normalizeOpenAIBaseUrl(msg.baseUrl || '');
        let apiKey = typeof msg.apiKey === 'string' && msg.apiKey.trim() ? msg.apiKey.trim() : '';
        if (!apiKey && msg.profileId) {
          apiKey =
            (await this.context.secrets.get(`${LOCAL_API_KEY_SECRET_PREFIX}${msg.profileId}`)) || '';
        }
        this.localTestStatus = { testing: true, message: 'Testing connection...' };
        this.pushState();
        const probe = await probeLocalEndpoint(baseUrl, apiKey || undefined);
        if (probe.ok) {
          const foundHint =
            probe.models && probe.models.length > 0
              ? ` Models: ${probe.models.slice(0, 3).join(', ')}`
              : '';
          this.localTestStatus = {
            testing: false,
            ok: true,
            models: probe.models,
            message: `Connected (${probe.latencyMs}ms).${foundHint}`
          };
        } else {
          this.localTestStatus = {
            testing: false,
            ok: false,
            message: probe.error || 'Connection failed.'
          };
        }
        this.pushState();
        return;
      }

      case 'clearLocalChat': {
        const profileId = this.activeLocalProfileId;
        this.localAbortControllers.get(profileId)?.abort();
        this.localAbortControllers.delete(profileId);
        this.localMessagesByProfile[profileId] = [];
        this.localGeneratingByProfile[profileId] = false;
        this.localThinkingByProfile[profileId] = null;
        this.localSessionApprovedToolsByProfile.delete(profileId);
        this.postError(null);
        this.pushState();
        return;
      }

      case 'resolveApproval': {
        if (msg.approvalId && this.localApprovalResolvers.has(msg.approvalId)) {
          const targetLocal = this.pendingApprovals.find((a) => a.approvalId === msg.approvalId);
          if (msg.approved && msg.allowForSession && targetLocal?.conversationId && targetLocal?.toolName) {
            let allowed = this.localSessionApprovedToolsByProfile.get(targetLocal.conversationId);
            if (!allowed) {
              allowed = new Set<string>();
              this.localSessionApprovedToolsByProfile.set(targetLocal.conversationId, allowed);
            }
            allowed.add(targetLocal.toolName);
          }
          const resolver = this.localApprovalResolvers.get(msg.approvalId);
          this.localApprovalResolvers.delete(msg.approvalId);
          this.pendingApprovals = this.pendingApprovals.filter(
            (a) => a.approvalId !== msg.approvalId
          );
          this.pushState();
          resolver?.(Boolean(msg.approved));
          return;
        }
        const engineSession = this.getEngineSession();
        if (!engineSession || !msg.approvalId) return;
        const targetApproval = this.pendingApprovals.find((a) => a.approvalId === msg.approvalId);
        try {
          await resolveToolApproval(engineSession, {
            approvalId: msg.approvalId,
            approved: Boolean(msg.approved),
            conversationId: targetApproval?.conversationId,
            argumentsHash: targetApproval?.argumentsHash,
            ...(typeof msg.allowForSession === 'boolean'
              ? { allowForSession: msg.allowForSession }
              : {})
          });
          this.pendingApprovals = this.pendingApprovals.filter(
            (a) => a.approvalId !== msg.approvalId
          );
          this.pushState();
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Failed to resolve approval.');
        }
        return;
      }

      case 'cancelGeneration': {
        if (this.connectionMode === 'local') {
          const profileId = this.activeLocalProfileId;
          const ctrl = this.localAbortControllers.get(profileId);
          if (ctrl) {
            ctrl.abort();
            this.localAbortControllers.delete(profileId);
          }
          this.localGeneratingByProfile[profileId] = false;
          this.localThinkingByProfile[profileId] = null;
          this.pushState();
          return;
        }
        const engineSession = this.getEngineSession();
        if (!engineSession || !this.activeConversationId) return;
        try {
          await cancelChatGeneration(engineSession, this.activeConversationId);
          await this.syncWorkspace();
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Failed to cancel generation.');
        }
        return;
      }

      case 'cancelQueued': {
        const engineSession = this.getEngineSession();
        if (!engineSession || !this.activeConversationId || !msg.messageId) return;
        try {
          await cancelQueuedMessage(engineSession, this.activeConversationId, msg.messageId);
          await this.syncWorkspace();
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Failed to cancel queued message.');
        }
        return;
      }

      case 'sendMessage': {
        if (this.connectionMode === 'local') {
          await this.handleLocalSendMessage(msg.text || '');
          return;
        }
        if (!this.session || !this.activeConversationId) return;
        const trimmed = (msg.text || '').trim();
        const uploadedImages = [...this.pendingImages];
        const uploadedFiles = [...this.pendingFiles];
        const allUploaded = [...uploadedImages, ...uploadedFiles];
        const contextItems =
          this.pendingContexts.length > 0
            ? [...this.pendingContexts]
            : this.pendingContext
              ? [this.pendingContext]
              : [];
        if (!trimmed && contextItems.length === 0 && allUploaded.length === 0) return;
        this.pendingQuestion = null;

        let finalContent = trimmed;
        for (const ctxItem of contextItems) {
          if (ctxItem.languageId !== 'image') {
            finalContent = formatCodeContextMessage({
              ...ctxItem,
              userPrompt: finalContent
            });
          }
        }
        this.clearAllPendingContexts();
        this.pendingImages = [];
        this.pendingFiles = [];

        const convId = this.activeConversationId;
        const convType = this.activeConversationType;
        const serverAttachments = allUploaded.map((att) => ({
          id: att.id,
          name: att.name,
          mimeType: att.mimeType,
          relativePath: att.relativePath,
          size: att.size
        }));

        if (this.snapshot) {
          const existing = this.snapshot.messagesByConversation[convId] || [];
          this.snapshot = {
            ...this.snapshot,
            messagesByConversation: {
              ...this.snapshot.messagesByConversation,
              [convId]: [
                ...existing,
                {
                  id: `local-${Date.now()}`,
                  channelId: convId,
                  senderName: 'You',
                  senderType: 'user',
                  content: finalContent,
                  attachmentPath: allUploaded[0]?.relativePath,
                  attachments: allUploaded.map((att) => {
                    const previewDataUrl =
                      'dataUrl' in att && typeof att.dataUrl === 'string' ? att.dataUrl : '';
                    return {
                      fileName: att.name,
                      name: att.name,
                      mimeType: att.mimeType,
                      size: att.size,
                      relativePath: att.relativePath,
                      apiUrl:
                        previewDataUrl ||
                        `/api/attachments/file?path=${encodeURIComponent(att.relativePath)}`
                    };
                  }),
                  createdAt: Date.now()
                }
              ]
            },
            generatingConversations: {
              ...this.snapshot.generatingConversations,
              [convId]: true
            }
          };
          this.pushState();
        }

        try {
          const engineSession = this.getEngineSession();
          if (!engineSession) return;
          await sendChatMessage(engineSession, {
            conversationId: convId,
            conversationType: convType,
            content: finalContent,
            attachmentPath: allUploaded[0]?.relativePath,
            visionAttachmentPath: uploadedImages[0]?.relativePath,
            attachments: serverAttachments
          });
          this.postError(null, convId);
          await this.syncWorkspace();
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : 'Failed to send message.';
          const status = (err as Error & { status?: number })?.status;
          const gw = this.recordGatewayWarning(convId, rawMsg, status);
          this.postError(gw || rawMsg, convId);
          await this.syncWorkspace({ preserveError: true });
        }
        return;
      }

      case 'retryMessage': {
        if (this.connectionMode === 'local') {
          const profile = this.getActiveLocalProfile();
          const profileId = profile.id;
          if (this.localGeneratingByProfile[profileId]) return;
          const errorMessageId = (msg.errorMessageId || '').trim();
          const list = this.localMessagesByProfile[profileId] || [];
          if (list.length === 0) return;
          const errIdx = errorMessageId
            ? list.findIndex((m) => m.id === errorMessageId)
            : list.length - 1;
          if (errIdx <= 0) return;
          let userIdx = -1;
          for (let i = errIdx - 1; i >= 0; i -= 1) {
            if (list[i]?.senderType === 'user') {
              userIdx = i;
              break;
            }
          }
          if (userIdx < 0) return;
          const retryPrompt = list[userIdx]?.content || '';
          this.localMessagesByProfile[profileId] = list.filter(
            (_m, idx) => idx !== errIdx && idx !== userIdx
          );
          this.postError(null);
          this.pushState();
          await this.handleLocalSendMessage(retryPrompt);
          return;
        }
        if (!this.session || !this.activeConversationId) return;
        const convId = this.activeConversationId;
        const convType = this.activeConversationType;
        const errorMessageId = (msg.errorMessageId || '').trim();
        if (!errorMessageId) return;
        if (this.snapshot?.generatingConversations?.[convId]) return;

        const msgList = this.snapshot?.messagesByConversation?.[convId] || [];
        const errIdx = msgList.findIndex((m) => m.id === errorMessageId);
        if (errIdx <= 0) return;
        let targetUserMsg = null;
        for (let i = errIdx - 1; i >= 0; i -= 1) {
          if (msgList[i]?.senderType === 'user') {
            targetUserMsg = msgList[i];
            break;
          }
        }
        if (!targetUserMsg) return;

        if (this.snapshot) {
          this.snapshot = {
            ...this.snapshot,
            messagesByConversation: {
              ...this.snapshot.messagesByConversation,
              [convId]: msgList.filter((m) => m.id !== errorMessageId)
            },
            generatingConversations: {
              ...this.snapshot.generatingConversations,
              [convId]: true
            }
          };
          this.pushState();
        }

        try {
          const engineSession = this.getEngineSession();
          if (!engineSession) return;
          const retryAttachmentPath =
            targetUserMsg.attachmentPath || targetUserMsg.attachments?.[0]?.relativePath;
          await sendChatMessage(engineSession, {
            conversationId: convId,
            conversationType: convType,
            content: targetUserMsg.content || '',
            messageId: targetUserMsg.id,
            attachmentPath: retryAttachmentPath,
            visionAttachmentPath: retryAttachmentPath,
            skipUserMessagePersist: true,
            replaceErrorMessageId: errorMessageId
          });
          this.postError(null, convId);
          await this.syncWorkspace();
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : 'Failed to retry message.';
          const status = (err as Error & { status?: number })?.status;
          const gw = this.recordGatewayWarning(convId, rawMsg, status);
          this.postError(gw || rawMsg, convId);
          await this.syncWorkspace({ preserveError: true });
        }
        return;
      }
    }
  }

  private scheduleSyncWorkspace(delayMs = 200): void {
    if (!this.session || this.disposed) return;
    if (delayMs <= 0) {
      if (this.syncDebounceTimer) {
        clearTimeout(this.syncDebounceTimer);
        this.syncDebounceTimer = null;
      }
      void this.syncWorkspace();
      return;
    }
    if (this.syncDebounceTimer) return;
    this.syncDebounceTimer = setTimeout(() => {
      this.syncDebounceTimer = null;
      void this.syncWorkspace();
    }, delayMs);
  }

  private async syncWorkspace(options?: { preserveError?: boolean }): Promise<void> {
    const controlSession = this.session;
    const engineSession = this.getEngineSession();
    if (!controlSession || !engineSession) return;
    if (this.syncInFlight) {
      this.syncPending = true;
      return;
    }
    this.syncInFlight = true;
    const seq = ++this.syncSeq;
    try {
      const next = await fetchWorkspaceSnapshot(engineSession);
      if (seq !== this.syncSeq || this.session !== controlSession) {
        return;
      }
      const prevMessages = this.snapshot?.messagesByConversation || {};
      next.messagesByConversation = {
        ...prevMessages,
        ...next.messagesByConversation
      };
      this.snapshot = next;
      if (next.messagePaginationByConversation) {
        for (const [cid, pageMeta] of Object.entries(next.messagePaginationByConversation)) {
          if (pageMeta && typeof pageMeta.hasMore === 'boolean') {
            this.hasMoreMessagesByConversation[cid] = pageMeta.hasMore;
          }
        }
      }
      const organized = organizeExtensionConversations({
        agents: next.agents,
        channels: next.channels,
        archivedConversationIds: next.archivedConversationIds,
        pinnedConversationIds: next.pinnedConversationIds
      });
      const resolvedConv = resolveActiveConversationSelection(
        this.activeConversationId,
        this.activeConversationType,
        organized.agents,
        organized.channels
      );
      this.activeConversationId = resolvedConv.id;
      this.activeConversationType = resolvedConv.type;
      if (Date.now() - this.lastQuotaFetchAt > 30_000) {
        this.lastQuotaFetchAt = Date.now();
        void fetchDefaultGatewayQuotaSummary(engineSession).then((summary) => {
          if (this.disposed || this.session !== controlSession) return;
          if (JSON.stringify(summary) !== JSON.stringify(this.quotaSummary)) {
            this.quotaSummary = summary;
            this.pushState();
          }
        });
      }
      await this.syncActiveConversationMessages(seq);
      if (seq !== this.syncSeq || this.session !== controlSession) {
        return;
      }
      if (Array.isArray(next.pendingToolApprovals)) {
        const localOnly = this.pendingApprovals.filter((a) =>
          this.localApprovalResolvers.has(a.approvalId)
        );
        const merged = new Map<string, PendingApprovalItem>();
        for (const item of localOnly) {
          merged.set(item.approvalId, item);
        }
        for (const item of next.pendingToolApprovals) {
          if (!merged.has(item.approvalId)) {
            merged.set(item.approvalId, item);
          }
        }
        this.pendingApprovals = Array.from(merged.values());
      }
      if (this.pendingQuestion) {
        const qConvId = this.pendingQuestion.conversationId;
        const qGen = Boolean(lookupConversationState(this.snapshot.generatingConversations, qConvId));
        const qMsgs = this.snapshot.messagesByConversation[qConvId] || [];
        if (shouldClearPendingQuestion(this.pendingQuestion, { isGenerating: qGen, messages: qMsgs })) {
          this.pendingQuestion = null;
        }
      }
      if (!options?.preserveError) {
        this.postError(null);
      }
      this.pushState();
    } catch (err) {
      if (seq !== this.syncSeq || this.session !== controlSession) {
        return;
      }
      const status = (err as Error & { status?: number }).status;
      const isSelfHostedTarget =
        normalizeServerUrl(engineSession.serverUrl) !== normalizeServerUrl(controlSession.serverUrl);
      if ((status === 401 || status === 403) && !isSelfHostedTarget) {
        await this.signOut();
        this.postError('Device session expired or revoked. Please pair again.');
      } else if (status === 401 || status === 403) {
        this.postError(
          'Self-hosted engine rejected authentication. Check your local engine settings.',
          undefined,
          true
        );
      } else if (isTransientHttpStatus(status)) {
        this.postError(
          isSelfHostedTarget
            ? `Self-hosted engine unreachable (${engineSession.serverUrl}). Start your engine or switch workspace.`
            : 'Server is restarting - reconnecting automatically...',
          undefined,
          isSelfHostedTarget
        );
      } else if ((err as Error)?.name !== 'AbortError') {
        this.postError(
          err instanceof Error ? err.message : 'Failed to sync workspace.',
          undefined,
          isSelfHostedTarget
        );
      }
    } finally {
      this.syncInFlight = false;
      if (this.syncPending && this.session && !this.disposed) {
        this.syncPending = false;
        void this.syncWorkspace();
      }
    }
  }

  private async syncActiveConversationMessages(expectedSeq?: number): Promise<void> {
    const engineSession = this.getEngineSession();
    if (!engineSession || !this.activeConversationId) return;
    const convId = this.activeConversationId;
    try {
      const messages = await fetchConversationMessages(engineSession, convId, 50);
      if (messages && this.snapshot) {
        const existing = this.snapshot.messagesByConversation[convId] || [];
        if (
          expectedSeq !== undefined &&
          expectedSeq !== this.syncSeq &&
          messages.length <= existing.length
        ) {
          return;
        }
        this.reconcileGatewayWarningsWithHistory(convId, messages);
        const existingBefore = existing;
        let finalMessages = messages;
        if (existingBefore.length > messages.length) {
          const minIncomingTs =
            messages.length > 0 ? messages[0].createdAt : Infinity;
          const olderCached = existingBefore.filter(
            (m) => typeof m.createdAt === 'number' && m.createdAt < minIncomingTs
          );
          if (olderCached.length > 0) {
            const byId = new Map<string, IdeMessage>();
            for (const m of [...olderCached, ...messages]) {
              byId.set(m.id, m);
            }
            finalMessages = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
          }
        }
        if (this.hasMoreMessagesByConversation[convId] === undefined) {
          this.hasMoreMessagesByConversation[convId] = messages.length >= 50;
        }
        if (!lookupConversationState(this.snapshot.generatingConversations, convId)) {
          this.clearLiveStreamForConversation(convId);
        }
        this.snapshot = {
          ...this.snapshot,
          messagesByConversation: {
            ...this.snapshot.messagesByConversation,
            [convId]: finalMessages
          }
        };
        this.pushState();
      }
    } catch {
      // Non-fatal: next poll or WS update will retry.
    }
  }

  private startLiveSync(): void {
    this.closeLiveSync();
    const session = this.getEngineSession();
    if (!session || this.disposed) return;

    this.liveSyncServerUrl = session.serverUrl;
    const generation = this.liveSyncGeneration;
    const HEARTBEAT_INTERVAL_MS = 20_000;

    const scheduleWsReconnect = (delayMs?: number) => {
      if (this.disposed || !this.session || this.liveSyncGeneration !== generation) return;
      if (this.wsReconnectTimer) return;
      const wait = delayMs ?? computeReconnectDelayMs(this.wsReconnectAttempts++);
      this.wsReconnectTimer = setTimeout(() => {
        this.wsReconnectTimer = null;
        connectWorkspaceWs();
      }, wait);
    };

    const scheduleIdeWsReconnect = (delayMs?: number) => {
      if (this.disposed || !this.session || this.liveSyncGeneration !== generation) return;
      if (this.ideWsReconnectTimer) return;
      const wait = delayMs ?? computeReconnectDelayMs(this.ideWsReconnectAttempts++);
      this.ideWsReconnectTimer = setTimeout(() => {
        this.ideWsReconnectTimer = null;
        connectIdeBridgeWs();
      }, wait);
    };

    const connectWorkspaceWs = () => {
      if (this.disposed || !this.session || this.liveSyncGeneration !== generation) return;
      if (this.wsHeartbeatTimer) {
        clearInterval(this.wsHeartbeatTimer);
        this.wsHeartbeatTimer = null;
      }
      try {
        const ws = new WebSocket(toWorkspaceWsUrl(session.serverUrl, session.deviceId), {
          headers: { 'X-Device-Id': session.deviceId }
        });
        this.ws = ws;
        let isAlive = true;

        ws.on('pong', () => {
          isAlive = true;
        });

        ws.on('open', () => {
          if (this.liveSyncGeneration !== generation) {
            try {
              ws.terminate();
            } catch {}
            return;
          }
          isAlive = true;
          this.wsReconnectAttempts = 0;
          this.wsHeartbeatTimer = setInterval(() => {
            if (this.liveSyncGeneration !== generation || this.ws !== ws) return;
            if (!isAlive) {
              try {
                ws.terminate();
              } catch {}
              return;
            }
            isAlive = false;
            try {
              ws.ping();
            } catch {
              try {
                ws.terminate();
              } catch {}
            }
          }, HEARTBEAT_INTERVAL_MS);
          void this.syncWorkspace();
          void this.checkForUpdates(true);
        });

        ws.on('message', (raw) => {
          isAlive = true;
          try {
            const parsed = JSON.parse(String(raw)) as {
              type?: string;
              kind?: string;
              conversationId?: string;
              agentName?: string;
              turnId?: string;
              step?: string;
              delta?: string;
              url?: string;
              title?: string;
              targetAgentName?: string;
              status?: string;
              questionId?: string;
              question?: string;
              options?: IdeInteractiveQuestionOption[];
              allowCustom?: boolean;
              allowMultiple?: boolean;
              recommendedLabel?: string;
              optionPrefix?: string;
              customInputLabel?: string;
              data?: {
                approvalId?: string;
                conversationId?: string;
                agentName?: string;
                turnId?: string;
                step?: string;
                delta?: string;
                targetAgentName?: string;
                status?: string;
                toolName?: string;
                reason?: string;
                questionId?: string;
                question?: string;
                options?: IdeInteractiveQuestionOption[];
                allowCustom?: boolean;
                allowMultiple?: boolean;
                recommendedLabel?: string;
                optionPrefix?: string;
                customInputLabel?: string;
              };
            };
            if (parsed.type === 'browser:sync') {
              const bUrl = typeof parsed.url === 'string' ? parsed.url.trim() : '';
              if (bUrl) {
                this.activeBrowserSession = {
                  url: bUrl,
                  title: typeof parsed.title === 'string' ? parsed.title : undefined,
                  conversationId:
                    typeof parsed.conversationId === 'string' ? parsed.conversationId : undefined,
                  ts: Date.now()
                };
                this.pushState();
              }
              return;
            }
            const approvalEvent = parseToolApprovalEvent(parsed);
            if (approvalEvent?.kind === 'required') {
              const { item } = approvalEvent;
              if (!this.pendingApprovals.some((a) => a.approvalId === item.approvalId)) {
                this.pendingApprovals.push(item);
                this.pushState();
              }
              return;
            }
            if (approvalEvent?.kind === 'resolved') {
              this.pendingApprovals = this.pendingApprovals.filter(
                (a) => a.approvalId !== approvalEvent.approvalId
              );
              this.pushState();
              return;
            }
            if (parsed.type === 'tool:question_resolved') {
              this.pendingQuestion = null;
              this.pushState();
              return;
            }
            if (parsed.type === 'tool:question_required') {
              const qPayload = parsed.data || parsed;
              const qOptions = Array.isArray(qPayload.options) ? qPayload.options : [];
              const qConvId = typeof qPayload.conversationId === 'string' ? qPayload.conversationId.trim() : '';
              if (qOptions.length > 0 && qConvId) {
                this.pendingQuestion = {
                  questionId: typeof qPayload.questionId === 'string' ? qPayload.questionId : undefined,
                  conversationId: qConvId,
                  question: typeof qPayload.question === 'string' ? qPayload.question : '',
                  options: qOptions,
                  allowCustom: qPayload.allowCustom !== false,
                  allowMultiple: Boolean(qPayload.allowMultiple),
                  recommendedLabel:
                    typeof qPayload.recommendedLabel === 'string'
                      ? qPayload.recommendedLabel
                      : undefined,
                  optionPrefix:
                    typeof qPayload.optionPrefix === 'string' ? qPayload.optionPrefix : undefined,
                  customInputLabel:
                    typeof qPayload.customInputLabel === 'string'
                      ? qPayload.customInputLabel
                      : undefined,
                  createdAt: Date.now(),
                  awaitingTurnDone: true
                };
                this.pushState();
              }
              return;
            }
            if (
              parsed.type === 'turn:error' ||
              parsed.type === 'gateway:error' ||
              parsed.type === 'error'
            ) {
              const errPayload = (parsed.data || parsed) as Record<string, unknown>;
              const errConvId = String(
                errPayload.conversationId || parsed.conversationId || this.activeConversationId || ''
              ).trim();
              this.clearLiveStreamForConversation(errConvId);
              const errText = String(errPayload.error || errPayload.message || '').trim();
              if (errText) {
                const gw = this.recordGatewayWarning(errConvId, errText);
                this.postError(gw || errText, errConvId);
                this.pushState();
              }
              this.scheduleSyncWorkspace(50);
              return;
            }
            if (parsed.type === 'turn:start') {
              const startPayload = parsed.data || parsed;
              const startConvId = String(
                startPayload.conversationId || parsed.conversationId || ''
              ).trim();
              if (startConvId) {
                this.clearLiveStreamForConversation(startConvId);
                const lower = startConvId.toLowerCase();
                this.liveReasoningByConversation.set(lower, {
                  reasoningText: '',
                  steps: [],
                  agentName:
                    typeof startPayload.agentName === 'string' ? startPayload.agentName : undefined
                });
                if (this.snapshot) {
                  this.snapshot = {
                    ...this.snapshot,
                    generatingConversations: {
                      ...this.snapshot.generatingConversations,
                      [startConvId]: true
                    }
                  };
                }
                this.pushState();
              }
            }
            if (parsed.type === 'turn:step' || parsed.type === 'turn:assign') {
              const stepPayload = parsed.data || parsed;
              const stepConvId = String(
                stepPayload.conversationId || parsed.conversationId || ''
              ).trim();
              let stepLabel =
                typeof stepPayload.step === 'string' ? stepPayload.step.trim() : '';
              if (!stepLabel && parsed.type === 'turn:assign') {
                const mate = String(stepPayload.targetAgentName || '').trim();
                const st = String(stepPayload.status || '').trim();
                if (mate) {
                  stepLabel =
                    st === 'asked'
                      ? `Asking @${mate}...`
                      : st === 'working'
                        ? `@${mate} is working...`
                        : st === 'replied'
                          ? `@${mate} replied`
                          : `Coordinating with @${mate}`;
                }
              }
              if (stepConvId && stepLabel) {
                const lower = stepConvId.toLowerCase();
                const prev = this.liveReasoningByConversation.get(lower);
                const prevSteps = prev?.steps || [];
                const nextSteps = prevSteps.includes(stepLabel)
                  ? prevSteps
                  : [...prevSteps, stepLabel];
                this.liveReasoningByConversation.set(lower, {
                  reasoningText: prev?.reasoningText || '',
                  steps: nextSteps,
                  agentName:
                    (typeof stepPayload.agentName === 'string' && stepPayload.agentName) ||
                    prev?.agentName
                });
                if (this.snapshot) {
                  this.snapshot = {
                    ...this.snapshot,
                    generatingConversations: {
                      ...this.snapshot.generatingConversations,
                      [stepConvId]: true
                    }
                  };
                }
                this.scheduleStreamPush(60);
              }
            }
            if (parsed.type === 'turn:done') {
              const doneConvId = String(parsed.data?.conversationId || parsed.conversationId || '').trim();
              this.clearLiveStreamForConversation(doneConvId);
              if (
                this.pendingQuestion &&
                doneConvId &&
                this.pendingQuestion.conversationId.toLowerCase() === doneConvId.toLowerCase()
              ) {
                this.pendingQuestion = {
                  ...this.pendingQuestion,
                  awaitingTurnDone: false
                };
              }
              if (doneConvId && this.snapshot) {
                const lower = doneConvId.toLowerCase();
                const nextGen = { ...(this.snapshot.generatingConversations || {}) };
                delete nextGen[doneConvId];
                delete nextGen[lower];
                const nextThinking = { ...(this.snapshot.thinkingByConversation || {}) };
                delete nextThinking[doneConvId];
                delete nextThinking[lower];
                this.snapshot = {
                  ...this.snapshot,
                  generatingConversations: nextGen,
                  thinkingByConversation: nextThinking
                };
                this.pushState();
              }
              this.scheduleSyncWorkspace(0);
              return;
            }
            const syncAction = classifyWsSyncAction(parsed);
            if (syncAction === 'stream') {
              const streamPayload = parsed.data || parsed;
              const streamConvId = String(
                streamPayload.conversationId ||
                  parsed.conversationId ||
                  this.activeConversationId ||
                  ''
              ).trim();
              const delta =
                typeof streamPayload.delta === 'string'
                  ? streamPayload.delta
                  : typeof parsed.delta === 'string'
                    ? parsed.delta
                    : '';
              const agentName =
                typeof streamPayload.agentName === 'string'
                  ? streamPayload.agentName
                  : typeof parsed.agentName === 'string'
                    ? parsed.agentName
                    : undefined;
              if (streamConvId && delta) {
                const lower = streamConvId.toLowerCase();
                if (parsed.type === 'turn:delta') {
                  const prev = this.streamingDraftByConversation.get(lower);
                  this.streamingDraftByConversation.set(lower, {
                    content: `${prev?.content || ''}${delta}`,
                    agentName: agentName || prev?.agentName,
                    turnId:
                      (typeof streamPayload.turnId === 'string' && streamPayload.turnId) ||
                      prev?.turnId
                  });
                } else if (parsed.type === 'turn:reasoning') {
                  const prev = this.liveReasoningByConversation.get(lower);
                  this.liveReasoningByConversation.set(lower, {
                    reasoningText: `${prev?.reasoningText || ''}${delta}`,
                    steps: prev?.steps || [],
                    agentName: agentName || prev?.agentName
                  });
                }
                if (this.snapshot) {
                  this.snapshot = {
                    ...this.snapshot,
                    generatingConversations: {
                      ...this.snapshot.generatingConversations,
                      [streamConvId]: true
                    }
                  };
                }
                this.scheduleStreamPush(80);
              }
              return;
            }
            if (syncAction === 'ignore') {
              return;
            }
            if (syncAction === 'immediate') {
              this.scheduleSyncWorkspace(50);
              return;
            }
          } catch {
            // Fall through to debounced workspace sync
          }
          this.scheduleSyncWorkspace(300);
        });

        ws.on('unexpected-response', (_req, res) => {
          res.resume();
          try {
            ws.terminate();
          } catch {}
          if (this.wsHeartbeatTimer) {
            clearInterval(this.wsHeartbeatTimer);
            this.wsHeartbeatTimer = null;
          }
          scheduleWsReconnect();
        });

        ws.on('close', () => {
          if (this.wsHeartbeatTimer) {
            clearInterval(this.wsHeartbeatTimer);
            this.wsHeartbeatTimer = null;
          }
          scheduleWsReconnect();
        });

        ws.on('error', () => {
          // Handled by close/unexpected-response + reconnect timer.
        });
      } catch {
        scheduleWsReconnect();
      }
    };

    const connectIdeBridgeWs = () => {
      if (this.disposed || !this.session || this.liveSyncGeneration !== generation) return;
      if (this.ideWsHeartbeatTimer) {
        clearInterval(this.ideWsHeartbeatTimer);
        this.ideWsHeartbeatTimer = null;
      }
      const folder = vscode.workspace.workspaceFolders?.[0];
      const ideName = vscode.env.appName || 'IDE';
      const projectName = folder?.name || 'workspace';
      const rootPath = folder?.uri.fsPath || '';

      try {
        const ideWs = new WebSocket(
          toIdeWsUrl(session.serverUrl, session.deviceId, { ideName, projectName }),
          { headers: { 'X-Device-Id': session.deviceId } }
        );
        this.ideWs = ideWs;
        let isAlive = true;

        ideWs.on('pong', () => {
          isAlive = true;
        });

        ideWs.on('open', () => {
          if (this.liveSyncGeneration !== generation) {
            try {
              ideWs.terminate();
            } catch {}
            return;
          }
          isAlive = true;
          this.ideWsReconnectAttempts = 0;
          this.postError(null);
          ideWs.send(
            JSON.stringify({
              type: 'ide:register',
              ideName,
              projectName,
              rootPath,
              approvalMode: this.approvalMode
            })
          );
          this.ideWsHeartbeatTimer = setInterval(() => {
            if (this.liveSyncGeneration !== generation || this.ideWs !== ideWs) return;
            if (!isAlive) {
              try {
                ideWs.terminate();
              } catch {}
              return;
            }
            isAlive = false;
            try {
              ideWs.ping();
            } catch {
              try {
                ideWs.terminate();
              } catch {}
            }
          }, HEARTBEAT_INTERVAL_MS);
        });

        ideWs.on('message', (raw) => {
          isAlive = true;
          void this.handleIdeBridgeMessage(ideWs, rootPath, String(raw));
        });

        ideWs.on('unexpected-response', (_req, res) => {
          res.resume();
          try {
            ideWs.terminate();
          } catch {}
          if (this.ideWsHeartbeatTimer) {
            clearInterval(this.ideWsHeartbeatTimer);
            this.ideWsHeartbeatTimer = null;
          }
          if (isTransientHttpStatus(res.statusCode)) {
            this.postError(
              `Server is restarting (HTTP ${res.statusCode}). Reconnecting automatically...`
            );
            scheduleIdeWsReconnect();
          } else {
            this.postError(
              `IDE Bridge connection rejected (HTTP ${res.statusCode}). Re-pair or update server.`
            );
            scheduleIdeWsReconnect(15_000);
          }
        });

        ideWs.on('close', () => {
          if (this.ideWsHeartbeatTimer) {
            clearInterval(this.ideWsHeartbeatTimer);
            this.ideWsHeartbeatTimer = null;
          }
          scheduleIdeWsReconnect();
        });

        ideWs.on('error', () => {
          this.postError('Server connection interrupted - reconnecting automatically...');
          scheduleIdeWsReconnect();
        });
      } catch {
        scheduleIdeWsReconnect();
      }
    };

    connectWorkspaceWs();
    connectIdeBridgeWs();

    this.pollTimer = setInterval(() => {
      if (!this.session || this.liveSyncGeneration !== generation) return;
      void this.syncWorkspace();
    }, 3000);
  }

  private async handleIdeBridgeMessage(
    ideWs: WebSocket,
    rootPath: string,
    raw: string
  ): Promise<void> {
    try {
      const msg = JSON.parse(raw) as {
        type?: string;
        requestId?: string;
        toolName?: string;
        args?: Record<string, unknown>;
        approvalMode?: IdeApprovalMode;
        baseUrl?: string;
        apiKey?: string;
        model?: string;
        systemPrompt?: string;
        messages?: unknown[];
        tools?: unknown[];
      };
      if (msg.type === 'ide:sync_approval_mode') {
        const synced = msg.approvalMode;
        if (
          synced === 'ask' ||
          synced === 'auto-edits' ||
          synced === 'plan' ||
          synced === 'full'
        ) {
          this.approvalMode = synced;
          await this.context.secrets.store(APPROVAL_MODE_SECRET_KEY, synced);
          this.pushState();
        }
        return;
      }
      if (msg.type === 'ide:llm_probe' && typeof msg.requestId === 'string') {
        const reqId = msg.requestId;
        const probe = await probeLocalEndpoint(
          typeof msg.baseUrl === 'string' ? msg.baseUrl : 'http://127.0.0.1:8080/v1',
          typeof msg.apiKey === 'string' ? msg.apiKey : undefined
        );
        if (ideWs.readyState === WebSocket.OPEN) {
          ideWs.send(
            JSON.stringify({
              type: 'ide:llm_probe_result',
              requestId: reqId,
              ok: probe.ok,
              latencyMs: probe.latencyMs,
              models: probe.models,
              error: probe.error
            })
          );
        }
        return;
      }

      if (msg.type === 'ide:llm_cancel' && typeof msg.requestId === 'string') {
        const ctrl = this.ideLlmRelayControllers.get(msg.requestId);
        if (ctrl) {
          ctrl.abort();
          this.ideLlmRelayControllers.delete(msg.requestId);
        }
        return;
      }

      if (msg.type === 'ide:llm_chat' && typeof msg.requestId === 'string') {
        const reqId = msg.requestId;
        const controller = new AbortController();
        this.ideLlmRelayControllers.set(reqId, controller);
        void (async () => {
          try {
            const result = await relayLocalLlmChat({
              baseUrl: typeof msg.baseUrl === 'string' ? msg.baseUrl : 'http://127.0.0.1:8080/v1',
              apiKey: typeof msg.apiKey === 'string' ? msg.apiKey : undefined,
              model: typeof msg.model === 'string' ? msg.model : 'default',
              systemPrompt: typeof msg.systemPrompt === 'string' ? msg.systemPrompt : undefined,
              messages: Array.isArray(msg.messages) ? msg.messages : [],
              tools: Array.isArray(msg.tools) ? msg.tools : [],
              signal: controller.signal,
              onDelta: (delta) => {
                if (ideWs.readyState === WebSocket.OPEN) {
                  ideWs.send(
                    JSON.stringify({
                      type: 'ide:llm_delta',
                      requestId: reqId,
                      contentDelta: delta
                    })
                  );
                }
              },
              onReasoningDelta: (delta) => {
                if (ideWs.readyState === WebSocket.OPEN) {
                  ideWs.send(
                    JSON.stringify({
                      type: 'ide:llm_delta',
                      requestId: reqId,
                      reasoningDelta: delta
                    })
                  );
                }
              }
            });
            if (ideWs.readyState === WebSocket.OPEN) {
              ideWs.send(
                JSON.stringify({
                  type: 'ide:llm_done',
                  requestId: reqId,
                  content: result.content,
                  toolCalls: result.toolCalls
                })
              );
            }
            this.scheduleSyncWorkspace(300);
            setTimeout(() => {
              if (!this.disposed && this.connectionMode === 'cloud' && this.session) {
                void this.syncActiveConversationMessages();
              }
            }, 1800);
          } catch (err) {
            if (ideWs.readyState === WebSocket.OPEN) {
              ideWs.send(
                JSON.stringify({
                  type: 'ide:llm_error',
                  requestId: reqId,
                  error: err instanceof Error ? err.message : 'Local LLM relay failed.'
                })
              );
            }
            this.scheduleSyncWorkspace(300);
            setTimeout(() => {
              if (!this.disposed && this.connectionMode === 'cloud' && this.session) {
                void this.syncActiveConversationMessages();
              }
            }, 2200);
          } finally {
            this.ideLlmRelayControllers.delete(reqId);
          }
        })();
        return;
      }

      if (msg.type !== 'ide:rpc_request' || !msg.requestId || !msg.toolName) return;

      const activeRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || rootPath;
      try {
        if (msg.toolName === 'ide_open_folder') {
          const rawPath = typeof msg.args?.path === 'string' ? msg.args.path.trim() : '';
          if (!rawPath) {
            throw new Error('path is required to open a folder.');
          }
          const expandedPath =
            rawPath === '~'
              ? os.homedir()
              : rawPath.startsWith('~/')
                ? path.join(os.homedir(), rawPath.slice(2))
                : rawPath;
          const resolvedPath = path.resolve(expandedPath);
          if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
            throw new Error(formatMissingFolderError(resolvedPath));
          }
          const forceNewWindow =
            typeof msg.args?.newWindow === 'boolean'
              ? msg.args.newWindow
              : Boolean(activeRoot);
          ideWs.send(
            JSON.stringify({
              type: 'ide:rpc_result',
              requestId: msg.requestId,
              ok: true,
              result: {
                opened: resolvedPath,
                newWindow: forceNewWindow,
                note: forceNewWindow
                  ? 'Opened folder in a new IDE window.'
                  : 'Opening folder in the current IDE window (window will reload and reconnect briefly).'
              }
            })
          );
          setTimeout(() => {
            void vscode.commands.executeCommand(
              'vscode.openFolder',
              vscode.Uri.file(resolvedPath),
              { forceNewWindow }
            );
          }, 150);
          return;
        }
        const result = await executeIdeTool(activeRoot, msg.toolName, msg.args || {});
        ideWs.send(
          JSON.stringify({
            type: 'ide:rpc_result',
            requestId: msg.requestId,
            ok: true,
            result
          })
        );
      } catch (err) {
        ideWs.send(
          JSON.stringify({
            type: 'ide:rpc_result',
            requestId: msg.requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          })
        );
      }
    } catch {
      // Ignore malformed RPC frames
    }
  }

  private closeLiveSync(): void {
    this.liveSyncGeneration += 1;
    this.wsReconnectAttempts = 0;
    this.ideWsReconnectAttempts = 0;
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.ideWsReconnectTimer) {
      clearTimeout(this.ideWsReconnectTimer);
      this.ideWsReconnectTimer = null;
    }
    if (this.wsHeartbeatTimer) {
      clearInterval(this.wsHeartbeatTimer);
      this.wsHeartbeatTimer = null;
    }
    if (this.ideWsHeartbeatTimer) {
      clearInterval(this.ideWsHeartbeatTimer);
      this.ideWsHeartbeatTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.syncDebounceTimer) {
      clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = null;
    }
    this.syncPending = false;
    if (this.ws) {
      try {
        this.ws.terminate();
      } catch {
        // Ignore close errors.
      }
      this.ws = null;
    }
    if (this.ideWs) {
      try {
        this.ideWs.terminate();
      } catch {
        // Ignore close errors.
      }
      this.ideWs = null;
    }
  }

  private async handleLocalSendMessage(rawText: string): Promise<void> {
    const profile = this.getActiveLocalProfile();
    const profileId = profile.id;
    if (this.localGeneratingByProfile[profileId]) return;

    const trimmed = (rawText || '').trim();
    const contextItems =
      this.pendingContexts.length > 0
        ? [...this.pendingContexts]
        : this.pendingContext
          ? [this.pendingContext]
          : [];
    if (!trimmed && contextItems.length === 0) return;

    let finalContent = trimmed;
    for (const ctxItem of contextItems) {
      if (ctxItem.languageId !== 'image') {
        finalContent = formatCodeContextMessage({
          ...ctxItem,
          userPrompt: finalContent
        });
      }
    }
    this.clearAllPendingContexts();
    this.pendingImages = [];
    this.pendingFiles = [];

    const existing = this.localMessagesByProfile[profileId] || [];
    const userMsg: IdeMessage = {
      id: `local-user-${Date.now()}`,
      channelId: profileId,
      senderName: 'You',
      senderType: 'user',
      content: finalContent,
      createdAt: Date.now()
    };
    const assistantMsgId = `local-agent-${Date.now() + 1}`;
    const assistantMsg: IdeMessage = {
      id: assistantMsgId,
      channelId: profileId,
      senderName: profile.name,
      senderType: 'agent',
      content: '',
      createdAt: Date.now() + 1
    };

    const historyForModel = [...existing, userMsg];
    this.localMessagesByProfile[profileId] = [...historyForModel, assistantMsg];
    this.localGeneratingByProfile[profileId] = true;
    this.localThinkingByProfile[profileId] = {
      agentName: profile.name,
      reasoningText: '',
      reasoning: '',
      steps: [`Connecting to ${profile.model || profile.name}...`]
    };
    this.postError(null);
    this.pushState();

    const controller = new AbortController();
    this.localAbortControllers.set(profileId, controller);

    const apiKey =
      (await this.context.secrets.get(`${LOCAL_API_KEY_SECRET_PREFIX}${profileId}`)) || undefined;
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';

    let lastPushAt = 0;
    try {
      const result = await runLocalDirectTurn({
        profile,
        apiKey,
        history: historyForModel,
        workspaceRoot,
        approvalMode: this.approvalMode,
        signal: controller.signal,
        callbacks: {
          onAssistantUpdate: (content, thinking) => {
            const list = this.localMessagesByProfile[profileId] || [];
            const target = list.find((m) => m.id === assistantMsgId);
            if (target) {
              target.content = content;
            }
            const prev = this.localThinkingByProfile[profileId];
            const prevSteps = prev?.steps || [];
            this.localThinkingByProfile[profileId] =
              thinking || prevSteps.length > 0
                ? {
                    agentName: profile.name,
                    reasoningText: thinking || '',
                    reasoning: thinking || '',
                    steps: prevSteps
                  }
                : null;
            const now = Date.now();
            if (now - lastPushAt >= 60) {
              lastPushAt = now;
              this.pushState();
            }
          },
          onToolStep: (stepLabel) => {
            const prev = this.localThinkingByProfile[profileId];
            const prevSteps = prev?.steps || [];
            const nextSteps = prevSteps.includes(stepLabel) ? prevSteps : [...prevSteps, stepLabel];
            this.localThinkingByProfile[profileId] = {
              agentName: profile.name,
              reasoningText: prev?.reasoningText || '',
              reasoning: prev?.reasoning || '',
              steps: nextSteps
            };
            this.pushState();
          },
          onRequestApproval: async (req) => {
            if (this.localSessionApprovedToolsByProfile.get(profileId)?.has(req.toolName)) {
              return true;
            }
            return new Promise<boolean>((resolve) => {
              this.localApprovalResolvers.set(req.approvalId, resolve);
              this.pendingApprovals = [
                ...this.pendingApprovals,
                {
                  approvalId: req.approvalId,
                  conversationId: profileId,
                  toolName: req.toolName,
                  reason: req.reason
                }
              ];
              this.pushState();
            });
          }
        }
      });

      const list = this.localMessagesByProfile[profileId] || [];
      const target = list.find((m) => m.id === assistantMsgId);
      if (target) {
        target.content = result.content || '(No response)';
      }
      this.postError(null);
    } catch (err) {
      const isAbort = (err as Error)?.name === 'AbortError';
      const list = this.localMessagesByProfile[profileId] || [];
      const target = list.find((m) => m.id === assistantMsgId);
      if (isAbort) {
        if (target && !target.content) {
          this.localMessagesByProfile[profileId] = list.filter((m) => m.id !== assistantMsgId);
        }
      } else {
        const message = err instanceof Error ? err.message : 'Local model request failed.';
        if (target) {
          target.content = `Error: ${message}`;
        }
        this.postError(message);
      }
    } finally {
      this.localAbortControllers.delete(profileId);
      this.localGeneratingByProfile[profileId] = false;
      this.localThinkingByProfile[profileId] = null;
      this.pushState();
    }
  }

  private pushState(): void {
    if (!this.view) return;
    const isLocalMode = this.connectionMode === 'local';
    const activeLocalProfile = this.getActiveLocalProfile();
    const convId = isLocalMode ? activeLocalProfile.id : this.activeConversationId;
    const convKey = convId ? convId.trim().toLowerCase() : '';
    const messages = isLocalMode
      ? this.localMessagesByProfile[activeLocalProfile.id] || []
      : convId && this.snapshot
        ? this.snapshot.messagesByConversation[convId] || []
        : [];
    const liveStream =
      !isLocalMode && convKey ? this.streamingDraftByConversation.get(convKey) || null : null;
    const liveReasoning =
      !isLocalMode && convKey ? this.liveReasoningByConversation.get(convKey) || null : null;
    const isGenerating = isLocalMode
      ? Boolean(this.localGeneratingByProfile[activeLocalProfile.id])
      : Boolean(
          lookupConversationState(this.snapshot?.generatingConversations, convId) ||
            liveStream ||
            liveReasoning
        );
    const snapshotThinking = isLocalMode
      ? null
      : lookupConversationState(this.snapshot?.thinkingByConversation, convId) || null;
    const mergedCloudSteps = Array.from(
      new Set([...(snapshotThinking?.steps || []), ...(liveReasoning?.steps || [])])
    );
    const mergedCloudReasoning =
      (liveReasoning?.reasoningText && liveReasoning.reasoningText.length >= (snapshotThinking?.reasoningText || '').length
        ? liveReasoning.reasoningText
        : snapshotThinking?.reasoningText) || '';
    const activeThinking = isLocalMode
      ? this.localThinkingByProfile[activeLocalProfile.id] || null
      : snapshotThinking || liveReasoning
        ? {
            agentName: liveReasoning?.agentName || snapshotThinking?.agentName,
            status: snapshotThinking?.status || 'streaming',
            steps: mergedCloudSteps,
            reasoningText: mergedCloudReasoning
          }
        : null;
    const queuedMessages = isLocalMode
      ? []
      : lookupConversationState(this.snapshot?.queuedMessagesByConversation, convId) || [];

    const organizedConversations = isLocalMode
      ? {
          agents: this.localProfiles.map((p) => ({
            id: p.id,
            name: p.name,
            role: p.model,
            isPinned: false
          })),
          channels: []
        }
      : organizeExtensionConversations({
          agents: this.snapshot?.agents || [],
          channels: this.snapshot?.channels || [],
          archivedConversationIds: this.snapshot?.archivedConversationIds,
          pinnedConversationIds: this.snapshot?.pinnedConversationIds
        });

    const needsWorkspaceSelection = isLocalMode
      ? false
      : shouldPromptWorkspacePicker({
          workspaces: this.cloudWorkspaces,
          hasConfirmedWorkspace: this.workspaceConfirmed
        });

    void this.view.webview.postMessage({
      type: 'state',
      connectionMode: this.connectionMode,
      localProfiles: this.localProfiles,
      activeLocalProfileId: activeLocalProfile.id,
      localTestStatus: this.localTestStatus,
      paired: isLocalMode ? true : Boolean(this.session),
      cloudPaired: Boolean(this.session),
      needsWorkspaceSelection,
      switchingWorkspace: this.switchingWorkspace,
      cloudWorkspaces: this.cloudWorkspaces,
      activeCloudWorkspaceId: this.activeCloudWorkspaceId,
      browserAuthPending: this.browserAuthPending,
      updateStatus: this.updateStatus,
      autoUpdateEnabled: this.isAutoUpdateEnabled(),
      deviceId: this.session?.deviceId || '',
      version: extensionPkg.version || '0.1.13',
      workspaceName: vscode.workspace.workspaceFolders?.[0]?.name || '',
      serverUrl: isLocalMode
        ? activeLocalProfile.baseUrl
        : this.getEngineSession()?.serverUrl || this.getConfiguredServerUrl(),
      configuredServerUrl: this.getConfiguredServerUrl(),
      agents: organizedConversations.agents,
      channels: organizedConversations.channels,
      pinnedConversationIds: isLocalMode ? [] : this.snapshot?.pinnedConversationIds || [],
      archivedConversationIds: isLocalMode ? [] : this.snapshot?.archivedConversationIds || [],
      activeConversationId: convId,
      activeConversationType: isLocalMode ? 'agent' : this.activeConversationType,
      messages,
      hasMoreMessages:
        !isLocalMode && convId
          ? Boolean(lookupConversationState(this.hasMoreMessagesByConversation, convId))
          : false,
      loadingOlderMessages: this.loadingOlderMessages,
      streamingDraft:
        !isLocalMode && liveStream && liveStream.content
          ? { content: liveStream.content, agentName: liveStream.agentName || '' }
          : null,
      activeBrowserSession: isLocalMode ? null : this.activeBrowserSession,
      quotaSummary: isLocalMode ? null : this.quotaSummary,
      gatewayWarnings:
        !isLocalMode && convId
          ? Array.from(
              (
                this.gatewayWarningsByConversation.get(convId.trim().toLowerCase()) ||
                new Map<string, string>()
              ).entries()
            ).map(([key, message]) => ({ key, message }))
          : [],
      isGenerating,
      approvalMode: this.approvalMode,
      thinking: activeThinking,
      queuedMessages,
      pendingApprovals: this.pendingApprovals,
      pendingQuestion: isLocalMode
        ? null
        : this.pendingQuestion &&
            (!this.pendingQuestion.conversationId ||
              this.pendingQuestion.conversationId.toLowerCase() ===
                (this.activeConversationId || '').toLowerCase())
          ? this.pendingQuestion
          : null,
      runningProcesses: defaultIdeProcessManager.listRunning(),
      pendingImages: this.pendingImages.map((img) => ({
        id: img.id,
        name: img.name,
        dataUrl: img.dataUrl || ''
      })),
      pendingFiles: this.pendingFiles.map((f) => ({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        size: f.size
      })),
      pendingContexts: this.pendingContexts.map((ctx) => ({
        relativePath: ctx.relativePath,
        startLine: ctx.startLine,
        endLine: ctx.endLine
      })),
      pendingContext: this.pendingContext
        ? {
            relativePath: this.pendingContext.relativePath,
            startLine: this.pendingContext.startLine,
            endLine: this.pendingContext.endLine
          }
        : null
    });
  }

  private normalizeGatewayWarningKey(message: string): string {
    const ref = extractGatewayRef(message);
    if (ref) return ref;
    return message
      .replace(/^⚠️\s*/u, '')
      .trim()
      .replace(/\s+/g, ' ')
      .toUpperCase();
  }

  private recordGatewayWarning(
    conversationId: string | null | undefined,
    rawMessage: string,
    statusCode?: number
  ): string | null {
    const formatted = formatExtensionGatewayWarning(rawMessage, statusCode);
    if (!formatted) return null;
    const convKey = (conversationId || this.activeConversationId || '').trim().toLowerCase();
    if (!convKey) return formatted;
    const warningKey = this.normalizeGatewayWarningKey(formatted);
    if (!warningKey) return formatted;

    const existingMsgs =
      lookupConversationState(this.snapshot?.messagesByConversation, convKey) || [];
    const alreadyInHistory = existingMsgs.some((m) => {
      const mRef = extractGatewayRef(m.content);
      if (mRef && mRef === warningKey) return true;
      return this.normalizeGatewayWarningKey(m.content || '') === warningKey;
    });
    if (!alreadyInHistory) {
      let convMap = this.gatewayWarningsByConversation.get(convKey);
      if (!convMap) {
        convMap = new Map<string, string>();
        this.gatewayWarningsByConversation.set(convKey, convMap);
      }
      convMap.set(warningKey, formatted);
    }
    return formatted;
  }

  private reconcileGatewayWarningsWithHistory(
    conversationId: string,
    messages: ReadonlyArray<IdeMessage>
  ): void {
    const convKey = (conversationId || '').trim().toLowerCase();
    if (!convKey) return;
    const convMap = this.gatewayWarningsByConversation.get(convKey);
    if (!convMap || convMap.size === 0) return;
    const historyKeys = new Set<string>();
    for (const m of messages) {
      const ref = extractGatewayRef(m.content);
      if (ref) historyKeys.add(ref);
      const norm = this.normalizeGatewayWarningKey(m.content || '');
      if (norm) historyKeys.add(norm);
    }
    for (const key of Array.from(convMap.keys())) {
      if (historyKeys.has(key)) {
        convMap.delete(key);
      }
    }
    if (convMap.size === 0) {
      this.gatewayWarningsByConversation.delete(convKey);
    }
  }

  private formatGatewayErrorForUser(message: string): string {
    if (!message) return message;
    return formatExtensionGatewayWarning(message) || message;
  }

  private postError(
    message: string | null,
    conversationId?: string | null,
    selfHostedOffline = false
  ): void {
    if (!this.view) return;
    const formatted = message ? this.formatGatewayErrorForUser(message) : message;
    void this.view.webview.postMessage({
      type: 'error',
      message: formatted,
      conversationId: conversationId ?? this.activeConversationId ?? '',
      selfHostedOffline
    });
  }

  private postBusy(busy: boolean): void {
    if (!this.view) return;
    void this.view.webview.postMessage({ type: 'busy', busy });
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const initialVersion = extensionPkg.version || '0.1.41';
    const mascotSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 492 525" fill="none" class="mascot-svg"><g stroke="#14532D" stroke-width="6"><rect x="236" y="48" width="20" height="46" fill="#22C55E"/><circle cx="246" cy="29" r="27" fill="#22C55E"/><ellipse cx="26" cy="295" rx="24" ry="54" fill="#22C55E"/><ellipse cx="466" cy="295" rx="24" ry="54" fill="#22C55E"/><circle cx="246" cy="295" r="222" fill="#22C55E"/></g><rect x="86" y="178" width="320" height="232" rx="116" fill="#157343"/><rect x="156" y="252" width="48" height="84" rx="24" fill="#FFFFFF"/><rect x="288" y="252" width="48" height="84" rx="24" fill="#FFFFFF"/></svg>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: http: data: blob:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Employee Agents</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      width: 100%;
      font-family: var(--vscode-font-family);
      font-size: 13px;
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
      -webkit-font-smoothing: antialiased;
    }
    .app {
      display: flex;
      flex-direction: column;
      height: 100%;
    }
    :where(button, select, input, textarea):focus-visible {
      outline: 2px solid var(--vscode-focusBorder, #00a884);
      outline-offset: 1px;
    }
    body.vscode-light {
      --ea-accent-text: #007a60;
    }
    body:not(.vscode-light) {
      --ea-accent-text: #00a884;
    }
    .header {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 8px 10px;
      position: relative;
      border-bottom: 1px solid var(--vscode-panel-border);
      background: var(--vscode-sideBar-background);
    }
    .settings-popover {
      display: none;
      position: absolute;
      right: 10px;
      top: 42px;
      width: 236px;
      max-width: calc(100vw - 20px);
      padding: 10px;
      border-radius: 10px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
      z-index: 30;
      flex-direction: column;
      gap: 8px;
    }
    .settings-popover.open {
      display: flex;
    }
    .settings-popover.local-wide {
      width: 276px;
      padding: 12px;
    }
    .local-seg-track {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 3px;
      padding: 3px;
      border-radius: 8px;
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-panel-border);
    }
    .local-seg-btn {
      border: 0;
      border-radius: 6px;
      padding: 5px 8px;
      font-size: 11.5px;
      font-weight: 500;
      color: var(--vscode-descriptionForeground);
      background: transparent;
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease;
    }
    .local-seg-btn:hover {
      color: var(--vscode-foreground);
    }
    .local-seg-btn.active {
      background: #00a884;
      color: #0b141a;
      font-weight: 600;
    }
    .local-section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 2px;
    }
    .local-section-title {
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.03em;
      text-transform: uppercase;
      color: var(--vscode-descriptionForeground);
    }
    .local-link-btn {
      border: 0;
      background: transparent;
      padding: 2px 4px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 600;
      color: var(--ea-accent-text);
      cursor: pointer;
    }
    .local-link-btn:hover {
      background: rgba(0, 168, 132, 0.12);
    }
    .local-field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .local-label {
      font-size: 10.5px;
      font-weight: 500;
      color: var(--vscode-descriptionForeground);
    }
    .local-select,
    .local-input {
      width: 100%;
      height: 30px;
      padding: 0 9px;
      border-radius: 6px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground, var(--vscode-foreground));
      font-size: 11.5px;
      font-family: inherit;
      font-weight: 400;
      text-transform: none;
      letter-spacing: 0;
      outline: none;
      transition: border-color 0.15s ease;
    }
    .local-input.mono {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
    }
    .local-select:focus,
    .local-input:focus {
      border-color: #00a884;
    }
    .local-input::placeholder {
      color: var(--vscode-input-placeholderForeground);
    }
    .local-actions-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
      margin-top: 2px;
    }
    .local-btn-primary,
    .local-btn-secondary {
      height: 30px;
      border-radius: 6px;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .local-btn-primary {
      border: 1px solid #00a884;
      background: #00a884;
      color: #0b141a;
    }
    .local-btn-primary:hover {
      background: #06cf9c;
      border-color: #06cf9c;
    }
    .local-btn-secondary {
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-input-background);
      color: var(--vscode-foreground);
    }
    .local-btn-secondary:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .local-status-card {
      display: none;
      flex-direction: column;
      gap: 5px;
      padding: 7px 9px;
      border-radius: 7px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-input-background);
      font-size: 11px;
      line-height: 1.35;
    }
    .local-status-card.ok {
      border-color: rgba(0, 168, 132, 0.35);
      background: rgba(0, 168, 132, 0.08);
    }
    .local-status-card.err {
      border-color: rgba(239, 68, 68, 0.35);
      background: rgba(239, 68, 68, 0.08);
    }
    .local-status-head {
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: 600;
    }
    .local-status-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      flex-shrink: 0;
    }
    .local-model-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .local-model-chip {
      border: 1px solid rgba(0, 168, 132, 0.3);
      background: rgba(0, 168, 132, 0.1);
      color: var(--vscode-foreground);
      border-radius: 4px;
      padding: 2px 6px;
      font-size: 10px;
      font-family: var(--vscode-editor-font-family, monospace);
      cursor: pointer;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .local-model-chip:hover {
      background: rgba(0, 168, 132, 0.22);
    }
    .local-footer-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-top: 6px;
      border-top: 1px solid var(--vscode-panel-border);
    }
    .local-footer-btn {
      border: 0;
      background: transparent;
      padding: 3px 6px;
      border-radius: 5px;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
    }
    .local-footer-btn:hover {
      background: var(--vscode-list-hoverBackground);
      color: var(--vscode-foreground);
    }
    .local-footer-btn.danger {
      color: #f87171;
    }
    .local-footer-btn.danger:hover {
      background: rgba(239, 68, 68, 0.12);
    }
    .local-footer-btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }
    .settings-meta-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11.5px;
    }
    .settings-meta-label {
      color: var(--vscode-descriptionForeground);
      flex-shrink: 0;
    }
    .settings-meta-val {
      color: var(--vscode-foreground);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: right;
    }
    .settings-divider {
      height: 1px;
      background: var(--vscode-panel-border);
      margin: 2px 0;
    }
    .settings-action-btn {
      width: 100%;
      border: none;
      border-radius: 6px;
      padding: 6px 8px;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 11.5px;
      text-align: left;
      cursor: pointer;
    }
    .settings-action-btn:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .settings-action-btn.danger {
      color: var(--vscode-errorForeground, #f47067);
    }
    .brand-mini {
      width: 18px;
      height: 18px;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .brand-mini .mascot-svg {
      width: 18px;
      height: 18px;
    }
    .select {
      flex: 1;
      min-width: 0;
      padding: 4px 6px;
      background: transparent;
      color: var(--vscode-foreground);
      border: 1px solid transparent;
      border-radius: 6px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .select:hover, .select:focus {
      background: var(--vscode-list-hoverBackground);
      border-color: var(--vscode-panel-border);
      outline: none;
    }
    .select option, .select optgroup {
      background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground);
    }
    .icon-btn {
      width: 28px;
      height: 28px;
      padding: 0;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      transition: background 0.12s ease, color 0.12s ease;
    }
    .icon-btn:hover {
      background: var(--vscode-toolbar-hoverBackground);
      color: var(--vscode-foreground);
    }
    .btn {
      padding: 8px 14px;
      border: none;
      border-radius: 8px;
      cursor: pointer;
      font-size: 12.5px;
      font-weight: 600;
      background: #00a884;
      color: #0b141a;
      transition: background 0.12s ease, opacity 0.12s ease;
    }
    .btn:hover { background: #06cf9c; }
    .btn-secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      font-weight: 500;
    }
    .btn-secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .error-bar {
      padding: 7px 12px;
      font-size: 12px;
      color: var(--vscode-errorForeground);
      background: var(--vscode-inputValidation-errorBackground);
      border-bottom: 1px solid var(--vscode-inputValidation-errorBorder);
      display: none;
    }
    .error-bar-inner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .error-bar-text {
      flex: 1;
      min-width: 0;
      word-break: break-word;
    }
    .error-bar-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .error-bar-action-btn {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 5px;
      padding: 2px 7px;
      font-size: 11px;
      font-weight: 600;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      cursor: pointer;
    }
    .error-bar-action-btn:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .error-bar-dismiss {
      border: none;
      background: transparent;
      color: var(--vscode-errorForeground);
      font-size: 15px;
      line-height: 1;
      padding: 2px 5px;
      border-radius: 4px;
      cursor: pointer;
      opacity: 0.85;
    }
    .error-bar-dismiss:hover {
      opacity: 1;
      background: rgba(255, 255, 255, 0.08);
    }
    .browser-sync-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 10px;
      font-size: 11.5px;
      background: rgba(0, 168, 132, 0.1);
      border-bottom: 1px solid rgba(0, 168, 132, 0.28);
      color: var(--vscode-foreground);
    }
    .browser-sync-link {
      border: none;
      background: transparent;
      color: var(--ea-accent-text);
      font-size: 11.5px;
      font-weight: 600;
      padding: 0;
      cursor: pointer;
      text-align: left;
    }
    .browser-sync-link:hover {
      text-decoration: underline;
    }
    .quota-pill {
      display: none;
      align-items: center;
      padding: 2px 6px;
      border-radius: 999px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-input-background);
      color: var(--vscode-descriptionForeground);
      font-size: 10.5px;
      font-weight: 600;
      flex-shrink: 0;
      white-space: nowrap;
    }
    .pairing {
      flex: 1;
      padding: 24px 18px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      gap: 14px;
    }
    .pairing-logo {
      width: 56px;
      height: 58px;
      cursor: pointer;
      user-select: none;
      transition: transform 0.18s cubic-bezier(0.22, 1, 0.36, 1);
    }
    .pairing-logo:hover {
      transform: translateY(-3px) scale(1.05);
    }
    .pairing-logo.hop {
      transform: translateY(-8px) rotate(-6deg) scale(1.08);
    }
    .pairing-logo.typing {
      transform: translateY(2px) rotate(4deg);
    }
    .pairing-logo.blink .mascot-eye {
      transform: scaleY(0.12);
    }
    .thinking-panel {
      display: none;
      margin: 4px 12px 2px;
      border: none;
      background: transparent;
      overflow: hidden;
    }
    .thinking-header {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 4px 2px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
      font-family: var(--vscode-font-family);
      font-size: 11.5px;
      text-align: left;
    }
    .thinking-header:hover {
      color: var(--vscode-foreground);
    }
    .thinking-header-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
    }
    .thinking-chevron {
      flex-shrink: 0;
      color: var(--vscode-descriptionForeground);
      transition: transform 0.14s ease;
    }
    .thinking-panel.collapsed .thinking-chevron {
      transform: rotate(-90deg);
    }
    .thinking-title {
      font-weight: 500;
      color: var(--vscode-descriptionForeground);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .thinking-count {
      font-size: 10.5px;
      color: var(--vscode-descriptionForeground);
      opacity: 0.75;
      flex-shrink: 0;
    }
    .thinking-body {
      margin: 2px 0 4px 6px;
      padding: 2px 0 4px 10px;
      border-left: 1.5px solid var(--vscode-panel-border);
      max-height: 120px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .thinking-panel.collapsed .thinking-body {
      display: none;
    }
    .thinking-reasoning {
      padding-top: 6px;
      font-size: 11px;
      line-height: 1.45;
      color: var(--vscode-descriptionForeground);
    }
    .thinking-step-row {
      display: flex;
      align-items: baseline;
      gap: 6px;
      padding-top: 4px;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
    }
    .thinking-step-idx {
      font-family: var(--vscode-editor-font-family);
      font-size: 10px;
      color: var(--ea-accent-text);
      flex-shrink: 0;
    }
    .thinking-step-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .pairing h2 {
      margin: 0;
      font-size: 16px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .pairing p {
      margin: 0;
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      line-height: 1.5;
      max-width: 280px;
    }
    .pairing-card {
      width: 100%;
      max-width: 300px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin-top: 4px;
    }
    .input {
      width: 100%;
      padding: 9px 12px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      font-family: var(--vscode-editor-font-family);
      font-size: 14px;
      font-weight: 600;
      letter-spacing: 0.16em;
      text-align: center;
      text-transform: uppercase;
    }
    .input:focus {
      outline: none;
      border-color: #00a884;
    }
    .row {
      display: flex;
      gap: 8px;
    }
    .server-pill {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      opacity: 0.85;
      background: transparent;
      border: 1px dashed transparent;
      border-radius: 999px;
      padding: 3px 10px;
      cursor: pointer;
      font-family: inherit;
      transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
    }
    .server-pill:hover {
      background: var(--vscode-list-hoverBackground);
      border-color: var(--vscode-panel-border);
      color: var(--vscode-foreground);
      opacity: 1;
    }
    .pairing-server-panel {
      width: 100%;
      max-width: 280px;
      padding: 9px 10px;
      border-radius: 10px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editorWidget-background, var(--vscode-sideBar-background));
      display: none;
      flex-direction: column;
      gap: 6px;
      text-align: left;
    }
    .version-btn {
      background: transparent;
      border: 1px solid transparent;
      border-radius: 999px;
      padding: 3px 10px;
      margin-top: -6px;
      font-size: 11px;
      font-family: inherit;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }
    .version-btn:hover {
      background: var(--vscode-list-hoverBackground);
      color: var(--vscode-foreground);
      border-color: var(--vscode-panel-border);
    }
    .version-btn.has-update {
      color: var(--ea-accent-text);
      border-color: rgba(0, 168, 132, 0.35);
      background: rgba(0, 168, 132, 0.08);
    }
    .pairing-update-panel {
      width: 100%;
      max-width: 280px;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editorWidget-background, var(--vscode-sideBar-background));
      display: flex;
      flex-direction: column;
      gap: 8px;
      text-align: left;
    }
    .pairing-update-msg {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      line-height: 1.4;
    }
    .messages {
      flex: 1;
      overflow-y: auto;
      padding: 14px 12px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .empty {
      margin: auto;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
      padding: 24px 16px;
    }
    .empty .mascot-svg {
      width: 44px;
      height: 44px;
      opacity: 0.92;
    }
    .empty-title {
      font-size: 15px;
      font-weight: 600;
      color: var(--vscode-foreground);
    }
    .empty-sub {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      max-width: 240px;
      line-height: 1.45;
    }
    .load-older-btn {
      align-self: center;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 999px;
      padding: 4px 12px;
      font-size: 11px;
      font-weight: 500;
      background: var(--vscode-editor-background);
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
    }
    .load-older-btn:hover:not(:disabled) {
      background: var(--vscode-list-hoverBackground);
      color: var(--vscode-foreground);
    }
    .load-older-btn:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .msg {
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 12.5px;
      line-height: 1.5;
      min-width: 0;
      word-break: break-word;
      overflow-wrap: anywhere;
    }
    .msg.user {
      background: rgba(0, 168, 132, 0.14);
      border: 1px solid rgba(0, 168, 132, 0.32);
      align-self: flex-end;
      max-width: 88%;
    }
    .msg.agent {
      background: var(--vscode-editor-background);
      border: 1px solid var(--vscode-panel-border);
      align-self: flex-start;
      width: 100%;
    }
    .msg.streaming-draft {
      border-style: dashed;
    }
    .msg-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 5px;
    }
    .msg-header-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .msg-avatar {
      width: 18px;
      height: 18px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 9.5px;
      font-weight: 700;
      letter-spacing: 0.02em;
      flex-shrink: 0;
      background: rgba(0, 168, 132, 0.16);
      color: var(--ea-accent-text);
      border: 1px solid rgba(0, 168, 132, 0.3);
    }
    .msg-sender {
      font-size: 11px;
      font-weight: 600;
      color: var(--vscode-descriptionForeground);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .msg.user .msg-sender {
      color: var(--ea-accent-text);
    }
    .msg-time {
      font-size: 10px;
      color: var(--vscode-descriptionForeground);
      opacity: 0.72;
      flex-shrink: 0;
    }
    .msg-body {
      white-space: normal;
    }
    .msg-body.plain-text {
      white-space: pre-wrap;
    }
    .msg pre {
      margin: 8px 0;
      padding: 9px 10px;
      border-radius: 6px;
      background: var(--vscode-textCodeBlock-background);
      border: 1px solid var(--vscode-panel-border);
      max-width: 100%;
      overflow-x: auto;
      white-space: pre;
      font-family: var(--vscode-editor-font-family);
      font-size: 11.5px;
    }
    .msg code {
      font-family: var(--vscode-editor-font-family);
      font-size: 11.5px;
      background: var(--vscode-textCodeBlock-background);
      padding: 1px 5px;
      border-radius: 4px;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .msg pre code {
      background: transparent;
      padding: 0;
      overflow-wrap: normal;
      word-break: normal;
    }
    .md-p {
      margin: 0 0 6px;
    }
    .md-p:last-child {
      margin-bottom: 0;
    }
    .md-h1, .md-h2, .md-h3, .md-h4 {
      margin: 8px 0 4px;
      font-weight: 700;
      line-height: 1.3;
      color: var(--vscode-foreground);
    }
    .md-h1:first-child, .md-h2:first-child, .md-h3:first-child, .md-h4:first-child {
      margin-top: 0;
    }
    .md-h1 { font-size: 15px; }
    .md-h2 { font-size: 14px; }
    .md-h3 { font-size: 13px; }
    .md-h4 { font-size: 12.5px; }
    .md-list {
      margin: 4px 0 6px;
      padding-left: 18px;
    }
    .md-list li {
      margin: 2px 0;
    }
    .md-quote {
      margin: 6px 0;
      padding: 4px 10px;
      border-left: 3px solid var(--ea-accent-text);
      background: rgba(128, 128, 128, 0.08);
      color: var(--vscode-descriptionForeground);
      border-radius: 0 6px 6px 0;
    }
    .md-table-wrap {
      margin: 6px 0;
      overflow-x: auto;
      max-width: 100%;
    }
    .md-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 11.5px;
    }
    .md-table th, .md-table td {
      border: 1px solid var(--vscode-panel-border);
      padding: 4px 8px;
      text-align: left;
    }
    .md-table th {
      font-weight: 600;
      background: rgba(128, 128, 128, 0.1);
    }
    .md-link {
      color: var(--ea-accent-text);
      text-decoration: underline;
      cursor: pointer;
    }
    .md-inline-img {
      display: block;
      max-width: 240px;
      max-height: 220px;
      border-radius: 8px;
      margin: 6px 0;
      border: 1px solid var(--vscode-panel-border);
      cursor: pointer;
    }
    .mention-pill {
      display: inline-block;
      padding: 0 5px;
      border-radius: 4px;
      font-weight: 600;
      font-size: 11.5px;
      color: var(--ea-accent-text);
      background: rgba(0, 168, 132, 0.14);
    }
    .md-hr {
      border: 0;
      border-top: 1px solid var(--vscode-panel-border);
      margin: 8px 0;
    }
    .iq-card {
      margin-top: 10px;
      padding: 8px;
      border-radius: 8px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-sideBar-background);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .iq-opt {
      width: 100%;
      text-align: left;
      padding: 8px 10px;
      border-radius: 6px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editor-background);
      color: var(--vscode-foreground);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 2px;
      transition: border-color 0.12s ease, background 0.12s ease;
    }
    .iq-opt:hover {
      border-color: #00a884;
      background: var(--vscode-list-hoverBackground);
    }
    .iq-opt.selected {
      border-color: var(--ea-accent-text);
      background: rgba(0, 168, 132, 0.1);
    }
    .iq-opt-top {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .iq-opt-prefix {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 18px;
      height: 18px;
      padding: 0 4px;
      border-radius: 4px;
      font-size: 10.5px;
      font-weight: 700;
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-panel-border);
      color: var(--vscode-descriptionForeground);
      flex-shrink: 0;
    }
    .iq-rec-badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 600;
      color: var(--ea-accent-text);
      background: rgba(0, 168, 132, 0.14);
      border: 1px solid rgba(0, 168, 132, 0.3);
    }
    .iq-opt-label {
      font-size: 12px;
      font-weight: 600;
    }
    .iq-opt-desc {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
    }
    .approval-cross-notice {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 8px;
      border-radius: 6px;
      border: 1px solid rgba(0, 168, 132, 0.32);
      background: rgba(0, 168, 132, 0.08);
      font-size: 11px;
      color: var(--vscode-foreground);
    }
    .approval-card {
      padding: 8px 10px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      background: var(--vscode-editor-background);
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 12px;
    }
    .approval-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .approval-card-title {
      font-weight: 600;
      font-size: 12px;
      color: var(--vscode-foreground);
    }
    .approval-card-reason {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      font-family: var(--vscode-editor-font-family, monospace);
      word-break: break-word;
    }
    .approval-countdown {
      font-size: 10.5px;
      font-weight: 600;
      color: var(--vscode-descriptionForeground);
      padding: 1px 6px;
      border-radius: 999px;
      border: 1px solid var(--vscode-panel-border);
      flex-shrink: 0;
    }
    .approval-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .approval-actions .btn {
      padding: 5px 10px;
      font-size: 11.5px;
    }
    .iq-custom-row {
      display: flex;
      gap: 6px;
      margin-top: 2px;
    }
    .iq-custom-input {
      flex: 1;
      min-width: 0;
      padding: 7px 9px;
      border-radius: 6px;
      border: 1px dashed var(--vscode-panel-border);
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font-family: var(--vscode-font-family);
      font-size: 12px;
    }
    .iq-custom-input:focus {
      outline: none;
      border-style: solid;
      border-color: #00a884;
    }
    .queue-box {
      display: none;
      margin: 4px 10px 0;
      padding: 6px 8px;
      border-radius: 8px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editor-background);
      flex-direction: column;
      gap: 4px;
    }
    .queue-title {
      font-size: 10.5px;
      font-weight: 600;
      color: var(--vscode-descriptionForeground);
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .queue-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 11.5px;
      color: var(--vscode-foreground);
    }
    .queue-text {
      min-width: 0;
      flex: 1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .send-circle.stop-mode {
      background: #e5534b;
      color: #ffffff;
    }
    .send-circle.stop-mode:hover {
      background: #f47067;
    }
    .running-bar {
      display: none;
      margin: 6px 10px 0;
      padding: 6px 8px;
      border-radius: 8px;
      border: 1px solid rgba(34, 197, 94, 0.35);
      background: rgba(34, 197, 94, 0.08);
      flex-direction: column;
      gap: 6px;
    }
    .running-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-width: 0;
    }
    .running-info {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
    }
    .running-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: #22c55e;
      flex-shrink: 0;
    }
    .running-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--vscode-testing-iconPassed, #22c55e);
      flex-shrink: 0;
    }
    .running-cmd {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      color: var(--vscode-foreground);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    .running-stop-btn {
      padding: 3px 8px;
      border: none;
      border-radius: 5px;
      background: #e5534b;
      color: #ffffff;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      flex-shrink: 0;
    }
    .running-stop-btn:hover {
      background: #f47067;
    }
    .code-block {
      margin: 6px 0;
      border-radius: 6px;
      border: 1px solid var(--vscode-panel-border);
      overflow: hidden;
      background: var(--vscode-textCodeBlock-background, rgba(0, 0, 0, 0.25));
    }
    .code-block-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 3px 8px;
      border-bottom: 1px solid var(--vscode-panel-border);
      background: rgba(128, 128, 128, 0.08);
    }
    .code-lang-badge {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 10px;
      font-weight: 600;
      text-transform: lowercase;
      color: var(--vscode-descriptionForeground);
    }
    .code-copy-btn {
      border: none;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      font-size: 10.5px;
      cursor: pointer;
      padding: 2px 6px;
      border-radius: 4px;
    }
    .code-copy-btn:hover {
      background: var(--vscode-toolbar-hoverBackground);
      color: var(--vscode-foreground);
    }
    .code-block pre {
      margin: 0;
      border: none;
      border-radius: 0;
    }
    .composer-box.drag-over {
      border-color: #00a884;
      background: rgba(0, 168, 132, 0.08);
    }
    .context-chip {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin: 6px 10px 0;
      padding: 5px 9px;
      font-size: 11.5px;
      border-radius: 6px;
      border: 1px solid rgba(0, 168, 132, 0.35);
      background: rgba(0, 168, 132, 0.12);
      color: var(--vscode-foreground);
    }
    .composer-wrap {
      padding: 8px 10px 10px;
      position: relative;
      border-top: 1px solid var(--vscode-panel-border);
    }
    .mascot-eye {
      transform-box: fill-box;
      transform-origin: center;
      transition: transform 0.12s ease;
    }
    .composer-box {
      display: flex;
      flex-direction: column;
      border-radius: 12px;
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
      background: var(--vscode-input-background);
      overflow: visible;
      transition: border-color 0.14s ease, box-shadow 0.14s ease;
    }
    .composer-box:focus-within {
      border-color: var(--ea-accent-text, #00a884);
      box-shadow: 0 0 0 1px var(--ea-accent-text, #00a884);
    }
    textarea {
      width: 100%;
      min-height: 36px;
      max-height: 150px;
      resize: none;
      padding: 10px 12px 4px;
      background: transparent;
      color: var(--vscode-input-foreground);
      border: none;
      outline: none;
      font-family: var(--vscode-font-family);
      font-size: 13px;
      line-height: 1.45;
      overflow-y: auto;
    }
    .composer-box textarea:focus,
    .composer-box textarea:focus-visible {
      outline: none;
      box-shadow: none;
    }
    .composer-box textarea::placeholder {
      color: var(--vscode-input-placeholderForeground, var(--vscode-descriptionForeground));
      opacity: 0.85;
    }
    .composer-actions {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 6px 8px 8px;
      gap: 8px;
    }
    .attach-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      height: 28px;
      min-width: 28px;
      padding: 0 8px;
      border: none;
      border-radius: 7px;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      line-height: 1;
      cursor: pointer;
      transition: background 0.12s ease, color 0.12s ease;
    }
    .attach-btn:hover {
      background: var(--vscode-toolbar-hoverBackground);
      color: var(--vscode-foreground);
    }
    .attach-btn:active {
      background: var(--vscode-list-activeSelectionBackground, var(--vscode-toolbar-hoverBackground));
    }
    .composer-left {
      display: flex;
      align-items: center;
      gap: 4px;
      position: relative;
    }
    .mode-popover {
      display: none;
      position: absolute;
      left: 0;
      bottom: 36px;
      width: 248px;
      max-width: calc(100vw - 20px);
      padding: 6px;
      border-radius: 10px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
      z-index: 20;
      flex-direction: column;
      gap: 2px;
    }
    .mode-popover.open {
      display: flex;
    }
    .mode-option {
      width: 100%;
      border: none;
      border-radius: 7px;
      padding: 8px 10px;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      text-align: left;
    }
    .mode-option:hover, .mode-option.active {
      background: var(--vscode-list-hoverBackground);
    }
    .mode-option-title {
      font-size: 12px;
      font-weight: 600;
      line-height: 1.3;
    }
    .mode-option-desc {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      line-height: 1.35;
      margin-top: 1px;
    }
    .mode-check {
      color: var(--ea-accent-text);
      font-size: 12px;
      font-weight: 700;
      flex-shrink: 0;
      margin-top: 2px;
    }
    .pending-file-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
      padding: 4px 8px;
      border-radius: 7px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editor-background);
      font-size: 11px;
      color: var(--vscode-foreground);
    }
    .pending-file-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 150px;
      font-weight: 500;
    }
    .pending-file-size {
      font-size: 10px;
      color: var(--vscode-descriptionForeground);
      flex-shrink: 0;
    }
    .pending-file-remove {
      border: none;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      font-size: 13px;
      line-height: 1;
      padding: 0 2px;
      cursor: pointer;
    }
    .pending-file-remove:hover {
      color: #ef4444;
    }
    .context-chips-bar {
      display: none;
      flex-wrap: wrap;
      gap: 5px;
      margin: 6px 10px 0;
    }
    .context-chip-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid rgba(0, 168, 132, 0.35);
      background: rgba(0, 168, 132, 0.12);
      font-size: 11px;
      color: var(--vscode-foreground);
      max-width: 100%;
    }
    .context-chip-pill span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mention-autocomplete-bar {
      display: none;
      flex-wrap: wrap;
      gap: 4px;
      padding: 6px 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editor-background);
      border-radius: 11px 11px 0 0;
    }
    .mention-chip-btn {
      border: 1px solid rgba(0, 168, 132, 0.32);
      background: rgba(0, 168, 132, 0.1);
      color: var(--ea-accent-text);
      border-radius: 999px;
      padding: 2px 8px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .mention-chip-btn:hover {
      background: rgba(0, 168, 132, 0.2);
    }
    .send-circle {
      width: 28px;
      height: 28px;
      flex-shrink: 0;
      border: none;
      border-radius: 999px;
      background: #00a884;
      color: #0b141a;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background 0.12s ease, transform 0.1s ease;
    }
    .send-circle:hover { background: #06cf9c; }
    .send-circle:active { transform: scale(0.95); }
    .send-circle:disabled { opacity: 0.45; cursor: not-allowed; }
    @media (prefers-reduced-motion: reduce) {
      .composer-box,
      .attach-btn,
      .send-circle {
        transition: none;
      }
      .send-circle:active {
        transform: none;
      }
    }
    .pending-images-bar {
      display: none;
      flex-wrap: wrap;
      gap: 8px;
      padding: 8px 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    .pending-img-wrap {
      position: relative;
      width: 44px;
      height: 44px;
      border-radius: 8px;
      overflow: visible;
      flex-shrink: 0;
    }
    .pending-img-thumb {
      width: 44px;
      height: 44px;
      border-radius: 8px;
      object-fit: cover;
      display: block;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editor-background);
    }
    .pending-img-remove {
      position: absolute;
      top: -5px;
      right: -5px;
      width: 16px;
      height: 16px;
      border-radius: 999px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editorWidget-background, #1f2937);
      color: var(--vscode-foreground);
      font-size: 11px;
      line-height: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
    }
    .pending-img-remove:hover {
      background: #ef4444;
      color: #ffffff;
      border-color: #ef4444;
    }
    .image-lightbox {
      display: none;
      position: fixed;
      inset: 0;
      z-index: 100;
      background: rgba(0, 0, 0, 0.86);
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .image-lightbox.open {
      display: flex;
    }
    .image-lightbox-bar {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      background: linear-gradient(to bottom, rgba(0, 0, 0, 0.7), transparent);
    }
    .image-lightbox-title {
      font-size: 12px;
      font-weight: 500;
      color: #e9edef;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .image-lightbox-close {
      width: 28px;
      height: 28px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.2);
      background: rgba(17, 27, 33, 0.85);
      color: #e9edef;
      font-size: 16px;
      line-height: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
    }
    .image-lightbox-close:hover {
      background: rgba(255, 255, 255, 0.16);
    }
    .image-lightbox-img {
      max-width: 100%;
      max-height: 82vh;
      object-fit: contain;
      border-radius: 8px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
    }
    @media (prefers-reduced-motion: reduce) {
      .pairing-logo,
      .mascot-eye,
      .thinking-chevron {
        transition: none !important;
      }
    }
  </style>
</head>
<body>
  <div class="app">
    <div id="errorBar" class="error-bar" role="alert" aria-live="assertive"></div>

    <div id="pairingView" class="pairing">
      <div id="pairingMascot" class="pairing-logo" title="Employee Agents">
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 492 525" fill="none" width="56" height="58">
          <g stroke="#14532D" stroke-width="7">
            <rect x="236" y="48" width="20" height="46" fill="#22C55E"/>
            <circle cx="246" cy="29" r="27" fill="#22C55E"/>
            <ellipse cx="26" cy="295" rx="24" ry="54" fill="#22C55E"/>
            <ellipse cx="466" cy="295" rx="24" ry="54" fill="#22C55E"/>
            <circle cx="246" cy="295" r="222" fill="#22C55E"/>
          </g>
          <rect x="86" y="178" width="320" height="232" rx="116" fill="#157343"/>
          <g id="pairingEyesGroup">
            <rect class="mascot-eye" x="156" y="252" width="48" height="84" rx="24" fill="#FFFFFF"/>
            <rect class="mascot-eye" x="288" y="252" width="48" height="84" rx="24" fill="#FFFFFF"/>
          </g>
        </svg>
      </div>
      <h2>Employee Agents</h2>
      <p>Sign in with your browser in one click, or enter your Employee Agents account email and password.</p>
      <div class="pairing-card">
        <button id="browserLoginBtn" class="btn">Sign in with Browser</button>
        <div id="browserLoginHint" style="display:none; font-size:11.5px; color:var(--ea-accent-text); text-align:center;">Waiting for approval in browser...</div>
        <button id="cancelBrowserLoginBtn" type="button" class="btn btn-secondary" style="display:none; padding:6px 10px; font-size:11.5px;">Cancel</button>
        <div style="display:flex; align-items:center; gap:8px; margin:2px 0; color:var(--vscode-descriptionForeground); font-size:11px;">
          <span style="flex:1; height:1px; background:var(--vscode-panel-border);"></span>
          <span>or sign in with email</span>
          <span style="flex:1; height:1px; background:var(--vscode-panel-border);"></span>
        </div>
        <input id="emailInput" class="input" type="email" placeholder="you@example.com" autocomplete="email" style="text-transform:none; letter-spacing:normal; text-align:left;" />
        <input id="passwordInput" class="input" type="password" placeholder="Password" autocomplete="current-password" style="text-transform:none; letter-spacing:normal; text-align:left;" />
        <button id="signInBtn" class="btn btn-secondary">Sign In</button>
        <div style="display:flex; align-items:center; gap:8px; margin:2px 0; color:var(--vscode-descriptionForeground); font-size:11px;">
          <span style="flex:1; height:1px; background:var(--vscode-panel-border);"></span>
          <span>or offline / BYOK</span>
          <span style="flex:1; height:1px; background:var(--vscode-panel-border);"></span>
        </div>
        <button id="useLocalModeBtn" type="button" class="btn btn-secondary">Use Local / BYOK Mode</button>
      </div>
      <button id="serverHint" type="button" class="server-pill" title="Click to change server URL"></button>
      <div id="pairingServerPanel" class="pairing-server-panel">
        <label for="pairingServerInput" class="local-label">Server URL</label>
        <input id="pairingServerInput" class="local-input mono" type="text" placeholder="https://employee-agents.com" />
        <div class="local-actions-row">
          <button id="pairingServerSaveBtn" type="button" class="local-btn-primary">Save URL</button>
          <button id="pairingServerCancelBtn" type="button" class="local-btn-secondary">Cancel</button>
        </div>
      </div>
      <button id="versionHint" type="button" class="version-btn" title="Click to check for updates">v${initialVersion}</button>
      <div id="pairingUpdatePanel" class="pairing-update-panel" style="display:none;">
        <div id="pairingUpdateMsg" class="pairing-update-msg">Click Check for updates to verify the latest extension release.</div>
        <button id="pairingCheckUpdateBtn" type="button" class="btn btn-secondary" style="padding:7px 10px; font-size:11.5px;">Check for updates</button>
        <button id="pairingInstallUpdateBtn" type="button" class="btn" style="display:none; padding:7px 10px; font-size:11.5px;">Update now</button>
        <button id="pairingReloadBtn" type="button" class="btn" style="display:none; padding:7px 10px; font-size:11.5px;">Reload Window</button>
      </div>
    </div>

    <div id="workspacePickerView" class="pairing" style="display:none;">
      <div class="pairing-logo" title="Employee Agents">
        ${mascotSvg}
      </div>
      <h2>Select Workspace</h2>
      <p>Choose which Employee Agents workspace to connect with this IDE window.</p>
      <div id="workspacePickerList" class="pairing-card" style="gap:8px; max-height:280px; overflow-y:auto;"></div>
      <button id="workspacePickerSignOutBtn" type="button" class="settings-action-btn danger" style="margin-top:4px; text-align:center;">Disconnect device</button>
    </div>

    <div id="chatView" style="display:none; flex-direction:column; flex:1; min-height:0;">
      <div class="header">
        <div class="brand-mini">${mascotSvg}</div>
        <select id="convSelect" class="select" aria-label="Conversation"></select>
        <span id="headerQuotaBadge" class="quota-pill" title="Default model remaining quota"></span>
        <button id="refreshBtn" type="button" class="icon-btn" title="Sync messages" aria-label="Sync messages">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
        </button>
        <button id="openWebBtn" type="button" class="icon-btn" title="Open Web Workspace" aria-label="Open Web Workspace">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
        </button>
        <button id="settingsBtn" type="button" class="icon-btn" title="Settings" aria-label="Settings" style="position:relative;">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          <span id="settingsUpdateDot" style="display:none; position:absolute; top:2px; right:2px; width:7px; height:7px; border-radius:999px; background:#EF4444; box-shadow:0 0 0 1.5px var(--vscode-sideBar-background);"></span>
        </button>
        <div id="settingsPopover" class="settings-popover">
          <div id="settingsMenuView" style="display:flex; flex-direction:column; gap:2px;">
            <button id="settingsOpenWorkspacesBtn" type="button" class="settings-action-btn" style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <span style="display:flex; flex-direction:column; align-items:flex-start; min-width:0;">
                <span>Workspace</span>
                <span id="settingsActiveWorkspaceLabel" style="font-size:10.5px; color:var(--vscode-descriptionForeground); max-width:160px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;"></span>
              </span>
              <span style="opacity:0.6;">&rsaquo;</span>
            </button>
            <button id="settingsOpenLocalBtn" type="button" class="settings-action-btn" style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <span style="display:flex; flex-direction:column; align-items:flex-start; min-width:0;">
                <span>Local / BYOK AI</span>
                <span id="settingsModeLabel" style="font-size:10.5px; color:var(--vscode-descriptionForeground);">Cloud mode</span>
              </span>
              <span style="opacity:0.6;">&rsaquo;</span>
            </button>
            <button id="settingsOpenInfoBtn" type="button" class="settings-action-btn" style="display:flex; justify-content:space-between; align-items:center;">
              <span>Info</span>
              <span style="opacity:0.6;">&rsaquo;</span>
            </button>
            <button id="settingsOpenAboutBtn" type="button" class="settings-action-btn" style="display:flex; justify-content:space-between; align-items:center;">
              <span>About Us</span>
              <span style="opacity:0.6;">&rsaquo;</span>
            </button>
          </div>
          <div id="settingsWorkspacesView" style="display:none; flex-direction:column; gap:6px;">
            <button id="settingsBackFromWorkspacesBtn" type="button" class="settings-action-btn" style="padding:2px 4px; font-size:11px; color:var(--vscode-descriptionForeground);">&lsaquo; Back</button>
            <div style="font-size:11px; font-weight:600; color:var(--vscode-descriptionForeground); padding:0 4px;">Switch Workspace</div>
            <div id="settingsWorkspaceList" style="display:flex; flex-direction:column; gap:4px; max-height:220px; overflow-y:auto;"></div>
          </div>
          <div id="settingsLocalView" style="display:none; flex-direction:column; gap:8px;">
            <div style="display:flex; align-items:center; justify-content:space-between;">
              <button id="settingsBackFromLocalBtn" type="button" class="settings-action-btn" style="width:auto; padding:2px 4px; font-size:11px; color:var(--vscode-descriptionForeground);">&lsaquo; Back</button>
              <span class="local-section-title">Local / BYOK AI</span>
            </div>
            <div class="local-seg-track" role="tablist" aria-label="Connection mode">
              <button id="modeCloudBtn" type="button" class="local-seg-btn">Cloud</button>
              <button id="modeLocalBtn" type="button" class="local-seg-btn">Local / BYOK</button>
            </div>
            <div class="local-section-head">
              <span class="local-section-title">Model Profile</span>
              <button id="localNewProfileBtn" type="button" class="local-link-btn">+ New</button>
            </div>
            <select id="localProfileSelect" class="local-select" aria-label="Local model profile"></select>
            <div class="local-field">
              <label for="localProfileName" class="local-label">Profile Name</label>
              <input id="localProfileName" class="local-input" type="text" placeholder="e.g. Local LLM" />
            </div>
            <div class="local-field">
              <label for="localProfileBaseUrl" class="local-label">Endpoint URL</label>
              <input id="localProfileBaseUrl" class="local-input mono" type="text" placeholder="http://127.0.0.1:8080/v1" />
            </div>
            <div class="local-field">
              <label for="localProfileModel" class="local-label">Model ID</label>
              <input id="localProfileModel" class="local-input mono" type="text" placeholder="Click Test to auto-detect or enter model ID" />
            </div>
            <div class="local-field">
              <label for="localProfileApiKey" class="local-label">API Key <span style="opacity:0.65;">(optional for local)</span></label>
              <input id="localProfileApiKey" class="local-input mono" type="password" placeholder="Optional for local endpoints" />
            </div>
            <div class="local-actions-row">
              <button id="localSaveProfileBtn" type="button" class="local-btn-primary">Save</button>
              <button id="localTestProfileBtn" type="button" class="local-btn-secondary">Test</button>
            </div>
            <div id="settingsLocalStatus" class="local-status-card"></div>
            <div class="local-footer-row">
              <button id="localClearChatBtn" type="button" class="local-footer-btn">Clear Chat</button>
              <button id="localDeleteProfileBtn" type="button" class="local-footer-btn danger">Delete Profile</button>
            </div>
          </div>
          <div id="settingsInfoView" style="display:none; flex-direction:column; gap:8px;">
            <button id="settingsBackFromInfoBtn" type="button" class="settings-action-btn" style="padding:2px 4px; font-size:11px; color:var(--vscode-descriptionForeground);">&lsaquo; Back</button>
            <div class="settings-meta-row">
              <span class="settings-meta-label">Version</span>
              <span id="settingsVersion" class="settings-meta-val"></span>
            </div>
            <div class="settings-meta-row">
              <span class="settings-meta-label">Server</span>
              <span id="settingsServer" class="settings-meta-val"></span>
            </div>
            <div id="settingsQuotaRow" class="settings-meta-row" style="display:none;">
              <span class="settings-meta-label">Quota</span>
              <span id="settingsQuotaVal" class="settings-meta-val"></span>
            </div>
            <label class="settings-meta-row" style="cursor:pointer; margin-top:2px;">
              <span class="settings-meta-label">Auto-update extension</span>
              <input id="settingsAutoUpdateToggle" type="checkbox" style="accent-color:#00a884; cursor:pointer;" />
            </label>
            <div class="settings-divider"></div>
            <div id="settingsUpdateMsg" style="display:none; font-size:11px; color:var(--ea-accent-text); padding:0 2px;"></div>
            <button id="settingsCheckUpdateBtn" type="button" class="settings-action-btn">Check for updates</button>
            <button id="settingsInstallUpdateBtn" type="button" class="settings-action-btn" style="display:none; color:var(--ea-accent-text); font-weight:600;">Update now</button>
            <button id="settingsReloadBtn" type="button" class="settings-action-btn" style="display:none; color:var(--ea-accent-text); font-weight:600;">Reload window to apply</button>
            <div class="settings-divider"></div>
            <button id="settingsSignOutBtn" type="button" class="settings-action-btn danger">Disconnect device</button>
          </div>
          <div id="settingsAboutView" style="display:none; flex-direction:column; gap:8px;">
            <button id="settingsBackFromAboutBtn" type="button" class="settings-action-btn" style="padding:2px 4px; font-size:11px; color:var(--vscode-descriptionForeground);">&lsaquo; Back</button>
            <div style="font-size:12.5px; font-weight:600; color:var(--vscode-foreground);">Employee Agents</div>
            <div style="font-size:11.5px; line-height:1.45; color:var(--vscode-descriptionForeground);">
              AI workspace platform for organizing and collaborating with persistent AI teammates across web, desktop, mobile, and your IDE.
            </div>
            <button id="settingsVisitAboutBtn" type="button" class="settings-action-btn" style="color:var(--ea-accent-text); font-weight:500;">Visit About Us &rarr;</button>
          </div>
        </div>
      </div>

      <div id="browserSyncBanner" class="browser-sync-banner"></div>

      <div id="messages" class="messages"></div>

      <div id="approvalsBox" style="display:none; padding:8px 10px; border-top:1px solid var(--vscode-panel-border); flex-direction:column; gap:6px;"></div>

      <div id="thinkingPanel" class="thinking-panel"></div>

      <div id="queueBox" class="queue-box"></div>

      <div id="runningProcessesBar" class="running-bar"></div>

      <div id="contextChipsBar" class="context-chips-bar"></div>
      <div id="contextChip" class="context-chip">
        <span id="contextLabel"></span>
        <button id="clearContextBtn" type="button" class="icon-btn" style="width:24px; height:24px;" title="Remove attachment" aria-label="Remove attachment">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>

      <div class="composer-wrap">
        <div id="composerBox" class="composer-box">
          <div id="mentionAutocompleteBar" class="mention-autocomplete-bar"></div>
          <div id="pendingImagesBar" class="pending-images-bar"></div>
          <textarea id="promptInput" rows="1" placeholder="Ask your teammate..." aria-label="Message input"></textarea>
          <div class="composer-actions">
            <div class="composer-left">
              <div id="attachPopover" class="mode-popover" style="width:230px;">
                <button id="attachActiveEditorOption" type="button" class="mode-option">
                  <div>
                    <div class="mode-option-title">Attach Active Editor File / Selection</div>
                    <div class="mode-option-desc">Include open editor file or highlighted lines</div>
                  </div>
                </button>
                <button id="attachUploadFileOption" type="button" class="mode-option">
                  <div>
                    <div class="mode-option-title">Upload Image or File</div>
                    <div class="mode-option-desc">PNG, JPG, PDF, DOCX, CSV, JSON, ZIP (up to 20 MB)</div>
                  </div>
                </button>
              </div>
              <div id="modePopover" class="mode-popover">
                <button type="button" class="mode-option" data-mode="ask">
                  <div>
                    <div class="mode-option-title">Ask for approval</div>
                    <div class="mode-option-desc">Asks before edits &amp; commands</div>
                  </div>
                  <span class="mode-check"></span>
                </button>
                <button type="button" class="mode-option" data-mode="auto-edits">
                  <div>
                    <div class="mode-option-title">Auto-accept edits</div>
                    <div class="mode-option-desc">Auto-edits files, asks before commands</div>
                  </div>
                  <span class="mode-check"></span>
                </button>
                <button type="button" class="mode-option" data-mode="plan">
                  <div>
                    <div class="mode-option-title">Plan mode</div>
                    <div class="mode-option-desc">Plans first, read-only</div>
                  </div>
                  <span class="mode-check"></span>
                </button>
                <button type="button" class="mode-option" data-mode="full">
                  <div>
                    <div class="mode-option-title">Full access</div>
                    <div class="mode-option-desc">Auto-runs safe tasks (still asks on money/deletions)</div>
                  </div>
                  <span class="mode-check"></span>
                </button>
              </div>
              <input id="fileUploadInput" type="file" multiple style="display:none;" />
              <button id="attachFileBtn" type="button" class="attach-btn" title="Attach editor context or upload file" aria-label="Attach editor context or upload file">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              </button>
              <button id="modeToggleBtn" type="button" class="attach-btn" title="Permission mode" aria-label="Permission mode">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                <span id="modeLabel">Ask</span>
              </button>
            </div>
            <button id="sendBtn" type="button" class="send-circle" title="Send (Enter)" aria-label="Send message">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
            </button>
          </div>
        </div>
      </div>
    </div>

    <div id="imageLightbox" class="image-lightbox" role="dialog" aria-modal="true" aria-label="Image preview">
      <div class="image-lightbox-bar">
        <span id="imageLightboxTitle" class="image-lightbox-title"></span>
        <button id="imageLightboxClose" type="button" class="image-lightbox-close" title="Close (Esc)">&times;</button>
      </div>
      <img id="imageLightboxImg" class="image-lightbox-img" alt="Preview" />
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const errorBar = document.getElementById('errorBar');
    const pairingView = document.getElementById('pairingView');
    const workspacePickerView = document.getElementById('workspacePickerView');
    const workspacePickerList = document.getElementById('workspacePickerList');
    const workspacePickerSignOutBtn = document.getElementById('workspacePickerSignOutBtn');
    const chatView = document.getElementById('chatView');
    const serverHint = document.getElementById('serverHint');
    const pairingServerPanel = document.getElementById('pairingServerPanel');
    const pairingServerInput = document.getElementById('pairingServerInput');
    const pairingServerSaveBtn = document.getElementById('pairingServerSaveBtn');
    const pairingServerCancelBtn = document.getElementById('pairingServerCancelBtn');
    const versionHint = document.getElementById('versionHint');
    const pairingUpdatePanel = document.getElementById('pairingUpdatePanel');
    const pairingUpdateMsg = document.getElementById('pairingUpdateMsg');
    const pairingCheckUpdateBtn = document.getElementById('pairingCheckUpdateBtn');
    const pairingInstallUpdateBtn = document.getElementById('pairingInstallUpdateBtn');
    const pairingReloadBtn = document.getElementById('pairingReloadBtn');
    const emailInput = document.getElementById('emailInput');
    const passwordInput = document.getElementById('passwordInput');
    const signInBtn = document.getElementById('signInBtn');
    const browserLoginBtn = document.getElementById('browserLoginBtn');
    const browserLoginHint = document.getElementById('browserLoginHint');
    const cancelBrowserLoginBtn = document.getElementById('cancelBrowserLoginBtn');
    const convSelect = document.getElementById('convSelect');
    const headerQuotaBadge = document.getElementById('headerQuotaBadge');
    const browserSyncBanner = document.getElementById('browserSyncBanner');
    const refreshBtn = document.getElementById('refreshBtn');
    const openWebBtn = document.getElementById('openWebBtn');
    const settingsBtn = document.getElementById('settingsBtn');
    const settingsPopover = document.getElementById('settingsPopover');
    const settingsMenuView = document.getElementById('settingsMenuView');
    const settingsWorkspacesView = document.getElementById('settingsWorkspacesView');
    const settingsWorkspaceList = document.getElementById('settingsWorkspaceList');
    const settingsOpenWorkspacesBtn = document.getElementById('settingsOpenWorkspacesBtn');
    const settingsBackFromWorkspacesBtn = document.getElementById('settingsBackFromWorkspacesBtn');
    const settingsActiveWorkspaceLabel = document.getElementById('settingsActiveWorkspaceLabel');
    const settingsInfoView = document.getElementById('settingsInfoView');
    const settingsAboutView = document.getElementById('settingsAboutView');
    const settingsOpenInfoBtn = document.getElementById('settingsOpenInfoBtn');
    const settingsOpenAboutBtn = document.getElementById('settingsOpenAboutBtn');
    const settingsOpenLocalBtn = document.getElementById('settingsOpenLocalBtn');
    const settingsLocalView = document.getElementById('settingsLocalView');
    const settingsBackFromLocalBtn = document.getElementById('settingsBackFromLocalBtn');
    const settingsModeLabel = document.getElementById('settingsModeLabel');
    const useLocalModeBtn = document.getElementById('useLocalModeBtn');
    const modeCloudBtn = document.getElementById('modeCloudBtn');
    const modeLocalBtn = document.getElementById('modeLocalBtn');
    const localProfileSelect = document.getElementById('localProfileSelect');
    const localNewProfileBtn = document.getElementById('localNewProfileBtn');
    const localProfileName = document.getElementById('localProfileName');
    const localProfileBaseUrl = document.getElementById('localProfileBaseUrl');
    const localProfileModel = document.getElementById('localProfileModel');
    const localProfileApiKey = document.getElementById('localProfileApiKey');
    const localSaveProfileBtn = document.getElementById('localSaveProfileBtn');
    const localTestProfileBtn = document.getElementById('localTestProfileBtn');
    const localClearChatBtn = document.getElementById('localClearChatBtn');
    const localDeleteProfileBtn = document.getElementById('localDeleteProfileBtn');
    const settingsLocalStatus = document.getElementById('settingsLocalStatus');
    const settingsBackFromInfoBtn = document.getElementById('settingsBackFromInfoBtn');
    const settingsBackFromAboutBtn = document.getElementById('settingsBackFromAboutBtn');
    const settingsVisitAboutBtn = document.getElementById('settingsVisitAboutBtn');
    const settingsVersion = document.getElementById('settingsVersion');
    const settingsServer = document.getElementById('settingsServer');
    const settingsQuotaRow = document.getElementById('settingsQuotaRow');
    const settingsQuotaVal = document.getElementById('settingsQuotaVal');
    const settingsAutoUpdateToggle = document.getElementById('settingsAutoUpdateToggle');
    const settingsUpdateMsg = document.getElementById('settingsUpdateMsg');
    const settingsCheckUpdateBtn = document.getElementById('settingsCheckUpdateBtn');
    const settingsInstallUpdateBtn = document.getElementById('settingsInstallUpdateBtn');
    const settingsReloadBtn = document.getElementById('settingsReloadBtn');
    const settingsSignOutBtn = document.getElementById('settingsSignOutBtn');
    const messagesEl = document.getElementById('messages');
    const approvalsBox = document.getElementById('approvalsBox');
    const thinkingPanel = document.getElementById('thinkingPanel');
    const queueBox = document.getElementById('queueBox');
    const runningProcessesBar = document.getElementById('runningProcessesBar');
    const contextChipsBar = document.getElementById('contextChipsBar');
    const contextChip = document.getElementById('contextChip');
    const contextLabel = document.getElementById('contextLabel');
    const clearContextBtn = document.getElementById('clearContextBtn');
    const composerBox =
      typeof document.querySelector === 'function'
        ? document.querySelector('.composer-box')
        : document.getElementById('composerBox');
    const mentionAutocompleteBar = document.getElementById('mentionAutocompleteBar');
    const pendingImagesBar = document.getElementById('pendingImagesBar');
    const promptInput = document.getElementById('promptInput');
    const fileUploadInput = document.getElementById('fileUploadInput');
    const attachFileBtn = document.getElementById('attachFileBtn');
    const attachPopover = document.getElementById('attachPopover');
    const attachActiveEditorOption = document.getElementById('attachActiveEditorOption');
    const attachUploadFileOption = document.getElementById('attachUploadFileOption');
    const modeToggleBtn = document.getElementById('modeToggleBtn');
    const modePopover = document.getElementById('modePopover');
    const modeLabel = document.getElementById('modeLabel');
    const sendBtn = document.getElementById('sendBtn');
    const imageLightbox = document.getElementById('imageLightbox');
    const imageLightboxImg = document.getElementById('imageLightboxImg');
    const imageLightboxTitle = document.getElementById('imageLightboxTitle');
    const imageLightboxClose = document.getElementById('imageLightboxClose');

    function openImageLightbox(src, title) {
      if (!isRasterImageDataUrl(src)) return;
      if (!imageLightbox || !imageLightboxImg || !src) return;
      imageLightboxImg.src = src;
      imageLightboxImg.alt = title || 'Image preview';
      if (imageLightboxTitle) imageLightboxTitle.textContent = title || 'Image';
      imageLightbox.classList.add('open');
    }

    function closeImageLightbox() {
      if (!imageLightbox) return;
      imageLightbox.classList.remove('open');
      if (imageLightboxImg) imageLightboxImg.src = '';
    }

    if (imageLightbox) {
      imageLightbox.addEventListener('click', (e) => {
        if (e.target === imageLightbox) closeImageLightbox();
      });
    }
    if (imageLightboxClose) {
      imageLightboxClose.addEventListener('click', () => closeImageLightbox());
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && imageLightbox && imageLightbox.classList.contains('open')) {
        closeImageLightbox();
      }
    });

    const MODE_SHORT_LABELS = {
      'ask': 'Ask',
      'auto-edits': 'Auto-edits',
      'plan': 'Plan',
      'full': 'Full access'
    };

    if (modeToggleBtn && modePopover) {
      modeToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (attachPopover) attachPopover.classList.remove('open');
        modePopover.classList.toggle('open');
      });
      document.addEventListener('click', () => {
        modePopover.classList.remove('open');
        if (attachPopover) attachPopover.classList.remove('open');
        if (settingsPopover) settingsPopover.classList.remove('open');
      });
      modePopover.querySelectorAll('.mode-option').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const mode = btn.getAttribute('data-mode');
          modePopover.classList.remove('open');
          if (mode) {
            vscode.postMessage({ type: 'setApprovalMode', mode });
          }
        });
      });
    }
    const pairingMascot = document.getElementById('pairingMascot');
    const pairingEyesGroup = document.getElementById('pairingEyesGroup');

    function bindInteractiveMascot(el, eyesEl, inputEl) {
      if (!el || !eyesEl) return;
      let localTypingTimer = null;
      window.addEventListener('mousemove', (e) => {
        const rect = el.getBoundingClientRect();
        if (!rect.width) return;
        const dx = Math.max(-1, Math.min(1, (e.clientX - (rect.left + rect.width / 2)) / 180));
        const dy = Math.max(-1, Math.min(1, (e.clientY - (rect.top + rect.height / 2)) / 180));
        eyesEl.setAttribute('transform', 'translate(' + (dx * 16).toFixed(1) + ',' + (dy * 12).toFixed(1) + ')');
      });

      el.addEventListener('click', () => {
        el.classList.remove('hop');
        void el.offsetWidth;
        el.classList.add('hop');
        el.classList.add('blink');
        setTimeout(() => el.classList.remove('blink'), 180);
        setTimeout(() => el.classList.remove('hop'), 320);
      });

      setInterval(() => {
        if (!el.classList.contains('blink')) {
          el.classList.add('blink');
          setTimeout(() => el.classList.remove('blink'), 150);
        }
      }, 4200);

      if (inputEl) {
        inputEl.addEventListener('input', () => {
          el.classList.add('typing');
          eyesEl.setAttribute('transform', 'translate(-8, 12)');
          if (localTypingTimer) clearTimeout(localTypingTimer);
          localTypingTimer = setTimeout(() => el.classList.remove('typing'), 900);
        });
      }
    }

    bindInteractiveMascot(pairingMascot, pairingEyesGroup, emailInput);

    let latestState = null;
    let thinkingCollapsed = false;
    let lastRenderedConvId = '';
    const gatewayErrorsByConv = new Map();
    let lastRenderedState = null;
    let lastRenderedMessagesKey = '';
    let lastApprovalsRenderKey = '';
    let dismissedBrowserSessionTs = 0;
    const submittingApprovalIds = new Set();

    function showErrorBar(errText, opts) {
      if (!errorBar) return;
      if (!errText) {
        errorBar.style.display = 'none';
        errorBar.innerHTML = '';
        return;
      }
      errorBar.innerHTML = '';
      errorBar.style.display = 'block';
      const row = document.createElement('div');
      row.className = 'error-bar-inner';
      const txtSpan = document.createElement('span');
      txtSpan.className = 'error-bar-text';
      txtSpan.textContent = String(errText);
      row.appendChild(txtSpan);

      const actions = document.createElement('span');
      actions.className = 'error-bar-actions';
      if (opts && opts.selfHostedOffline) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'error-bar-action-btn';
        retryBtn.textContent = 'Retry';
        retryBtn.addEventListener('click', () => {
          vscode.postMessage({ type: 'refresh' });
        });
        actions.appendChild(retryBtn);

        if (latestState && Array.isArray(latestState.cloudWorkspaces) && latestState.cloudWorkspaces.length > 1) {
          const swBtn = document.createElement('button');
          swBtn.type = 'button';
          swBtn.className = 'error-bar-action-btn';
          swBtn.textContent = 'Switch Workspace';
          swBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (settingsPopover) {
              showSettingsTab('workspaces');
              settingsPopover.classList.add('open');
            }
            vscode.postMessage({ type: 'refreshWorkspaces' });
          });
          actions.appendChild(swBtn);
        }
      }

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'error-bar-dismiss';
      closeBtn.title = 'Dismiss';
      closeBtn.setAttribute('aria-label', 'Dismiss error');
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', () => {
        errorBar.style.display = 'none';
      });
      actions.appendChild(closeBtn);
      row.appendChild(actions);
      errorBar.appendChild(row);
    }
    function isRasterImageDataUrl(u) {
      return /^data:image\\/(png|jpe?g|pjpeg|webp|gif|bmp|x-ms-bmp|x-bmp);/i.test(String(u || ''));
    }
    function extractGatewayRef(text) {
      if (!text) return '';
      const m = /\\bGW-[A-Za-z0-9_-]+\\b/i.exec(String(text).trim());
      return m ? m[0].trim().toUpperCase() : '';
    }
    function normalizeGatewayKey(text) {
      const ref = extractGatewayRef(text);
      if (ref) return ref;
      return String(text || '')
        .replace(/^⚠️\\s*/, '')
        .trim()
        .replace(/\\s+/g, ' ')
        .toUpperCase();
    }
    function isGatewayWarningText(text) {
      const raw = String(text || '').trim();
      if (!raw) return false;
      if (extractGatewayRef(raw)) return true;
      return /(?:the\\s+)?ai service (?:is currently unavailable|is temporarily busy|took too long)|unable to connect to the gateway|no api key configured|token quota exceeded|quota is exhausted|reached platform capacity|model is unavailable or disabled/i.test(
        raw
      );
    }
    function formatWebviewGatewayWarning(text) {
      let s = String(text || '').trim();
      if (!s) return '';
      const ref = extractGatewayRef(s);
      if (ref) {
        s = s
          .replace(/\\(Ref:\\s*GW-[A-Za-z0-9_-]+\\s*\\)/gi, '(Ref: ' + ref + ')')
          .replace(/\\bGW-[A-Za-z0-9_-]+\\b/gi, ref);
      }
      return s.startsWith('⚠️') ? s : '⚠️ ' + s;
    }
    function getConvGatewayMap(convId) {
      const key = String(convId || '').trim().toLowerCase() || '__default__';
      let map = gatewayErrorsByConv.get(key);
      if (!map) {
        map = new Map();
        gatewayErrorsByConv.set(key, map);
      }
      return map;
    }
    function inferRasterMime(rawMime, rawName) {
      const m = String(rawMime || '').split(';')[0].trim().toLowerCase();
      if (m === 'image/png') return 'image/png';
      if (m === 'image/jpeg' || m === 'image/jpg' || m === 'image/pjpeg') return 'image/jpeg';
      if (m === 'image/webp') return 'image/webp';
      if (m === 'image/gif') return 'image/gif';
      if (m === 'image/bmp' || m === 'image/x-ms-bmp' || m === 'image/x-bmp') return 'image/bmp';
      const clean = String(rawName || '').split(/[?#]/)[0].trim().toLowerCase();
      if (/\\.png$/i.test(clean)) return 'image/png';
      if (/\\.jpe?g$/i.test(clean)) return 'image/jpeg';
      if (/\\.webp$/i.test(clean)) return 'image/webp';
      if (/\\.gif$/i.test(clean)) return 'image/gif';
      if (/\\.bmp$/i.test(clean)) return 'image/bmp';
      return '';
    }
    let imagePreviewSeq = 0;
    const pendingImagePreviewElements = new Map();
    const loadedImageDataUrls = new Map();

    if (signInBtn) {
      signInBtn.addEventListener('click', () => {
        vscode.postMessage({
          type: 'signIn',
          email: emailInput ? emailInput.value : '',
          password: passwordInput ? passwordInput.value : ''
        });
      });
    }
    if (browserLoginBtn) {
      browserLoginBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'startBrowserLogin' });
      });
    }
    if (cancelBrowserLoginBtn) {
      cancelBrowserLoginBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'cancelBrowserLogin' });
      });
    }
    if (serverHint && pairingServerPanel) {
      serverHint.addEventListener('click', () => {
        const isOpen = pairingServerPanel.style.display === 'flex';
        pairingServerPanel.style.display = isOpen ? 'none' : 'flex';
        if (!isOpen && pairingServerInput) {
          pairingServerInput.value =
            (latestState && (latestState.configuredServerUrl || latestState.serverUrl)) ||
            'https://employee-agents.com';
          pairingServerInput.focus();
        }
      });
    }
    if (pairingServerSaveBtn && pairingServerInput) {
      const submitServerUrl = () => {
        const nextUrl = String(pairingServerInput.value || '').trim();
        if (pairingServerPanel) pairingServerPanel.style.display = 'none';
        vscode.postMessage({ type: 'updateServerUrl', url: nextUrl });
      };
      pairingServerSaveBtn.addEventListener('click', submitServerUrl);
      pairingServerInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submitServerUrl();
        } else if (e.key === 'Escape' && pairingServerPanel) {
          pairingServerPanel.style.display = 'none';
        }
      });
    }
    if (pairingServerCancelBtn && pairingServerPanel) {
      pairingServerCancelBtn.addEventListener('click', () => {
        pairingServerPanel.style.display = 'none';
      });
    }
    if (versionHint && pairingUpdatePanel) {
      versionHint.addEventListener('click', () => {
        const isOpen = pairingUpdatePanel.style.display === 'flex';
        pairingUpdatePanel.style.display = isOpen ? 'none' : 'flex';
      });
    }
    if (pairingCheckUpdateBtn) {
      pairingCheckUpdateBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'checkUpdate' });
      });
    }
    if (pairingInstallUpdateBtn) {
      pairingInstallUpdateBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'installUpdate' });
      });
    }
    if (pairingReloadBtn) {
      pairingReloadBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'reloadWindow' });
      });
    }
    if (passwordInput) {
      passwordInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          vscode.postMessage({
            type: 'signIn',
            email: emailInput ? emailInput.value : '',
            password: passwordInput.value
          });
        }
      });
    }
    openWebBtn.addEventListener('click', () => vscode.postMessage({ type: 'openWeb' }));
    function showSettingsTab(tab) {
      if (settingsMenuView) settingsMenuView.style.display = tab === 'menu' ? 'flex' : 'none';
      if (settingsWorkspacesView) settingsWorkspacesView.style.display = tab === 'workspaces' ? 'flex' : 'none';
      if (settingsLocalView) settingsLocalView.style.display = tab === 'local' ? 'flex' : 'none';
      if (settingsInfoView) settingsInfoView.style.display = tab === 'info' ? 'flex' : 'none';
      if (settingsAboutView) settingsAboutView.style.display = tab === 'about' ? 'flex' : 'none';
      if (settingsPopover) {
        settingsPopover.classList.toggle('local-wide', tab === 'local');
      }
    }
    let editingLocalProfileId = '';
    function fillLocalProfileForm(profile) {
      if (!profile) {
        editingLocalProfileId = '';
        if (localProfileName) localProfileName.value = '';
        if (localProfileBaseUrl) localProfileBaseUrl.value = 'http://127.0.0.1:8080/v1';
        if (localProfileModel) localProfileModel.value = '';
        if (localProfileApiKey) {
          localProfileApiKey.value = '';
          localProfileApiKey.placeholder = 'API Key (optional for local)';
        }
        return;
      }
      editingLocalProfileId = profile.id || '';
      if (localProfileName) localProfileName.value = profile.name || '';
      if (localProfileBaseUrl) localProfileBaseUrl.value = profile.baseUrl || '';
      if (localProfileModel) localProfileModel.value = profile.model || '';
      if (localProfileApiKey) {
        localProfileApiKey.value = '';
        localProfileApiKey.placeholder = profile.hasApiKey
          ? 'API key saved (leave blank to keep)'
          : 'API Key (optional for local)';
      }
    }
    if (useLocalModeBtn) {
      useLocalModeBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'setConnectionMode', mode: 'local' });
      });
    }
    if (settingsOpenLocalBtn) {
      settingsOpenLocalBtn.addEventListener('click', () => {
        showSettingsTab('local');
        const list = (latestState && Array.isArray(latestState.localProfiles)) ? latestState.localProfiles : [];
        const activeId = (latestState && latestState.activeLocalProfileId) || '';
        const active = list.find((p) => p.id === activeId) || list[0] || null;
        fillLocalProfileForm(active);
      });
    }
    if (settingsBackFromLocalBtn) {
      settingsBackFromLocalBtn.addEventListener('click', () => showSettingsTab('menu'));
    }
    if (modeCloudBtn) {
      modeCloudBtn.addEventListener('click', () => {
        if (settingsPopover) settingsPopover.classList.remove('open');
        vscode.postMessage({ type: 'setConnectionMode', mode: 'cloud' });
      });
    }
    if (modeLocalBtn) {
      modeLocalBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'setConnectionMode', mode: 'local' });
      });
    }
    if (localProfileSelect) {
      localProfileSelect.addEventListener('change', () => {
        const list = (latestState && Array.isArray(latestState.localProfiles)) ? latestState.localProfiles : [];
        const picked = list.find((p) => p.id === localProfileSelect.value) || null;
        fillLocalProfileForm(picked);
        if (picked) {
          vscode.postMessage({ type: 'selectConversation', conversationId: picked.id, conversationType: 'agent' });
        }
      });
    }
    if (localNewProfileBtn) {
      localNewProfileBtn.addEventListener('click', () => {
        fillLocalProfileForm(null);
        if (localProfileName) localProfileName.focus();
      });
    }
    if (localSaveProfileBtn) {
      localSaveProfileBtn.addEventListener('click', () => {
        vscode.postMessage({
          type: 'saveLocalProfile',
          profile: {
            id: editingLocalProfileId || undefined,
            name: localProfileName ? localProfileName.value : '',
            baseUrl: localProfileBaseUrl ? localProfileBaseUrl.value : '',
            model: localProfileModel ? localProfileModel.value : '',
            apiKey: localProfileApiKey ? localProfileApiKey.value : ''
          }
        });
      });
    }
    if (localTestProfileBtn) {
      localTestProfileBtn.addEventListener('click', () => {
        vscode.postMessage({
          type: 'testLocalProfile',
          profileId: editingLocalProfileId || undefined,
          baseUrl: localProfileBaseUrl ? localProfileBaseUrl.value : '',
          apiKey: localProfileApiKey ? localProfileApiKey.value : ''
        });
      });
    }
    if (localClearChatBtn) {
      localClearChatBtn.addEventListener('click', () => {
        if (settingsPopover) settingsPopover.classList.remove('open');
        vscode.postMessage({ type: 'clearLocalChat' });
      });
    }
    if (localDeleteProfileBtn) {
      localDeleteProfileBtn.addEventListener('click', () => {
        if (editingLocalProfileId) {
          vscode.postMessage({ type: 'deleteLocalProfile', profileId: editingLocalProfileId });
        }
      });
    }
    if (settingsOpenWorkspacesBtn) {
      settingsOpenWorkspacesBtn.addEventListener('click', () => {
        showSettingsTab('workspaces');
        vscode.postMessage({ type: 'refreshWorkspaces' });
      });
    }
    if (settingsBackFromWorkspacesBtn) {
      settingsBackFromWorkspacesBtn.addEventListener('click', () => showSettingsTab('menu'));
    }
    if (workspacePickerSignOutBtn) {
      workspacePickerSignOutBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'signOut' });
      });
    }
    if (settingsBtn && settingsPopover) {
      settingsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (modePopover) modePopover.classList.remove('open');
        const willOpen = !settingsPopover.classList.contains('open');
        if (willOpen) showSettingsTab('menu');
        settingsPopover.classList.toggle('open');
      });
      settingsPopover.addEventListener('click', (e) => e.stopPropagation());
    }
    if (settingsOpenInfoBtn) {
      settingsOpenInfoBtn.addEventListener('click', () => showSettingsTab('info'));
    }
    if (settingsOpenAboutBtn) {
      settingsOpenAboutBtn.addEventListener('click', () => showSettingsTab('about'));
    }
    if (settingsBackFromInfoBtn) {
      settingsBackFromInfoBtn.addEventListener('click', () => showSettingsTab('menu'));
    }
    if (settingsBackFromAboutBtn) {
      settingsBackFromAboutBtn.addEventListener('click', () => showSettingsTab('menu'));
    }
    if (settingsVisitAboutBtn) {
      settingsVisitAboutBtn.addEventListener('click', () => {
        if (settingsPopover) settingsPopover.classList.remove('open');
        const base = (latestState && latestState.serverUrl) || 'https://employee-agents.com';
        const cleanBase = base.endsWith('/') ? base.slice(0, -1) : base;
        vscode.postMessage({ type: 'openUrl', url: cleanBase + '/aboutus' });
      });
    }
    if (settingsAutoUpdateToggle) {
      settingsAutoUpdateToggle.addEventListener('change', () => {
        vscode.postMessage({
          type: 'setAutoUpdate',
          enabled: Boolean(settingsAutoUpdateToggle.checked)
        });
      });
    }
    if (settingsCheckUpdateBtn) {
      settingsCheckUpdateBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'checkUpdate' });
      });
    }
    if (settingsInstallUpdateBtn) {
      settingsInstallUpdateBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'installUpdate' });
      });
    }
    if (settingsReloadBtn) {
      settingsReloadBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'reloadWindow' });
      });
    }
    if (settingsSignOutBtn) {
      settingsSignOutBtn.addEventListener('click', () => {
        if (settingsPopover) settingsPopover.classList.remove('open');
        vscode.postMessage({ type: 'signOut' });
      });
    }
    refreshBtn.addEventListener('click', () => {
      refreshBtn.style.opacity = '0.5';
      refreshBtn.style.transform = 'rotate(180deg)';
      refreshBtn.style.transition = 'transform 0.35s ease, opacity 0.2s ease';
      setTimeout(() => {
        refreshBtn.style.opacity = '';
        refreshBtn.style.transform = '';
      }, 450);
      vscode.postMessage({ type: 'refresh' });
    });
    attachFileBtn.addEventListener('click', (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      if (modePopover) modePopover.classList.remove('open');
      if (attachPopover) {
        attachPopover.classList.toggle('open');
      } else if (fileUploadInput) {
        fileUploadInput.value = '';
        fileUploadInput.click();
      } else {
        vscode.postMessage({ type: 'attachActiveFile' });
      }
    });
    if (attachActiveEditorOption) {
      attachActiveEditorOption.addEventListener('click', (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        if (attachPopover) attachPopover.classList.remove('open');
        vscode.postMessage({ type: 'attachActiveFile' });
      });
    }
    if (attachUploadFileOption) {
      attachUploadFileOption.addEventListener('click', (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        if (attachPopover) attachPopover.classList.remove('open');
        if (fileUploadInput) {
          fileUploadInput.value = '';
          fileUploadInput.click();
        }
      });
    }
    if (fileUploadInput) {
      fileUploadInput.addEventListener('change', () => {
        const files = fileUploadInput.files;
        if (files && files.length > 0) {
          for (let i = 0; i < files.length; i += 1) {
            readFileAndAttach(files[i]);
          }
        }
        fileUploadInput.value = '';
      });
    }
    clearContextBtn.addEventListener('click', () => vscode.postMessage({ type: 'clearContext' }));

    convSelect.addEventListener('change', () => {
      const [convType, convId] = convSelect.value.split('::');
      if (convId) {
        vscode.postMessage({
          type: 'selectConversation',
          conversationId: convId,
          conversationType: convType === 'channel' ? 'channel' : 'agent'
        });
      }
    });

    const SEND_ARROW_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';
    const STOP_SQUARE_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>';

    function autoResizePromptInput() {
      promptInput.style.height = 'auto';
      const nextHeight = Math.min(Math.max(promptInput.scrollHeight, 36), 150);
      promptInput.style.height = nextHeight + 'px';
    }

    function hasPendingComposerAttachments() {
      if (!latestState) return false;
      const hasImgs = Array.isArray(latestState.pendingImages) && latestState.pendingImages.length > 0;
      const hasFiles = Array.isArray(latestState.pendingFiles) && latestState.pendingFiles.length > 0;
      const hasCtxs =
        (Array.isArray(latestState.pendingContexts) && latestState.pendingContexts.length > 0) ||
        Boolean(latestState.pendingContext);
      return hasImgs || hasFiles || hasCtxs;
    }

    function updateMentionAutocomplete() {
      if (!mentionAutocompleteBar || !promptInput) return;
      const isChannel = Boolean(
        latestState &&
          latestState.activeConversationType === 'channel' &&
          Array.isArray(latestState.agents) &&
          latestState.agents.length > 0
      );
      if (!isChannel) {
        mentionAutocompleteBar.style.display = 'none';
        mentionAutocompleteBar.innerHTML = '';
        return;
      }
      const val = String(promptInput.value || '');
      const match = /(?:^|\\s)@([A-Za-z0-9_.-]*)$/.exec(val);
      if (!match) {
        mentionAutocompleteBar.style.display = 'none';
        mentionAutocompleteBar.innerHTML = '';
        return;
      }
      const query = String(match[1] || '').toLowerCase();
      const candidates = latestState.agents
        .filter((a) => a && a.name && String(a.name).toLowerCase().startsWith(query))
        .slice(0, 6);
      if (candidates.length === 0) {
        mentionAutocompleteBar.style.display = 'none';
        mentionAutocompleteBar.innerHTML = '';
        return;
      }
      mentionAutocompleteBar.innerHTML = '';
      mentionAutocompleteBar.style.display = 'flex';
      candidates.forEach((agent) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'mention-chip-btn';
        chip.textContent = '@' + agent.name;
        chip.addEventListener('click', () => {
          promptInput.value = val.replace(/@([A-Za-z0-9_.-]*)$/, '@' + agent.name + ' ');
          mentionAutocompleteBar.style.display = 'none';
          mentionAutocompleteBar.innerHTML = '';
          autoResizePromptInput();
          updateSendOrStopButton();
          promptInput.focus();
        });
        mentionAutocompleteBar.appendChild(chip);
      });
    }

    function updateSendOrStopButton() {
      const hasInput = Boolean(promptInput.value.trim()) || hasPendingComposerAttachments();
      const showStop = Boolean(latestState && latestState.isGenerating && !hasInput);
      const actionLabel = showStop
        ? 'Stop generating'
        : latestState && latestState.isGenerating
          ? 'Queue message (Enter)'
          : 'Send (Enter)';
      sendBtn.classList.toggle('stop-mode', showStop);
      sendBtn.innerHTML = showStop ? STOP_SQUARE_SVG : SEND_ARROW_SVG;
      sendBtn.title = actionLabel;
      sendBtn.setAttribute('aria-label', actionLabel);
    }

    function submitPrompt() {
      const text = promptInput.value;
      const hasInput = Boolean(text.trim()) || hasPendingComposerAttachments();
      if (!hasInput) {
        if (latestState && latestState.isGenerating) {
          vscode.postMessage({ type: 'cancelGeneration' });
        }
        return;
      }
      promptInput.value = '';
      if (mentionAutocompleteBar) {
        mentionAutocompleteBar.style.display = 'none';
        mentionAutocompleteBar.innerHTML = '';
      }
      autoResizePromptInput();
      updateSendOrStopButton();
      vscode.postMessage({ type: 'sendMessage', text });
    }

    sendBtn.addEventListener('click', submitPrompt);
    promptInput.addEventListener('input', () => {
      autoResizePromptInput();
      updateSendOrStopButton();
      updateMentionAutocomplete();
    });
    promptInput.addEventListener('keydown', (e) => {
      if (
        e.key === 'Tab' &&
        mentionAutocompleteBar &&
        mentionAutocompleteBar.style.display === 'flex'
      ) {
        const firstChip = mentionAutocompleteBar.querySelector('.mention-chip-btn');
        if (firstChip && typeof firstChip.click === 'function') {
          e.preventDefault();
          firstChip.click();
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitPrompt();
      }
    });

    function reportAttachmentError(errMsg) {
      showErrorBar(errMsg);
      vscode.postMessage({ type: 'attachmentError', message: errMsg });
    }

    function isKnownBinaryAttachment(cleanName, rawMime) {
      const mime = String(rawMime || '').split(';')[0].trim().toLowerCase();
      if (
        mime === 'application/pdf' ||
        mime === 'application/zip' ||
        mime === 'application/x-zip-compressed' ||
        mime === 'application/octet-stream' ||
        mime.startsWith('audio/') ||
        mime.startsWith('video/') ||
        mime.startsWith('application/vnd.')
      ) {
        return true;
      }
      return /\\.(pdf|zip|gz|tgz|tar|7z|rar|docx?|xlsx?|pptx?|exe|dmg|pkg|bin|wasm|mp3|mp4|mov|avi|woff2?|ttf|otf)$/i.test(
        String(cleanName || '')
      );
    }

    function inferDocumentMime(rawMime, cleanName) {
      const explicit = String(rawMime || '').split(';')[0].trim().toLowerCase();
      if (explicit) return explicit;
      const lower = String(cleanName || '').toLowerCase();
      if (/\\.pdf$/i.test(lower)) return 'application/pdf';
      if (/\\.docx$/i.test(lower)) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      if (/\\.xlsx$/i.test(lower)) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      if (/\\.pptx$/i.test(lower)) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
      if (/\\.zip$/i.test(lower)) return 'application/zip';
      if (/\\.csv$/i.test(lower)) return 'text/csv';
      if (/\\.json$/i.test(lower)) return 'application/json';
      if (/\\.md$/i.test(lower)) return 'text/markdown';
      if (/\\.(txt|log|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|css|html|xml|ya?ml|toml|sh|sql)$/i.test(lower)) {
        return 'text/plain';
      }
      return 'application/octet-stream';
    }

    function readFileAndAttach(file) {
      if (!file) return;
      const rawName = String(file.name || '');
      const cleanName = (rawName.split(/[?#]/)[0] || '').trim();
      const rawType = String(file.type || '').trim();
      const isSvg = /^image\\/svg/i.test(rawType) || /\\.svgz?$/i.test(cleanName);
      if (isSvg) {
        reportAttachmentError('SVG images are not supported. Use PNG, JPG, WebP, GIF, or BMP.');
        return;
      }
      if (file.size > 20 * 1024 * 1024) {
        reportAttachmentError('Attachment is too large. Maximum allowed size is 20 MB.');
        return;
      }
      const rasterMime = inferRasterMime(rawType, cleanName);
      if (rasterMime) {
        if (latestState && latestState.connectionMode === 'local') {
          reportAttachmentError(
            'Image attachments require Cloud or Self-Hosted Engine mode. Switch from Local / BYOK mode to send images.'
          );
          return;
        }
        const imgReader = new FileReader();
        imgReader.onload = () => {
          let dataUrl = typeof imgReader.result === 'string' ? imgReader.result : '';
          if (!dataUrl) return;
          if (!isRasterImageDataUrl(dataUrl) && dataUrl.includes(';base64,')) {
            const b64Part = dataUrl.slice(dataUrl.indexOf(';base64,') + ';base64,'.length);
            dataUrl = 'data:' + rasterMime + ';base64,' + b64Part;
          }
          if (!isRasterImageDataUrl(dataUrl)) {
            reportAttachmentError('Unsupported image format. Use PNG, JPG, WebP, GIF, or BMP.');
            return;
          }
          vscode.postMessage({
            type: 'pasteImage',
            fileName: cleanName || 'image.png',
            mimeType: rasterMime,
            dataUrl
          });
        };
        imgReader.readAsDataURL(file);
        return;
      }

      const isLocalDirect = Boolean(latestState && latestState.connectionMode === 'local');
      if (isLocalDirect) {
        if (isKnownBinaryAttachment(cleanName, rawType)) {
          reportAttachmentError(
            'Binary files (' +
              (cleanName || 'file') +
              ') cannot be attached in Local / BYOK mode. Switch to Cloud or Self-Hosted mode to upload PDFs, archives, or Office documents.'
          );
          return;
        }
        if (file.size > 512 * 1024) {
          reportAttachmentError(
            'Local / BYOK mode supports text and code files up to 512 KB. Switch to Cloud or Self-Hosted mode for files up to 20 MB.'
          );
          return;
        }
        const textReader = new FileReader();
        textReader.onload = () => {
          const text = typeof textReader.result === 'string' ? textReader.result : '';
          if (text.indexOf('\\0') !== -1) {
            reportAttachmentError(
              'Binary files cannot be attached as text in Local / BYOK mode.'
            );
            return;
          }
          vscode.postMessage({
            type: 'pasteFile',
            fileName: cleanName || 'pasted-file.txt',
            content: text
          });
        };
        textReader.readAsText(file);
        return;
      }

      const docMime = inferDocumentMime(rawType, cleanName);
      const fileReader = new FileReader();
      fileReader.onload = () => {
        const dataUrl = typeof fileReader.result === 'string' ? fileReader.result : '';
        if (!dataUrl) return;
        vscode.postMessage({
          type: 'uploadFileAttachment',
          fileName: cleanName || 'attachment',
          mimeType: docMime,
          size: typeof file.size === 'number' ? file.size : undefined,
          dataUrl
        });
      };
      fileReader.readAsDataURL(file);
    }

    promptInput.addEventListener('paste', (e) => {
      const dt = e.clipboardData;
      if (!dt) return;
      if (dt.files && dt.files.length > 0) {
        e.preventDefault();
        readFileAndAttach(dt.files[0]);
        return;
      }
      const uriList = (dt.getData('text/uri-list') || '').trim();
      if (uriList && uriList.startsWith('file://')) {
        e.preventDefault();
        vscode.postMessage({ type: 'pasteProbe', text: uriList });
        return;
      }
      const plain = (dt.getData('text/plain') || '').trim();
      if (!plain) {
        vscode.postMessage({ type: 'pasteProbe', text: '' });
        return;
      }
      if (!plain.includes('\\n') && (plain.startsWith('/') || plain.startsWith('./') || plain.startsWith('../') || plain.startsWith('file://') || /^[a-zA-Z]:\\\\/.test(plain))) {
        vscode.postMessage({ type: 'pasteProbe', text: plain });
      }
    });

    if (composerBox) {
      composerBox.addEventListener('dragover', (e) => {
        e.preventDefault();
        composerBox.classList.add('drag-over');
      });
      composerBox.addEventListener('dragleave', () => {
        composerBox.classList.remove('drag-over');
      });
      composerBox.addEventListener('drop', (e) => {
        e.preventDefault();
        composerBox.classList.remove('drag-over');
        const dt = e.dataTransfer;
        if (!dt) return;
        if (dt.files && dt.files.length > 0) {
          readFileAndAttach(dt.files[0]);
          return;
        }
        const uriList = (dt.getData('text/uri-list') || dt.getData('text/plain') || '').trim();
        if (uriList) {
          vscode.postMessage({ type: 'pasteProbe', text: uriList });
        }
      });
    }

    messagesEl.addEventListener('click', (e) => {
      const target = e.target;
      if (!target) return;
      if (target.classList && target.classList.contains('code-copy-btn')) {
        const wrapper = typeof target.closest === 'function' ? target.closest('.code-block') : null;
        const codeEl = wrapper ? wrapper.querySelector('code') : null;
        if (codeEl) {
          vscode.postMessage({ type: 'copyText', text: codeEl.textContent || '' });
          target.textContent = 'Copied';
          setTimeout(() => {
            target.textContent = 'Copy';
          }, 1500);
        }
        return;
      }
      const openUrlAttr =
        typeof target.getAttribute === 'function' ? target.getAttribute('data-open-url') : null;
      const linkEl =
        openUrlAttr
          ? target
          : typeof target.closest === 'function'
            ? target.closest('[data-open-url]')
            : null;
      if (linkEl && typeof linkEl.getAttribute === 'function') {
        const externalUrl = linkEl.getAttribute('data-open-url');
        if (externalUrl) {
          if (e && typeof e.preventDefault === 'function') e.preventDefault();
          vscode.postMessage({ type: 'openUrl', url: externalUrl });
          return;
        }
      }
      if (target.classList && target.classList.contains('md-inline-img')) {
        const imgSrc = target.src || (typeof target.getAttribute === 'function' ? target.getAttribute('src') : '');
        if (imgSrc && isRasterImageDataUrl(imgSrc)) {
          openImageLightbox(imgSrc, target.alt || 'Image');
        } else if (imgSrc && /^https?:\\/\\//i.test(imgSrc)) {
          vscode.postMessage({ type: 'openUrl', url: imgSrc });
        }
      }
    });

    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function sanitizeMarkdownXmlBlocks(raw) {
      return String(raw || '')
        .replace(/<ask_user_question>[\\s\\S]*?<\\/ask_user_question>/gi, '')
        .replace(/<ask_user_question>[\\s\\S]*$/gi, '')
        .replace(/<tool_result>[\\s\\S]*?<\\/tool_result>/gi, '')
        .replace(/<tool_result>[\\s\\S]*$/gi, '');
    }

    function formatInlineMarkdown(rawLine) {
      const inlineCodes = [];
      const withInlineCode = String(rawLine || '').replace(/\`([^\`\\n]+)\`/g, (_, code) => {
        const idx = inlineCodes.length;
        inlineCodes.push('<code>' + escapeHtml(code) + '</code>');
        return '@@INLINECODE_' + idx + '@@';
      });

      let safe = escapeHtml(withInlineCode);
      const inlineTags = [];

      safe = safe.replace(/!\\[([^\\]]*)\\]\\((https?:\\/\\/[^\\s)]+)\\)/g, (_, alt, rawUrl) => {
        const cleanCheck = String(rawUrl || '').split(/[?#]/)[0];
        const idx = inlineTags.length;
        if (/\\.svgz?$/i.test(cleanCheck)) {
          inlineTags.push(
            '<a href="#" class="md-link" data-open-url="' +
              rawUrl +
              '">' +
              (alt || rawUrl) +
              '</a>'
          );
        } else {
          inlineTags.push(
            '<img class="md-inline-img" src="' +
              rawUrl +
              '" alt="' +
              (alt || 'image') +
              '" loading="lazy" />'
          );
        }
        return '@@INLINETAG_' + idx + '@@';
      });

      safe = safe.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)/g, (_, label, rawUrl) => {
        const idx = inlineTags.length;
        inlineTags.push(
          '<a href="#" class="md-link" data-open-url="' +
            rawUrl +
            '" title="' +
            rawUrl +
            '">' +
            label +
            '</a>'
        );
        return '@@INLINETAG_' + idx + '@@';
      });

      safe = safe
        .replace(/\\*\\*([^\\*\\n]+)\\*\\*/g, '<strong>$1</strong>')
        .replace(/~~([^~\\n]+)~~/g, '<del>$1</del>')
        .replace(/(^|[^\\*])\\*([^\\*\\n]+)\\*(?!\\*)/g, '$1<em>$2</em>')
        .replace(/(^|[\\s(])@([A-Za-z][A-Za-z0-9_.-]{0,31})\\b/g, '$1<span class="mention-pill">@$2</span>');

      for (let i = 0; i < inlineTags.length; i += 1) {
        safe = safe.replace('@@INLINETAG_' + i + '@@', inlineTags[i]);
      }
      for (let i = 0; i < inlineCodes.length; i += 1) {
        safe = safe.replace('@@INLINECODE_' + i + '@@', inlineCodes[i]);
      }
      return safe;
    }

    function splitPipeCells(rowLine) {
      let trimmed = String(rowLine || '').trim();
      if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
      if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
      return trimmed.split('|').map((c) => c.trim());
    }

    function formatMarkdown(text) {
      const cleaned = sanitizeMarkdownXmlBlocks(text).replace(/\\r\\n/g, '\\n');
      if (!cleaned.trim()) return '';

      const codeBlocks = [];
      const withCodeBlocks = cleaned.replace(
        /\`\`\`([a-zA-Z0-9_+#.-]*)[ \\t]*\\n([\\s\\S]*?)\`\`\`/g,
        (_, lang, code) => {
          const idx = codeBlocks.length;
          const cleanLang = String(lang || '').trim();
          const langHtml = '<span class="code-lang-badge">' + escapeHtml(cleanLang) + '</span>';
          codeBlocks.push(
            '<div class="code-block"><div class="code-block-header">' +
              langHtml +
              '<button type="button" class="code-copy-btn">Copy</button></div><pre><code>' +
              escapeHtml(String(code || '').replace(/\\n$/, '')) +
              '</code></pre></div>'
          );
          return '\\n@@CODEBLOCK_' + idx + '@@\\n';
        }
      );

      const lines = withCodeBlocks.split('\\n');
      const out = [];
      let paraLines = [];

      const flushParagraph = () => {
        if (paraLines.length === 0) return;
        out.push('<p class="md-p">' + paraLines.map(formatInlineMarkdown).join('<br />') + '</p>');
        paraLines = [];
      };

      const isTableSep = (ln) =>
        /^\\s*\\|?\\s*:?-{2,}:?(?:\\s*\\|\\s*:?-{2,}:?)+\\s*\\|?\\s*$/.test(String(ln || ''));

      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();

        const cbMatch = /^@@CODEBLOCK_(\\d+)@@$/.exec(trimmed);
        if (cbMatch) {
          flushParagraph();
          const cbIdx = Number(cbMatch[1]);
          if (codeBlocks[cbIdx]) out.push(codeBlocks[cbIdx]);
          i += 1;
          continue;
        }

        if (!trimmed) {
          flushParagraph();
          i += 1;
          continue;
        }

        const headingMatch = /^(#{1,4})\\s+(.+)$/.exec(trimmed);
        if (headingMatch) {
          flushParagraph();
          const lvl = Math.min(4, Math.max(1, headingMatch[1].length));
          out.push(
            '<h' + lvl + ' class="md-h' + lvl + '">' + formatInlineMarkdown(headingMatch[2]) + '</h' + lvl + '>'
          );
          i += 1;
          continue;
        }

        if (/^(?:---|\\*\\*\\*|___)$/.test(trimmed)) {
          flushParagraph();
          out.push('<hr class="md-hr" />');
          i += 1;
          continue;
        }

        if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
          flushParagraph();
          const headers = splitPipeCells(line);
          i += 2;
          const bodyRows = [];
          while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !/^@@CODEBLOCK_\\d+@@$/.test(lines[i].trim())) {
            bodyRows.push(splitPipeCells(lines[i]));
            i += 1;
          }
          const thHtml = headers.map((h) => '<th>' + formatInlineMarkdown(h) + '</th>').join('');
          const trHtml = bodyRows
            .map((cells) => {
              const cols = headers.map((_, colIdx) => '<td>' + formatInlineMarkdown(cells[colIdx] || '') + '</td>').join('');
              return '<tr>' + cols + '</tr>';
            })
            .join('');
          out.push(
            '<div class="md-table-wrap"><table class="md-table"><thead><tr>' +
              thHtml +
              '</tr></thead><tbody>' +
              trHtml +
              '</tbody></table></div>'
          );
          continue;
        }

        if (/^>\\s?/.test(trimmed)) {
          flushParagraph();
          const quoteParts = [];
          while (i < lines.length && /^>\\s?/.test(lines[i].trim())) {
            quoteParts.push(lines[i].trim().replace(/^>\\s?/, ''));
            i += 1;
          }
          out.push(
            '<blockquote class="md-quote">' +
              quoteParts.map(formatInlineMarkdown).join('<br />') +
              '</blockquote>'
          );
          continue;
        }

        if (/^\\s*[-*]\\s+/.test(line)) {
          flushParagraph();
          const items = [];
          while (i < lines.length && /^\\s*[-*]\\s+/.test(lines[i])) {
            items.push('<li>' + formatInlineMarkdown(lines[i].replace(/^\\s*[-*]\\s+/, '')) + '</li>');
            i += 1;
          }
          out.push('<ul class="md-list">' + items.join('') + '</ul>');
          continue;
        }

        if (/^\\s*\\d+\\.\\s+/.test(line)) {
          flushParagraph();
          const items = [];
          while (i < lines.length && /^\\s*\\d+\\.\\s+/.test(lines[i])) {
            items.push('<li>' + formatInlineMarkdown(lines[i].replace(/^\\s*\\d+\\.\\s+/, '')) + '</li>');
            i += 1;
          }
          out.push('<ol class="md-list">' + items.join('') + '</ol>');
          continue;
        }

        paraLines.push(line);
        i += 1;
      }

      flushParagraph();
      let html = out.join('');
      for (let k = 0; k < codeBlocks.length; k += 1) {
        html = html.replace('@@CODEBLOCK_' + k + '@@', codeBlocks[k]);
      }
      return html;
    }
    if (typeof window !== 'undefined') {
      window.formatMarkdown = formatMarkdown;
    }

    function formatMessageTime(ts) {
      if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '';
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      return hh + ':' + mm;
    }

    function getSenderInitials(name) {
      const parts = String(name || 'A')
        .trim()
        .split(/\\s+/)
        .filter(Boolean);
      if (parts.length === 0) return 'A';
      if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }

    function formatFileBytes(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function humanizeApprovalToolName(toolName) {
      const key = String(toolName || '').trim();
      if (key === 'ide_run_command') return 'Run terminal command';
      if (key === 'ide_edit_file' || key === 'ide_write_file') return 'Edit workspace file';
      if (key === 'ide_open_folder') return 'Open IDE folder';
      if (key === 'sandbox_exec') return 'Run sandbox command';
      if (key === 'workspace_write_file') return 'Write workspace file';
      if (key === 'workspace_patch_file') return 'Update workspace file';
      if (key === 'create_channel') return 'Create channel';
      const cleaned = key
        .replace(/^(ide|workspace|mcp|pmcp|connector)_+/i, '')
        .replace(/[_.-]+/g, ' ')
        .trim();
      return cleaned
        ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1)
        : 'Approve tool action';
    }

    function buildInteractiveQuestionCard(iq, includeHeader) {
      const card = document.createElement('div');
      card.className = 'iq-card';
      if (includeHeader && iq.question) {
        const qTitle = document.createElement('div');
        qTitle.style.cssText = 'font-size:12px; font-weight:600; margin-bottom:2px;';
        qTitle.textContent = iq.question;
        card.appendChild(qTitle);
      }

      const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      const isMulti = Boolean(iq.allowMultiple);
      const selectedLabels = new Set();
      let multiSubmitBtn = null;

      iq.options.forEach((opt, optIdx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'iq-opt';

        const topRow = document.createElement('div');
        topRow.className = 'iq-opt-top';

        const prefixBadge = document.createElement('span');
        prefixBadge.className = 'iq-opt-prefix';
        const letter = letters[optIdx] || String(optIdx + 1);
        prefixBadge.textContent = isMulti ? '[ ] ' + letter : letter;
        topRow.appendChild(prefixBadge);

        const lbl = document.createElement('span');
        lbl.className = 'iq-opt-label';
        lbl.textContent = opt.label || '';
        topRow.appendChild(lbl);

        const isRec =
          Boolean(opt.recommended) ||
          (typeof iq.recommendedLabel === 'string' &&
            iq.recommendedLabel.trim() !== '' &&
            iq.recommendedLabel.trim() === String(opt.label || '').trim());
        if (isRec) {
          const rec = document.createElement('span');
          rec.className = 'iq-rec-badge';
          rec.textContent = 'Recommended';
          topRow.appendChild(rec);
        }

        btn.appendChild(topRow);

        if (opt.description) {
          const desc = document.createElement('div');
          desc.className = 'iq-opt-desc';
          desc.textContent = opt.description;
          btn.appendChild(desc);
        }

        btn.addEventListener('click', () => {
          const val = String(opt.label || '').trim();
          if (!val) return;
          if (!isMulti) {
            vscode.postMessage({ type: 'sendMessage', text: val });
            return;
          }
          if (selectedLabels.has(val)) {
            selectedLabels.delete(val);
            btn.classList.remove('selected');
            prefixBadge.textContent = '[ ] ' + letter;
          } else {
            selectedLabels.add(val);
            btn.classList.add('selected');
            prefixBadge.textContent = '[✓] ' + letter;
          }
          if (multiSubmitBtn) {
            multiSubmitBtn.disabled = selectedLabels.size === 0;
            multiSubmitBtn.textContent =
              selectedLabels.size > 0
                ? 'Submit (' + selectedLabels.size + ' selected)'
                : 'Submit selected';
          }
        });
        card.appendChild(btn);
      });

      if (isMulti) {
        multiSubmitBtn = document.createElement('button');
        multiSubmitBtn.type = 'button';
        multiSubmitBtn.className = 'btn';
        multiSubmitBtn.disabled = true;
        multiSubmitBtn.style.cssText = 'padding:6px 10px; font-size:11.5px;';
        multiSubmitBtn.textContent = 'Submit selected';
        multiSubmitBtn.addEventListener('click', () => {
          if (selectedLabels.size === 0) return;
          vscode.postMessage({
            type: 'sendMessage',
            text: Array.from(selectedLabels).join(', ')
          });
        });
        card.appendChild(multiSubmitBtn);
      }

      if (iq.allowCustom !== false) {
        const customRow = document.createElement('div');
        customRow.className = 'iq-custom-row';
        const customInput = document.createElement('input');
        customInput.type = 'text';
        customInput.className = 'iq-custom-input';
        customInput.placeholder = iq.customInputLabel || 'Write custom answer...';
        const customSend = document.createElement('button');
        customSend.type = 'button';
        customSend.className = 'btn btn-secondary';
        customSend.textContent = 'Send';

        const sendCustom = () => {
          const val = String(customInput.value || '').trim();
          if (!val) return;
          customInput.value = '';
          vscode.postMessage({ type: 'sendMessage', text: val });
        };
        customSend.addEventListener('click', sendCustom);
        customInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendCustom();
          }
        });

        customRow.appendChild(customInput);
        customRow.appendChild(customSend);
        card.appendChild(customRow);
      }

      return card;
    }

    setInterval(() => {
      if (!approvalsBox || approvalsBox.style.display === 'none') return;
      const badges = approvalsBox.querySelectorAll('[data-expires-at]');
      const now = Date.now();
      badges.forEach((badge) => {
        const exp = Number(badge.getAttribute('data-expires-at') || '0');
        if (exp > 0) {
          const sec = Math.max(0, Math.ceil((exp - now) / 1000));
          badge.textContent = sec + 's';
        }
      });
    }, 1000);

    function renderState(state) {
      lastRenderedState = state;
      latestState = state;
      serverHint.textContent = 'Server: ' + state.serverUrl + ' (edit)';
      if (versionHint) {
        const verText = state.version ? 'v' + state.version : '';
        const updState = state.updateStatus || {};
        if (updState.installedNeedsReload) {
          versionHint.textContent = verText + ' · Reload to apply update';
          versionHint.classList.add('has-update');
        } else if (updState.availableVersion) {
          versionHint.textContent = verText + ' · Update v' + updState.availableVersion + ' available';
          versionHint.classList.add('has-update');
        } else {
          versionHint.textContent = verText;
          versionHint.classList.remove('has-update');
        }
      }
      if (settingsVersion) {
        settingsVersion.textContent = state.version ? 'v' + state.version : '-';
      }
      if (settingsServer) {
        settingsServer.textContent = String(state.serverUrl || '').replace('https://', '').replace('http://', '');
        settingsServer.title = state.serverUrl || '';
      }
      if (headerQuotaBadge) {
        if (state.quotaSummary && typeof state.quotaSummary.remainingPercent === 'number') {
          headerQuotaBadge.textContent = state.quotaSummary.remainingPercent + '%';
          headerQuotaBadge.title = state.quotaSummary.label || 'Default model remaining quota';
          headerQuotaBadge.style.display = 'inline-flex';
        } else {
          headerQuotaBadge.style.display = 'none';
        }
      }
      if (settingsQuotaRow && settingsQuotaVal) {
        if (state.quotaSummary && state.quotaSummary.label) {
          settingsQuotaVal.textContent = state.quotaSummary.label;
          settingsQuotaRow.style.display = 'flex';
        } else {
          settingsQuotaRow.style.display = 'none';
        }
      }
      if (browserLoginBtn && browserLoginHint) {
        const pending = Boolean(state.browserAuthPending);
        browserLoginBtn.textContent = pending ? 'Waiting for browser...' : 'Sign in with Browser';
        browserLoginBtn.disabled = pending;
        browserLoginHint.style.display = pending ? 'block' : 'none';
        if (cancelBrowserLoginBtn) {
          cancelBrowserLoginBtn.style.display = pending ? 'block' : 'none';
        }
      }
      const upd = state.updateStatus || {};
      const settingsUpdateDot = document.getElementById('settingsUpdateDot');
      if (settingsUpdateDot) {
        const hasUpd = Boolean(upd.availableVersion || upd.installedNeedsReload);
        settingsUpdateDot.style.display = hasUpd ? 'block' : 'none';
      }
      if (settingsUpdateMsg) {
        if (upd.message) {
          settingsUpdateMsg.textContent = upd.message;
          settingsUpdateMsg.style.display = 'block';
        } else {
          settingsUpdateMsg.style.display = 'none';
        }
      }
        if (settingsAutoUpdateToggle) {
        settingsAutoUpdateToggle.checked = state.autoUpdateEnabled !== false;
      }
      if (settingsCheckUpdateBtn) {
        settingsCheckUpdateBtn.disabled = Boolean(upd.checking || upd.installing);
        settingsCheckUpdateBtn.textContent = upd.checking ? 'Checking...' : 'Check for updates';
      }
      if (settingsInstallUpdateBtn) {
        if (upd.availableVersion && !upd.installedNeedsReload) {
          settingsInstallUpdateBtn.style.display = 'block';
          settingsInstallUpdateBtn.disabled = Boolean(upd.installing);
          settingsInstallUpdateBtn.textContent = upd.installing
            ? 'Updating...'
            : 'Update to v' + upd.availableVersion;
        } else {
          settingsInstallUpdateBtn.style.display = 'none';
        }
      }
      if (settingsReloadBtn) {
        settingsReloadBtn.style.display = upd.installedNeedsReload ? 'block' : 'none';
      }
      if (pairingUpdateMsg) {
        pairingUpdateMsg.textContent =
          upd.message ||
          (upd.availableVersion
            ? 'Version v' + upd.availableVersion + ' is ready to install.'
            : 'Current version: v' + (state.version || ''));
      }
      if (pairingCheckUpdateBtn) {
        pairingCheckUpdateBtn.disabled = Boolean(upd.checking || upd.installing);
        pairingCheckUpdateBtn.textContent = upd.checking ? 'Checking...' : 'Check for updates';
      }
      if (pairingInstallUpdateBtn) {
        if (upd.availableVersion && !upd.installedNeedsReload) {
          pairingInstallUpdateBtn.style.display = 'block';
          pairingInstallUpdateBtn.disabled = Boolean(upd.installing);
          pairingInstallUpdateBtn.textContent = upd.installing
            ? 'Updating...'
            : 'Update to v' + upd.availableVersion;
        } else {
          pairingInstallUpdateBtn.style.display = 'none';
        }
      }
      if (pairingReloadBtn) {
        pairingReloadBtn.style.display = upd.installedNeedsReload ? 'block' : 'none';
      }

      const isLocalMode = state.connectionMode === 'local';
      if (settingsModeLabel) {
        settingsModeLabel.textContent = isLocalMode ? 'Local / BYOK (Active)' : 'Cloud mode';
      }
      if (openWebBtn) {
        openWebBtn.style.display = isLocalMode ? 'none' : '';
      }
      if (settingsOpenWorkspacesBtn) {
        settingsOpenWorkspacesBtn.style.display = isLocalMode ? 'none' : 'flex';
      }
      if (modeCloudBtn && modeLocalBtn) {
        modeCloudBtn.className = isLocalMode ? 'local-seg-btn' : 'local-seg-btn active';
        modeLocalBtn.className = isLocalMode ? 'local-seg-btn active' : 'local-seg-btn';
      }
      if (localProfileSelect && Array.isArray(state.localProfiles)) {
        const prevSelected = editingLocalProfileId || state.activeLocalProfileId || '';
        localProfileSelect.innerHTML = '';
        for (const prof of state.localProfiles) {
          const opt = document.createElement('option');
          opt.value = prof.id;
          opt.textContent = prof.name;
          localProfileSelect.appendChild(opt);
        }
        const matched =
          state.localProfiles.find((p) => p.id === prevSelected) || state.localProfiles[0];
        if (matched) {
          localProfileSelect.value = matched.id;
          if (!editingLocalProfileId && settingsLocalView && settingsLocalView.style.display !== 'flex') {
            fillLocalProfileForm(matched);
          }
        }
      }
      if (localDeleteProfileBtn) {
        localDeleteProfileBtn.disabled =
          !Array.isArray(state.localProfiles) || state.localProfiles.length <= 1;
      }
      if (settingsLocalStatus) {
        const st = state.localTestStatus;
        if (st && st.message) {
          settingsLocalStatus.style.display = 'flex';
          settingsLocalStatus.className =
            'local-status-card' + (st.testing ? '' : st.ok ? ' ok' : ' err');
          settingsLocalStatus.innerHTML = '';

          const head = document.createElement('div');
          head.className = 'local-status-head';
          const dot = document.createElement('span');
          dot.className = 'local-status-dot';
          dot.style.background = st.testing ? '#8696a0' : st.ok ? '#00a884' : '#ef4444';
          const txt = document.createElement('span');
          const cleanMsg = String(st.message).replace(/\\s*Models:.*$/i, '');
          txt.textContent = cleanMsg;
          txt.style.color = st.testing
            ? 'var(--vscode-descriptionForeground)'
            : st.ok
              ? 'var(--ea-accent-text)'
              : '#f87171';
          head.appendChild(dot);
          head.appendChild(txt);
          settingsLocalStatus.appendChild(head);

          if (Array.isArray(st.models) && st.models.length > 0) {
            if (localProfileModel && !localProfileModel.value.trim()) {
              localProfileModel.value = st.models[0];
            }
            const chips = document.createElement('div');
            chips.className = 'local-model-chips';
            for (const m of st.models.slice(0, 4)) {
              const chip = document.createElement('button');
              chip.type = 'button';
              chip.className = 'local-model-chip';
              chip.textContent = m;
              chip.title = 'Click to use ' + m;
              chip.addEventListener('click', () => {
                if (localProfileModel) localProfileModel.value = m;
              });
              chips.appendChild(chip);
            }
            settingsLocalStatus.appendChild(chips);
          }
        } else {
          settingsLocalStatus.style.display = 'none';
          settingsLocalStatus.innerHTML = '';
        }
      }

      if (!state.paired) {
        pairingView.style.display = 'flex';
        if (workspacePickerView) workspacePickerView.style.display = 'none';
        chatView.style.display = 'none';
        return;
      }

      const cloudWorkspaces = Array.isArray(state.cloudWorkspaces) ? state.cloudWorkspaces : [];
      const activeWs =
        cloudWorkspaces.find((w) => (w.workspaceId || w.id) === state.activeCloudWorkspaceId) ||
        cloudWorkspaces[0];
      if (settingsActiveWorkspaceLabel) {
        settingsActiveWorkspaceLabel.textContent = activeWs ? activeWs.name : 'Default';
      }

      function populateWorkspaceButtons(container, closePopoverOnPick) {
        if (!container) return;
        container.innerHTML = '';
        if (cloudWorkspaces.length === 0) {
          const empty = document.createElement('div');
          empty.style.fontSize = '11.5px';
          empty.style.color = 'var(--vscode-descriptionForeground)';
          empty.style.padding = '6px 4px';
          empty.textContent = 'No workspaces available.';
          container.appendChild(empty);
          return;
        }
        for (const ws of cloudWorkspaces) {
          const wsId = ws.workspaceId || ws.id;
          const isActive = wsId === state.activeCloudWorkspaceId;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'settings-action-btn';
          btn.disabled = Boolean(state.switchingWorkspace);
          btn.style.display = 'flex';
          btn.style.alignItems = 'center';
          btn.style.justifyContent = 'space-between';
          btn.style.gap = '8px';
          btn.style.padding = '8px 10px';
          btn.style.borderRadius = '8px';
          btn.style.border = isActive
            ? '1px solid rgba(0, 168, 132, 0.5)'
            : '1px solid var(--vscode-panel-border)';
          btn.style.background = isActive
            ? 'rgba(0, 168, 132, 0.12)'
            : 'var(--vscode-input-background)';

          const left = document.createElement('span');
          left.style.display = 'flex';
          left.style.flexDirection = 'column';
          left.style.alignItems = 'flex-start';
          left.style.minWidth = '0';

          const nameEl = document.createElement('span');
          nameEl.style.fontSize = '12.5px';
          nameEl.style.fontWeight = '600';
          nameEl.style.color = isActive ? 'var(--ea-accent-text)' : 'var(--vscode-foreground)';
          nameEl.textContent = ws.name || wsId;

          const roleEl = document.createElement('span');
          roleEl.style.fontSize = '10.5px';
          roleEl.style.color = 'var(--vscode-descriptionForeground)';
          roleEl.textContent = ws.role || 'member';

          left.appendChild(nameEl);
          left.appendChild(roleEl);

          const right = document.createElement('span');
          right.style.fontSize = '11px';
          right.style.fontWeight = '600';
          right.style.color = isActive ? 'var(--ea-accent-text)' : 'var(--vscode-descriptionForeground)';
          right.textContent = state.switchingWorkspace
            ? '...'
            : isActive
              ? 'Active'
              : 'Select';

          btn.appendChild(left);
          btn.appendChild(right);
          btn.addEventListener('click', () => {
            if (closePopoverOnPick && settingsPopover) {
              settingsPopover.classList.remove('open');
            }
            vscode.postMessage({ type: 'selectWorkspace', workspaceId: wsId });
          });
          container.appendChild(btn);
        }
      }

      populateWorkspaceButtons(settingsWorkspaceList, true);

      if (state.needsWorkspaceSelection && workspacePickerView) {
        pairingView.style.display = 'none';
        workspacePickerView.style.display = 'flex';
        chatView.style.display = 'none';
        populateWorkspaceButtons(workspacePickerList, false);
        return;
      }

      pairingView.style.display = 'none';
      if (workspacePickerView) workspacePickerView.style.display = 'none';
      chatView.style.display = 'flex';

      if (browserSyncBanner) {
        const bs = state.activeBrowserSession;
        if (bs && bs.url && bs.ts !== dismissedBrowserSessionTs) {
          browserSyncBanner.style.display = 'flex';
          browserSyncBanner.innerHTML = '';
          const openLink = document.createElement('button');
          openLink.type = 'button';
          openLink.className = 'browser-sync-link';
          openLink.textContent = 'Browser session active - Open in Web';
          openLink.title = bs.url;
          openLink.addEventListener('click', () => {
            vscode.postMessage({ type: 'openWeb' });
          });
          const closeBs = document.createElement('button');
          closeBs.type = 'button';
          closeBs.className = 'error-bar-dismiss';
          closeBs.style.color = 'var(--vscode-descriptionForeground)';
          closeBs.textContent = '×';
          closeBs.title = 'Dismiss';
          closeBs.addEventListener('click', () => {
            dismissedBrowserSessionTs = bs.ts;
            browserSyncBanner.style.display = 'none';
          });
          browserSyncBanner.appendChild(openLink);
          browserSyncBanner.appendChild(closeBs);
        } else {
          browserSyncBanner.style.display = 'none';
        }
      }

      const archivedSet = new Set(
        (Array.isArray(state.archivedConversationIds) ? state.archivedConversationIds : []).map((id) =>
          String(id || '').trim().toLowerCase()
        )
      );
      const pinnedSet = new Set(
        (Array.isArray(state.pinnedConversationIds) ? state.pinnedConversationIds : []).map((id) =>
          String(id || '').trim().toLowerCase()
        )
      );
      const sortPickerItems = (items) => {
        const filtered = (Array.isArray(items) ? items : []).filter(
          (entry) => entry && entry.id && !archivedSet.has(String(entry.id).trim().toLowerCase())
        );
        return filtered
          .map((entry, idx) => ({
            entry,
            idx,
            pinned: Boolean(entry.isPinned) || pinnedSet.has(String(entry.id).trim().toLowerCase()),
            ts: typeof entry.lastMessageAt === 'number' ? entry.lastMessageAt : -1
          }))
          .sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            if (a.ts !== b.ts) return b.ts - a.ts;
            return a.idx - b.idx;
          });
      };

      const visibleAgents = sortPickerItems(state.agents);
      const visibleChannels = sortPickerItems(state.channels);
      const hasTargets = visibleAgents.length > 0 || visibleChannels.length > 0;
      const prevValue = hasTargets
        ? (state.activeConversationType || 'agent') + '::' + (state.activeConversationId || '')
        : '';
      convSelect.innerHTML = '';

      if (!hasTargets) {
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = 'No agents in this workspace';
        emptyOpt.disabled = true;
        emptyOpt.selected = true;
        convSelect.appendChild(emptyOpt);
      }

      if (visibleAgents.length > 0) {
        const group = document.createElement('optgroup');
        group.label = 'Agents';
        for (const item of visibleAgents) {
          const a = item.entry;
          const opt = document.createElement('option');
          opt.value = 'agent::' + a.id;
          const baseLabel = a.role ? a.name + ' (' + a.role + ')' : a.name;
          opt.textContent = item.pinned ? '[Pinned] ' + baseLabel : baseLabel;
          group.appendChild(opt);
        }
        convSelect.appendChild(group);
      }

      if (visibleChannels.length > 0) {
        const group = document.createElement('optgroup');
        group.label = 'Channels';
        for (const item of visibleChannels) {
          const c = item.entry;
          const opt = document.createElement('option');
          opt.value = 'channel::' + c.id;
          const baseLabel = '#' + c.name;
          opt.textContent = item.pinned ? '[Pinned] ' + baseLabel : baseLabel;
          group.appendChild(opt);
        }
        convSelect.appendChild(group);
      }

      if (prevValue) {
        convSelect.value = prevValue;
      }

      const msgList = Array.isArray(state.messages) ? state.messages : [];
      const activeConvGatewayMap = getConvGatewayMap(state.activeConversationId);
      if (Array.isArray(state.gatewayWarnings)) {
        for (const gwItem of state.gatewayWarnings) {
          if (gwItem && gwItem.message) {
            const k = normalizeGatewayKey(gwItem.key || gwItem.message);
            if (k && !activeConvGatewayMap.has(k)) {
              activeConvGatewayMap.set(k, String(gwItem.message));
            }
          }
        }
      }
      const historyRefs = new Set();
      const historyNormKeys = new Set();
      for (const hm of msgList) {
        const r = extractGatewayRef(hm && hm.content);
        if (r) historyRefs.add(r);
        const nk = normalizeGatewayKey(hm && hm.content);
        if (nk) historyNormKeys.add(nk);
      }
      Array.from(activeConvGatewayMap.keys()).forEach((k) => {
        const kRef = extractGatewayRef(k) || k;
        if (historyRefs.has(kRef) || historyNormKeys.has(k)) {
          activeConvGatewayMap.delete(k);
        }
      });
      const pendingGatewayEntries = Array.from(activeConvGatewayMap.entries());

      const liveDraft =
        state.streamingDraft && typeof state.streamingDraft.content === 'string' && state.streamingDraft.content.trim()
          ? state.streamingDraft
          : null;
      const activeAgentRecord = Array.isArray(state.agents)
        ? state.agents.find((a) => a && a.id === state.activeConversationId)
        : null;
      const defaultAgentDisplayName = (activeAgentRecord && activeAgentRecord.name) || 'Agent';

      const messagesKey =
        (hasTargets ? '1' : '0') +
        '::' +
        prevValue +
        '::more:' +
        (state.hasMoreMessages ? '1' : '0') +
        ':' +
        (state.loadingOlderMessages ? '1' : '0') +
        '::gen:' +
        (state.isGenerating ? '1' : '0') +
        '::draft:' +
        (liveDraft ? String(liveDraft.content.length) : '0') +
        '||' +
        msgList
          .map(
            (m) =>
              String(m.id || '') +
              ':' +
              String((m.content || '').length) +
              ':' +
              (Array.isArray(m.attachments) ? m.attachments.length : 0) +
              ':' +
              (m.interactiveQuestion ? 'iq' : '')
          )
          .join('|') +
        '||gw:' +
        pendingGatewayEntries.map(([k, v]) => k + ':' + String(v || '').length).join(',');

      if (messagesKey !== lastRenderedMessagesKey) {
        const convChanged = prevValue !== lastRenderedConvId;
        const prevScrollTop = messagesEl.scrollTop;
        const prevScrollHeight = messagesEl.scrollHeight;
        const distFromBottom =
          messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
        const wasAtBottom = lastRenderedMessagesKey === '' || distFromBottom <= 48;

        messagesEl.innerHTML = '';
        if (!hasTargets) {
          const empty = document.createElement('div');
          empty.className = 'empty';
          empty.innerHTML =
            '${mascotSvg}' +
            '<div class="empty-title">No agents in this workspace</div>' +
            '<div class="empty-sub">Create your first AI teammate in the web workspace, then click Sync above.</div>' +
            '<button type="button" id="emptyOpenWebBtn" class="btn" style="margin-top:12px;width:auto;padding:7px 14px;">Open Web Workspace</button>';
          messagesEl.appendChild(empty);
          const openBtn = empty.querySelector('#emptyOpenWebBtn');
          if (openBtn) {
            openBtn.addEventListener('click', () => vscode.postMessage({ type: 'openWeb' }));
          }
        } else if (msgList.length === 0 && pendingGatewayEntries.length === 0 && !liveDraft) {
          const empty = document.createElement('div');
          empty.className = 'empty';
          empty.innerHTML =
            '${mascotSvg}' +
            '<div class="empty-title">What should we work on?</div>' +
            '<div class="empty-sub">Attach an active file, select code in your editor, or ask your teammate below.</div>';
          messagesEl.appendChild(empty);
        } else {
          if (msgList.length >= 50 && state.hasMoreMessages) {
            const olderBtn = document.createElement('button');
            olderBtn.type = 'button';
            olderBtn.className = 'load-older-btn';
            olderBtn.disabled = Boolean(state.loadingOlderMessages);
            olderBtn.textContent = state.loadingOlderMessages
              ? 'Loading older messages...'
              : 'Load older messages';
            olderBtn.addEventListener('click', () => {
              vscode.postMessage({ type: 'loadOlderMessages' });
            });
            messagesEl.appendChild(olderBtn);
          }

          for (let msgIdx = 0; msgIdx < msgList.length; msgIdx += 1) {
            const m = msgList[msgIdx];
            const isLastMessage = msgIdx === msgList.length - 1;
            const isUserMsg = m.senderType === 'user';
            const item = document.createElement('div');
            item.className = 'msg ' + (isUserMsg ? 'user' : 'agent');

            const header = document.createElement('div');
            header.className = 'msg-header';
            const headerLeft = document.createElement('div');
            headerLeft.className = 'msg-header-left';
            const senderDisplay = m.senderName || (isUserMsg ? 'You' : defaultAgentDisplayName);
            if (!isUserMsg) {
              const avatar = document.createElement('span');
              avatar.className = 'msg-avatar';
              avatar.textContent = getSenderInitials(senderDisplay);
              headerLeft.appendChild(avatar);
            }
            const sender = document.createElement('div');
            sender.className = 'msg-sender';
            sender.textContent = senderDisplay;
            headerLeft.appendChild(sender);
            header.appendChild(headerLeft);

            const timeStr = formatMessageTime(m.createdAt);
            if (timeStr) {
              const timeEl = document.createElement('span');
              timeEl.className = 'msg-time';
              timeEl.textContent = timeStr;
              header.appendChild(timeEl);
            }

            const body = document.createElement('div');
            body.className = 'msg-body';
            body.innerHTML = formatMarkdown(m.content || '');

            item.appendChild(header);

            const fileItems = Array.isArray(m.attachments) && m.attachments.length > 0
              ? m.attachments
              : m.attachmentPath
                ? [{ relativePath: m.attachmentPath, fileName: m.attachmentPath.split('/').pop() }]
                : [];
            if (fileItems.length > 0) {
              for (const f of fileItems) {
                const name = f.fileName || f.name || (f.relativePath ? f.relativePath.split('/').pop() : 'file');
                const cleanTargetName = String(name || f.relativePath || '').split(/[?#]/)[0];
                const isImg = Boolean(inferRasterMime(f.mimeType, cleanTargetName));
                const rel = f.apiUrl || (f.relativePath ? '/api/attachments/file?path=' + encodeURIComponent(f.relativePath) : '');
                const baseUrl = rel.startsWith('data:') || rel.startsWith('http')
                  ? rel
                  : rel
                    ? state.serverUrl.replace(new RegExp('/+$'), '') + (rel.startsWith('/') ? '' : '/') + rel
                    : '';
                const targetUrl =
                  baseUrl && !baseUrl.startsWith('data:') && state.deviceId
                    ? baseUrl + (baseUrl.includes('?') ? '&' : '?') + 'deviceId=' + encodeURIComponent(state.deviceId)
                    : baseUrl;
                if (isImg && baseUrl) {
                  const imgEl = document.createElement('img');
                  imgEl.alt = name || 'image';
                  imgEl.style.maxWidth = '240px';
                  imgEl.style.maxHeight = '220px';
                  imgEl.style.borderRadius = '8px';
                  imgEl.style.display = 'block';
                  imgEl.style.marginBottom = '6px';
                  imgEl.style.cursor = 'pointer';
                  imgEl.style.objectFit = 'cover';
                  imgEl.style.border = '1px solid var(--vscode-panel-border)';
                  imgEl.style.background = 'var(--vscode-editor-background)';
                  if (baseUrl.startsWith('data:')) {
                    if (isRasterImageDataUrl(baseUrl)) imgEl.src = baseUrl;
                  } else if (loadedImageDataUrls.has(baseUrl)) {
                    const loadedSrc = loadedImageDataUrls.get(baseUrl);
                    if (isRasterImageDataUrl(loadedSrc)) imgEl.src = loadedSrc;
                  } else {
                    imgEl.style.minWidth = '120px';
                    imgEl.style.minHeight = '80px';
                    const reqId = 'img-' + String(++imagePreviewSeq);
                    pendingImagePreviewElements.set(reqId, { el: imgEl, url: baseUrl });
                    vscode.postMessage({ type: 'loadImagePreview', requestId: reqId, url: baseUrl });
                  }
                  imgEl.addEventListener('click', () => {
                    const previewSrc = imgEl.src || loadedImageDataUrls.get(baseUrl) || '';
                    if (previewSrc) {
                      openImageLightbox(previewSrc, name || 'Image');
                    }
                  });
                  item.appendChild(imgEl);
                } else {
                  const fBtn = document.createElement('button');
                  fBtn.type = 'button';
                  fBtn.className = 'iq-opt';
                  fBtn.style.marginBottom = '6px';
                  const sizeHint = formatFileBytes(f.size);
                  fBtn.textContent = 'Download: ' + (name || 'file') + (sizeHint ? ' (' + sizeHint + ')' : '');
                  if (targetUrl) {
                    const downloadUrl =
                      targetUrl.startsWith('http') && !/[?&]download=1(?:&|$)/.test(targetUrl)
                        ? targetUrl + (targetUrl.includes('?') ? '&' : '?') + 'download=1'
                        : targetUrl;
                    fBtn.addEventListener('click', () => {
                      vscode.postMessage({ type: 'openUrl', url: downloadUrl });
                    });
                  }
                  item.appendChild(fBtn);
                }
              }
            }

            item.appendChild(body);

            const rawContent = (m.content || '').trim();
            const isRetryableError =
              m.senderType !== 'user' &&
              (rawContent.startsWith('⚠️') || rawContent.startsWith('❌') || rawContent.startsWith('Error:'));
            if (isLastMessage && isRetryableError && m.id) {
              const retryRow = document.createElement('div');
              retryRow.style.marginTop = '8px';
              const retryBtn = document.createElement('button');
              retryBtn.type = 'button';
              retryBtn.className = 'iq-opt';
              retryBtn.style.width = 'auto';
              retryBtn.style.padding = '4px 10px';
              retryBtn.style.fontSize = '11px';
              retryBtn.disabled = Boolean(state.isGenerating);
              retryBtn.textContent = '↻ Retry';
              retryBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'retryMessage', errorMessageId: m.id });
              });
              retryRow.appendChild(retryBtn);
              item.appendChild(retryRow);
            }

            if (
              isLastMessage &&
              m.interactiveQuestion &&
              Array.isArray(m.interactiveQuestion.options) &&
              m.interactiveQuestion.options.length > 0
            ) {
              item.appendChild(buildInteractiveQuestionCard(m.interactiveQuestion, false));
            }

            messagesEl.appendChild(item);
          }

          if (liveDraft) {
            const lastPersisted = msgList.length > 0 ? msgList[msgList.length - 1] : null;
            const duplicateOfLast =
              lastPersisted &&
              lastPersisted.senderType !== 'user' &&
              String(lastPersisted.content || '').trim() === liveDraft.content.trim();
            if (!duplicateOfLast) {
              const draftEl = document.createElement('div');
              draftEl.className = 'msg agent streaming-draft';
              const dHeader = document.createElement('div');
              dHeader.className = 'msg-header';
              const dLeft = document.createElement('div');
              dLeft.className = 'msg-header-left';
              const dName = liveDraft.agentName || defaultAgentDisplayName;
              const dAvatar = document.createElement('span');
              dAvatar.className = 'msg-avatar';
              dAvatar.textContent = getSenderInitials(dName);
              const dSender = document.createElement('div');
              dSender.className = 'msg-sender';
              dSender.textContent = dName;
              dLeft.appendChild(dAvatar);
              dLeft.appendChild(dSender);
              dHeader.appendChild(dLeft);
              const dBody = document.createElement('div');
              dBody.className = 'msg-body';
              dBody.innerHTML = formatMarkdown(liveDraft.content);
              draftEl.appendChild(dHeader);
              draftEl.appendChild(dBody);
              messagesEl.appendChild(draftEl);
            }
          }

          // Append gateway error bubbles once per normalized key (deduped across resyncs & history)
          const existingGatewayKeys = new Set();
          messagesEl.querySelectorAll('[data-gateway-error-key]').forEach((el) => {
            existingGatewayKeys.add(
              String(el.getAttribute('data-gateway-error-key') || '').trim().toUpperCase()
            );
          });
          const historyBodyTexts = [];
          messagesEl.querySelectorAll('.msg-body').forEach((el) => {
            historyBodyTexts.push((el.textContent || '').toUpperCase());
          });
          pendingGatewayEntries.forEach(([key, errText]) => {
            const normKey = String(key || '').trim().toUpperCase();
            if (!normKey || existingGatewayKeys.has(normKey)) return;
            const ref = extractGatewayRef(normKey);
            const alreadyInHistory =
              (ref && historyRefs.has(ref)) ||
              historyNormKeys.has(normKey) ||
              (ref ? historyBodyTexts.some((t) => t.includes(ref)) : false);
            if (alreadyInHistory) return;
            existingGatewayKeys.add(normKey);
            const bubble = document.createElement('div');
            bubble.className = 'msg agent';
            bubble.setAttribute('data-gateway-error-key', normKey);
            const sender = document.createElement('div');
            sender.className = 'msg-sender';
            sender.textContent = defaultAgentDisplayName;
            const body = document.createElement('div');
            body.className = 'msg-body plain-text';
            body.textContent = String(errText).startsWith('⚠️') ? String(errText) : '⚠️ ' + String(errText);
            bubble.appendChild(sender);
            bubble.appendChild(body);
            messagesEl.appendChild(bubble);
          });
          const lastMsg = msgList[msgList.length - 1];
          const justSentByUser =
            !convChanged &&
            Boolean(lastMsg && lastMsg.senderType === 'user') &&
            lastRenderedMessagesKey !== '';
          if (convChanged || wasAtBottom || justSentByUser || liveDraft) {
            messagesEl.scrollTop = messagesEl.scrollHeight;
          } else if (messagesEl.scrollHeight > prevScrollHeight && prevScrollTop <= 48) {
            messagesEl.scrollTop = prevScrollTop + (messagesEl.scrollHeight - prevScrollHeight);
          } else {
            messagesEl.scrollTop = prevScrollTop;
          }
        }
        lastRenderedConvId = prevValue;
        lastRenderedMessagesKey = messagesKey;
      }

      updateSendOrStopButton();
      const activeMode = state.approvalMode || 'ask';
      if (modeLabel) {
        modeLabel.textContent = MODE_SHORT_LABELS[activeMode] || 'Ask';
      }
      if (modePopover) {
        modePopover.querySelectorAll('.mode-option').forEach((btn) => {
          const isMatch = btn.getAttribute('data-mode') === activeMode;
          btn.classList.toggle('active', isMatch);
          const check = btn.querySelector('.mode-check');
          if (check) check.textContent = isMatch ? '✓' : '';
        });
      }

      if (queueBox) {
        const queued = Array.isArray(state.queuedMessages) ? state.queuedMessages : [];
        if (queued.length > 0) {
          queueBox.style.display = 'flex';
          queueBox.innerHTML = '';
          const qt = document.createElement('div');
          qt.className = 'queue-title';
          qt.textContent = 'Queued (' + queued.length + ')';
          queueBox.appendChild(qt);
          for (const q of queued) {
            const row = document.createElement('div');
            row.className = 'queue-item';
            const txt = document.createElement('span');
            txt.className = 'queue-text';
            txt.textContent = q.content || 'Queued message';
            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'icon-btn';
            del.style.cssText = 'width:20px; height:20px;';
            del.title = 'Cancel queued message';
            del.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
            del.addEventListener('click', () => {
              vscode.postMessage({ type: 'cancelQueued', messageId: q.messageId });
            });
            row.appendChild(txt);
            row.appendChild(del);
            queueBox.appendChild(row);
          }
        } else {
          queueBox.style.display = 'none';
        }
      }

      if (thinkingPanel) {
        const t = state.thinking;
        const steps = t && Array.isArray(t.steps) ? t.steps : [];
        const rawReasoning =
          t && typeof t.reasoningText === 'string' && t.reasoningText.trim()
            ? t.reasoningText
            : t && typeof t.reasoning === 'string'
              ? t.reasoning
              : '';
        const reasoning = rawReasoning.trim();
        const hasDetails = steps.length > 0 || reasoning.length > 0;
        const thinkingAgentName = (t && t.agentName) || defaultAgentDisplayName;

        if (state.isGenerating) {
          thinkingPanel.style.display = 'block';
          thinkingPanel.classList.toggle('collapsed', thinkingCollapsed || !hasDetails);
          thinkingPanel.innerHTML = '';

          const headerBtn = document.createElement('button');
          headerBtn.type = 'button';
          headerBtn.className = 'thinking-header';
          headerBtn.addEventListener('click', () => {
            if (!hasDetails) return;
            thinkingCollapsed = !thinkingCollapsed;
            thinkingPanel.classList.toggle('collapsed', thinkingCollapsed);
          });

          const left = document.createElement('div');
          left.className = 'thinking-header-left';
          if (hasDetails) {
            left.innerHTML =
              '<svg class="thinking-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
          }

          const title = document.createElement('span');
          title.className = 'thinking-title';
          const latestStep = steps.length > 0 ? steps[steps.length - 1] : '';
          title.textContent = !hasDetails
            ? thinkingAgentName + ' is thinking...'
            : thinkingCollapsed && latestStep
              ? latestStep
              : steps.length > 0
                ? thinkingAgentName + ' is working'
                : thinkingAgentName + ' is thinking...';
          left.appendChild(title);
          headerBtn.appendChild(left);

          if (steps.length > 0) {
            const count = document.createElement('span');
            count.className = 'thinking-count';
            count.textContent = steps.length + (steps.length === 1 ? ' step' : ' steps');
            headerBtn.appendChild(count);
          }

          thinkingPanel.appendChild(headerBtn);

          if (hasDetails) {
            const body = document.createElement('div');
            body.className = 'thinking-body';
            if (reasoning) {
              const cleanedReasoning = reasoning
                .replace(/\\*\\*([^*\\n]+)\\*\\*/g, '\\n$1\\n')
                .replace(/\\*\\*/g, '\\n')
                .replace(/[ \\t]*\\n[ \\t]*/g, '\\n')
                .replace(/\\n{2,}/g, '\\n')
                .trim();
              if (cleanedReasoning) {
                const r = document.createElement('div');
                r.className = 'thinking-reasoning';
                r.style.whiteSpace = 'pre-wrap';
                r.textContent = cleanedReasoning.slice(-360);
                body.appendChild(r);
              }
            }
            const recentSteps = steps.slice(-8);
            recentSteps.forEach((step) => {
              const row = document.createElement('div');
              row.className = 'thinking-step-row';
              const txt = document.createElement('span');
              txt.className = 'thinking-step-text';
              txt.textContent = step;
              txt.title = step;
              row.appendChild(txt);
              body.appendChild(row);
            });
            thinkingPanel.appendChild(body);
          }
        } else {
          thinkingPanel.style.display = 'none';
        }
      }

      const allApprovals = Array.isArray(state.pendingApprovals) ? state.pendingApprovals : [];
      const activeIdsSet = new Set(allApprovals.map((a) => a.approvalId));
      Array.from(submittingApprovalIds).forEach((id) => {
        if (!activeIdsSet.has(id)) submittingApprovalIds.delete(id);
      });
      const activeConvLower = String(state.activeConversationId || '').trim().toLowerCase();
      const scopedApprovals = allApprovals.filter((item) => {
        const itemConv = String(item.conversationId || '').trim().toLowerCase();
        return !itemConv || !activeConvLower || itemConv === activeConvLower;
      });
      const otherChatApprovals = allApprovals.filter((item) => {
        const itemConv = String(item.conversationId || '').trim().toLowerCase();
        return Boolean(itemConv && activeConvLower && itemConv !== activeConvLower);
      });
      const lastRenderedMsg = msgList.length > 0 ? msgList[msgList.length - 1] : null;
      const lastMsgHasInlineIq = Boolean(
        lastRenderedMsg &&
          lastRenderedMsg.interactiveQuestion &&
          Array.isArray(lastRenderedMsg.interactiveQuestion.options) &&
          lastRenderedMsg.interactiveQuestion.options.length > 0
      );
      const hasPendingQuestion = Boolean(
        !lastMsgHasInlineIq &&
          state.pendingQuestion &&
          Array.isArray(state.pendingQuestion.options) &&
          state.pendingQuestion.options.length > 0
      );

      const approvalsRenderKey =
        scopedApprovals
          .map(
            (a) =>
              a.approvalId +
              ':' +
              (submittingApprovalIds.has(a.approvalId) ? '1' : '0') +
              ':' +
              (a.reason || '')
          )
          .join('|') +
        '::other:' +
        otherChatApprovals.map((a) => a.approvalId + ':' + a.conversationId).join(',') +
        '::q:' +
        (hasPendingQuestion
          ? (state.pendingQuestion.questionId || '') +
            ':' +
            (state.pendingQuestion.question || '') +
            ':' +
            state.pendingQuestion.options.map((o) => o.label).join(',')
          : '');

      if (scopedApprovals.length > 0 || otherChatApprovals.length > 0 || hasPendingQuestion) {
        approvalsBox.style.display = 'flex';
        if (approvalsRenderKey !== lastApprovalsRenderKey) {
          lastApprovalsRenderKey = approvalsRenderKey;
          approvalsBox.innerHTML = '';

          if (otherChatApprovals.length > 0) {
            const notice = document.createElement('div');
            notice.className = 'approval-cross-notice';
            const noticeTxt = document.createElement('span');
            noticeTxt.textContent =
              otherChatApprovals.length +
              (otherChatApprovals.length === 1
                ? ' approval waiting in another chat'
                : ' approvals waiting in another chat');
            const switchBtn = document.createElement('button');
            switchBtn.type = 'button';
            switchBtn.className = 'error-bar-action-btn';
            switchBtn.textContent = 'Switch';
            switchBtn.addEventListener('click', () => {
              const targetConvId = otherChatApprovals[0].conversationId;
              const isChan =
                Array.isArray(state.channels) &&
                state.channels.some((c) => c && c.id === targetConvId);
              vscode.postMessage({
                type: 'selectConversation',
                conversationId: targetConvId,
                conversationType: isChan ? 'channel' : 'agent'
              });
            });
            notice.appendChild(noticeTxt);
            notice.appendChild(switchBtn);
            approvalsBox.appendChild(notice);
          }

          for (const item of scopedApprovals) {
            const isSubmitting = submittingApprovalIds.has(item.approvalId);
            const card = document.createElement('div');
            card.className = 'approval-card';

            const head = document.createElement('div');
            head.className = 'approval-card-head';
            const title = document.createElement('div');
            title.className = 'approval-card-title';
            title.textContent = humanizeApprovalToolName(item.toolName);
            head.appendChild(title);

            if (typeof item.expiresAt === 'number' && item.expiresAt > 0) {
              const countdown = document.createElement('span');
              countdown.className = 'approval-countdown';
              countdown.setAttribute('data-expires-at', String(item.expiresAt));
              const remSec = Math.max(0, Math.ceil((item.expiresAt - Date.now()) / 1000));
              countdown.textContent = remSec + 's';
              head.appendChild(countdown);
            }
            card.appendChild(head);

            if (item.reason) {
              const reasonEl = document.createElement('div');
              reasonEl.className = 'approval-card-reason';
              reasonEl.textContent = item.reason;
              card.appendChild(reasonEl);
            }

            const actions = document.createElement('div');
            actions.className = 'approval-actions';
            const approveBtn = document.createElement('button');
            approveBtn.type = 'button';
            approveBtn.className = 'btn';
            approveBtn.disabled = isSubmitting;
            approveBtn.textContent = 'Approve once';

            const sessionBtn = document.createElement('button');
            sessionBtn.type = 'button';
            sessionBtn.className = 'btn btn-secondary';
            sessionBtn.disabled = isSubmitting;
            sessionBtn.textContent = 'Allow for this chat';

            const rejectBtn = document.createElement('button');
            rejectBtn.type = 'button';
            rejectBtn.className = 'btn btn-secondary';
            rejectBtn.disabled = isSubmitting;
            rejectBtn.textContent = 'Reject';

            const submitDecision = (approved, allowForSession) => {
              submittingApprovalIds.add(item.approvalId);
              approveBtn.disabled = true;
              sessionBtn.disabled = true;
              rejectBtn.disabled = true;
              vscode.postMessage({
                type: 'resolveApproval',
                approvalId: item.approvalId,
                approved,
                ...(allowForSession ? { allowForSession: true } : {})
              });
            };

            approveBtn.addEventListener('click', () => submitDecision(true, false));
            sessionBtn.addEventListener('click', () => submitDecision(true, true));
            rejectBtn.addEventListener('click', () => submitDecision(false, false));

            actions.appendChild(approveBtn);
            actions.appendChild(sessionBtn);
            actions.appendChild(rejectBtn);
            card.appendChild(actions);
            approvalsBox.appendChild(card);
          }

          if (hasPendingQuestion) {
            approvalsBox.appendChild(buildInteractiveQuestionCard(state.pendingQuestion, true));
          }
        }
      } else {
        approvalsBox.style.display = 'none';
        approvalsBox.innerHTML = '';
        lastApprovalsRenderKey = '';
      }

      if (runningProcessesBar) {
        const procs = Array.isArray(state.runningProcesses) ? state.runningProcesses : [];
        if (procs.length > 0) {
          runningProcessesBar.style.display = 'flex';
          runningProcessesBar.innerHTML = '';
          for (const proc of procs) {
            const row = document.createElement('div');
            row.className = 'running-item';
            const info = document.createElement('div');
            info.className = 'running-info';
            const dot = document.createElement('span');
            dot.className = 'running-dot';
            const lbl = document.createElement('span');
            lbl.className = 'running-label';
            lbl.textContent = 'Running';
            const cmd = document.createElement('span');
            cmd.className = 'running-cmd';
            cmd.textContent = proc.command || 'process';
            cmd.title = proc.command || '';
            info.appendChild(dot);
            info.appendChild(lbl);
            info.appendChild(cmd);

            const stopBtn = document.createElement('button');
            stopBtn.type = 'button';
            stopBtn.className = 'running-stop-btn';
            stopBtn.textContent = 'Stop';
            stopBtn.addEventListener('click', () => {
              vscode.postMessage({ type: 'stopProcess', processId: proc.id });
            });

            row.appendChild(info);
            row.appendChild(stopBtn);
            runningProcessesBar.appendChild(row);
          }
        } else {
          runningProcessesBar.style.display = 'none';
        }
      }

      if (pendingImagesBar) {
        const imgs = Array.isArray(state.pendingImages) ? state.pendingImages : [];
        const files = Array.isArray(state.pendingFiles) ? state.pendingFiles : [];
        if (imgs.length > 0 || files.length > 0) {
          pendingImagesBar.style.display = 'flex';
          pendingImagesBar.innerHTML = '';
          for (const img of imgs) {
            const wrap = document.createElement('div');
            wrap.className = 'pending-img-wrap';

            const thumb = document.createElement('img');
            thumb.className = 'pending-img-thumb';
            if (img.dataUrl && isRasterImageDataUrl(img.dataUrl)) thumb.src = img.dataUrl;
            thumb.alt = img.name || 'image';
            thumb.title = img.name || 'image';
            thumb.style.cursor = 'pointer';
            thumb.addEventListener('click', () => {
              if (img.dataUrl) openImageLightbox(img.dataUrl, img.name || 'Image');
            });

            const rm = document.createElement('button');
            rm.type = 'button';
            rm.className = 'pending-img-remove';
            rm.title = 'Remove ' + (img.name || 'image');
            rm.textContent = '×';
            rm.addEventListener('click', (e) => {
              e.stopPropagation();
              vscode.postMessage({ type: 'removePendingImage', id: img.id });
            });

            wrap.appendChild(thumb);
            wrap.appendChild(rm);
            pendingImagesBar.appendChild(wrap);
          }
          for (const f of files) {
            const fChip = document.createElement('div');
            fChip.className = 'pending-file-chip';
            const fName = document.createElement('span');
            fName.className = 'pending-file-name';
            fName.textContent = f.name || 'file';
            fName.title = f.name || 'file';
            fChip.appendChild(fName);

            const fSizeStr = formatFileBytes(f.size);
            if (fSizeStr) {
              const fSize = document.createElement('span');
              fSize.className = 'pending-file-size';
              fSize.textContent = fSizeStr;
              fChip.appendChild(fSize);
            }

            const fRm = document.createElement('button');
            fRm.type = 'button';
            fRm.className = 'pending-file-remove';
            fRm.title = 'Remove ' + (f.name || 'file');
            fRm.textContent = '×';
            fRm.addEventListener('click', (e) => {
              e.stopPropagation();
              vscode.postMessage({ type: 'removePendingFile', id: f.id });
            });
            fChip.appendChild(fRm);
            pendingImagesBar.appendChild(fChip);
          }
        } else {
          pendingImagesBar.style.display = 'none';
          pendingImagesBar.innerHTML = '';
        }
      }

      const ctxItems =
        Array.isArray(state.pendingContexts) && state.pendingContexts.length > 0
          ? state.pendingContexts
          : state.pendingContext
            ? [state.pendingContext]
            : [];
      if (ctxItems.length > 1 && contextChipsBar) {
        contextChip.style.display = 'none';
        contextChipsBar.style.display = 'flex';
        contextChipsBar.innerHTML = '';
        ctxItems.forEach((ctx, idx) => {
          const pill = document.createElement('div');
          pill.className = 'context-chip-pill';
          const lbl = document.createElement('span');
          const lineInfo = ctx.startLine ? ' (L' + ctx.startLine + '-L' + ctx.endLine + ')' : '';
          lbl.textContent = ctx.relativePath + lineInfo;
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'pending-file-remove';
          rmBtn.title = 'Remove ' + ctx.relativePath;
          rmBtn.textContent = '×';
          rmBtn.addEventListener('click', () => {
            vscode.postMessage({ type: 'removeContext', index: idx });
          });
          pill.appendChild(lbl);
          pill.appendChild(rmBtn);
          contextChipsBar.appendChild(pill);
        });
      } else if (ctxItems.length === 1) {
        if (contextChipsBar) {
          contextChipsBar.style.display = 'none';
          contextChipsBar.innerHTML = '';
        }
        const only = ctxItems[0];
        const lineInfo = only.startLine ? ' (L' + only.startLine + '-L' + only.endLine + ')' : '';
        contextLabel.textContent = only.relativePath + lineInfo;
        contextChip.style.display = 'flex';
      } else {
        if (contextChipsBar) {
          contextChipsBar.style.display = 'none';
          contextChipsBar.innerHTML = '';
        }
        contextChip.style.display = 'none';
      }
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'imagePreviewLoaded' && msg.requestId && msg.dataUrl) {
        if (!isRasterImageDataUrl(msg.dataUrl)) return;
        const entry = pendingImagePreviewElements.get(msg.requestId);
        if (entry) {
          loadedImageDataUrls.set(entry.url, msg.dataUrl);
          entry.el.src = msg.dataUrl;
          entry.el.style.minWidth = '';
          entry.el.style.minHeight = '';
          pendingImagePreviewElements.delete(msg.requestId);
        }
        return;
      }
      if (msg.type === 'state') {
        renderState(msg);
      } else if (msg.type === 'error') {
        if (msg.message) {
          const isGw = isGatewayWarningText(msg.message);
          const displayErr = isGw ? formatWebviewGatewayWarning(msg.message) : String(msg.message);
          showErrorBar(displayErr, { selfHostedOffline: Boolean(msg.selfHostedOffline) });
          if (isGw) {
            const targetConvId =
              msg.conversationId ||
              (lastRenderedState && lastRenderedState.activeConversationId) ||
              '';
            const convMap = getConvGatewayMap(targetConvId);
            const normKey = normalizeGatewayKey(displayErr);
            const activeMsgs =
              lastRenderedState &&
              String(lastRenderedState.activeConversationId || '').trim().toLowerCase() ===
                String(targetConvId || '').trim().toLowerCase() &&
              Array.isArray(lastRenderedState.messages)
                ? lastRenderedState.messages
                : [];
            const alreadyInHistory = activeMsgs.some((m) => {
              const mRef = extractGatewayRef(m && m.content);
              if (mRef && mRef === normKey) return true;
              return normalizeGatewayKey(m && m.content) === normKey;
            });
            if (normKey && !alreadyInHistory && !convMap.has(normKey)) {
              convMap.set(normKey, displayErr);
            }
            if (lastRenderedState) {
              renderState(lastRenderedState);
            }
          }
        } else {
          showErrorBar(null);
        }
      } else if (msg.type === 'busy') {
        if (signInBtn) signInBtn.disabled = Boolean(msg.busy);
      } else if (msg.type === 'clearPastedPath' && typeof msg.text === 'string') {
        if (promptInput.value.trim() === msg.text.trim()) {
          promptInput.value = '';
          autoResizePromptInput();
          updateSendOrStopButton();
        }
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}

export class EmployeeAgentsQuickActionsProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'employeeAgents.launcherView';

  constructor(private readonly context: vscode.ExtensionContext) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    const nonce = crypto.randomBytes(16).toString('hex');
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri]
    };

    webviewView.webview.onDidReceiveMessage((raw) => {
      const msg = raw as { type?: string };
      if (msg?.type === 'openChat') {
        void vscode.commands.executeCommand('employeeAgents.openChat');
      } else if (msg?.type === 'sendActiveFile') {
        void vscode.commands.executeCommand('employeeAgents.sendActiveFile');
      } else if (msg?.type === 'openWeb') {
        void vscode.commands.executeCommand('employeeAgents.openWeb');
      }
    });

    webviewView.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webviewView.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    body {
      margin: 0;
      padding: 10px;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    button {
      width: 100%;
      padding: 7px 10px;
      border: none;
      border-radius: 6px;
      cursor: pointer;
      font-size: 12px;
      font-weight: 500;
      text-align: left;
      background: #00a884;
      color: #0b141a;
    }
    button:hover { background: #06cf9c; }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button:focus-visible { outline: 2px solid var(--vscode-focusBorder, #00a884); outline-offset: 1px; }
  </style>
</head>
<body>
  <button id="openChat" type="button">Open Squad Chat</button>
  <button id="sendFile" type="button" class="secondary">Send Active File to Chat</button>
  <button id="openWeb" type="button" class="secondary">Open Web Workspace</button>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('openChat').addEventListener('click', () => vscode.postMessage({ type: 'openChat' }));
    document.getElementById('sendFile').addEventListener('click', () => vscode.postMessage({ type: 'sendActiveFile' }));
    document.getElementById('openWeb').addEventListener('click', () => vscode.postMessage({ type: 'openWeb' }));
  </script>
</body>
</html>`;
  }
}
