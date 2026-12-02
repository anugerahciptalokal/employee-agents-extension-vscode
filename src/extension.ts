import * as vscode from 'vscode';
import {
  EmployeeAgentsQuickActionsProvider,
  EmployeeAgentsSidebarProvider
} from './sidebar-provider';

const MAX_ATTACHED_CHARS = 24_000;

export function activate(context: vscode.ExtensionContext): void {
  const sidebarProvider = new EmployeeAgentsSidebarProvider(context);
  const quickActionsProvider = new EmployeeAgentsQuickActionsProvider(context);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      EmployeeAgentsSidebarProvider.viewType,
      sidebarProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    ),
    vscode.window.registerWebviewViewProvider(
      EmployeeAgentsQuickActionsProvider.viewType,
      quickActionsProvider
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('employeeAgents.openChat', async () => {
      await vscode.commands.executeCommand('employeeAgents.chatView.focus');
    }),
    vscode.commands.registerCommand('employeeAgents.openChatUpdate', async () => {
      await vscode.commands.executeCommand('employeeAgents.chatView.focus');
    })
  );

  void vscode.commands.executeCommand('setContext', 'employeeAgents.hasUpdate', false);
  sidebarProvider.startUpdateWatcher();

  context.subscriptions.push(
    vscode.commands.registerCommand('employeeAgents.sendSelection', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        void vscode.window.showInformationMessage('Select code in the editor first.');
        return;
      }
      const relativePath = vscode.workspace.asRelativePath(editor.document.uri, false);
      const selectedText = editor.document.getText(editor.selection).slice(0, MAX_ATTACHED_CHARS);
      await sidebarProvider.attachCodeContext({
        relativePath,
        languageId: editor.document.languageId,
        startLine: editor.selection.start.line + 1,
        endLine: editor.selection.end.line + 1,
        code: selectedText
      });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('employeeAgents.sendActiveFile', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('Open a file in the editor first.');
        return;
      }
      const relativePath = vscode.workspace.asRelativePath(editor.document.uri, false);
      const text = editor.document.getText().slice(0, MAX_ATTACHED_CHARS);
      await sidebarProvider.attachCodeContext({
        relativePath,
        languageId: editor.document.languageId,
        startLine: 1,
        endLine: editor.document.lineCount,
        code: text
      });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('employeeAgents.openWeb', async () => {
      const url = sidebarProvider.getConfiguredServerUrl();
      await vscode.env.openExternal(vscode.Uri.parse(url));
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('employeeAgents.signOut', async () => {
      await sidebarProvider.signOut();
      void vscode.window.showInformationMessage('Disconnected from Employee Agents.');
    })
  );

  context.subscriptions.push({
    dispose: () => sidebarProvider.dispose()
  });
}

export function deactivate(): void {
  // Subscriptions are disposed automatically by the IDE host.
}
