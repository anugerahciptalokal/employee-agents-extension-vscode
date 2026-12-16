declare module 'vscode' {
  export interface Disposable {
    dispose(): void;
  }

  export interface SecretStorage {
    get(key: string): Thenable<string | undefined>;
    store(key: string, value: string): Thenable<void>;
    delete(key: string): Thenable<void>;
  }

  export interface Memento {
    keys(): readonly string[];
    get<T>(key: string): T | undefined;
    get<T>(key: string, defaultValue: T): T;
    update(key: string, value: unknown): Thenable<void>;
  }

  export interface Uri {
    readonly fsPath: string;
    readonly scheme: string;
    toString(): string;
  }

  export namespace Uri {
    export function parse(value: string): Uri;
    export function file(path: string): Uri;
    export function joinPath(base: Uri, ...pathSegments: string[]): Uri;
  }

  export interface ExtensionContext {
    readonly extensionUri: Uri;
    readonly secrets: SecretStorage;
    readonly globalState: Memento;
    readonly subscriptions: Disposable[];
  }

  export interface Webview {
    options: {
      enableScripts?: boolean;
      localResourceRoots?: readonly Uri[];
    };
    html: string;
    readonly cspSource: string;
    postMessage(message: unknown): Thenable<boolean>;
    onDidReceiveMessage(listener: (message: unknown) => void): Disposable;
  }

  export interface ViewBadge {
    readonly tooltip: string;
    readonly value: number;
  }

  export interface WebviewView {
    readonly webview: Webview;
    badge?: ViewBadge;
    show(preserveFocus?: boolean): void;
    onDidDispose(listener: () => void): Disposable;
  }

  export interface WebviewViewProvider {
    resolveWebviewView(webviewView: WebviewView): void | Thenable<void>;
  }

  export interface Position {
    readonly line: number;
    readonly character: number;
  }

  export interface Selection {
    readonly isEmpty: boolean;
    readonly start: Position;
    readonly end: Position;
  }

  export interface TextDocument {
    readonly uri: Uri;
    readonly languageId: string;
    readonly lineCount: number;
    getText(range?: Selection): string;
  }

  export interface TextEditor {
    readonly document: TextDocument;
    readonly selection: Selection;
  }

  export enum ConfigurationTarget {
    Global = 1,
    Workspace = 2,
    WorkspaceFolder = 3
  }

  export interface WorkspaceConfiguration {
    get<T>(section: string, defaultValue?: T): T;
    update(
      section: string,
      value: unknown,
      configurationTarget?: ConfigurationTarget | boolean
    ): Thenable<void>;
  }

  export namespace window {
    export const activeTextEditor: TextEditor | undefined;
    export function registerWebviewViewProvider(
      viewId: string,
      provider: WebviewViewProvider,
      options?: { webviewOptions?: { retainContextWhenHidden?: boolean } }
    ): Disposable;
    export function showInformationMessage(message: string): Thenable<string | undefined>;
    export function showWarningMessage(message: string): Thenable<string | undefined>;
    export function showErrorMessage(message: string): Thenable<string | undefined>;
  }

  export interface WorkspaceFolder {
    readonly uri: Uri;
    readonly name: string;
  }

  export namespace workspace {
    export const workspaceFolders: readonly WorkspaceFolder[] | undefined;
    export function onDidChangeWorkspaceFolders(listener: () => void): Disposable;
    export function onDidChangeConfiguration(
      listener: (e: { affectsConfiguration(section: string): boolean }) => void
    ): Disposable;
    export function getConfiguration(section?: string): WorkspaceConfiguration;
    export function asRelativePath(pathOrUri: string | Uri, includeWorkspaceFolder?: boolean): string;
  }

  export namespace commands {
    export function registerCommand(
      command: string,
      callback: (...args: unknown[]) => unknown
    ): Disposable;
    export function executeCommand<T = unknown>(command: string, ...rest: unknown[]): Thenable<T>;
  }

  export interface Clipboard {
    readText(): Thenable<string>;
    writeText(value: string): Thenable<void>;
  }

  export namespace env {
    export const appName: string;
    export const clipboard: Clipboard;
    export function openExternal(target: Uri): Thenable<boolean>;
  }
}
