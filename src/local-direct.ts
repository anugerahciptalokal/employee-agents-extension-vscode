import crypto from 'crypto';
import type { IdeMessage } from './client';
import { defaultIdeProcessManager, executeIdeTool } from './ide-executor';

export type ConnectionMode = 'cloud' | 'local';
export type LocalApprovalMode = 'ask' | 'auto-edits' | 'plan' | 'full';

export interface LocalModelProfile {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  hasApiKey?: boolean;
}

export interface LocalOpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }>;
}

export interface LocalToolApprovalRequest {
  approvalId: string;
  toolName: string;
  reason: string;
}

export interface LocalDirectTurnCallbacks {
  onAssistantUpdate: (content: string, thinking: string | null) => void;
  onRequestApproval: (req: LocalToolApprovalRequest) => Promise<boolean>;
  onToolStep?: (stepLabel: string) => void;
}

export interface LocalProbeResult {
  ok: boolean;
  latencyMs: number;
  models?: string[];
  error?: string;
}

export const DEFAULT_LOCAL_PROFILES: LocalModelProfile[] = [
  {
    id: 'local-default',
    name: 'Local LLM',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: ''
  }
];

const MAX_TOOL_ITERATIONS = 10;

export const LOCAL_IDE_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'ide_list_files',
      description: 'List files in the current workspace directory.',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Max number of files to return (default 200).' }
        }
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'ide_read_file',
      description: 'Read a file from the workspace by relative path.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside the workspace.' },
          startLine: { type: 'number', description: 'Optional 1-based start line.' },
          endLine: { type: 'number', description: 'Optional 1-based end line.' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'ide_search_code',
      description: 'Search for a text substring across workspace files.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query string.' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'ide_edit_file',
      description:
        'Create or edit a file in the workspace. Provide either full content or target+replacement.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside the workspace.' },
          content: { type: 'string', description: 'Full file content to write.' },
          target: { type: 'string', description: 'Exact existing text snippet to replace.' },
          replacement: { type: 'string', description: 'Replacement text for target.' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'ide_run_command',
      description:
        'Run a shell command in the workspace root (e.g., tests, build, or local CLI tools).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute.' },
          timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds.' }
        },
        required: ['command']
      }
    }
  }
];

export function normalizeOpenAIBaseUrl(raw: string): string {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'http://127.0.0.1:8080/v1';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const clean = normalizeOpenAIBaseUrl(baseUrl);
  if (clean.endsWith('/chat/completions')) return clean;
  return `${clean}/chat/completions`;
}

export function buildModelsUrl(baseUrl: string): string {
  const clean = normalizeOpenAIBaseUrl(baseUrl);
  if (clean.endsWith('/chat/completions')) {
    return `${clean.slice(0, -'/chat/completions'.length)}/models`;
  }
  return `${clean}/models`;
}

export function shouldRequireApprovalForLocalTool(
  toolName: string,
  approvalMode: LocalApprovalMode
): 'allow' | 'ask' | 'block' {
  const isReadOnly =
    toolName === 'ide_list_files' ||
    toolName === 'ide_read_file' ||
    toolName === 'ide_search_code' ||
    toolName === 'ide_find_instruction_file';

  if (isReadOnly) return 'allow';
  if (approvalMode === 'plan') return 'block';
  if (approvalMode === 'full') return 'allow';
  if (approvalMode === 'auto-edits' && toolName === 'ide_edit_file') return 'allow';
  return 'ask';
}

export function splitThinkTags(raw: string): { thinking: string | null; content: string } {
  const text = raw || '';
  const thinkBlocks: string[] = [];
  const cleaned = text
    .replace(/<think>([\s\S]*?)<\/think>/gi, (_match, inner: string) => {
      const trimmed = (inner || '').trim();
      if (trimmed) thinkBlocks.push(trimmed);
      return '';
    })
    .trim();

  // Handle still-open <think> tag during streaming
  const openIdx = cleaned.toLowerCase().indexOf('<think>');
  if (openIdx !== -1) {
    const before = cleaned.slice(0, openIdx).trim();
    const partialThink = cleaned.slice(openIdx + '<think>'.length).trim();
    if (partialThink) thinkBlocks.push(partialThink);
    return {
      thinking: thinkBlocks.length > 0 ? thinkBlocks.join('\n\n') : null,
      content: before
    };
  }

  return {
    thinking: thinkBlocks.length > 0 ? thinkBlocks.join('\n\n') : null,
    content: cleaned
  };
}

