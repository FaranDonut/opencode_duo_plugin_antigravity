#!/usr/bin/env node
/**
 * server.mjs — Strictly read-only MCP App server for the opencode-duo plugin (v3.6.0).
 * Exposes an `aux_pane` side-pane UI (`ui://opencode-duo/monitor.html`) and an app-only polling tool.
 * NEVER write to stdout except through StdioServerTransport.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { redactSecrets } from '../skills/opencode-duo/scripts/failover_controller.mjs';
import { writeJsonAtomic } from '../skills/opencode-duo/scripts/utils.mjs';
import {
  buildMonitorSnapshot,
  isDirectory,
  isPathInsideDir,
  isValidTaskId,
  redactSnapshotForModel,
} from './lib/duo-reader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://opencode-duo/monitor.html';
const APP_MIME = 'text/html;profile=mcp-app';
const MAX_RECENT_WORKSPACES = 10;
const ROOTS_TIMEOUT_MS = 2000;

function parseDataDir(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length).trim() || null;
    }
    if (arg === '--data-dir' && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      return argv[i + 1].trim() || null;
    }
  }
  return null;
}

function parseEnvAllowedRoots() {
  const raw = process.env.DUO_MONITOR_ALLOWED_ROOTS;
  if (!raw || !raw.trim()) return [];
  return raw
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter((s) => s && !s.includes('\0') && isDirectory(s))
    .map((s) => path.resolve(s));
}

const DATA_DIR = parseDataDir(process.argv.slice(2));
const RECENT_FILE = DATA_DIR ? path.join(DATA_DIR, 'recent-workspaces.json') : null;
const DEFAULT_HTML_PATH = path.join(__dirname, 'dist', 'monitor.html');

function loadRecentWorkspaces() {
  if (!RECENT_FILE) return [];
  try {
    const raw = fs.readFileSync(RECENT_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => typeof item === 'string' && !item.includes('\0') && isDirectory(item))
      .slice(0, MAX_RECENT_WORKSPACES);
  } catch {
    return [];
  }
}

function rememberWorkspace(dirPath) {
  if (!RECENT_FILE || !dirPath || !isDirectory(dirPath)) return;
  try {
    const resolved = path.resolve(dirPath);
    const existing = loadRecentWorkspaces();
    const isCi = process.platform === 'win32' || process.platform === 'darwin';
    const key = isCi ? resolved.toLowerCase() : resolved;
    const filtered = existing.filter((p) => (isCi ? p.toLowerCase() : p) !== key);
    const next = [resolved, ...filtered].slice(0, MAX_RECENT_WORKSPACES);
    writeJsonAtomic(RECENT_FILE, next);
  } catch (err) {
    process.stderr.write(`[opencode-duo-monitor] could not save recent-workspaces.json: ${err?.message || err}\n`);
  }
}

function getHtmlPath() {
  if (process.env.DUO_MONITOR_HTML && process.env.DUO_MONITOR_HTML.trim()) {
    const override = process.env.DUO_MONITOR_HTML.trim();
    process.stderr.write(`[opencode-duo-monitor] using DUO_MONITOR_HTML override: ${override}\n`);
    return override;
  }
  return DEFAULT_HTML_PATH;
}

function formatSummaryLine(snapshot) {
  if (!snapshot || snapshot.mode !== 'active' || !snapshot.task) {
    const ws = snapshot?.workspace ? ` (${snapshot.workspace})` : '';
    return redactSecrets(`OpenCode Duo Monitor standby${ws}: no active .duo-loop task found.`);
  }
  const t = snapshot.task;
  const openCount = Array.isArray(t.state.open_findings) ? t.state.open_findings.length : 0;
  const lockNote = t.lock.active ? ` [LOCKED: ${t.lock.owner || 'active'} PID ${t.lock.pid}]` : '';
  const foNote = t.failover && t.failover.state && t.failover.state !== 'PRIMARY_ACTIVE'
    ? ` [Failover: ${t.failover.state}]`
    : '';
  const actorNote = t.phase.actor ? ` [${t.phase.actor}]` : '';
  const reworkDenom = t.state.max_rework !== null && t.state.max_rework !== undefined ? `/${t.state.max_rework}` : '';
  return redactSecrets(
    `OpenCode Duo Monitor: ${t.task_id} | Phase: ${t.phase.label}${actorNote}${lockNote}${foNote} | Iter: ${t.state.iteration} | Rework: ${t.state.rework_count}${reworkDenom} | Open findings: ${openCount} | Branch: ${t.git.current_branch || t.state.branch || 'n/a'}`
  );
}

const server = new Server(
  {
    name: 'opencode-duo-monitor',
    version: '3.6.0',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

async function getClientRoots() {
  try {
    const caps = server.getClientCapabilities();
    if (!caps?.roots) return [];
    const timerPromise = new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), ROOTS_TIMEOUT_MS);
      if (typeof t.unref === 'function') t.unref();
    });
    const res = await Promise.race([server.listRoots(), timerPromise]);
    if (!res || !Array.isArray(res.roots)) return [];
    const paths = [];
    for (const root of res.roots) {
      if (!root?.uri || typeof root.uri !== 'string') continue;
      if (root.uri.startsWith('file://')) {
        try {
          const p = fileURLToPath(root.uri);
          if (!p.includes('\0') && isDirectory(p)) paths.push(p);
        } catch {
          // Ignore malformed URI
        }
      }
    }
    return paths;
  } catch {
    return [];
  }
}

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  return {
    resources: [
      {
        uri: APP_URI,
        name: 'OpenCode Duo Monitor',
        description: 'Read-only live monitor for .duo-loop tasks in the side pane',
        mimeType: APP_MIME,
        _meta: {
          ui: {
            prefersBorder: false,
            permissions: {
              clipboardWrite: {},
            },
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params?.uri;
  if (uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${uri}`);
  }
  const htmlPath = getHtmlPath();
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`Monitor UI bundle not found at ${htmlPath}. Run 'npm run build' in monitor/.`);
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
            permissions: {
              clipboardWrite: {},
            },
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'open_duo_monitor',
        title: 'OpenCode Duo',
        description: 'Open or refresh the read-only OpenCode Duo monitoring panel in the side pane for a workspace/task. Returns lean redacted summary metadata; detailed log tails are fetched app-only by the UI.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: {
              type: 'string',
              description: 'Optional repository directory containing .duo-loop/',
            },
            task_id: {
              type: 'string',
              description: 'Optional TASK-ID inside .duo-loop/',
            },
          },
          additionalProperties: false,
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: {
          ui: {
            resourceUri: APP_URI,
          },
          'com.google.antigravity/ui': {
            entrypoints: [
              {
                type: 'aux_pane',
                title: 'OpenCode Duo',
              },
            ],
          },
        },
      },
      {
        name: 'duo_monitor_snapshot',
        title: 'Read Duo Monitor Snapshot',
        description: 'App-only read-only polling tool returning live redacted .duo-loop task state, logs, findings, and git diff summary.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: {
              type: 'string',
              description: 'Optional repository directory containing .duo-loop/',
            },
            task_id: {
              type: 'string',
              description: 'Optional TASK-ID inside .duo-loop/',
            },
            iteration: {
              type: 'integer',
              minimum: 1,
              description: 'Optional 1-based iteration number to inspect',
            },
          },
          additionalProperties: false,
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: {
          ui: {
            visibility: ['app'],
          },
        },
      },
    ],
  };
});

const TOOL_ARGS_SCHEMA = z.object({
  cwd: z
    .string()
    .trim()
    .max(4096)
    .refine((v) => !v.includes('\0'), { message: 'cwd must not contain null bytes' })
    .optional(),
  task_id: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((v) => !v.includes('\0') && isValidTaskId(v), {
      message: 'task_id must match /^[A-Za-z0-9._-]+$/ without leading/trailing "." or ".."',
    })
    .optional(),
  iteration: z.number().int().min(1).max(10000).optional(),
}).strict();

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params?.name;
  const rawArgs = request.params?.arguments || {};

  if (name !== 'open_duo_monitor' && name !== 'duo_monitor_snapshot') {
    throw new Error(`Unknown tool: ${name}`);
  }

  const parsedArgs = TOOL_ARGS_SCHEMA.safeParse(rawArgs);
  if (!parsedArgs.success) {
    const detail = parsedArgs.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ');
    return {
      isError: true,
      content: [{ type: 'text', text: `Invalid arguments for ${name}: ${detail}` }],
    };
  }

  const cwdArg = parsedArgs.data.cwd || null;
  const taskIdArg = parsedArgs.data.task_id || null;
  const iterArg = parsedArgs.data.iteration ?? null;

  const roots = await getClientRoots();
  const recentWorkspaces = loadRecentWorkspaces();
  const envAllowedRoots = parseEnvAllowedRoots();

  if (cwdArg) {
    if (!isDirectory(cwdArg)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Workspace directory does not exist: ${redactSecrets(cwdArg)}` }],
      };
    }
    const allowlist = [...roots, ...envAllowedRoots, ...recentWorkspaces];
    const mustConfine = roots.length > 0 || envAllowedRoots.length > 0;
    if (mustConfine && !allowlist.some((allowed) => isPathInsideDir(allowed, cwdArg, { allowEqual: true }))) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Workspace path is outside allowed client roots/recent workspaces: ${redactSecrets(cwdArg)}` }],
      };
    }
    rememberWorkspace(cwdArg);
  }

  const snapshot = buildMonitorSnapshot({
    cwd: cwdArg,
    taskId: taskIdArg,
    iteration: iterArg,
    roots,
    recentWorkspaces,
  });

  if (!cwdArg && snapshot.workspace && snapshot.mode === 'active') {
    rememberWorkspace(snapshot.workspace);
  }

  const payload = name === 'open_duo_monitor' ? redactSnapshotForModel(snapshot) : snapshot;
  return {
    content: [
      {
        type: 'text',
        text: formatSummaryLine(snapshot),
      },
    ],
    structuredContent: payload,
  };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[opencode-duo-monitor] fatal error: ${err?.stack || err}\n`);
  process.exit(1);
});
