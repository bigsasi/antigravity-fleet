import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  SCHEMA_VERSION,
  validateSnapshot,
  loadProfiles,
  loadBaseInventory,
} from '../lib/schema.mjs';
import {
  evaluateInstance,
  evaluateProject,
  evaluateRemoteParity,
} from '../lib/policy.mjs';
import { readTailscaleStatus } from '../lib/discover-hub.mjs';
import { buildRemoteProjects, normalizeGitRemote } from '../lib/antigravity-projects.mjs';
import {
  resolveConfigRoot,
  resolveFleetConfigPath,
  resolveRemoteSyncPath,
} from '../lib/paths.mjs';

import { createStore } from './store.mjs';
import { scanGitHubRepos } from './github-scanner.mjs';
import {
  DEMO_HUB_HOSTNAME,
  DEMO_TARGET_CONFIG_SHA,
  DEMO_TARGET_MEMORY_SHA,
  createDemoBaseInventory,
  createDemoFleetConfig,
  createDemoGitHubExec,
  createDemoRemoteSync,
  createDemoTailscaleExec,
  seedDemoStore,
} from './demo-seed.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ENGINE_ROOT = path.resolve(__dirname, '..');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_ENGINE_REPO = 'bigsasi/antigravity-fleet';
const CONFIG_REPO_PLACEHOLDER = '<your-user>/antigravity-config';

const SAFE_HOST_RE = /^[a-zA-Z0-9._:[\]-]+$/;
const SAFE_REPO_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

const SAFE_PROJECT_SETTING_KEYS = [
  'autoExecutionPolicy',
  'sandboxMode',
  'fileAccessPolicy',
  'internetAccessPolicy',
  'permissionPreset',
  'artifactReviewMode',
];

const PROJECT_SOURCE_PRIORITY = {
  'antigravity-local': 0,
  'antigravity-host': 1,
  'remote-cloud': 2,
  'disk-unregistered': 3,
  'github-unregistered': 4,
};

function sanitizeProjectSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of SAFE_PROJECT_SETTING_KEYS) {
    const val = raw[key];
    if (typeof val === 'string' || typeof val === 'boolean' || typeof val === 'number') {
      out[key] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function pickHigherPrioritySource(current, candidate) {
  if (!current) return candidate || 'antigravity-local';
  if (!candidate) return current;
  const pCur = PROJECT_SOURCE_PRIORITY[current] ?? 99;
  const pCand = PROJECT_SOURCE_PRIORITY[candidate] ?? 99;
  return pCand < pCur ? candidate : current;
}

function normalizeRepoSlug(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'local-only') return null;
  if (trimmed.includes('://') || trimmed.includes('@') || trimmed.endsWith('.git')) {
    const normalized = normalizeGitRemote(trimmed);
    return normalized && normalized !== 'local-only' ? normalized.toLowerCase() : null;
  }
  return trimmed.includes('/') ? trimmed.toLowerCase() : null;
}

const PROXY_HEADERS = [
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'via',
  'x-forwarded-host',
];

function defaultLogger(entry) {
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), service: 'agy-hub', ...entry })}\n`);
}

function readJsonFileSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function defaultGetGitSha(repoDir) {
  if (!repoDir || !fs.existsSync(repoDir)) return null;
  try {
    const out = execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const sha = out.trim();
    return sha || null;
  } catch {
    return null;
  }
}

function parseReportTokens(rawValue, logger) {
  if (!rawValue) return {};
  if (typeof rawValue === 'object' && !Array.isArray(rawValue)) {
    const out = {};
    for (const [k, v] of Object.entries(rawValue)) {
      if (typeof k === 'string' && k.length > 0 && typeof v === 'string' && v.length > 0) {
        out[k] = v;
      }
    }
    return out;
  }
  if (typeof rawValue === 'string') {
    try {
      const parsed = JSON.parse(rawValue);
      return parseReportTokens(parsed, logger);
    } catch (err) {
      logger?.({
        level: 'warn',
        event: 'invalid_report_tokens_env',
        error: err instanceof Error ? err.message : String(err),
      });
      return {};
    }
  }
  return {};
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isLoopbackAddress(addr) {
  if (typeof addr !== 'string') return false;
  const normalized = addr.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  );
}

function hasProxyHeader(headers) {
  return PROXY_HEADERS.some((name) => {
    const val = headers[name];
    return typeof val === 'string' ? val.trim().length > 0 : Array.isArray(val) && val.length > 0;
  });
}

function authorizeMutation(req, { reportTokens, getRemoteAddress }) {
  const headers = req.headers || {};
  const remoteAddr = getRemoteAddress(req);
  const authHeader = headers.authorization;

  // 1. Explicit Authorization header: must validate strictly against AGY_REPORT_TOKENS.
  if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match) {
      return { ok: false, status: 401, error: 'Malformed Authorization header (expected Bearer token)' };
    }
    const candidate = match[1].trim();
    let matchedScope = null;
    for (const [token, scope] of Object.entries(reportTokens)) {
      if (timingSafeStringEqual(candidate, token)) {
        matchedScope = scope;
      }
    }
    if (!matchedScope) {
      return { ok: false, status: 401, error: 'Invalid bearer token' };
    }
    return { ok: true, method: 'bearer', scope: matchedScope };
  }

  // 2. Tailscale Serve identity header (trusted only when proxied over loopback).
  const tsLogin = headers['tailscale-user-login'];
  if (typeof tsLogin === 'string' && tsLogin.trim().length > 0) {
    if (!isLoopbackAddress(remoteAddr)) {
      return {
        ok: false,
        status: 401,
        error: 'Untrusted Tailscale-User-Login header from non-loopback address',
      };
    }
    return { ok: true, method: 'tailscale-serve', principal: tsLogin.trim(), scope: '*' };
  }

  // 3. Direct loopback without reverse-proxy forwarding headers.
  if (isLoopbackAddress(remoteAddr) && !hasProxyHeader(headers)) {
    return { ok: true, method: 'loopback', scope: '*' };
  }

  return {
    ok: false,
    status: 401,
    error: 'Unauthorized: mutating requests require direct loopback, Tailscale-User-Login via tailscale serve, or a valid Bearer token',
  };
}

function normalizeDns(dns) {
  if (typeof dns !== 'string') return '';
  return dns.trim().toLowerCase().replace(/\.$/, '');
}

function normalizeHostKey(host) {
  if (typeof host !== 'string') return 'unknown';
  return host.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'unknown';
}

function resolveRequestBaseUrl(req, fallbackPort, tailscale) {
  const headers = req.headers || {};
  const rawForwardedHost = typeof headers['x-forwarded-host'] === 'string'
    ? headers['x-forwarded-host'].split(',')[0].trim()
    : '';
  const rawHost = rawForwardedHost || (typeof headers.host === 'string' ? headers.host.trim() : '');
  const safeHost = rawHost && SAFE_HOST_RE.test(rawHost) ? rawHost : `127.0.0.1:${fallbackPort}`;

  const rawProto = typeof headers['x-forwarded-proto'] === 'string'
    ? headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase()
    : '';
  let proto = 'http';
  if (rawProto === 'https' || rawProto === 'http') {
    proto = rawProto;
  } else if (headers['tailscale-user-login'] || safeHost.toLowerCase().endsWith('.ts.net')) {
    proto = 'https';
  }

  const tailnetSuffix = tailscale?.tailnetSuffix || null;
  return {
    hubUrl: `${proto}://${safeHost}`,
    host: safeHost,
    proto,
    tailnetSuffix,
  };
}