export function buildLocalSystemPrompt(workspaceRoot: string, approvalMode: LocalApprovalMode): string {
  const modeHint =
    approvalMode === 'plan'
      ? 'Current mode is PLAN (read-only). Do not attempt to edit files or run commands; propose a clear plan instead.'
      : 'You can inspect files, edit files, and run commands using the provided IDE tools.';

  return [
    'You are Employee Agents running in Local Direct Mode inside the user IDE.',
    workspaceRoot
      ? `Active workspace root: ${workspaceRoot}`
      : 'No workspace folder is currently open.',
    modeHint,
    'Be concise, accurate, and prefer reading relevant files before editing code.'
  ].join('\n');
}

export async function probeLocalEndpoint(
  baseUrl: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch
): Promise<LocalProbeResult> {
  const startedAt = Date.now();
  const headers: Record<string, string> = {};
  if (apiKey && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const url = buildModelsUrl(baseUrl);
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        latencyMs,
        error: `HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`
      };
    }
    const json = (await res.json().catch(() => null)) as {
      data?: Array<{ id?: string }>;
    } | null;
    const models = Array.isArray(json?.data)
      ? json.data.map((m) => String(m?.id || '').trim()).filter(Boolean)
      : [];
    return { ok: true, latencyMs, models };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'Connection failed.';
    const isLocalHost = /localhost|127\.0\.0\.1/i.test(baseUrl);
    const friendly =
      /fetch failed|econnrefused/i.test(rawMsg) && isLocalHost
        ? `Cannot reach ${normalizeOpenAIBaseUrl(baseUrl)} - start your local LLM server first (e.g. ai-code or ai-lite).`
        : rawMsg;
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: friendly
    };
  } finally {
    clearTimeout(timer);
  }
}

interface StreamedChoiceResult {
  content: string;
  reasoning: string;
  toolCalls: Array<{
    id: string;
    name: string;
    arguments: string;
  }>;
}

