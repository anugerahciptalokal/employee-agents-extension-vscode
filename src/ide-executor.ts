import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'out', '.next', '.data']);
const MAX_READ_BYTES = 128 * 1024;
const MAX_SEARCH_MATCHES = 40;
const DEV_SERVER_PATTERN =
  /\b(dev|serve|server|start|watch|preview|http\.server|uvicorn|gunicorn|flask|nodemon|vite|next|nuxt|astro|svelte|expo|runserver|ngrok|cloudflared)\b|php\s+-S|&\s*$|\bnohup\b/i;
const READY_URL_PATTERN =
  /(https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0):\d+|listening on|serving http|started server)/i;

export interface RunningIdeProcessInfo {
  id: string;
  command: string;
  pid?: number;
  startedAt: number;
}

interface TrackedProcessRecord extends RunningIdeProcessInfo {
  child: ChildProcess;
  livenessTimer?: ReturnType<typeof setInterval>;
}

export class IdeProcessManager {
  private readonly processes = new Map<string, TrackedProcessRecord>();
  private readonly listeners = new Set<(list: RunningIdeProcessInfo[]) => void>();

  public onChange(listener: (list: RunningIdeProcessInfo[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public listRunning(): RunningIdeProcessInfo[] {
    return Array.from(this.processes.values()).map((p) => ({
      id: p.id,
      command: p.command,
      pid: p.pid,
      startedAt: p.startedAt
    }));
  }

  public stopProcess(id: string): boolean {
    const rec = this.processes.get(id);
    if (!rec) return false;
    if (rec.livenessTimer) {
      clearInterval(rec.livenessTimer);
      rec.livenessTimer = undefined;
    }
    this.killChildTree(rec.child);
    this.processes.delete(id);
    this.notify();
    return true;
  }

  public stopAll(): void {
    for (const rec of this.processes.values()) {
      if (rec.livenessTimer) {
        clearInterval(rec.livenessTimer);
        rec.livenessTimer = undefined;
      }
      this.killChildTree(rec.child);
    }
    this.processes.clear();
    this.notify();
  }

  private isProcessGroupAlive(pid?: number): boolean {
    if (!pid || process.platform === 'win32') return false;
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return code === 'EPERM';
    }
  }

  public runCommand(
    rootPath: string,
    command: string,
    options?: { timeoutMs?: number; backgroundAfterMs?: number }
  ): Promise<unknown> {
    const id = `proc_${crypto.randomBytes(4).toString('hex')}`;
    const isLikelyDaemon = DEV_SERVER_PATTERN.test(command);
    const timeoutMs =
      typeof options?.timeoutMs === 'number' ? Math.min(options.timeoutMs, 120_000) : 30_000;
    const backgroundAfterMs =
      typeof options?.backgroundAfterMs === 'number'
        ? options.backgroundAfterMs
        : isLikelyDaemon
          ? 5_000
          : 0;

    return new Promise((resolve) => {
      const child = spawn(command, {
        cwd: rootPath,
        shell: true,
        detached: process.platform !== 'win32'
      });

      const rec: TrackedProcessRecord = {
        id,
        command,
        pid: child.pid,
        startedAt: Date.now(),
        child
      };
      this.processes.set(id, rec);
      this.notify();

      let stdout = '';
      let stderr = '';
      let settled = false;
      let bgTimer: ReturnType<typeof setTimeout> | null = null;
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (payload: unknown) => {
        if (settled) return;
        settled = true;
        if (bgTimer) clearTimeout(bgTimer);
        if (killTimer) clearTimeout(killTimer);
        resolve(payload);
      };

      const maybeBackgroundOnReady = () => {
        if (!settled && READY_URL_PATTERN.test(`${stdout}\n${stderr}`)) {
          finish({
            exitCode: null,
            background: true,
            processId: id,
            pid: child.pid,
            command,
            stdout: stdout.slice(0, 16_000),
            stderr: stderr.slice(0, 8_000)
          });
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > 32_000) stdout = stdout.slice(-16_000);
        maybeBackgroundOnReady();
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 16_000) stderr = stderr.slice(-8_000);
        maybeBackgroundOnReady();
      });

      child.on('exit', (code) => {
        // If the command backgrounded a child (e.g. `cmd &` or `nohup ... &`),
        // the outer shell exits immediately while the process group stays alive.
        // Keep it tracked in the Running bar until the group exits or user clicks Stop.
        if (this.processes.has(id) && this.isProcessGroupAlive(child.pid)) {
          if (!rec.livenessTimer) {
            rec.livenessTimer = setInterval(() => {
              if (!this.isProcessGroupAlive(child.pid)) {
                if (rec.livenessTimer) {
                  clearInterval(rec.livenessTimer);
                  rec.livenessTimer = undefined;
                }
                if (this.processes.delete(id)) {
                  this.notify();
                }
              }
            }, 2500);
          }
          finish({
            exitCode: typeof code === 'number' ? code : 0,
            background: true,
            processId: id,
            pid: child.pid,
            command,
            stdout: stdout.slice(0, 16_000),
            stderr: stderr.slice(0, 8_000)
          });
          return;
        }

        if (rec.livenessTimer) {
          clearInterval(rec.livenessTimer);
          rec.livenessTimer = undefined;
        }
        this.processes.delete(id);
        this.notify();
        finish({
          exitCode: typeof code === 'number' ? code : 0,
          background: false,
          stdout: stdout.slice(0, 16_000),
          stderr: stderr.slice(0, 8_000)
        });
      });

      child.on('error', (err) => {
        this.processes.delete(id);
        this.notify();
        finish({
          exitCode: 1,
          background: false,
          stdout: stdout.slice(0, 16_000),
          stderr: (stderr || err.message).slice(0, 8_000)
        });
      });

      if (backgroundAfterMs > 0) {
        bgTimer = setTimeout(() => {
          finish({
            exitCode: null,
            background: true,
            processId: id,
            pid: child.pid,
            command,
            stdout: stdout.slice(0, 16_000),
            stderr: stderr.slice(0, 8_000)
          });
        }, backgroundAfterMs);
      } else {
        killTimer = setTimeout(() => {
          this.stopProcess(id);
          finish({
            exitCode: 124,
            background: false,
            stdout: stdout.slice(0, 16_000),
            stderr: (stderr || `Command timed out after ${timeoutMs}ms.`).slice(0, 8_000)
          });
        }, timeoutMs);
      }
    });
  }