function resolveOnboardRepos(fleetConfig, env) {
  const rawEngine = fleetConfig?.repos?.engine || env?.AGY_ENGINE_REPO || DEFAULT_ENGINE_REPO;
  const engineRepo = SAFE_REPO_RE.test(String(rawEngine || '').trim())
    ? String(rawEngine).trim()
    : DEFAULT_ENGINE_REPO;

  const rawConfig = fleetConfig?.repos?.config || env?.AGY_CONFIG_REPO || '';
  const configRepo = SAFE_REPO_RE.test(String(rawConfig || '').trim())
    ? String(rawConfig).trim()
    : CONFIG_REPO_PLACEHOLDER;

  return { engineRepo, configRepo };
}

function renderOnboardPs1({ hubUrl, engineRepo, configRepo }) {
  return [
    '# Antigravity Fleet — Windows Onboarding Script',
    `# Served dynamically by agy-hub (${hubUrl})`,
    "$ErrorActionPreference = 'Stop'",
    '',
    `$env:AGY_HUB_URL = '${hubUrl}'`,
    `$EngineRepo = if ($env:AGY_ENGINE_REPO) { $env:AGY_ENGINE_REPO } else { '${engineRepo}' }`,
    `$ConfigRepo = if ($env:AGY_CONFIG_REPO) { $env:AGY_CONFIG_REPO } else { '${configRepo}' }`,
    '$SrcRoot = Join-Path $HOME ".antigravity-src"',
    '$EngineDir = Join-Path $SrcRoot "antigravity-fleet"',
    '$ConfigDir = Join-Path $SrcRoot "antigravity-config"',
    '',
    'if (-not (Get-Command git -ErrorAction SilentlyContinue)) {',
    '  throw "git is required on PATH before onboarding."',
    '}',
    'if (-not (Get-Command node -ErrorAction SilentlyContinue)) {',
    '  throw "Node.js (v24+) is required on PATH before onboarding."',
    '}',
    'if ($ConfigRepo -like "<*") {',
    '  throw "Set $env:AGY_CONFIG_REPO=<owner/repo> or configure fleet.json repos.config before onboarding."',
    '}',
    '',
    'New-Item -ItemType Directory -Force -Path $SrcRoot | Out-Null',
    'if (Test-Path (Join-Path $EngineDir ".git")) {',
    '  Write-Host "[agy-onboard] Updating engine $EngineDir..."',
    '  git -C $EngineDir pull --ff-only',
    '} else {',
    '  Write-Host "[agy-onboard] Cloning engine https://github.com/$EngineRepo.git..."',
    '  git clone "https://github.com/$EngineRepo.git" $EngineDir',
    '}',
    '',
    'if (Test-Path (Join-Path $ConfigDir ".git")) {',
    '  Write-Host "[agy-onboard] Updating config $ConfigDir..."',
    '  git -C $ConfigDir pull --ff-only',
    '} else {',
    '  Write-Host "[agy-onboard] Cloning config https://github.com/$ConfigRepo.git..."',
    '  git clone "https://github.com/$ConfigRepo.git" $ConfigDir',
    '}',
    '',
    'Write-Host "[agy-onboard] Running bootstrap and pushing audit snapshot to $env:AGY_HUB_URL..."',
    'node (Join-Path $EngineDir "scripts/bootstrap.mjs") --config-root $ConfigDir --push',
    '',
  ].join('\n');
}

function renderOnboardSh({ hubUrl, engineRepo, configRepo }) {
  return [
    '#!/usr/bin/env sh',
    '# Antigravity Fleet — POSIX Onboarding Script',
    `# Served dynamically by agy-hub (${hubUrl})`,
    'set -eu',
    '',
    `export AGY_HUB_URL='${hubUrl}'`,
    `ENGINE_REPO="\${AGY_ENGINE_REPO:-${engineRepo}}"`,
    `CONFIG_REPO="\${AGY_CONFIG_REPO:-${configRepo}}"`,
    'SRC_ROOT="${HOME}/.antigravity-src"',
    'ENGINE_DIR="${SRC_ROOT}/antigravity-fleet"',
    'CONFIG_DIR="${SRC_ROOT}/antigravity-config"',
    '',
    'command -v git >/dev/null 2>&1 || { echo "Error: git is required on PATH." >&2; exit 1; }',
    'command -v node >/dev/null 2>&1 || { echo "Error: Node.js (v24+) is required on PATH." >&2; exit 1; }',
    'case "${CONFIG_REPO}" in',
    '  \\<*) echo "Error: Set AGY_CONFIG_REPO=<owner/repo> or configure fleet.json repos.config." >&2; exit 1 ;;',
    'esac',
    '',
    'mkdir -p "${SRC_ROOT}"',
    'if [ -d "${ENGINE_DIR}/.git" ]; then',
    '  echo "[agy-onboard] Updating engine ${ENGINE_DIR}..."',
    '  git -C "${ENGINE_DIR}" pull --ff-only',
    'else',
    '  echo "[agy-onboard] Cloning engine https://github.com/${ENGINE_REPO}.git..."',
    '  git clone "https://github.com/${ENGINE_REPO}.git" "${ENGINE_DIR}"',
    'fi',
    '',
    'if [ -d "${CONFIG_DIR}/.git" ]; then',
    '  echo "[agy-onboard] Updating config ${CONFIG_DIR}..."',
    '  git -C "${CONFIG_DIR}" pull --ff-only',
    'else',
    '  echo "[agy-onboard] Cloning config https://github.com/${CONFIG_REPO}.git..."',
    '  git clone "https://github.com/${CONFIG_REPO}.git" "${CONFIG_DIR}"',
    'fi',
    '',
    'echo "[agy-onboard] Running bootstrap and pushing audit snapshot to ${AGY_HUB_URL}..."',
    'node "${ENGINE_DIR}/scripts/bootstrap.mjs" --config-root "${CONFIG_DIR}" --push',
    '',
  ].join('\n');
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error(`Request body exceeds limit of ${maxBytes} bytes`);
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON request body');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text, 'utf8'),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(text);
}

function findTailscalePeer(tailscale, { host, tailscaleDns, selfHostName }) {
  if (!tailscale) return null;
  const targetDns = normalizeDns(tailscaleDns);
  const targetHost = (host || '').trim().toLowerCase();

  const selfDns = normalizeDns(tailscale.selfDns);
  const selfHost = (tailscale.selfHost || selfHostName || '').trim().toLowerCase();
  if (
    (targetDns && selfDns && targetDns === selfDns) ||
    (targetHost && selfHost && targetHost === selfHost)
  ) {
    return {
      host: tailscale.selfHost || selfHostName,
      dns: tailscale.selfDns || tailscaleDns || null,
      os: null,
      online: true,
      isSelf: true,
    };
  }

  const peers = Array.isArray(tailscale.peers) ? tailscale.peers : [];
  for (const peer of peers) {
    const pDns = normalizeDns(peer.dns);
    const pHost = (peer.host || '').trim().toLowerCase();
    if (
      (targetDns && pDns && targetDns === pDns) ||
      (targetHost && pHost && targetHost === pHost)
    ) {
      return {
        host: peer.host,
        dns: peer.dns || null,
        os: peer.os || null,
        online: Boolean(peer.online),
        isSelf: false,
      };
    }
  }
  return null;
}