async function streamChatCompletion(params: {
  baseUrl: string;
  apiKey?: string;
  model: string;
  messages: LocalOpenAIMessage[];
  includeTools: boolean;
  signal?: AbortSignal;
  onDelta: (content: string, reasoning: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<StreamedChoiceResult> {
  const fetchFn = params.fetchImpl || fetch;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (params.apiKey && params.apiKey.trim()) {
    headers.Authorization = `Bearer ${params.apiKey.trim()}`;
  }

  const body: Record<string, unknown> = {
    model: params.model,
    messages: params.messages,
    stream: true
  };
  if (params.includeTools) {
    body.tools = LOCAL_IDE_TOOLS;
    body.tool_choice = 'auto';
  }

  const res = await fetchFn(buildChatCompletionsUrl(params.baseUrl), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: params.signal
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Model endpoint error (${res.status}): ${errText.slice(0, 240) || res.statusText}`
    );
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.body || contentType.includes('application/json')) {
    const payload = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string;
          reasoning_content?: string;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    };
    const msg = payload.choices?.[0]?.message;
    const content = msg?.content || '';
    const reasoning = msg?.reasoning_content || '';
    const toolCalls = (msg?.tool_calls || [])
      .filter((tc) => tc?.function?.name)
      .map((tc, idx) => ({
        id: tc.id || `call_${idx}_${crypto.randomBytes(3).toString('hex')}`,
        name: String(tc.function?.name || ''),
        arguments: String(tc.function?.arguments || '{}')
      }));
    params.onDelta(content, reasoning);
    return { content, reasoning, toolCalls };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let reasoning = '';
  const toolAcc = new Map<number, { id: string; name: string; arguments: string }>();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nlIdx = buffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      nlIdx = buffer.indexOf('\n');

      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;

      let parsed: {
        choices?: Array<{
          delta?: {
            content?: string;
            reasoning_content?: string;
            reasoning?: string;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
      };
      try {
        parsed = JSON.parse(dataStr);
      } catch {
        continue;
      }

      const delta = parsed.choices?.[0]?.delta;
      if (!delta) continue;

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        content += delta.content;
      }
      const rChunk =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
      if (rChunk) {
        reasoning += rChunk;
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const existing = toolAcc.get(idx) || {
            id: tc.id || `call_${idx}_${crypto.randomBytes(3).toString('hex')}`,
            name: '',
            arguments: ''
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) existing.arguments += tc.function.arguments;
          toolAcc.set(idx, existing);
        }
      }

      params.onDelta(content, reasoning);
    }
  }

  const toolCalls = Array.from(toolAcc.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .filter((v) => Boolean(v.name));

  return { content, reasoning, toolCalls };
}

function readStrArg(args: Record<string, unknown> | undefined, ...keys: string[]): string {
  if (!args) return '';
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

export function formatLocalIdeToolStepLabel(
  toolName: string,
  args?: Record<string, unknown>
): string {
  switch (toolName) {
    case 'ide_read_file': {
      const targetPath = readStrArg(args, 'path', 'filePath');
      return targetPath ? `Reading IDE file: ${targetPath}` : 'Reading IDE file';
    }
    case 'ide_edit_file': {
      const targetPath = readStrArg(args, 'path', 'filePath');
      return targetPath ? `Editing IDE file: ${targetPath}` : 'Editing IDE file';
    }
    case 'ide_list_files': {
      const targetPath = readStrArg(args, 'path', 'directory');
      return `Listing files in: ${targetPath || 'workspace'}`;
    }
    case 'ide_search_code': {
      const query = readStrArg(args, 'query', 'pattern');
      return query ? `Searching code for: ${query}` : 'Searching IDE code';
    }
    case 'ide_run_command': {
      const command = readStrArg(args, 'command');
      return command ? `Running command: ${command.slice(0, 140)}` : 'Running IDE command';
    }
    case 'ide_find_instruction_file':
      return 'Checking project instructions';
    case 'ide_open_folder': {
      const folderPath = readStrArg(args, 'path');
      return folderPath ? `Opening IDE folder: ${folderPath}` : 'Opening IDE folder';
    }
    case 'ide_capture_screenshot':
      return 'Capturing IDE screenshot';
    default: {
      const cleaned = String(toolName || 'tool')
        .replace(/^ide_/, 'IDE ')
        .replace(/[_\-.]+/g, ' ')
        .trim();
      return `Using ${cleaned || 'tool'}`;
    }
  }
}

function summarizeToolReason(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'ide_edit_file') {
    return `Edit file: ${String(args.path || '(unknown)')}`;
  }
  if (toolName === 'ide_run_command') {
    return `Run command: ${String(args.command || '').slice(0, 140)}`;
  }
  return `Execute ${toolName}`;
}

export async function runLocalDirectTurn(params: {
  profile: LocalModelProfile;
  apiKey?: string;
  history: IdeMessage[];
  workspaceRoot: string;
  approvalMode: LocalApprovalMode;
  signal?: AbortSignal;
  callbacks: LocalDirectTurnCallbacks;
  fetchImpl?: typeof fetch;
}): Promise<{ content: string; thinking: string | null }> {
  const messages: LocalOpenAIMessage[] = [
    {
      role: 'system',
      content: buildLocalSystemPrompt(params.workspaceRoot, params.approvalMode)
    }
  ];

  // Keep recent history compact for local context efficiency
  const recent = params.history.slice(-20);
  for (const m of recent) {
    if (m.senderType === 'user') {
      messages.push({ role: 'user', content: m.content || '' });
    } else if (m.senderType === 'agent' && m.content) {
      messages.push({ role: 'assistant', content: m.content });
    }
  }

  let finalContent = '';
  let finalThinking: string | null = null;
  let toolsEnabled = Boolean(params.workspaceRoot);

  for (let step = 0; step < MAX_TOOL_ITERATIONS; step += 1) {
    if (params.signal?.aborted) {
      throw Object.assign(new Error('Generation cancelled.'), { name: 'AbortError' });
    }

    let result: StreamedChoiceResult;
    try {
      result = await streamChatCompletion({
        baseUrl: params.profile.baseUrl,
        apiKey: params.apiKey,
        model: params.profile.model,
        messages,
        includeTools: toolsEnabled,
        signal: params.signal,
        fetchImpl: params.fetchImpl,
        onDelta: (rawContent, rawReasoning) => {
          const split = splitThinkTags(rawContent);
          const mergedThinking =
            [rawReasoning.trim(), split.thinking || ''].filter(Boolean).join('\n\n') || null;
          params.callbacks.onAssistantUpdate(split.content, mergedThinking);
        }
      });
    } catch (err) {
      // Fallback: some small local servers reject `tools` parameter with HTTP 400/422
      if (
        toolsEnabled &&
        err instanceof Error &&
        /\((400|422)\)/.test(err.message) &&
        step === 0
      ) {
        toolsEnabled = false;
        continue;
      }
      throw err;
    }

    const split = splitThinkTags(result.content);
    finalContent = split.content;
    finalThinking =
      [result.reasoning.trim(), split.thinking || ''].filter(Boolean).join('\n\n') || null;
    params.callbacks.onAssistantUpdate(finalContent, finalThinking);

    if (result.toolCalls.length === 0) {
      return { content: finalContent, thinking: finalThinking };
    }

    messages.push({
      role: 'assistant',
      content: result.content || null,
      tool_calls: result.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: {
          name: tc.name,
          arguments: tc.arguments || '{}'
        }
      }))
    });

    for (const tc of result.toolCalls) {
      if (params.signal?.aborted) {
        throw Object.assign(new Error('Generation cancelled.'), { name: 'AbortError' });
      }

      let parsedArgs: Record<string, unknown> = {};
      try {
        const rawParsed = JSON.parse(tc.arguments || '{}');
        if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
          parsedArgs = rawParsed as Record<string, unknown>;
        }
      } catch {
        parsedArgs = {};
      }

      const policy = shouldRequireApprovalForLocalTool(tc.name, params.approvalMode);
      let toolOutput: unknown;

      if (policy === 'block') {
        toolOutput = {
          error: 'Blocked by Plan mode (read-only). Switch approval mode to Ask, Auto-Edits, or Full.'
        };
      } else {
        let approved = true;
        if (policy === 'ask') {
          approved = await params.callbacks.onRequestApproval({
            approvalId: `local_appr_${crypto.randomBytes(4).toString('hex')}`,
            toolName: tc.name,
            reason: summarizeToolReason(tc.name, parsedArgs)
          });
        }
        if (!approved) {
          toolOutput = { rejected: true, message: 'User rejected this action.' };
        } else {
          params.callbacks.onToolStep?.(formatLocalIdeToolStepLabel(tc.name, parsedArgs));
          try {
            toolOutput = await executeIdeTool(
              params.workspaceRoot,
              tc.name,
              parsedArgs,
              defaultIdeProcessManager
            );
          } catch (err) {
            toolOutput = {
              error: err instanceof Error ? err.message : 'Tool execution failed.'
            };
          }
        }
      }

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(toolOutput).slice(0, 24_000)
      });
    }
  }

  return {
    content: finalContent || 'Reached maximum local tool steps.',
    thinking: finalThinking
  };
}

const LOCAL_RELAY_MAX_SYSTEM_CHARS = 6_000;
const LOCAL_RELAY_MAX_HISTORY_CHARS = 10_000;
const LOCAL_RELAY_MAX_MSG_CHARS = 2_000;
const LOCAL_RELAY_MAX_TOOLS_CHARS = 8_000;

function compactToolsForLocalRelay(tools: unknown[], isLocalHost: boolean): unknown[] {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  if (!isLocalHost) return tools;

  // Prioritize core IDE & workspace tools and cap total schema size so local 3B-8B models stay fast
  const priorityScore = (t: unknown): number => {
    const name = String(
      (t as { function?: { name?: string }; name?: string })?.function?.name ||
        (t as { name?: string })?.name ||
        ''
    );
    if (name.startsWith('ide_')) return 0;
    if (name.includes('file') || name.includes('search') || name.includes('sandbox')) return 1;
    return 2;
  };

  const sorted = [...tools].sort((a, b) => priorityScore(a) - priorityScore(b));
  const kept: unknown[] = [];
  let budget = LOCAL_RELAY_MAX_TOOLS_CHARS;

  for (const tool of sorted) {
    const len = JSON.stringify(tool).length;
    if (len > budget) continue;
    budget -= len;
    kept.push(tool);
  }
  return kept;
}

function compactMessageContent(content: unknown, maxChars: number): unknown {
  if (typeof content === 'string') {
    if (content.length <= maxChars) return content;
    return `${content.slice(0, maxChars)}\n...[truncated for local context]`;
  }
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
        const txt = (part as { text: string }).text;
        return txt.length > maxChars
          ? { ...part, text: `${txt.slice(0, maxChars)}\n...[truncated]` }
          : part;
      }
      return part;
    });
  }
  return content;
}

export function compactMessagesForLocalRelay(
  systemPrompt: string | undefined,
  messages: unknown[],
  isLocalHost: boolean
): unknown[] {
  const outbound: unknown[] = [];
  if (systemPrompt && systemPrompt.trim()) {
    const trimmedSys =
      isLocalHost && systemPrompt.length > LOCAL_RELAY_MAX_SYSTEM_CHARS
        ? `${systemPrompt.slice(0, LOCAL_RELAY_MAX_SYSTEM_CHARS)}\n...[system prompt trimmed for local context]`
        : systemPrompt;
    outbound.push({ role: 'system', content: trimmedSys });
  }

  if (!Array.isArray(messages) || messages.length === 0) {
    return outbound;
  }

  if (!isLocalHost) {
    outbound.push(...messages);
    return outbound;
  }

  // Keep the most recent messages within a safe local token budget (~3k-4k tokens)
  const keptReversed: unknown[] = [];
  let charBudget = LOCAL_RELAY_MAX_HISTORY_CHARS;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const raw = messages[i];
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as Record<string, unknown>;
    const compacted: Record<string, unknown> = {
      ...msg,
      content: compactMessageContent(msg.content, LOCAL_RELAY_MAX_MSG_CHARS)
    };
    // Also trim huge tool_calls arguments from prior turns while keeping valid JSON
    // (Qwen3 Jinja chat templates parse tool_call.function.arguments as JSON).
    if (Array.isArray(msg.tool_calls)) {
      compacted.tool_calls = msg.tool_calls.map((tc) => {
        if (!tc || typeof tc !== 'object') return tc;
        const rec = tc as { function?: { name?: string; arguments?: unknown } };
        if (rec.function) {
          const rawArgs = rec.function.arguments;
          let safeArgsStr = '{}';
          if (typeof rawArgs === 'string') {
            if (rawArgs.length > 800) {
              safeArgsStr = JSON.stringify({ _truncated: true, preview: rawArgs.slice(0, 400) });
            } else {
              try {
                JSON.parse(rawArgs);
                safeArgsStr = rawArgs;
              } catch {
                safeArgsStr = JSON.stringify({ raw: rawArgs.slice(0, 400) });
              }
            }
          } else if (rawArgs && typeof rawArgs === 'object') {
            const serialized = JSON.stringify(rawArgs);
            safeArgsStr =
              serialized.length > 800
                ? JSON.stringify({ _truncated: true, preview: serialized.slice(0, 400) })
                : serialized;
          }
          return {
            ...rec,
            function: {
              ...rec.function,
              arguments: safeArgsStr
            }
          };
        }
        return tc;
      });
    }
    const estLen = JSON.stringify(compacted).length;
    if (keptReversed.length > 0 && estLen > charBudget) {
      break;
    }
    charBudget -= estLen;
    keptReversed.push(compacted);
  }

  keptReversed.reverse();
  // Avoid starting history with an orphaned 'tool' role message
  while (
    keptReversed.length > 1 &&
    (keptReversed[0] as { role?: string })?.role === 'tool'
  ) {
    keptReversed.shift();
  }

  outbound.push(...keptReversed);
  return outbound;
}

export async function relayLocalLlmChat(params: {
  baseUrl: string;
  apiKey?: string;
  model: string;
  systemPrompt?: string;
  messages: unknown[];
  tools?: unknown[];
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<{
  content: string;
  toolCalls: Array<{ id?: string; name: string; arguments: Record<string, unknown> }>;
}> {
  const fetchFn = params.fetchImpl || fetch;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (params.apiKey && params.apiKey.trim()) {
    headers.Authorization = `Bearer ${params.apiKey.trim()}`;
  }

  const isLocalHost = /localhost|127\.0\.0\.1/i.test(params.baseUrl);
  const outboundMessages = compactMessagesForLocalRelay(
    params.systemPrompt,
    params.messages,
    isLocalHost
  );

  const compactedTools = compactToolsForLocalRelay(params.tools || [], isLocalHost);
  const hasTools = compactedTools.length > 0;
  const body: Record<string, unknown> = {
    model: params.model,
    messages: outboundMessages,
    stream: true
  };
  if (hasTools) {
    body.tools = compactedTools;
    body.tool_choice = 'auto';
  }

  const sendReq = async (withTools: boolean) => {
    const reqBody = { ...body };
    if (!withTools) {
      delete reqBody.tools;
      delete reqBody.tool_choice;
    }
    return fetchFn(buildChatCompletionsUrl(params.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(reqBody),
      signal: params.signal
    });
  };

  let res = await sendReq(hasTools);
  if (!res.ok && hasTools && (res.status === 400 || res.status === 422)) {
    res = await sendReq(false);
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Local LLM error (${res.status}): ${errText.slice(0, 240) || res.statusText}`
    );
  }

  let content = '';
  const toolAcc = new Map<number, { id: string; name: string; arguments: string }>();

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.body || contentType.includes('application/json')) {
    const payload = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string;
          reasoning_content?: string;
          reasoning?: string;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    };
    const msg = payload.choices?.[0]?.message;
    content = msg?.content || '';
    const r = msg?.reasoning_content || msg?.reasoning || '';
    if (r) params.onReasoningDelta?.(r);
    if (content) params.onDelta?.(content);
    const parsedCalls = (msg?.tool_calls || [])
      .filter((tc) => tc?.function?.name)
      .map((tc, idx) => {
        let parsedArgs: Record<string, unknown> = {};
        try {
          const raw = JSON.parse(tc.function?.arguments || '{}');
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            parsedArgs = raw as Record<string, unknown>;
          }
        } catch {
          parsedArgs = {};
        }
        return {
          id: tc.id || `call_${idx}_${crypto.randomBytes(3).toString('hex')}`,
          name: String(tc.function?.name || ''),
          arguments: parsedArgs
        };
      });
    return { content: splitThinkTags(content).content, toolCalls: parsedCalls };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nlIdx = buffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      nlIdx = buffer.indexOf('\n');

      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;

      let parsed: {
        choices?: Array<{
          delta?: {
            content?: string;
            reasoning_content?: string;
            reasoning?: string;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
      };
      try {
        parsed = JSON.parse(dataStr);
      } catch {
        continue;
      }

      const delta = parsed.choices?.[0]?.delta;
      if (!delta) continue;

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        content += delta.content;
        params.onDelta?.(delta.content);
      }
      const rChunk =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
      if (rChunk) {
        params.onReasoningDelta?.(rChunk);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const existing = toolAcc.get(idx) || {
            id: tc.id || `call_${idx}_${crypto.randomBytes(3).toString('hex')}`,
            name: '',
            arguments: ''
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) existing.arguments += tc.function.arguments;
          toolAcc.set(idx, existing);
        }
      }
    }
  }

  const toolCalls = Array.from(toolAcc.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => {
      let parsedArgs: Record<string, unknown> = {};
      try {
        const raw = JSON.parse(v.arguments || '{}');
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsedArgs = raw as Record<string, unknown>;
        }
      } catch {
        parsedArgs = {};
      }
      return {
        id: v.id,
        name: v.name,
        arguments: parsedArgs
      };
    })
    .filter((v) => Boolean(v.name));

  return {
    content: splitThinkTags(content).content,
    toolCalls
  };
}