  private killChildTree(child: ChildProcess): void {
    try {
      if (child.pid && process.platform !== 'win32') {
        process.kill(-child.pid, 'SIGTERM');
        const pid = child.pid;
        setTimeout(() => {
          if (this.isProcessGroupAlive(pid)) {
            try {
              process.kill(-pid, 'SIGKILL');
            } catch {
              // Ignore already-exited process errors.
            }
          }
        }, 600);
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited process errors.
      }
    }
  }

  private notify(): void {
    const snapshot = this.listRunning();
    for (const fn of this.listeners) {
      try {
        fn(snapshot);
      } catch {
        // Ignore listener errors.
      }
    }
  }
}

export const defaultIdeProcessManager = new IdeProcessManager();

export function resolvePastedFilePath(rawText: string, workspaceRoot?: string): string | null {
  const trimmed = (rawText || '').trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed || trimmed.includes('\n') || trimmed.length > 1024) return null;

  let candidate = trimmed;
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return null;
    }
  }

  const attempts: string[] = [];
  if (path.isAbsolute(candidate)) {
    attempts.push(candidate);
  } else if (workspaceRoot) {
    attempts.push(path.resolve(workspaceRoot, candidate));
  }

  for (const fullPath of attempts) {
    try {
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        return fullPath;
      }
    } catch {
      // Ignore invalid paths
    }
  }
  return null;
}

