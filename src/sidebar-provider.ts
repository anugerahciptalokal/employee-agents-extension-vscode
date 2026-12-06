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
  type IdeWorkspaceSnapshot,
  cancelChatGeneration,
  cancelQueuedMessage,
  classifyWsSyncAction,
  compareSemver,
  computeReconnectDelayMs,
  fetchCloudWorkspaces,
  fetchConversationMessages,
  fetchExtensionUpdateMeta,
  fetchWorkspaceSnapshot,
  formatCodeContextMessage,
  hasExtensionUpdateIndicator,
  isTransientHttpStatus,
  lookupConversationState,
  normalizeServerUrl,
  pairWithServer,
  pollBrowserAuth,
  resolveRestoredWorkspaceConfirmed,
  resolveToolApproval,
  revokeDevice,
  sendChatMessage,
  shouldPromptWorkspacePicker,
  shouldTriggerAutoInstallUpdate,
  startBrowserAuth,
  switchCloudWorkspace,
  toIdeWsUrl,
  toWorkspaceWsUrl,
  uploadChatAttachment
} from './client';
import {
  defaultIdeProcessManager,
  executeIdeTool,
  resolvePastedFilePath,
  type RunningIdeProcessInfo
} from './ide-executor';

const SESSION_SECRET_KEY = 'employeeAgents.ide.session.v1';
const SESSION_BACKUP_STATE_KEY = 'employeeAgents.ide.session.backup.v1';
const APPROVAL_MODE_SECRET_KEY = 'employeeAgents.ide.approvalMode.v1';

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
  | { type: 'startBrowserLogin' }
  | { type: 'checkUpdate' }
  | { type: 'installUpdate' }
  | { type: 'reloadWindow' }
  | { type: 'openWeb' }
  | { type: 'openUrl'; url: string }
  | { type: 'signOut' }
  | { type: 'refresh' }
  | { type: 'selectConversation'; conversationId: string; conversationType: 'agent' | 'channel' }
  | { type: 'sendMessage'; text: string }
  | { type: 'cancelGeneration' }
  | { type: 'cancelQueued'; messageId: string }
  | { type: 'attachActiveFile' }
  | { type: 'clearContext' }
  | { type: 'removePendingImage'; id: string }
  | { type: 'loadImagePreview'; requestId: string; url: string }
  | { type: 'pasteFile'; fileName: string; content: string; languageId?: string }
  | { type: 'pasteImage'; fileName: string; mimeType: string; dataUrl: string }
  | { type: 'pasteProbe'; text?: string }
  | { type: 'setAutoUpdate'; enabled: boolean }
  | { type: 'selectWorkspace'; workspaceId: string }
  | { type: 'refreshWorkspaces' }
  | { type: 'copyText'; text: string }
  | { type: 'stopProcess'; processId: string }
  | { type: 'setApprovalMode'; mode: IdeApprovalMode }
  | { type: 'resolveApproval'; approvalId: string; approved: boolean };

interface PendingApprovalItem {
  approvalId: string;
  conversationId: string;
  toolName: string;
  reason?: string;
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
  private pendingImages: Array<{
    id: string;
    name: string;
    mimeType: string;
    relativePath: string;
    size?: number;
    dataUrl?: string;
  }> = [];
  private imageDataUrlCache = new Map<string, string>();
  private approvalMode: IdeApprovalMode = 'ask';
  private pendingApprovals: PendingApprovalItem[] = [];
  private pendingQuestion: {
    questionId?: string;
    conversationId: string;
    question: string;
    options: Array<{ label: string; description?: string }>;
    allowCustom?: boolean;
  } | null = null;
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

