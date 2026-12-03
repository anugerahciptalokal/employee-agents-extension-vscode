# Employee Agents for VS Code & Antigravity IDE

Collaborate with your persistent **Employee Agents** AI teammates directly inside Visual Studio Code and Antigravity IDE.

## Features

- **Squad Chat Sidebar**: Chat with your Cloud Workspace agents and channels without leaving your editor.
- **Editor Context Sharing**: Right-click any selection or open file to send exact file paths and line ranges to your agent.
- **Level 2 Local Workspace Bridge**: Let agents read and search your workspace automatically, while file edits and terminal commands require your explicit Approve or Reject confirmation.
- **Remote Mobile Control**: Keep your IDE open on your laptop and approve edits or run commands remotely from the Employee Agents mobile app.
- **Zero Local Database Setup**: Powered by your Employee Agents Cloud Workspace (`https://employee-agents.com`).

## Getting Started

1. Install this extension in Visual Studio Code or Antigravity IDE.
2. Click the **Employee Agents** icon in your Activity Bar.
3. Open **Settings > Linked Devices** in your web workspace at [employee-agents.com](https://employee-agents.com) and copy your 6-character Pairing PIN Code.
4. Paste the PIN Code into the sidebar and click **Connect**.

## Documentation & Support

- IDE Guide: [https://employee-agents.com/docs/ide](https://employee-agents.com/docs/ide)
- Support: [https://employee-agents.com/support](https://employee-agents.com/support)

## Self-Hosted Server

By default, the extension connects to `https://employee-agents.com`. To connect to your own self-hosted Employee Agents Engine, open VS Code Settings and update:

- `employeeAgents.serverUrl`: your server URL (e.g. `http://localhost:4100` or `https://your-domain.com`)

## Development & Building from Source

```bash
npm install
npm run typecheck
npm test
npm run package:vsix
```

The packaged extension will be created at `dist/employee-agents-extension.vsix`. You can install it locally via:

```bash
code --install-extension dist/employee-agents-extension.vsix
```

## License

MIT — see [LICENSE](./LICENSE).