function resolveSafeWorkspacePath(rootPath: string, relativePath: string): string {
  const normalizedRoot = path.resolve(rootPath);
  const candidate = path.resolve(normalizedRoot, relativePath || '.');
  if (candidate !== normalizedRoot && !candidate.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new Error('Access denied: path escapes the active IDE workspace.');
  }
  return candidate;
}

function walkFiles(rootPath: string, dirPath: string, out: string[], limit: number): void {
  if (out.length >= limit) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= limit) return;
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(rootPath, full, out, limit);
    } else if (entry.isFile()) {
      out.push(path.relative(rootPath, full));
    }
  }
}

export async function executeIdeTool(
  rootPath: string,
  toolName: string,
  args: Record<string, unknown>,
  processManager: IdeProcessManager = defaultIdeProcessManager
): Promise<unknown> {
  if (!rootPath) {
    throw new Error('No workspace folder is currently open in the IDE.');
  }

  switch (toolName) {
    case 'ide_list_files': {
      const subDir = typeof args.path === 'string' ? args.path : '.';
      const targetDir = resolveSafeWorkspacePath(rootPath, subDir);
      const limit = typeof args.limit === 'number' ? Math.min(args.limit, 500) : 200;
      const files: string[] = [];
      walkFiles(rootPath, targetDir, files, limit);
      return { files };
    }

    case 'ide_read_file': {
      const rel = typeof args.path === 'string' ? args.path.trim() : '';
      if (!rel) throw new Error('path is required.');
      const target = resolveSafeWorkspacePath(rootPath, rel);
      const stat = fs.statSync(target);
      if (stat.size > MAX_READ_BYTES) {
        const fd = fs.openSync(target, 'r');
        const buf = Buffer.alloc(MAX_READ_BYTES);
        try {
          fs.readSync(fd, buf, 0, MAX_READ_BYTES, 0);
        } finally {
          fs.closeSync(fd);
        }
        return { path: rel, content: buf.toString('utf8'), truncated: true };
      }
      return { path: rel, content: fs.readFileSync(target, 'utf8'), truncated: false };
    }

    case 'ide_search_code': {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) throw new Error('query is required.');
      const files: string[] = [];
      walkFiles(rootPath, rootPath, files, 400);
      const matches: Array<{ path: string; line: number; text: string }> = [];
      const needle = query.toLowerCase();

      for (const rel of files) {
        if (matches.length >= MAX_SEARCH_MATCHES) break;
        const full = path.join(rootPath, rel);
        try {
          const stat = fs.statSync(full);
          if (stat.size > MAX_READ_BYTES) continue;
          const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(needle)) {
              matches.push({ path: rel, line: i + 1, text: lines[i].trim().slice(0, 200) });
              if (matches.length >= MAX_SEARCH_MATCHES) break;
            }
          }
        } catch {
          // Skip unreadable files
        }
      }
      return { matches };
    }

    case 'ide_edit_file': {
      const rel = typeof args.path === 'string' ? args.path.trim() : '';
      if (!rel) throw new Error('path is required.');
      const target = resolveSafeWorkspacePath(rootPath, rel);
      const dir = path.dirname(target);
      fs.mkdirSync(dir, { recursive: true });

      if (typeof args.target === 'string' && typeof args.replacement === 'string') {
        const existing = fs.readFileSync(target, 'utf8');
        if (!existing.includes(args.target)) {
          throw new Error(`Target snippet not found in ${rel}.`);
        }
        const updated = existing.replace(args.target, args.replacement);
        fs.writeFileSync(target, updated, 'utf8');
        return { path: rel, updated: true };
      }

      if (typeof args.content === 'string') {
        fs.writeFileSync(target, args.content, 'utf8');
        return { path: rel, updated: true };
      }

      throw new Error('Either content or target+replacement is required.');
    }

    case 'ide_run_command': {
      const command = typeof args.command === 'string' ? args.command.trim() : '';
      if (!command) throw new Error('command is required.');
      const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 30_000;
      return processManager.runCommand(rootPath, command, { timeoutMs });
    }

    default:
      throw new Error(`Unsupported IDE tool: ${toolName}`);
  }
}