function deriveGitHubOwner(fleetConfig, explicitOwner) {
  if (typeof explicitOwner === 'string' && explicitOwner.trim()) {
    return explicitOwner.trim();
  }
  const configRepo = fleetConfig?.repos?.config;
  if (typeof configRepo === 'string' && configRepo.includes('/')) {
    return configRepo.split('/')[0].trim();
  }
  return '';
}

function defaultFixCommandForUndeclaredOrOffline(instanceId, profileName, isolationType) {
  if (isolationType === 'cloud' || profileName === 'remote') {
    return 'node ~/.antigravity-src/antigravity-fleet/scripts/bootstrap.mjs --config-root ~/.antigravity-src/antigravity-config --build-remote-bundle';
  }
  return `node ~/.antigravity-src/antigravity-fleet/scripts/audit.mjs --config-root ~/.antigravity-src/antigravity-config --push # instance: ${instanceId}`;
}

function parseEnvPort(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : fallback;
}

/**
 * Creates the Antigravity Hub HTTP server instance.
 * Exported for isolated integration testing on ephemeral ports (`port: 0`) and `--demo` mode.
 */
export function createHubServer({
  engineRoot = DEFAULT_ENGINE_ROOT,
  configRoot = null,
  demo = false,
  env = process.env,
  dataDir = null,
  memoryDir = env.AGY_MEMORY_DIR || path.join(os.homedir(), 'memory'),
  host = env.AGY_HUB_HOST || DEFAULT_HOST,
  port = parseEnvPort(env.AGY_HUB_PORT, DEFAULT_PORT),
  reportTokens = env.AGY_REPORT_TOKENS || null,
  githubOwner = env.AGY_GITHUB_OWNER || '',
  githubCacheTtlMs = 300_000,
  execTailscale = null,
  execGh = undefined,
  getGitSha = null,
  hostname = null,
  now = () => new Date(),
  getRemoteAddress = (req) => req.socket?.remoteAddress || '',
  logger = null,
} = {}) {
  const isDemo = Boolean(demo);
  const resolvedEngineRoot = path.resolve(engineRoot || DEFAULT_ENGINE_ROOT);
  const resolvedConfigRoot = resolveConfigRoot({
    configRoot,
    demo: isDemo,
    env,
    engineRoot: resolvedEngineRoot,
  });

  let ephemeralDemoDir = null;
  let effectiveDataDir = dataDir || env.AGY_HUB_DATA_DIR || null;
  if (!effectiveDataDir) {
    if (isDemo) {
      ephemeralDemoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fleet-demo-'));
      effectiveDataDir = ephemeralDemoDir;
    } else {
      effectiveDataDir = path.join(os.homedir(), '.cache', 'antigravity', 'hub');
    }
  }

  const effectiveHostname = hostname || (isDemo ? DEMO_HUB_HOSTNAME : os.hostname());
  const effectiveExecTailscale = execTailscale ?? (isDemo ? createDemoTailscaleExec() : null);
  const effectiveExecGh = execGh !== undefined ? execGh : (isDemo ? createDemoGitHubExec() : undefined);
  const effectiveGetGitSha =
    getGitSha ||
    (isDemo
      ? (dir) => (dir === resolvedConfigRoot ? DEMO_TARGET_CONFIG_SHA : DEMO_TARGET_MEMORY_SHA)
      : defaultGetGitSha);
  const effectiveGithubOwner = githubOwner || (isDemo ? 'acme' : '');
  const resolvedMemoryDir = isDemo ? (memoryDir || '__demo_memory__') : (memoryDir ? path.resolve(memoryDir) : null);

  const parsedTokens = parseReportTokens(reportTokens, logger);
  const startedAtMs = now().getTime();
  const publicIndexPath = path.join(__dirname, 'public', 'index.html');

  const store = createStore({
    dataDir: effectiveDataDir,
    now,
    onWarning: (w) => logger?.({ level: 'warn', ...w }),
  });

  if (isDemo && store.listSnapshots().length === 0) {
    seedDemoStore(store, now());
  }

  let cachedTailscale = null;
  let lastGitHubScan = null;
  let actualPort = port;

  function loadFleetConfig() {
    if (isDemo) {
      return createDemoFleetConfig();
    }
    const fleetPath = resolveFleetConfigPath(resolvedConfigRoot);
    return readJsonFileSafe(fleetPath, {
      schemaVersion: SCHEMA_VERSION,
      repos: {
        engine: env?.AGY_ENGINE_REPO || DEFAULT_ENGINE_REPO,
        config: env?.AGY_CONFIG_REPO || '',
        memory: '',
      },
      hub: { serviceName: 'agy-hub', port: DEFAULT_PORT, fallbackUrls: [] },
      projectRoots: [],
      projectProfiles: {},
      remoteProjects: [],
      instances: {},
    });
  }

  function loadRemoteSyncConfig() {
    if (isDemo) {
      return createDemoRemoteSync(now());
    }
    const remoteSyncPath = resolveRemoteSyncPath(resolvedConfigRoot);
    return readJsonFileSafe(remoteSyncPath, null);
  }

  function loadEffectiveBaseInventory() {
    if (isDemo) {
      return createDemoBaseInventory();
    }
    return loadBaseInventory(resolvedConfigRoot);
  }

  function getTailscaleStatus(force = false) {
    if (!force && cachedTailscale) {
      return cachedTailscale;
    }
    try {
      cachedTailscale = readTailscaleStatus(effectiveExecTailscale || undefined);
    } catch {
      cachedTailscale = { selfHost: null, selfDns: null, tailnetSuffix: null, peers: [] };
    }
    return cachedTailscale;
  }

  function getTargets() {
    return {
      targetConfigSha: effectiveGetGitSha(resolvedConfigRoot),
      targetMemorySha: resolvedMemoryDir ? effectiveGetGitSha(resolvedMemoryDir) : null,
    };
  }

  function buildFleetState(req, { forceTailscale = false } = {}) {
    const fleetConfig = loadFleetConfig();
    const remoteSync = loadRemoteSyncConfig();
    const profiles = loadProfiles(resolvedConfigRoot);
    const baseInventory = loadEffectiveBaseInventory();
    const tailscale = getTailscaleStatus(forceTailscale);
    const { targetConfigSha, targetMemorySha } = getTargets();
    const remoteParity = evaluateRemoteParity({
      remoteSync,
      targetConfigSha,
      baseSkills: baseInventory.skills,
    });

    const records = store.listSnapshots();
    const recordMap = new Map(records.map((r) => [r.instanceId, r]));
    const declaredInstances =
      fleetConfig && typeof fleetConfig.instances === 'object' && fleetConfig.instances
        ? fleetConfig.instances
        : {};

    const allIds = new Set([...Object.keys(declaredInstances), ...recordMap.keys()]);
    const evaluatedInstances = [];

    for (const instanceId of [...allIds].sort()) {
      const rec = recordMap.get(instanceId) || null;
      const declared = declaredInstances[instanceId] || null;

      if (rec) {
        const snap = rec.snapshot;
        const id = snap.identity;
        const profileObj = profiles[id.profile] || null;
        const evalRes = evaluateInstance({
          snapshot: snap,
          profile: profileObj,
          targetConfigSha,
          targetMemorySha,
        });

        const violations = [...(evalRes.violations || [])];
        let status = evalRes.status || 'ok';

        if (id.isolationType === 'cloud' || id.profile === 'remote') {
          for (const rv of remoteParity.violations || []) {
            const exists = violations.some((v) => v.layer === rv.layer && v.field === rv.field);
            if (!exists) {
              violations.push(rv);
            }
          }
          if (remoteParity.status === 'warn' && status === 'ok') {
            status = 'warn';
          }
        }

        const matchedPeer = findTailscalePeer(tailscale, {
          host: id.host,
          tailscaleDns: id.tailscaleDns,
          selfHostName: effectiveHostname,
        });
        const isCloud = id.isolationType === 'cloud';
        const isHubHost =
          !isCloud &&
          (Boolean(matchedPeer?.isSelf) ||
            (id.host || '').trim().toLowerCase() === (effectiveHostname || '').trim().toLowerCase());
        const online = isCloud ? true : matchedPeer ? matchedPeer.online : isHubHost ? true : true;

        evaluatedInstances.push({
          instanceId,
          host: id.host,
          agentName: id.agentName,
          profile: id.profile,
          isolationType: id.isolationType,
          containerImage: id.containerImage ?? null,
          tailscaleDns: id.tailscaleDns || matchedPeer?.dns || null,
          os: id.os,
          arch: id.arch,
          nodeVersion: id.nodeVersion,
          connectHint: id.connectHint || '',
          declared: Boolean(declared),
          reported: true,
          online,
          isHubHost,
          reportedAt: snap.reportedAt,
          lastReceivedAt: rec.lastReceivedAt,
          firstSeenAt: rec.firstSeenAt,
          reportCount: rec.reportCount,
          recentReports: rec.recentReports,
          config: snap.config,
          memory: snap.memory,
          projects: Array.isArray(snap.projects)
            ? snap.projects.map((p) => {
                if (!p || typeof p !== 'object') return p;
                const declaredProjProfile = fleetConfig?.projectProfiles?.[p.name];
                const safeSettings = sanitizeProjectSettings(p.projectSettings);
                return {
                  ...p,
                  ...(declaredProjProfile ? { profile: declaredProjProfile } : {}),
                  projectSettings: safeSettings,
                };
              })
            : [],
          status,
          violations,
          fixCmd: evalRes.fixCmd || null,
        });
      } else if (declared) {
        const parts = instanceId.split('/');
        const hostName = declared.host || parts[0] || instanceId;
        const agentName = parts[1] || 'default';
        const profileName = declared.profile || 'personal';
        const isolationType = declared.isolationType || 'native';
        const isCloud = isolationType === 'cloud';
        const matchedPeer = findTailscalePeer(tailscale, {
          host: hostName,
          tailscaleDns: null,
          selfHostName: effectiveHostname,
        });
        const isHubHost =
          !isCloud &&
          (Boolean(matchedPeer?.isSelf) ||
            hostName.trim().toLowerCase() === (effectiveHostname || '').trim().toLowerCase());

        const violations = [];
        if (isCloud || profileName === 'remote') {
          if (remoteParity.violations?.length) {
            violations.push(...remoteParity.violations);
          } else {
            violations.push({
              layer: 'base',
              field: 'remoteSync',
              expected: targetConfigSha || 'synced',
              actual: 'not yet reported',
              severity: 'warn',
            });
          }
        } else {
          violations.push({
            layer: 'base',
            field: 'heartbeat',
            expected: 'reported snapshot',
            actual: 'never reported (offline)',
            severity: 'warn',
          });
        }

        const prof = profiles[profileName] || null;
        const syncedSha = isCloud && typeof remoteSync?.syncedConfigSha === 'string'
          ? remoteSync.syncedConfigSha
          : null;
        const syncedSkillObjs = isCloud && Array.isArray(remoteSync?.syncedSkills)
          ? remoteSync.syncedSkills.map((s) => ({ name: s, source: 'base' }))
          : [];

        evaluatedInstances.push({
          instanceId,
          host: hostName,
          agentName,
          profile: profileName,
          isolationType,
          containerImage: null,
          tailscaleDns: matchedPeer?.dns || (isCloud ? 'antigravity.google.com' : null),
          os: matchedPeer?.os || (isCloud ? 'Google Cloud (Linux)' : 'Unknown'),
          arch: 'unknown',
          nodeVersion: 'unknown',
          connectHint: isCloud
            ? 'Remote Agents (Web/App) — sync via bootstrap --build-remote-bundle'
            : 'Declared in fleet.json — waiting for first audit.mjs --push report',
          declared: true,
          reported: false,
          online: isCloud ? true : Boolean(matchedPeer?.online),
          isHubHost,
          reportedAt: isCloud ? (remoteSync?.syncedAt || null) : null,
          lastReceivedAt: null,
          firstSeenAt: null,
          reportCount: 0,
          recentReports: [],
          config: {
            appliedSha: syncedSha,
            targetSha: targetConfigSha,
            behindCount: 0,
            dirty: false,
            hookTestsPassed: null,
            hooksSummary: isCloud ? 'Not supported in cloud' : 'Not reported yet',
            permissionPreset: prof?.expectedPermission || 'unknown',
            plugins: [],
            mcpServerNames: [],
            loadedRules: isCloud ? baseInventory.rules : [],
            loadedSkills: syncedSkillObjs,
            loadedHooks: [],
          },
          memory: {
            scope: prof?.memoryScope || 'isolated',
            detail: isCloud ? 'Attached GitHub repo' : 'Not reported yet',
            repoSha: null,
            behindCount: 0,
            dirty: false,
            fileCount: 0,
          },
          projects: isCloud && Array.isArray(fleetConfig?.remoteProjects)
            ? fleetConfig.remoteProjects
                .filter((rp) => rp && typeof rp === 'object' && rp.name)
                .map((rp) => ({
                  name: rp.name,
                  profile: fleetConfig?.projectProfiles?.[rp.name] || rp.profile || 'code-repo',
                  source: 'remote-cloud',
                }))
            : [],
          status: violations.length > 0 ? 'warn' : 'ok',
          violations,
          fixCmd: defaultFixCommandForUndeclaredOrOffline(instanceId, profileName, isolationType),
        });
      }
    }

    // Group into Host -> Instances matrix
    const hostsMap = new Map();
    for (const inst of evaluatedInstances) {
      const hostKey = normalizeHostKey(inst.host);
      let hostEntry = hostsMap.get(hostKey);
      if (!hostEntry) {
        hostEntry = {
          id: hostKey,
          name: inst.host,
          os: inst.os,
          dns: inst.tailscaleDns || '',
          online: inst.online,
          isHubHost: inst.isHubHost,
          isCloud: inst.isolationType === 'cloud',
          instances: [],
        };
        hostsMap.set(hostKey, hostEntry);
      } else {
        if (inst.online) hostEntry.online = true;
        if (inst.isHubHost) hostEntry.isHubHost = true;
        if (!hostEntry.dns && inst.tailscaleDns) hostEntry.dns = inst.tailscaleDns;
        if (hostEntry.os === 'Unknown' && inst.os && inst.os !== 'Unknown') hostEntry.os = inst.os;
      }
      hostEntry.instances.push(inst);
    }

    const hosts = [...hostsMap.values()];
    const reqInfo = req
      ? resolveRequestBaseUrl(req, actualPort, tailscale)
      : {
          hubUrl: tailscale.tailnetSuffix
            ? `https://${fleetConfig?.hub?.serviceName || 'agy-hub'}.${tailscale.tailnetSuffix}`
            : `http://${host}:${actualPort}`,
          tailnetSuffix: tailscale.tailnetSuffix,
        };

    const serviceName = fleetConfig?.hub?.serviceName || 'agy-hub';
    const { engineRepo, configRepo } = resolveOnboardRepos(fleetConfig, env);
    const summary = {
      hostCount: hosts.length,
      instanceCount: evaluatedInstances.length,
      reportedCount: evaluatedInstances.filter((i) => i.reported).length,
      ok: evaluatedInstances.filter((i) => i.status === 'ok').length,
      warn: evaluatedInstances.filter((i) => i.status === 'warn').length,
      err: evaluatedInstances.filter((i) => i.status === 'err').length,
    };

    return {
      ok: true,
      generatedAt: now().toISOString(),
      schemaVersion: SCHEMA_VERSION,
      hub: {
        service: serviceName,
        activeHost: tailscale.selfHost || effectiveHostname,
        tailscaleDns: tailscale.selfDns || null,
        tailnetSuffix: tailscale.tailnetSuffix || null,
        url: isDemo && tailscale.tailnetSuffix
          ? `https://${serviceName}.${tailscale.tailnetSuffix}`
          : reqInfo.hubUrl,
        method: tailscale.tailnetSuffix ? `svc:${serviceName}` : 'direct',
        engineRepo,
        configRepo,
        demo: isDemo,
      },
      targetConfigSha,
      targetMemorySha,
      summary,
      tailscale: {
        available: Boolean(tailscale.selfDns || tailscale.selfHost || (tailscale.peers && tailscale.peers.length)),
        selfHost: tailscale.selfHost || null,
        selfDns: tailscale.selfDns || null,
        tailnetSuffix: tailscale.tailnetSuffix || null,
        peerCount: Array.isArray(tailscale.peers) ? tailscale.peers.length : 0,
      },
      baseInventory,
      profiles,
      remoteParity,
      hosts,
      instances: evaluatedInstances,
    };
  }

  async function buildProjectsState(req, { forceGitHub = false, includeIgnored = false } = {}) {
    const fleetConfig = loadFleetConfig();
    const fleetState = buildFleetState(req);
    const projectProfiles =
      fleetConfig && typeof fleetConfig.projectProfiles === 'object' && fleetConfig.projectProfiles
        ? fleetConfig.projectProfiles
        : {};

    const owner = deriveGitHubOwner(fleetConfig, effectiveGithubOwner);
    const ghScan = await scanGitHubRepos({
      owner,
      execGh: effectiveExecGh,
      cacheTtlMs: githubCacheTtlMs,
      force: forceGitHub,
      now: () => now().getTime(),
    });
    lastGitHubScan = ghScan;

    const byKey = new Map();

    function projectCorrelationKey(name, repo) {
      const slug = normalizeRepoSlug(repo);
      if (slug) {
        return `repo:${slug}`;
      }
      return `local:${String(name || '').trim().toLowerCase()}`;
    }

    // 1. Seed from all reported instances' projects (preserving Antigravity registry metadata)
    for (const inst of fleetState.instances) {
      if (!inst.reported) continue;
      for (const proj of inst.projects || []) {
        if (!proj || typeof proj !== 'object' || !proj.name) continue;
        const key = projectCorrelationKey(proj.name, proj.repo);
        let acc = byKey.get(key);
        const declaredProfile = projectProfiles[proj.name] || proj.profile || 'code-repo';
        const projSource =
          typeof proj.source === 'string' && proj.source
            ? proj.source
            : inst.isolationType === 'native'
              ? 'antigravity-local'
              : inst.isolationType === 'cloud'
                ? 'remote-cloud'
                : 'antigravity-host';
        const projFolders =
          Array.isArray(proj.folders) && proj.folders.length > 0
            ? proj.folders.filter((f) => typeof f === 'string' && f.trim())
            : proj.localPath
              ? [proj.localPath]
              : [];
        const safeSettings = sanitizeProjectSettings(proj.projectSettings);

        if (!acc) {
          acc = {
            projectId: typeof proj.projectId === 'string' ? proj.projectId : null,
            name: proj.name,
            repo: proj.repo || 'local-only',
            source: projSource,
            folders: new Set(projFolders),
            projectSettings: safeSettings,
            profile: declaredProfile,
            stack: proj.stack || 'Unknown',
            hasAgentsMd: Boolean(proj.hasAgentsMd),
            rulesFiles: new Set(Array.isArray(proj.rulesFiles) ? proj.rulesFiles : []),
            skillsFiles: new Set(Array.isArray(proj.skillsFiles) ? proj.skillsFiles : []),
            hasEnvJson: Boolean(proj.hasEnvJson),
            hasSkipVerify: Boolean(proj.hasSkipVerify),
            detectedLinters: new Set(Array.isArray(proj.detectedLinters) ? proj.detectedLinters : []),
            dirty: Boolean(proj.dirty),
            branches: new Set(proj.branch ? [proj.branch] : []),
            localPaths: new Map(),
            mountedInstances: [],
            sources: new Set(['local']),
            githubUrl: null,
            remoteRepos: new Set(),
            driveResources: new Set(),
            notes: null,
          };
          byKey.set(key, acc);
        } else {
          if (!acc.projectId && typeof proj.projectId === 'string') {
            acc.projectId = proj.projectId;
          }
          acc.source = pickHigherPrioritySource(acc.source, projSource);
          for (const f of projFolders) acc.folders.add(f);
          if (safeSettings) {
            acc.projectSettings = { ...(acc.projectSettings || {}), ...safeSettings };
          }
          if (acc.repo === 'local-only' && proj.repo && proj.repo !== 'local-only') {
            acc.repo = proj.repo;
          }
          if ((!acc.stack || acc.stack.toLowerCase() === 'unknown') && proj.stack) acc.stack = proj.stack;
          acc.hasAgentsMd = acc.hasAgentsMd || Boolean(proj.hasAgentsMd);
          acc.hasEnvJson = acc.hasEnvJson || Boolean(proj.hasEnvJson);
          acc.hasSkipVerify = acc.hasSkipVerify || Boolean(proj.hasSkipVerify);
          acc.dirty = acc.dirty || Boolean(proj.dirty);
          for (const r of proj.rulesFiles || []) acc.rulesFiles.add(r);
          for (const s of proj.skillsFiles || []) acc.skillsFiles.add(s);
          for (const l of proj.detectedLinters || []) acc.detectedLinters.add(l);
          if (proj.branch) acc.branches.add(proj.branch);
          acc.sources.add('local');
        }

        if (proj.localPath) {
          acc.localPaths.set(inst.instanceId, proj.localPath);
        }
        if (!acc.mountedInstances.some((m) => m.instanceId === inst.instanceId)) {
          acc.mountedInstances.push({
            instanceId: inst.instanceId,
            host: inst.host,
            profile: inst.profile,
            isolationType: inst.isolationType,
            status: inst.status,
            violations: inst.violations,
          });
        }
      }
    }

    // 2. Merge declarative Cloud Remote Agents projects (mounted on remote-agents/cloud)
    const githubReposList = ghScan.ok && Array.isArray(ghScan.repos) ? ghScan.repos : [];
    const remoteProjects = buildRemoteProjects({
      fleetConfig,
      githubRepos: githubReposList,
    });
    const declaredRemoteEntries = Array.isArray(fleetConfig?.remoteProjects)
      ? fleetConfig.remoteProjects
      : [];
    const declaredRemoteByName = new Map(
      declaredRemoteEntries
        .filter((e) => e && typeof e === 'object' && typeof e.name === 'string')
        .map((e) => [e.name.trim().toLowerCase(), e])
    );

    const cloudInst =
      fleetState.instances.find((i) => i.instanceId === 'remote-agents/cloud') ||
      fleetState.instances.find((i) => i.isolationType === 'cloud') || {
        instanceId: 'remote-agents/cloud',
        host: 'Remote Agents',
        profile: 'remote',
        isolationType: 'cloud',
        status: fleetState.remoteParity?.status === 'warn' ? 'warn' : 'ok',
        violations: fleetState.remoteParity?.violations || [],
      };
    const cloudMount = {
      instanceId: cloudInst.instanceId,
      host: cloudInst.host,
      profile: cloudInst.profile,
      isolationType: cloudInst.isolationType,
      status: cloudInst.status,
      violations: cloudInst.violations || [],
    };

    const remoteByRepoSlug = new Map();

    for (const rp of Array.isArray(remoteProjects) ? remoteProjects : []) {
      if (!rp || typeof rp !== 'object' || !rp.name) continue;
      const lowerName = rp.name.trim().toLowerCase();
      const rawDecl = declaredRemoteByName.get(lowerName) || null;
      const key = `remote:${lowerName}`;
      const declaredProfile = rp.profile || rawDecl?.profile || projectProfiles[rp.name] || 'code-repo';

      const repoCandidates = [
        ...(Array.isArray(rp.repos) ? rp.repos : []),
        ...(Array.isArray(rawDecl?.repos) ? rawDecl.repos : []),
        ...(typeof rp.repo === 'string' && rp.repo && rp.repo !== 'local-only' ? [rp.repo] : []),
      ].filter((r) => typeof r === 'string' && r.trim());
      const uniqueRepos = [...new Set(repoCandidates)];

      const driveResources = [
        ...(Array.isArray(rp.driveResources) ? rp.driveResources : []),
        ...(Array.isArray(rawDecl?.driveResources) ? rawDecl.driveResources : []),
      ].filter((d) => typeof d === 'string' && d.trim());
      const notes =
        (typeof rp.notes === 'string' && rp.notes.trim()) ||
        (typeof rawDecl?.notes === 'string' && rawDecl.notes.trim()) ||
        null;

      const acc = {
        projectId: typeof rp.projectId === 'string' ? rp.projectId : null,
        name: rp.name,
        repo: rp.repo || uniqueRepos[0] || 'local-only',
        source: 'remote-cloud',
        folders: new Set(Array.isArray(rp.folders) ? rp.folders.filter((f) => typeof f === 'string' && f.trim()) : []),
        projectSettings: sanitizeProjectSettings(rp.projectSettings),
        profile: declaredProfile,
        stack: rp.stack || 'Cloud Workspace',
        hasAgentsMd: Boolean(rp.hasAgentsMd),
        rulesFiles: new Set(Array.isArray(rp.rulesFiles) ? rp.rulesFiles : []),
        skillsFiles: new Set(Array.isArray(rp.skillsFiles) ? rp.skillsFiles : []),
        hasEnvJson: Boolean(rp.hasEnvJson),
        hasSkipVerify: Boolean(rp.hasSkipVerify),
        detectedLinters: new Set(Array.isArray(rp.detectedLinters) ? rp.detectedLinters : []),
        dirty: false,
        branches: new Set(rp.branch ? [rp.branch] : []),
        localPaths: new Map(),
        mountedInstances: [cloudMount],
        sources: new Set(['remote-cloud']),
        githubUrl: rp.githubUrl || null,
        remoteRepos: new Set(uniqueRepos),
        driveResources: new Set(driveResources),
        notes,
      };
      byKey.set(key, acc);

      for (const r of uniqueRepos) {
        const slug = normalizeRepoSlug(r);
        if (!slug) continue;
        if (!remoteByRepoSlug.has(slug)) {
          remoteByRepoSlug.set(slug, []);
        }
        remoteByRepoSlug.get(slug).push(acc);
      }
    }

    // 3. Correlate GitHub scanner repos (enrich matched Antigravity projects; tag unmatched as github-unregistered)
    if (githubReposList.length > 0) {
      for (const ghRepo of githubReposList) {
        if (!ghRepo || !ghRepo.name) continue;
        const slug = normalizeRepoSlug(ghRepo.repo);
        const key = projectCorrelationKey(ghRepo.name, ghRepo.repo);
        const localAcc = byKey.get(key);
        const remoteMatches = slug ? remoteByRepoSlug.get(slug) || [] : [];

        if (localAcc) {
          localAcc.hasAgentsMd = localAcc.hasAgentsMd || Boolean(ghRepo.hasAgentsMd);
          localAcc.hasEnvJson = localAcc.hasEnvJson || Boolean(ghRepo.hasEnvJson);
          localAcc.hasSkipVerify = localAcc.hasSkipVerify || Boolean(ghRepo.hasSkipVerify);
          if ((!localAcc.stack || localAcc.stack.toLowerCase() === 'unknown') && ghRepo.stack) {
            localAcc.stack = ghRepo.stack;
          }
          for (const r of ghRepo.rulesFiles || []) localAcc.rulesFiles.add(r);
          for (const s of ghRepo.skillsFiles || []) localAcc.skillsFiles.add(s);
          for (const l of ghRepo.detectedLinters || []) localAcc.detectedLinters.add(l);
          localAcc.sources.add('github');
          localAcc.githubUrl = ghRepo.url || localAcc.githubUrl;
        }

        for (const rAcc of remoteMatches) {
          rAcc.hasAgentsMd = rAcc.hasAgentsMd || Boolean(ghRepo.hasAgentsMd);
          rAcc.hasEnvJson = rAcc.hasEnvJson || Boolean(ghRepo.hasEnvJson);
          rAcc.hasSkipVerify = rAcc.hasSkipVerify || Boolean(ghRepo.hasSkipVerify);
          if ((!rAcc.stack || rAcc.stack.toLowerCase() === 'unknown' || rAcc.stack === 'Cloud Workspace') && ghRepo.stack) {
            rAcc.stack = ghRepo.stack;
          }
          for (const r of ghRepo.rulesFiles || []) rAcc.rulesFiles.add(r);
          for (const s of ghRepo.skillsFiles || []) rAcc.skillsFiles.add(s);
          for (const l of ghRepo.detectedLinters || []) rAcc.detectedLinters.add(l);
          if (ghRepo.defaultBranch) rAcc.branches.add(ghRepo.defaultBranch);
          rAcc.sources.add('github');
          rAcc.githubUrl = rAcc.githubUrl || ghRepo.url || null;
        }

        if (!localAcc && remoteMatches.length === 0) {
          const displayName = isDemo && ghRepo.repo ? ghRepo.repo : ghRepo.name;
          const declaredProfile = projectProfiles[displayName] || projectProfiles[ghRepo.name] || 'code-repo';
          const acc = {
            projectId: null,
            name: displayName,
            repo: ghRepo.repo || 'local-only',
            source: 'github-unregistered',
            folders: new Set(),
            projectSettings: null,
            profile: declaredProfile,
            stack: ghRepo.stack || 'Unknown',
            hasAgentsMd: Boolean(ghRepo.hasAgentsMd),
            rulesFiles: new Set(ghRepo.rulesFiles || []),
            skillsFiles: new Set(ghRepo.skillsFiles || []),
            hasEnvJson: Boolean(ghRepo.hasEnvJson),
            hasSkipVerify: Boolean(ghRepo.hasSkipVerify),
            detectedLinters: new Set(ghRepo.detectedLinters || []),
            dirty: false,
            branches: new Set(ghRepo.defaultBranch ? [ghRepo.defaultBranch] : []),
            localPaths: new Map(),
            mountedInstances: [],
            sources: new Set(['github']),
            githubUrl: ghRepo.url || null,
            remoteRepos: new Set(),
            driveResources: new Set(),
            notes: null,
          };
          byKey.set(key, acc);
        }
      }
    }

    let ignoredCount = 0;
    const projects = [];

    for (const acc of byKey.values()) {
      if (acc.profile === 'ignore') {
        ignoredCount += 1;
        if (!includeIgnored) {
          continue;
        }
      }

      const projectObj = {
        projectId: acc.projectId ?? null,
        name: acc.name,
        repo: acc.repo,
        source: acc.source,
        folders: [...acc.folders],
        projectSettings: acc.projectSettings,
        profile: acc.profile,
        stack: acc.stack,
        hasAgentsMd: acc.hasAgentsMd,
        rulesFiles: [...acc.rulesFiles].sort(),
        skillsFiles: [...acc.skillsFiles].sort(),
        hasEnvJson: acc.hasEnvJson,
        hasSkipVerify: acc.hasSkipVerify,
        detectedLinters: [...acc.detectedLinters].sort(),
        dirty: acc.dirty,
        branches: [...acc.branches].sort(),
        localPaths: Object.fromEntries(acc.localPaths.entries()),
        instances: acc.mountedInstances.map((m) => m.instanceId),
        mountedInstances: acc.mountedInstances,
        sources: [...acc.sources].sort(),
        githubUrl: acc.githubUrl,
        ...(acc.remoteRepos.size > 0 ? { remoteRepos: [...acc.remoteRepos] } : {}),
        ...(acc.driveResources.size > 0 ? { driveResources: [...acc.driveResources] } : {}),
        ...(acc.notes ? { notes: acc.notes } : {}),
      };

      const evaluation = evaluateProject({
        project: projectObj,
        mountedInstances: acc.mountedInstances,
      });

      projects.push({
        ...projectObj,
        status: evaluation.status,
        issues: Array.isArray(evaluation.issues) ? evaluation.issues : [],
      });
    }

    const rank = { err: 0, warn: 1, ok: 2 };
    projects.sort((a, b) => {
      const ra = rank[a.status] ?? 3;
      const rb = rank[b.status] ?? 3;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });

    const nonIgnored = projects.filter((p) => p.profile !== 'ignore');
    const localCount = nonIgnored.filter(
      (p) => p.source === 'antigravity-local' || p.source === 'antigravity-host'
    ).length;
    const remoteCloudCount = nonIgnored.filter((p) => p.source === 'remote-cloud').length;
    const githubUnregisteredCount = nonIgnored.filter(
      (p) => p.source === 'github-unregistered'
    ).length;

    return {
      ok: true,
      generatedAt: now().toISOString(),
      github: {
        ok: ghScan.ok,
        owner,
        scannedAt: ghScan.scannedAt,
        repoCount: ghScan.repos.length,
        error: ghScan.error || null,
        warnings: ghScan.warnings || [],
      },
      countsBySource: {
        antigravity: localCount + remoteCloudCount,
        local: localCount,
        remoteCloud: remoteCloudCount,
        githubUnregistered: githubUnregisteredCount,
      },
      remoteProjectsConfigured: declaredRemoteEntries.length,
      summary: {
        total: projects.length,
        ok: projects.filter((p) => p.status === 'ok').length,
        warn: projects.filter((p) => p.status === 'warn').length,
        err: projects.filter((p) => p.status === 'err').length,
        ignoredCount,
      },
      projects,
    };
  }

  async function handleRequest(req, res) {
    const startMs = Date.now();
    const method = (req.method || 'GET').toUpperCase();
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    try {
      // GET / or /index.html -> Web Dashboard
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        if (!fs.existsSync(publicIndexPath)) {
          sendText(res, 500, 'Dashboard asset missing (hub/public/index.html)');
          return;
        }
        const html = fs.readFileSync(publicIndexPath, 'utf8');
        sendText(res, 200, html, 'text/html; charset=utf-8', {
          'Referrer-Policy': 'same-origin',
          'Content-Security-Policy':
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
        });
        return;
      }

      // GET /favicon.ico -> avoid 404 console error in browsers
      if (method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204, {
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end();
        return;
      }

      // GET /api/health
      if (method === 'GET' && pathname === '/api/health') {
        const tailscale = getTailscaleStatus(false);
        const { targetConfigSha, targetMemorySha } = getTargets();
        const fleetConfig = loadFleetConfig();
        const declaredCount = Object.keys(fleetConfig?.instances || {}).length;
        const reportedIds = new Set(store.listSnapshots().map((r) => r.instanceId));
        for (const id of Object.keys(fleetConfig?.instances || {})) {
          reportedIds.add(id);
        }
        const reqInfo = resolveRequestBaseUrl(req, actualPort, tailscale);

        sendJson(res, 200, {
          ok: true,
          service: 'agy-hub',
          demo: isDemo,
          activeHost: tailscale.selfHost || effectiveHostname,
          tailscaleDns: tailscale.selfDns || null,
          tailnetSuffix: tailscale.tailnetSuffix || null,
          hubUrl: reqInfo.hubUrl,
          uptimeSec: Math.max(0, Math.floor((now().getTime() - startedAtMs) / 1000)),
          targetConfigSha,
          targetMemorySha,
          instanceCount: reportedIds.size,
          reportedInstanceCount: store.listSnapshots().length,
          declaredInstanceCount: declaredCount,
          schemaVersion: SCHEMA_VERSION,
        });
        return;
      }

      // POST /api/report
      if (method === 'POST' && pathname === '/api/report') {
        const auth = authorizeMutation(req, { reportTokens: parsedTokens, getRemoteAddress });
        if (!auth.ok) {
          sendJson(res, auth.status, { ok: false, error: auth.error });
          return;
        }

        const body = await readJsonBody(req);
        const validation = validateSnapshot(body);
        if (!validation.ok) {
          sendJson(res, 400, {
            ok: false,
            error: 'Invalid snapshot payload',
            errors: validation.errors || [],
          });
          return;
        }

        const snapshot = validation.value || body;
        const instanceId = snapshot.identity.instanceId;

        if (auth.scope !== '*' && auth.scope !== instanceId) {
          sendJson(res, 403, {
            ok: false,
            error: 'Bearer token is not authorized to report for this instanceId',
            instanceId,
          });
          return;
        }

        const record = store.upsertSnapshot(snapshot);
        const profiles = loadProfiles(resolvedConfigRoot);
        const { targetConfigSha, targetMemorySha } = getTargets();
        const evaluation = evaluateInstance({
          snapshot,
          profile: profiles[snapshot.identity.profile] || null,
          targetConfigSha,
          targetMemorySha,
        });

        logger?.({
          level: 'info',
          event: 'snapshot_reported',
          instanceId,
          authMethod: auth.method,
          status: evaluation.status,
          durationMs: Date.now() - startMs,
        });

        sendJson(res, 200, {
          ok: true,
          instanceId,
          receivedAt: record.lastReceivedAt,
          reportCount: record.reportCount,
          evaluation,
        });
        return;
      }

      // GET /api/fleet
      if (method === 'GET' && pathname === '/api/fleet') {
        const state = buildFleetState(req);
        sendJson(res, 200, state);
        return;
      }

      // GET /api/projects
      if (method === 'GET' && pathname === '/api/projects') {
        const includeIgnored = parsedUrl.searchParams.get('includeIgnored') === 'true' ||
          parsedUrl.searchParams.get('includeIgnored') === '1';
        const state = await buildProjectsState(req, { includeIgnored });
        sendJson(res, 200, state);
        return;
      }

      // POST /api/refresh
      if (method === 'POST' && pathname === '/api/refresh') {
        const auth = authorizeMutation(req, { reportTokens: parsedTokens, getRemoteAddress });
        if (!auth.ok) {
          sendJson(res, auth.status, { ok: false, error: auth.error });
          return;
        }
        if (auth.scope !== '*') {
          sendJson(res, 403, {
            ok: false,
            error: 'Instance-scoped token cannot trigger fleet-wide refresh',
          });
          return;
        }

        const fleet = buildFleetState(req, { forceTailscale: true });
        const projects = await buildProjectsState(req, { forceGitHub: true });

        sendJson(res, 200, {
          ok: true,
          refreshedAt: now().toISOString(),
          tailscale: fleet.tailscale,
          github: projects.github,
          fleetSummary: fleet.summary,
          projectsSummary: projects.summary,
        });
        return;
      }

      // GET /onboard.ps1
      if (method === 'GET' && pathname === '/onboard.ps1') {
        const tailscale = getTailscaleStatus(false);
        const fleetConfig = loadFleetConfig();
        const { engineRepo, configRepo } = resolveOnboardRepos(fleetConfig, env);
        const { hubUrl } = resolveRequestBaseUrl(req, actualPort, tailscale);
        sendText(res, 200, renderOnboardPs1({ hubUrl, engineRepo, configRepo }), 'text/plain; charset=utf-8');
        return;
      }

      // GET /onboard.sh
      if (method === 'GET' && pathname === '/onboard.sh') {
        const tailscale = getTailscaleStatus(false);
        const fleetConfig = loadFleetConfig();
        const { engineRepo, configRepo } = resolveOnboardRepos(fleetConfig, env);
        const { hubUrl } = resolveRequestBaseUrl(req, actualPort, tailscale);
        sendText(res, 200, renderOnboardSh({ hubUrl, engineRepo, configRepo }), 'text/x-shellscript; charset=utf-8');
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const statusCode = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
      logger?.({
        level: statusCode >= 500 ? 'error' : 'warn',
        event: 'request_error',
        method,
        pathname,
        statusCode,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        sendJson(res, statusCode, {
          ok: false,
          error: statusCode >= 500 ? 'Internal server error' : (err instanceof Error ? err.message : String(err)),
        });
      }
    }
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  function getAddress() {
    const addr = server.address();
    if (!addr || typeof addr === 'string') return null;
    return { host: addr.address, port: addr.port };
  }

  function getUrl() {
    const addr = getAddress();
    const bindHost = addr ? (addr.host === '::' || addr.host === '0.0.0.0' ? '127.0.0.1' : addr.host) : host;
    const bindPort = addr ? addr.port : actualPort;
    return `http://${bindHost}:${bindPort}`;
  }

  function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          actualPort = addr.port;
        }
        resolve({ host, port: actualPort, url: getUrl(), demo: isDemo });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  function cleanupEphemeralDemoDir() {
    if (ephemeralDemoDir && fs.existsSync(ephemeralDemoDir)) {
      try {
        fs.rmSync(ephemeralDemoDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      ephemeralDemoDir = null;
    }
  }

  function stop() {
    return new Promise((resolve) => {
      if (!server.listening) {
        store.close();
        cleanupEphemeralDemoDir();
        resolve();
        return;
      }
      server.close(() => {
        store.close();
        cleanupEphemeralDemoDir();
        resolve();
      });
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  }

  return {
    server,
    store,
    start,
    stop,
    getAddress,
    getUrl,
    demo: isDemo,
    configRoot: resolvedConfigRoot,
    engineRoot: resolvedEngineRoot,
    getLastGitHubScan: () => lastGitHubScan,
  };
}

/**
 * Parse CLI arguments for `node hub/server.mjs`.
 * @param {string[]} argv
 */
export function parseHubArgs(argv) {
  const args = {
    configRoot: null,
    dataDir: null,
    host: null,
    port: null,
    demo: false,
    help: false,
  };

  const requireValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--config-root':
        args.configRoot = requireValue(arg, i);
        i += 1;
        break;
      case '--data-dir':
        args.dataDir = requireValue(arg, i);
        i += 1;
        break;
      case '--host':
        args.host = requireValue(arg, i);
        i += 1;
        break;
      case '--port': {
        const rawPort = requireValue(arg, i);
        const parsed = Number(rawPort);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error(`Invalid --port "${rawPort}": must be an integer between 0 and 65535`);
        }
        args.port = parsed;
        i += 1;
        break;
      }
      case '--demo':
        args.demo = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return args;
}

const HUB_USAGE = `Usage: node hub/server.mjs [options]

Options:
  --config-root <dir>   Path to private antigravity-config repo (or AGY_CONFIG_ROOT)
  --data-dir <dir>      Directory for atomic snapshots.json (default: ~/.cache/antigravity/hub)
  --host <addr>         Bind host (default: 127.0.0.1 or AGY_HUB_HOST)
  --port <port>         Bind port (default: 8787 or AGY_HUB_PORT; 0 for ephemeral)
  --demo                Start Hub seeded with 100% synthetic demo fleet & projects
  -h, --help            Show help
`;

// Direct CLI execution: `node hub/server.mjs`
const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  let cliArgs;
  try {
    cliArgs = parseHubArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`hub error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  if (cliArgs.help) {
    process.stdout.write(HUB_USAGE);
    process.exit(0);
  }

  const hub = createHubServer({
    configRoot: cliArgs.configRoot,
    dataDir: cliArgs.dataDir,
    ...(cliArgs.host ? { host: cliArgs.host } : {}),
    ...(cliArgs.port !== null ? { port: cliArgs.port } : {}),
    demo: cliArgs.demo,
    logger: defaultLogger,
  });

  hub
    .start()
    .then(({ host, port, url, demo }) => {
      defaultLogger({
        level: 'info',
        event: 'hub_started',
        host,
        port,
        url,
        demo,
        configRoot: hub.configRoot,
        dataDir: path.dirname(hub.store.filePath),
      });
    })
    .catch((err) => {
      defaultLogger({
        level: 'error',
        event: 'hub_start_failed',
        error: err instanceof Error ? err.message : String(err),
      });
      process.exitCode = 1;
    });

  const shutdown = (signal) => {
    defaultLogger({ level: 'info', event: 'hub_stopping', signal });
    hub.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
