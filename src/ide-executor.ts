import { execFileSync, spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.data',
  '.idea',
  'vendor',
  'coverage',
  'storage'
]);
const MAX_READ_BYTES = 48 * 1024;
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

function walkFiles(rootPath: string, startDir: string, out: string[], limit: number): void {
  const queue: string[] = [startDir];
  const deferredDotDirs: string[] = [];

  while ((queue.length > 0 || deferredDotDirs.length > 0) && out.length < limit) {
    const dirPath = queue.length > 0 ? queue.shift()! : deferredDotDirs.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    const regularDirs: string[] = [];
    const dotDirs: string[] = [];
    for (const entry of entries) {
      if (out.length >= limit) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) {
          dotDirs.push(full);
        } else {
          regularDirs.push(full);
        }
      } else if (entry.isFile()) {
        out.push(path.relative(rootPath, full));
      }
    }

    for (const d of regularDirs) queue.push(d);
    for (const d of dotDirs) deferredDotDirs.push(d);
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
      const startLineArg =
        typeof args.startLine === 'number' && Number.isFinite(args.startLine)
          ? Math.max(1, Math.floor(args.startLine))
          : undefined;
      const endLineArg =
        typeof args.endLine === 'number' && Number.isFinite(args.endLine)
          ? Math.max(1, Math.floor(args.endLine))
          : undefined;

      if (startLineArg !== undefined || endLineArg !== undefined) {
        const raw = fs.readFileSync(target, 'utf8');
        const allLines = raw.split(/\r?\n/);
        const totalLines = allLines.length;
        const from = Math.min(totalLines, startLineArg ?? 1);
        const to = Math.min(totalLines, Math.max(from, endLineArg ?? Math.min(totalLines, from + 299)));
        let sliced = allLines.slice(from - 1, to).join('\n');
        let truncated = to < totalLines;
        if (Buffer.byteLength(sliced, 'utf8') > MAX_READ_BYTES) {
          sliced = Buffer.from(sliced, 'utf8').subarray(0, MAX_READ_BYTES).toString('utf8');
          truncated = true;
        }
        return {
          path: rel,
          content: sliced,
          totalLines,
          startLine: from,
          endLine: to,
          truncated
        };
      }

      if (stat.size > MAX_READ_BYTES) {
        const fd = fs.openSync(target, 'r');
        const buf = Buffer.alloc(MAX_READ_BYTES);
        try {
          fs.readSync(fd, buf, 0, MAX_READ_BYTES, 0);
        } finally {
          fs.closeSync(fd);
        }
        const content = buf.toString('utf8');
        return {
          path: rel,
          content,
          truncated: true,
          hint: 'File exceeded 48KB; pass startLine and endLine to read specific sections.'
        };
      }
      const content = fs.readFileSync(target, 'utf8');
      const totalLines = content.split(/\r?\n/).length;
      return { path: rel, content, totalLines, truncated: false };
    }

    case 'ide_search_code': {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) throw new Error('query is required.');
      const files: string[] = [];
      walkFiles(rootPath, rootPath, files, 3000);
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
      const cwd =
        rootPath && rootPath.trim() && fs.existsSync(rootPath) ? rootPath : os.homedir();
      return processManager.runCommand(cwd, command, { timeoutMs });
    }

    case 'ide_find_instruction_file': {
      const rawName = typeof args.name === 'string' ? args.name.trim() : '';
      const baseName = rawName || 'AGENTS.md';
      const normalizedTarget = baseName.toLowerCase().endsWith('.md')
        ? baseName
        : `${baseName}.md`;
      const targetLower = normalizedTarget.toLowerCase();

      // 1. Direct path check (supports relative paths like "docs/rules.md" or "AGENTS.md")
      const directCandidate = resolveSafeWorkspacePath(rootPath, normalizedTarget);
      let matchedRel: string | null = null;
      if (fs.existsSync(directCandidate) && fs.statSync(directCandidate).isFile()) {
        matchedRel = path.relative(rootPath, directCandidate);
      }

      // 2. Case-insensitive search in workspace root first, then subdirectories
      if (!matchedRel) {
        try {
          const rootEntries = fs.readdirSync(rootPath, { withFileTypes: true });
          const rootHit = rootEntries.find(
            (e) => e.isFile() && e.name.toLowerCase() === targetLower
          );
          if (rootHit) {
            matchedRel = rootHit.name;
          }
        } catch {
          // Ignore root read errors
        }
      }

      if (!matchedRel) {
        const files: string[] = [];
        walkFiles(rootPath, rootPath, files, 400);
        const subHit = files.find(
          (rel) =>
            rel.toLowerCase() === targetLower || path.basename(rel).toLowerCase() === targetLower
        );
        if (subHit) {
          matchedRel = subHit;
        }
      }

      if (!matchedRel) {
        return { found: false, searched: normalizedTarget };
      }

      const targetFull = resolveSafeWorkspacePath(rootPath, matchedRel);
      const stat = fs.statSync(targetFull);
      if (stat.size > MAX_READ_BYTES) {
        const fd = fs.openSync(targetFull, 'r');
        const buf = Buffer.alloc(MAX_READ_BYTES);
        try {
          fs.readSync(fd, buf, 0, MAX_READ_BYTES, 0);
        } finally {
          fs.closeSync(fd);
        }
        return {
          found: true,
          path: matchedRel,
          content: buf.toString('utf8'),
          truncated: true
        };
      }
      return {
        found: true,
        path: matchedRel,
        content: fs.readFileSync(targetFull, 'utf8'),
        truncated: false
      };
    }

    case 'ide_capture_screenshot': {
      const fileName = `ide-screenshot-${Date.now()}.jpg`;
      const tmpPath = path.join(os.tmpdir(), fileName);
      try {
        if (process.platform === 'darwin') {
          execFileSync('screencapture', ['-x', '-t', 'jpg', tmpPath], { timeout: 15_000 });
        } else if (process.platform === 'win32') {
          const psScript = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b = [System.Windows.Forms.SystemInformation]::VirtualScreen; $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height; $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size); $bmp.Save('${tmpPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Jpeg); $g.Dispose(); $bmp.Dispose();`;
          execFileSync('powershell', ['-NoProfile', '-Command', psScript], { timeout: 15_000 });
        } else {
          try {
            execFileSync('scrot', ['-q', '82', tmpPath], { timeout: 15_000 });
          } catch {
            execFileSync('import', ['-window', 'root', '-quality', '82', tmpPath], { timeout: 15_000 });
          }
        }
        if (!fs.existsSync(tmpPath)) {
          throw new Error('Screenshot capture completed without creating an output file.');
        }
        const buf = fs.readFileSync(tmpPath);
        return {
          mimeType: 'image/jpeg',
          fileName,
          size: buf.length,
          dataBase64: buf.toString('base64')
        };
      } finally {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // Ignore temp cleanup failure
        }
      }
    }

    default:
      throw new Error(`Unsupported IDE tool: ${toolName}`);
  }
}

export function formatMissingFolderError(resolvedPath: string): string {
  const parentDir = path.dirname(resolvedPath);
  try {
    if (parentDir && parentDir !== resolvedPath && fs.existsSync(parentDir)) {
      const siblings = fs
        .readdirSync(parentDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort()
        .slice(0, 30);
      if (siblings.length > 0) {
        return `Folder not found: ${resolvedPath}. Available folders in ${parentDir}: ${siblings.join(', ')}`;
      }
    }
  } catch {
    // Ignore parent directory listing errors
  }
  return `Folder not found: ${resolvedPath}`;
}