  public async attachCodeContext(ctx: PendingContext): Promise<void> {
    this.pendingContext = ctx;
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
    this.pendingContext = null;
    this.pendingImages = [];
    this.imageDataUrlCache.clear();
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
              ? 'Employee Agents updated — reload window to apply'
              : `Employee Agents update available: v${this.updateStatus.availableVersion}`
          }
        : undefined;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.stopBrowserAuthPolling();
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
      if (needsSwitch || !this.snapshot) {
        this.activeConversationId = null;
        this.snapshot = null;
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
        await this.loadCloudWorkspaces();
        await this.syncWorkspace();
        const wsClosed = !this.ws || this.ws.readyState !== WebSocket.OPEN;
        const ideWsClosed = !this.ideWs || this.ideWs.readyState !== WebSocket.OPEN;
        if (this.session && (wsClosed || ideWsClosed)) {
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
        if (this.activeConversationId !== msg.conversationId) {
          this.pendingContext = null;
          this.pendingImages = [];
        }
        this.activeConversationId = msg.conversationId;
        this.activeConversationType = msg.conversationType;
        this.pushState();
        await this.syncActiveConversationMessages();
        return;
      }

      case 'attachActiveFile': {
        await vscode.commands.executeCommand('employeeAgents.sendActiveFile');
        return;
      }

      case 'clearContext': {
        this.pendingContext = null;
        this.pendingImages = [];
        this.pushState();
        return;
      }

      case 'removePendingImage': {
        this.pendingImages = this.pendingImages.filter((img) => img.id !== msg.id);
        this.pushState();
        return;
      }

      case 'loadImagePreview': {
        if (!this.session || !msg.url || !msg.requestId) return;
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
            headers: { 'X-Device-Id': this.session.deviceId }
          });
          if (!res.ok) return;
          const contentType = res.headers.get('content-type') || 'image/png';
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length === 0 || buf.length > 12 * 1024 * 1024) return;
          const dataUrl = `data:${contentType.split(';')[0].trim()};base64,${buf.toString('base64')}`;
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

      case 'pasteImage': {
        if (!this.session || !this.activeConversationId) {
          this.postError('Connect and select a conversation before attaching images.');
          return;
        }
        try {
          const uploaded = await uploadChatAttachment(this.session, {
            conversationId: this.activeConversationId,
            fileName: msg.fileName || 'image.png',
            mimeType: msg.mimeType || 'image/png',
            dataUrl: msg.dataUrl
          });
          if (uploaded.relativePath && msg.dataUrl) {
            const cachedUrl = `${normalizeServerUrl(this.session.serverUrl)}/api/attachments/file?path=${encodeURIComponent(uploaded.relativePath)}`;
            this.imageDataUrlCache.set(cachedUrl, msg.dataUrl);
          }
          this.pendingImages = [
            ...this.pendingImages,
            { ...uploaded, dataUrl: msg.dataUrl }
          ];
          this.postError(null);
          this.pushState();
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Failed to upload image.');
        }
        return;
      }

      case 'pasteFile': {
        const fileName = (msg.fileName || 'pasted-file.txt').trim();
        const rawContent = typeof msg.content === 'string' ? msg.content : '';
        const ext = path.extname(fileName).replace(/^\./, '').toLowerCase();
        this.pendingContext = {
          relativePath: fileName,
          languageId: msg.languageId || ext || 'text',
          code: rawContent.slice(0, 24_000)
        };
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
          let code = '';
          if (stat.size <= 256 * 1024) {
            const buf = fs.readFileSync(resolved);
            const isBinary = buf.includes(0);
            code = isBinary
              ? `[Binary file: ${relPath}, ${stat.size} bytes]`
              : buf.toString('utf8').slice(0, 24_000);
          } else {
            code = `[File attached: ${relPath}, ${stat.size} bytes — truncated preview]\n${fs
              .readFileSync(resolved, 'utf8')
              .slice(0, 12_000)}`;
          }
          this.pendingContext = {
            relativePath: relPath,
            languageId: ext || 'text',
            code
          };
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

      case 'resolveApproval': {
        if (!this.session || !msg.approvalId) return;
        try {
          await resolveToolApproval(this.session, msg.approvalId, Boolean(msg.approved));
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
        if (!this.session || !this.activeConversationId) return;
        try {
          await cancelChatGeneration(this.session, this.activeConversationId);
          await this.syncWorkspace();
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Failed to cancel generation.');
        }
        return;
      }

      case 'cancelQueued': {
        if (!this.session || !this.activeConversationId || !msg.messageId) return;
        try {
          await cancelQueuedMessage(this.session, this.activeConversationId, msg.messageId);
          await this.syncWorkspace();
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Failed to cancel queued message.');
        }
        return;
      }

      case 'sendMessage': {
        if (!this.session || !this.activeConversationId) return;
        const trimmed = (msg.text || '').trim();
        const uploadedImages = [...this.pendingImages];
        if (!trimmed && !this.pendingContext && uploadedImages.length === 0) return;
        this.pendingQuestion = null;

        let finalContent = trimmed;
        if (this.pendingContext && this.pendingContext.languageId !== 'image') {
          const ctxInput: CodeContextInput = {
            ...this.pendingContext,
            userPrompt: trimmed
          };
          finalContent = formatCodeContextMessage(ctxInput);
        }
        this.pendingContext = null;
        this.pendingImages = [];

        const convId = this.activeConversationId;
        const convType = this.activeConversationType;
        const serverAttachments = uploadedImages.map((img) => ({
          id: img.id,
          name: img.name,
          mimeType: img.mimeType,
          relativePath: img.relativePath,
          size: img.size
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
                  attachmentPath: uploadedImages[0]?.relativePath,
                  attachments: uploadedImages.map((img) => ({
                    fileName: img.name,
                    mimeType: img.mimeType,
                    relativePath: img.relativePath,
                    apiUrl: img.dataUrl || `/api/attachments/file?path=${encodeURIComponent(img.relativePath)}`
                  })),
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
          await sendChatMessage(this.session, {
            conversationId: convId,
            conversationType: convType,
            content: finalContent,
            attachmentPath: uploadedImages[0]?.relativePath,
            visionAttachmentPath: uploadedImages[0]?.relativePath,
            attachments: serverAttachments
          });
          this.postError(null);
          await this.syncWorkspace();
        } catch (err) {
          this.postError(err instanceof Error ? err.message : 'Failed to send message.');
          await this.syncWorkspace();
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

  private async syncWorkspace(): Promise<void> {
    if (!this.session) return;
    if (this.syncInFlight) {
      this.syncPending = true;
      return;
    }
    this.syncInFlight = true;
    const seq = ++this.syncSeq;
    const session = this.session;
    try {
      const next = await fetchWorkspaceSnapshot(session);
      if (seq !== this.syncSeq || this.session !== session) {
        return;
      }
      const prevMessages = this.snapshot?.messagesByConversation || {};
      next.messagesByConversation = {
        ...prevMessages,
        ...next.messagesByConversation
      };
      this.snapshot = next;
      if (!this.activeConversationId) {
        if (next.agents.length > 0) {
          this.activeConversationId = next.agents[0].id;
          this.activeConversationType = 'agent';
        } else if (next.channels.length > 0) {
          this.activeConversationId = next.channels[0].id;
          this.activeConversationType = 'channel';
        }
      }
      await this.syncActiveConversationMessages(seq);
      if (seq !== this.syncSeq || this.session !== session) {
        return;
      }
      this.postError(null);
      this.pushState();
    } catch (err) {
      if (seq !== this.syncSeq || this.session !== session) {
        return;
      }
      const status = (err as Error & { status?: number }).status;
      if (status === 401 || status === 403) {
        await this.signOut();
        this.postError('Device session expired or revoked. Please pair again.');
      } else if (isTransientHttpStatus(status)) {
        this.postError('Server is restarting — reconnecting automatically...');
      } else if ((err as Error)?.name !== 'AbortError') {
        this.postError(err instanceof Error ? err.message : 'Failed to sync workspace.');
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
    if (!this.session || !this.activeConversationId) return;
    const convId = this.activeConversationId;
    try {
      const messages = await fetchConversationMessages(this.session, convId, 50);
      if (expectedSeq !== undefined && expectedSeq !== this.syncSeq) {
        return;
      }
      if (messages && this.snapshot) {
        this.snapshot = {
          ...this.snapshot,
          messagesByConversation: {
            ...this.snapshot.messagesByConversation,
            [convId]: messages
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
    if (!this.session || this.disposed) return;

    const generation = this.liveSyncGeneration;
    const session = this.session;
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
              conversationId?: string;
              questionId?: string;
              question?: string;
              options?: Array<{ label: string; description?: string }>;
              allowCustom?: boolean;
              data?: {
                approvalId?: string;
                conversationId?: string;
                toolName?: string;
                reason?: string;
                questionId?: string;
                question?: string;
                options?: Array<{ label: string; description?: string }>;
                allowCustom?: boolean;
              };
            };
            if (parsed.type === 'tool:approval_request' && parsed.data?.approvalId) {
              const id = String(parsed.data.approvalId);
              if (!this.pendingApprovals.some((a) => a.approvalId === id)) {
                this.pendingApprovals.push({
                  approvalId: id,
                  conversationId: String(parsed.data.conversationId || ''),
                  toolName: String(parsed.data.toolName || 'tool'),
                  reason: typeof parsed.data.reason === 'string' ? parsed.data.reason : undefined
                });
                this.pushState();
              }
              return;
            }
            if (parsed.type === 'tool:approval_resolved' && parsed.data?.approvalId) {
              const id = String(parsed.data.approvalId);
              this.pendingApprovals = this.pendingApprovals.filter((a) => a.approvalId !== id);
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
                  allowCustom: qPayload.allowCustom !== false
                };
                this.pushState();
              }
              return;
            }
            if (parsed.type === 'turn:done') {
              const doneConvId = String(parsed.data?.conversationId || parsed.conversationId || '').trim();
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
            const syncAction = classifyWsSyncAction(parsed.type);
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
          this.postError('Server connection interrupted — reconnecting automatically...');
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
      };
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
            throw new Error(`Folder not found: ${resolvedPath}`);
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

  private pushState(): void {
    if (!this.view) return;
    const convId = this.activeConversationId;
    const messages =
      convId && this.snapshot ? this.snapshot.messagesByConversation[convId] || [] : [];
    const isGenerating = Boolean(
      lookupConversationState(this.snapshot?.generatingConversations, convId)
    );
    const activeThinking =
      lookupConversationState(this.snapshot?.thinkingByConversation, convId) || null;
    const queuedMessages =
      lookupConversationState(this.snapshot?.queuedMessagesByConversation, convId) || [];

    const needsWorkspaceSelection = shouldPromptWorkspacePicker({
      workspaces: this.cloudWorkspaces,
      hasConfirmedWorkspace: this.workspaceConfirmed
    });

    void this.view.webview.postMessage({
      type: 'state',
      paired: Boolean(this.session),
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
      serverUrl: this.session?.serverUrl || this.getConfiguredServerUrl(),
      agents: this.snapshot?.agents || [],
      channels: this.snapshot?.channels || [],
      activeConversationId: convId,
      activeConversationType: this.activeConversationType,
      messages,
      isGenerating,
      approvalMode: this.approvalMode,
      thinking: activeThinking,
      queuedMessages,
      pendingApprovals: this.pendingApprovals,
      pendingQuestion:
        this.pendingQuestion &&
        (!this.pendingQuestion.conversationId ||
          this.pendingQuestion.conversationId === this.activeConversationId)
          ? this.pendingQuestion
          : null,
      runningProcesses: defaultIdeProcessManager.listRunning(),
      pendingImages: this.pendingImages.map((img) => ({
        id: img.id,
        name: img.name,
        dataUrl: img.dataUrl || ''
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

  private postError(message: string | null): void {
    if (!this.view) return;
    void this.view.webview.postMessage({ type: 'error', message });
  }

  private postBusy(busy: boolean): void {
    if (!this.view) return;
    void this.view.webview.postMessage({ type: 'busy', busy });
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('hex');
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
      color: #00a884;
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
      opacity: 0.8;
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
    .msg {
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 12.5px;
      line-height: 1.5;
      min-width: 0;
      white-space: pre-wrap;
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
    .msg-sender {
      font-size: 11px;
      font-weight: 600;
      margin-bottom: 4px;
      color: var(--vscode-descriptionForeground);
    }
    .msg.user .msg-sender {
      color: var(--ea-accent-text, #00a884);
    }
    .msg pre {
      margin: 8px 0;
      padding: 9px 10px;
      border-radius: 6px;
      background: var(--vscode-textCodeBlock-background);
      border: 1px solid var(--vscode-panel-border);
      max-width: 100%;
      overflow-x: auto;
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
    .iq-opt-label {
      font-size: 12px;
      font-weight: 600;
    }
    .iq-opt-desc {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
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
      justify-content: flex-end;
      padding: 3px 6px;
      border-bottom: 1px solid var(--vscode-panel-border);
      background: rgba(255, 255, 255, 0.03);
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
      color: #00a884;
      font-size: 12px;
      font-weight: 700;
      flex-shrink: 0;
      margin-top: 2px;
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
      <p>Sign in with your browser in one click, or enter a 6-character Pairing PIN Code from <strong>Settings &gt; Linked Devices</strong>.</p>
      <div class="pairing-card">
        <button id="browserLoginBtn" class="btn">Sign in with Browser</button>
        <div id="browserLoginHint" style="display:none; font-size:11.5px; color:#00a884; text-align:center;">Waiting for approval in browser...</div>
        <div style="display:flex; align-items:center; gap:8px; margin:2px 0; color:var(--vscode-descriptionForeground); font-size:11px;">
          <span style="flex:1; height:1px; background:var(--vscode-panel-border);"></span>
          <span>or pairing code</span>
          <span style="flex:1; height:1px; background:var(--vscode-panel-border);"></span>
        </div>
        <input id="pinInput" class="input" type="text" placeholder="PAIRING CODE" maxlength="16" />
        <button id="pairBtn" class="btn btn-secondary">Connect with Code</button>
      </div>
      <div id="serverHint" class="server-pill"></div>
      <div id="versionHint" class="server-pill" style="margin-top:-8px; opacity:0.65;"></div>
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
            <label class="settings-meta-row" style="cursor:pointer; margin-top:2px;">
              <span class="settings-meta-label">Auto-update extension</span>
              <input id="settingsAutoUpdateToggle" type="checkbox" style="accent-color:#00a884; cursor:pointer;" />
            </label>
            <div class="settings-divider"></div>
            <div id="settingsUpdateMsg" style="display:none; font-size:11px; color:#00a884; padding:0 2px;"></div>
            <button id="settingsCheckUpdateBtn" type="button" class="settings-action-btn">Check for updates</button>
            <button id="settingsInstallUpdateBtn" type="button" class="settings-action-btn" style="display:none; color:#00a884; font-weight:600;">Update now</button>
            <button id="settingsReloadBtn" type="button" class="settings-action-btn" style="display:none; color:#00a884; font-weight:600;">Reload window to apply</button>
            <div class="settings-divider"></div>
            <button id="settingsSignOutBtn" type="button" class="settings-action-btn danger">Disconnect device</button>
          </div>
          <div id="settingsAboutView" style="display:none; flex-direction:column; gap:8px;">
            <button id="settingsBackFromAboutBtn" type="button" class="settings-action-btn" style="padding:2px 4px; font-size:11px; color:var(--vscode-descriptionForeground);">&lsaquo; Back</button>
            <div style="font-size:12.5px; font-weight:600; color:var(--vscode-foreground);">Employee Agents</div>
            <div style="font-size:11.5px; line-height:1.45; color:var(--vscode-descriptionForeground);">
              AI workspace platform for organizing and collaborating with persistent AI teammates across web, desktop, mobile, and your IDE.
            </div>
            <button id="settingsVisitAboutBtn" type="button" class="settings-action-btn" style="color:#00a884; font-weight:500;">Visit About Us &rarr;</button>
          </div>
        </div>
      </div>

      <div id="messages" class="messages"></div>

      <div id="approvalsBox" style="display:none; padding:8px 10px; border-top:1px solid var(--vscode-panel-border); flex-direction:column; gap:6px;"></div>

      <div id="thinkingPanel" class="thinking-panel"></div>

      <div id="queueBox" class="queue-box"></div>

      <div id="runningProcessesBar" class="running-bar"></div>

      <div id="contextChip" class="context-chip">
        <span id="contextLabel"></span>
        <button id="clearContextBtn" type="button" class="icon-btn" style="width:24px; height:24px;" title="Remove attachment" aria-label="Remove attachment">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>

      <div class="composer-wrap">
        <div class="composer-box">
          <div id="pendingImagesBar" class="pending-images-bar"></div>
          <textarea id="promptInput" rows="1" placeholder="Ask your teammate..." aria-label="Message input"></textarea>
          <div class="composer-actions">
            <div class="composer-left">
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
              <input id="fileUploadInput" type="file" style="display:none;" />
              <button id="attachFileBtn" type="button" class="attach-btn" title="Upload image or file" aria-label="Upload image or file">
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
    const versionHint = document.getElementById('versionHint');
    const pinInput = document.getElementById('pinInput');
    const pairBtn = document.getElementById('pairBtn');
    const browserLoginBtn = document.getElementById('browserLoginBtn');
    const browserLoginHint = document.getElementById('browserLoginHint');
    const convSelect = document.getElementById('convSelect');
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
    const settingsBackFromInfoBtn = document.getElementById('settingsBackFromInfoBtn');
    const settingsBackFromAboutBtn = document.getElementById('settingsBackFromAboutBtn');
    const settingsVisitAboutBtn = document.getElementById('settingsVisitAboutBtn');
    const settingsVersion = document.getElementById('settingsVersion');
    const settingsServer = document.getElementById('settingsServer');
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
    const contextChip = document.getElementById('contextChip');
    const contextLabel = document.getElementById('contextLabel');
    const clearContextBtn = document.getElementById('clearContextBtn');
    const composerBox = document.querySelector('.composer-box');
    const pendingImagesBar = document.getElementById('pendingImagesBar');
    const promptInput = document.getElementById('promptInput');
    const fileUploadInput = document.getElementById('fileUploadInput');
    const attachFileBtn = document.getElementById('attachFileBtn');
    const modeToggleBtn = document.getElementById('modeToggleBtn');
    const modePopover = document.getElementById('modePopover');
    const modeLabel = document.getElementById('modeLabel');
    const sendBtn = document.getElementById('sendBtn');
    const imageLightbox = document.getElementById('imageLightbox');
    const imageLightboxImg = document.getElementById('imageLightboxImg');
    const imageLightboxTitle = document.getElementById('imageLightboxTitle');
    const imageLightboxClose = document.getElementById('imageLightboxClose');

    function openImageLightbox(src, title) {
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
        modePopover.classList.toggle('open');
      });
      document.addEventListener('click', () => {
        modePopover.classList.remove('open');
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

    bindInteractiveMascot(pairingMascot, pairingEyesGroup, pinInput);

    let latestState = null;
    let thinkingCollapsed = false;
    let lastRenderedConvId = '';
    let lastRenderedMessagesKey = '';
    let imagePreviewSeq = 0;
    const pendingImagePreviewElements = new Map();
    const loadedImageDataUrls = new Map();

    pairBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'pair', pinCode: pinInput.value });
    });
    if (browserLoginBtn) {
      browserLoginBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'startBrowserLogin' });
      });
    }
    pinInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        vscode.postMessage({ type: 'pair', pinCode: pinInput.value });
      }
    });
    openWebBtn.addEventListener('click', () => vscode.postMessage({ type: 'openWeb' }));
    function showSettingsTab(tab) {
      if (settingsMenuView) settingsMenuView.style.display = tab === 'menu' ? 'flex' : 'none';
      if (settingsWorkspacesView) settingsWorkspacesView.style.display = tab === 'workspaces' ? 'flex' : 'none';
      if (settingsInfoView) settingsInfoView.style.display = tab === 'info' ? 'flex' : 'none';
      if (settingsAboutView) settingsAboutView.style.display = tab === 'about' ? 'flex' : 'none';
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
    attachFileBtn.addEventListener('click', () => {
      if (fileUploadInput) {
        fileUploadInput.value = '';
        fileUploadInput.click();
      } else {
        vscode.postMessage({ type: 'attachActiveFile' });
      }
    });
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

    function updateSendOrStopButton() {
      const hasPendingImages = Boolean(latestState && Array.isArray(latestState.pendingImages) && latestState.pendingImages.length > 0);
      const hasInput = Boolean(promptInput.value.trim()) || Boolean(latestState && latestState.pendingContext) || hasPendingImages;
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
      const hasPendingImages = Boolean(latestState && Array.isArray(latestState.pendingImages) && latestState.pendingImages.length > 0);
      const hasInput = Boolean(text.trim()) || Boolean(latestState && latestState.pendingContext) || hasPendingImages;
      if (!hasInput) {
        if (latestState && latestState.isGenerating) {
          vscode.postMessage({ type: 'cancelGeneration' });
        }
        return;
      }
      promptInput.value = '';
      autoResizePromptInput();
      updateSendOrStopButton();
      vscode.postMessage({ type: 'sendMessage', text });
    }

    sendBtn.addEventListener('click', submitPrompt);
    promptInput.addEventListener('input', () => {
      autoResizePromptInput();
      updateSendOrStopButton();
    });
    promptInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitPrompt();
      }
    });

    function readFileAndAttach(file) {
      if (!file) return;
      const isImg =
        (file.type && file.type.startsWith('image/')) ||
        /\\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name || '');
      if (isImg) {
        if (file.size > 10 * 1024 * 1024) {
          vscode.postMessage({
            type: 'pasteFile',
            fileName: file.name || 'image.png',
            content: '[Image too large to upload: ' + file.size + ' bytes]'
          });
          return;
        }
        const imgReader = new FileReader();
        imgReader.onload = () => {
          const dataUrl = typeof imgReader.result === 'string' ? imgReader.result : '';
          if (dataUrl) {
            vscode.postMessage({
              type: 'pasteImage',
              fileName: file.name || 'image.png',
              mimeType: file.type || 'image/png',
              dataUrl
            });
          }
        };
        imgReader.readAsDataURL(file);
        return;
      }
      if (file.size > 256 * 1024) {
        vscode.postMessage({
          type: 'pasteFile',
          fileName: file.name || 'pasted-file',
          content: '[File attached: ' + (file.name || 'file') + ', ' + file.size + ' bytes]'
        });
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const text = typeof reader.result === 'string' ? reader.result : '';
        vscode.postMessage({
          type: 'pasteFile',
          fileName: file.name || 'pasted-file.txt',
          content: text
        });
      };
      reader.readAsText(file);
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
      if (target && target.classList && target.classList.contains('code-copy-btn')) {
        const wrapper = target.closest('.code-block');
        const codeEl = wrapper ? wrapper.querySelector('code') : null;
        if (codeEl) {
          vscode.postMessage({ type: 'copyText', text: codeEl.textContent || '' });
          target.textContent = 'Copied';
          setTimeout(() => {
            target.textContent = 'Copy';
          }, 1500);
        }
      }
    });

    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }

    function formatMarkdown(text) {
      const escaped = escapeHtml(text);
      const blocks = [];
      const withPlaceholders = escaped.replace(/\`\`\`[a-zA-Z0-9_-]*\\n([\\s\\S]*?)\`\`\`/g, (_, code) => {
        const idx = blocks.length;
        blocks.push(
          '<div class="code-block"><div class="code-block-header"><button type="button" class="code-copy-btn">Copy</button></div><pre><code>' +
            code +
            '</code></pre></div>'
        );
        return '@@CODEBLOCK_' + idx + '@@';
      });
      let html = withPlaceholders
        .replace(/\`([^\`\\n]+)\`/g, '<code>$1</code>')
        .replace(/\\*\\*([^\\*\\n]+)\\*\\*/g, '<strong>$1</strong>');
      for (let i = 0; i < blocks.length; i++) {
        html = html.replace('@@CODEBLOCK_' + i + '@@', blocks[i]);
      }
      return html;
    }

    function renderState(state) {
      latestState = state;
      serverHint.textContent = 'Server: ' + state.serverUrl;
      if (versionHint) {
        versionHint.textContent = state.version ? 'v' + state.version : '';
      }
      if (settingsVersion) {
        settingsVersion.textContent = state.version ? 'v' + state.version : '-';
      }
      if (settingsServer) {
        settingsServer.textContent = String(state.serverUrl || '').replace('https://', '').replace('http://', '');
        settingsServer.title = state.serverUrl || '';
      }
      if (browserLoginBtn && browserLoginHint) {
        const pending = Boolean(state.browserAuthPending);
        browserLoginBtn.textContent = pending ? 'Waiting for browser...' : 'Sign in with Browser';
        browserLoginHint.style.display = pending ? 'block' : 'none';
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
          nameEl.style.color = isActive ? '#00a884' : 'var(--vscode-foreground)';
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
          right.style.color = isActive ? '#00a884' : 'var(--vscode-descriptionForeground)';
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

      const prevValue = (state.activeConversationType || 'agent') + '::' + (state.activeConversationId || '');
      convSelect.innerHTML = '';

      if (state.agents.length > 0) {
        const group = document.createElement('optgroup');
        group.label = 'Agents';
        for (const a of state.agents) {
          const opt = document.createElement('option');
          opt.value = 'agent::' + a.id;
          opt.textContent = a.role ? a.name + ' (' + a.role + ')' : a.name;
          group.appendChild(opt);
        }
        convSelect.appendChild(group);
      }

      if (state.channels.length > 0) {
        const group = document.createElement('optgroup');
        group.label = 'Channels';
        for (const c of state.channels) {
          const opt = document.createElement('option');
          opt.value = 'channel::' + c.id;
          opt.textContent = '#' + c.name;
          group.appendChild(opt);
        }
        convSelect.appendChild(group);
      }

      if (prevValue) {
        convSelect.value = prevValue;
      }

      const msgList = Array.isArray(state.messages) ? state.messages : [];
      const messagesKey =
        prevValue +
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
          .join('|');

      if (messagesKey !== lastRenderedMessagesKey) {
        const convChanged = prevValue !== lastRenderedConvId;
        const prevScrollTop = messagesEl.scrollTop;
        const distFromBottom =
          messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
        const wasAtBottom = lastRenderedMessagesKey === '' || distFromBottom <= 48;

        messagesEl.innerHTML = '';
        if (msgList.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'empty';
          empty.innerHTML =
            '${mascotSvg}' +
            '<div class="empty-title">What should we work on?</div>' +
            '<div class="empty-sub">Attach an active file, select code in your editor, or ask your teammate below.</div>';
          messagesEl.appendChild(empty);
        } else {
          for (const m of msgList) {
          const item = document.createElement('div');
          item.className = 'msg ' + (m.senderType === 'user' ? 'user' : 'agent');

          const sender = document.createElement('div');
          sender.className = 'msg-sender';
          sender.textContent = m.senderName || (m.senderType === 'user' ? 'You' : 'Agent');

          const body = document.createElement('div');
          body.innerHTML = formatMarkdown(m.content || '');

          item.appendChild(sender);

          const fileItems = Array.isArray(m.attachments) && m.attachments.length > 0
            ? m.attachments
            : m.attachmentPath
              ? [{ relativePath: m.attachmentPath, fileName: m.attachmentPath.split('/').pop() }]
              : [];
          if (fileItems.length > 0) {
            for (const f of fileItems) {
              const name = f.fileName || f.name || (f.relativePath ? f.relativePath.split('/').pop() : 'file');
              const isImg =
                (typeof f.mimeType === 'string' && f.mimeType.toLowerCase().startsWith('image/')) ||
                /\\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(name || f.relativePath || '');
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
                  imgEl.src = baseUrl;
                } else if (loadedImageDataUrls.has(baseUrl)) {
                  imgEl.src = loadedImageDataUrls.get(baseUrl);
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
                fBtn.textContent = 'Download: ' + (name || 'file');
                if (targetUrl) {
                  fBtn.addEventListener('click', () => {
                    vscode.postMessage({ type: 'openUrl', url: targetUrl });
                  });
                }
                item.appendChild(fBtn);
              }
            }
          }

          item.appendChild(body);

          const isLastMessage = m === msgList[msgList.length - 1];
          if (
            isLastMessage &&
            m.interactiveQuestion &&
            Array.isArray(m.interactiveQuestion.options) &&
            m.interactiveQuestion.options.length > 0
          ) {
            const iqCard = document.createElement('div');
            iqCard.className = 'iq-card';
            for (const opt of m.interactiveQuestion.options) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'iq-opt';
              const lbl = document.createElement('div');
              lbl.className = 'iq-opt-label';
              lbl.textContent = opt.label || '';
              btn.appendChild(lbl);
              if (opt.description) {
                const desc = document.createElement('div');
                desc.className = 'iq-opt-desc';
                desc.textContent = opt.description;
                btn.appendChild(desc);
              }
              btn.addEventListener('click', () => {
                vscode.postMessage({ type: 'sendMessage', text: opt.label || '' });
              });
              iqCard.appendChild(btn);
            }

            if (m.interactiveQuestion.allowCustom !== false) {
              const customRow = document.createElement('div');
              customRow.className = 'iq-custom-row';
              const customInput = document.createElement('input');
              customInput.type = 'text';
              customInput.className = 'iq-custom-input';
              customInput.placeholder = 'Write custom answer...';
              const customSend = document.createElement('button');
              customSend.type = 'button';
              customSend.className = 'btn btn-secondary';
              customSend.textContent = 'Send';

              const sendCustom = () => {
                const val = customInput.value.trim();
                if (!val) return;
                customInput.value = '';
                vscode.postMessage({ type: 'sendMessage', text: val });
              };
              customSend.addEventListener('click', sendCustom);
              customInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  sendCustom();
                }
              });

              customRow.appendChild(customInput);
              customRow.appendChild(customSend);
              iqCard.appendChild(customRow);
            }

            item.appendChild(iqCard);
          }

          messagesEl.appendChild(item);
          }
          const lastMsg = msgList[msgList.length - 1];
          const justSentByUser =
            !convChanged &&
            Boolean(lastMsg && lastMsg.senderType === 'user') &&
            lastRenderedMessagesKey !== '';
          if (convChanged || wasAtBottom || justSentByUser) {
            messagesEl.scrollTop = messagesEl.scrollHeight;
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
        const reasoning = t && typeof t.reasoningText === 'string' ? t.reasoningText.trim() : '';
        if (state.isGenerating && (steps.length > 0 || reasoning.length > 0)) {
          thinkingPanel.style.display = 'block';
          thinkingPanel.classList.toggle('collapsed', thinkingCollapsed);
          thinkingPanel.innerHTML = '';

          const headerBtn = document.createElement('button');
          headerBtn.type = 'button';
          headerBtn.className = 'thinking-header';
          headerBtn.addEventListener('click', () => {
            thinkingCollapsed = !thinkingCollapsed;
            thinkingPanel.classList.toggle('collapsed', thinkingCollapsed);
          });

          const left = document.createElement('div');
          left.className = 'thinking-header-left';
          left.innerHTML =
            '<svg class="thinking-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';

          const title = document.createElement('span');
          title.className = 'thinking-title';
          const latestStep = steps.length > 0 ? steps[steps.length - 1] : '';
          title.textContent = thinkingCollapsed && latestStep
            ? latestStep
            : (t.agentName || 'Agent') + ' is working';
          left.appendChild(title);
          headerBtn.appendChild(left);

          if (steps.length > 0) {
            const count = document.createElement('span');
            count.className = 'thinking-count';
            count.textContent = steps.length + (steps.length === 1 ? ' step' : ' steps');
            headerBtn.appendChild(count);
          }

          thinkingPanel.appendChild(headerBtn);

          const body = document.createElement('div');
          body.className = 'thinking-body';
          if (reasoning) {
            const r = document.createElement('div');
            r.className = 'thinking-reasoning';
            r.textContent = reasoning.slice(-360);
            body.appendChild(r);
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
        } else {
          thinkingPanel.style.display = 'none';
        }
      }

      approvalsBox.innerHTML = '';
      const hasApprovals = state.pendingApprovals && state.pendingApprovals.length > 0;
      const hasPendingQuestion =
        state.pendingQuestion &&
        Array.isArray(state.pendingQuestion.options) &&
        state.pendingQuestion.options.length > 0;
      if (hasApprovals || hasPendingQuestion) {
        approvalsBox.style.display = 'flex';
        if (hasApprovals) {
          for (const item of state.pendingApprovals) {
            const card = document.createElement('div');
            card.style.cssText = 'padding:6px 8px; border:1px solid var(--vscode-panel-border); border-radius:4px; background:var(--vscode-editor-background); display:flex; flex-direction:column; gap:6px; font-size:12px;';
            const title = document.createElement('div');
            title.textContent = 'Approve action: ' + item.toolName + (item.reason ? ' (' + item.reason + ')' : '');
            const actions = document.createElement('div');
            actions.className = 'row';
            const approveBtn = document.createElement('button');
            approveBtn.className = 'btn';
            approveBtn.textContent = 'Approve';
            approveBtn.addEventListener('click', () => {
              vscode.postMessage({ type: 'resolveApproval', approvalId: item.approvalId, approved: true });
            });
            const rejectBtn = document.createElement('button');
            rejectBtn.className = 'btn btn-secondary';
            rejectBtn.textContent = 'Reject';
            rejectBtn.addEventListener('click', () => {
              vscode.postMessage({ type: 'resolveApproval', approvalId: item.approvalId, approved: false });
            });
            actions.appendChild(approveBtn);
            actions.appendChild(rejectBtn);
            card.appendChild(title);
            card.appendChild(actions);
            approvalsBox.appendChild(card);
          }
        }
        if (hasPendingQuestion) {
          const q = state.pendingQuestion;
          const qCard = document.createElement('div');
          qCard.className = 'iq-card';
          if (q.question) {
            const qTitle = document.createElement('div');
            qTitle.style.cssText = 'font-size:12px; font-weight:600; margin-bottom:4px;';
            qTitle.textContent = q.question;
            qCard.appendChild(qTitle);
          }
          for (const opt of q.options) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'iq-opt';
            const lbl = document.createElement('div');
            lbl.className = 'iq-opt-label';
            lbl.textContent = opt.label || '';
            btn.appendChild(lbl);
            if (opt.description) {
              const desc = document.createElement('div');
              desc.className = 'iq-opt-desc';
              desc.textContent = opt.description;
              btn.appendChild(desc);
            }
            btn.addEventListener('click', () => {
              vscode.postMessage({ type: 'sendMessage', text: opt.label || '' });
            });
            qCard.appendChild(btn);
          }
          if (q.allowCustom !== false) {
            const customRow = document.createElement('div');
            customRow.className = 'iq-custom-row';
            const customInput = document.createElement('input');
            customInput.type = 'text';
            customInput.className = 'iq-custom-input';
            customInput.placeholder = 'Write custom answer...';
            const customSend = document.createElement('button');
            customSend.type = 'button';
            customSend.className = 'btn btn-secondary';
            customSend.textContent = 'Send';
            customSend.addEventListener('click', () => {
              const val = (customInput.value || '').trim();
              if (!val) return;
              vscode.postMessage({ type: 'sendMessage', text: val });
            });
            customRow.appendChild(customInput);
            customRow.appendChild(customSend);
            qCard.appendChild(customRow);
          }
          approvalsBox.appendChild(qCard);
        }
      } else {
        approvalsBox.style.display = 'none';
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
        if (imgs.length > 0) {
          pendingImagesBar.style.display = 'flex';
          pendingImagesBar.innerHTML = '';
          for (const img of imgs) {
            const wrap = document.createElement('div');
            wrap.className = 'pending-img-wrap';

            const thumb = document.createElement('img');
            thumb.className = 'pending-img-thumb';
            thumb.src = img.dataUrl || '';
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
        } else {
          pendingImagesBar.style.display = 'none';
          pendingImagesBar.innerHTML = '';
        }
      }

      if (state.pendingContext) {
        const lineInfo = state.pendingContext.startLine
          ? ' (L' + state.pendingContext.startLine + '-L' + state.pendingContext.endLine + ')'
          : '';
        contextLabel.textContent = state.pendingContext.relativePath + lineInfo;
        contextChip.style.display = 'flex';
      } else {
        contextChip.style.display = 'none';
      }
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'imagePreviewLoaded' && msg.requestId && msg.dataUrl) {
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
          errorBar.textContent = msg.message;
          errorBar.style.display = 'block';
        } else {
          errorBar.style.display = 'none';
        }
      } else if (msg.type === 'busy') {
        pairBtn.disabled = Boolean(msg.busy);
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
