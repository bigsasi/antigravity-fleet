import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const APP_URI = 'ui://fleet-dashboard/app.html';
export const APP_MIME = 'text/html;profile=mcp-app';
const MAX_APP_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB MCP App limit

const DEFAULT_HUB_SERVICE = 'agy-hub';
const DEFAULT_HUB_PORT = 8787;
const SAFE_PROJECT_SETTING_KEYS = [
  'autoExecutionPolicy',
  'sandboxMode',
  'fileAccessPolicy',
  'internetAccessPolicy',
  'permissionPreset',
  'artifactReviewMode',
];
const CODE_MANIFEST_FILES = [
  'package.json',
  'go.mod',
  'pyproject.toml',
  'Cargo.toml',
  'tsconfig.json',
  'Makefile',
];
const DEFAULT_PROFILES = {
  personal: {
    name: 'personal',
    description: 'Primary personal workstation profile',
    memoryScope: 'shared',
    expectedPermission: 'turbo',
    allowedPlugins: null,
    forbiddenPlugins: [],
    extraRules: [],
    extraSkills: [],
    excludedSkills: [],
  },
  dev: {
    name: 'dev',
    description: 'Isolated development container profile',
    memoryScope: 'isolated',
    expectedPermission: 'auto',
    allowedPlugins: null,
    forbiddenPlugins: ['gmail', 'gcalendar'],
    extraRules: [],
    extraSkills: [],
    excludedSkills: [],
  },
  ops: {
    name: 'ops',
    description: 'Operations container profile',
    memoryScope: 'isolated',
    expectedPermission: 'proceed-in-sandbox',
    allowedPlugins: null,
    forbiddenPlugins: ['gmail', 'gcalendar', 'gdrive'],
    extraRules: [],
    extraSkills: [],
    excludedSkills: [],
  },
  sandbox: {
    name: 'sandbox',
    description: 'Untrusted repository sandbox profile',
    memoryScope: 'isolated',
    expectedPermission: 'proceed-in-sandbox',
    allowedPlugins: null,
    forbiddenPlugins: ['gmail', 'gcalendar', 'gdrive', 'gdocs', 'gsheets'],
    extraRules: [],
    extraSkills: [],
    excludedSkills: [],
  },
  remote: {
    name: 'remote',
    description: 'Cloud Remote Agents profile',
    memoryScope: 'attached',
    expectedPermission: 'turbo',
    allowedPlugins: null,
    forbiddenPlugins: [],
    extraRules: [],
    extraSkills: [],
    excludedSkills: [],
  },
};

/**
 * Emit structured JSON log line to stderr (stdout is reserved for MCP JSON-RPC).
 * Never log secrets, auth headers, or tokens.
 */
function log(level, event, meta = {}) {
  process.stderr.write(
    JSON.stringify({ ts: new Date().toISOString(), level, event, ...meta }) + '\n'
  );
}

function readRuntimePaths(pluginRoot) {
  return readJsonSafe(path.join(pluginRoot, 'runtime-paths.json'));
}

/**
 * Resolve the public antigravity-fleet engine repository root robustly whether
 * running directly from <engine>/plugins/fleet-dashboard/ or installed into
 * ~/.gemini/config/plugins/fleet-dashboard/.
 */
export function resolveEngineRoot({
  env = process.env,
  pluginRoot = PLUGIN_ROOT,
  homeDir = os.homedir(),
} = {}) {
  if (typeof env?.AGY_ENGINE_ROOT === 'string' && env.AGY_ENGINE_ROOT.trim()) {
    return path.resolve(expandHome(env.AGY_ENGINE_ROOT.trim(), homeDir));
  }
  const runtimePaths = readRuntimePaths(pluginRoot);
  const candidates = [];
  if (typeof runtimePaths?.engineRoot === 'string' && runtimePaths.engineRoot.trim()) {
    candidates.push(path.resolve(expandHome(runtimePaths.engineRoot.trim(), homeDir)));
  }
  candidates.push(path.resolve(pluginRoot, '..', '..'));
  candidates.push(path.join(homeDir, '.antigravity-src', 'antigravity-fleet'));
  candidates.push('/opt/antigravity-fleet');

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'lib', 'discover-hub.mjs'))) {
      return dir;
    }
  }
  return candidates[0];
}

/**
 * Resolve the user's private antigravity-config repository root robustly whether
 * running from source or installed into ~/.gemini/config/plugins/fleet-dashboard/.
 */
export function resolveConfigRoot({
  env = process.env,
  pluginRoot = PLUGIN_ROOT,
  homeDir = os.homedir(),
} = {}) {
  if (typeof env?.AGY_CONFIG_ROOT === 'string' && env.AGY_CONFIG_ROOT.trim()) {
    return path.resolve(expandHome(env.AGY_CONFIG_ROOT.trim(), homeDir));
  }
  const runtimePaths = readRuntimePaths(pluginRoot);
  const instanceMeta = readJsonSafe(path.join(homeDir, '.gemini', 'config', '.instance.json'));
  const candidates = [];
  if (typeof runtimePaths?.configRoot === 'string' && runtimePaths.configRoot.trim()) {
    candidates.push(path.resolve(expandHome(runtimePaths.configRoot.trim(), homeDir)));
  }
  if (typeof instanceMeta?.configRoot === 'string' && instanceMeta.configRoot.trim()) {
    candidates.push(path.resolve(expandHome(instanceMeta.configRoot.trim(), homeDir)));
  }
  candidates.push(path.join(homeDir, '.antigravity-src', 'antigravity-config'));
  candidates.push('/opt/antigravity-config');

  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'fleet.json')) ||
      fs.existsSync(path.join(dir, 'fleet.example.json')) ||
      fs.existsSync(path.join(dir, 'profiles'))
    ) {
      return dir;
    }
  }
  return path.join(homeDir, '.antigravity-src', 'antigravity-config');
}

async function importOptionalModule(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return await import(pathToFileURL(filePath).href);
  } catch (err) {
    log('error', 'module_import_failed', { filePath, message: err.message });
    return null;
  }
}

async function loadSharedLibs(engineRoot) {
  const [discoverMod, schemaMod, policyMod, auditMod, projectsMod, githubScannerMod] = await Promise.all([
    importOptionalModule(path.join(engineRoot, 'lib', 'discover-hub.mjs')),
    importOptionalModule(path.join(engineRoot, 'lib', 'schema.mjs')),
    importOptionalModule(path.join(engineRoot, 'lib', 'policy.mjs')),
    importOptionalModule(path.join(engineRoot, 'scripts', 'audit.mjs')),
    importOptionalModule(path.join(engineRoot, 'lib', 'antigravity-projects.mjs')),
    importOptionalModule(path.join(engineRoot, 'hub', 'github-scanner.mjs')),
  ]);
  return { discoverMod, schemaMod, policyMod, auditMod, projectsMod, githubScannerMod };
}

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

function decodeFolderUriFallback(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return '';
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith('file://')) {
    return trimmed;
  }
  try {
    return fileURLToPath(trimmed);
  } catch {
    try {
      const parsed = new URL(trimmed);
      let decoded = decodeURIComponent(parsed.pathname || '');
      if (/^\/[a-zA-Z]:\//.test(decoded)) {
        decoded = decoded.slice(1);
      }
      return decoded;
    } catch {
      return '';
    }
  }
}

function normalizePathKey(p) {
  if (!p) return '';
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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

function inspectProjectFoldersFallback(folders) {
  let repo = 'local-only';
  let branch = null;
  let dirty = false;
  let stack = 'Workspace';
  let hasAgentsMd = false;
  let hasEnvJson = false;
  let hasSkipVerify = false;
  let hasCodeSignals = false;
  const rulesSet = new Set();
  const skillsSet = new Set();
  const lintersSet = new Set();

  for (const folder of folders) {
    if (!folder || !fs.existsSync(folder)) continue;
    const gitInfo = inspectGitRepo(folder);
    if (gitInfo.sha || fs.existsSync(path.join(folder, '.git'))) {
      hasCodeSignals = true;
    }
    if (repo === 'local-only' && gitInfo.remote && gitInfo.remote !== 'local-only') {
      repo = gitInfo.remote;
    }
    if (!branch && gitInfo.branch) branch = gitInfo.branch;
    if (gitInfo.dirty) dirty = true;

    if (fs.existsSync(path.join(folder, 'AGENTS.md'))) hasAgentsMd = true;
    if (fs.existsSync(path.join(folder, '.agents', 'environment.json'))) hasEnvJson = true;
    if (fs.existsSync(path.join(folder, '.skip_auto_verify'))) hasSkipVerify = true;

    const agentsRulesDir = path.join(folder, '.agents', 'rules');
    if (fs.existsSync(agentsRulesDir)) {
      try {
        for (const f of fs.readdirSync(agentsRulesDir)) {
          if (f.endsWith('.md')) rulesSet.add(f);
        }
      } catch {
        // ignore unreadable dir
      }
    }
    const agentsSkillsDir = path.join(folder, '.agents', 'skills');
    if (fs.existsSync(agentsSkillsDir)) {
      try {
        for (const d of fs.readdirSync(agentsSkillsDir, { withFileTypes: true })) {
          if (d.isDirectory()) skillsSet.add(d.name);
        }
      } catch {
        // ignore unreadable dir
      }
    }

    for (const mf of CODE_MANIFEST_FILES) {
      if (fs.existsSync(path.join(folder, mf))) {
        hasCodeSignals = true;
        break;
      }
    }

    const detected = detectProjectStackAndLinters(folder);
    if (stack === 'Workspace' && detected.stack !== 'Workspace') {
      stack = detected.stack;
    }
    for (const l of detected.detectedLinters) lintersSet.add(l);
  }

  return {
    repo,
    branch,
    dirty,
    stack,
    hasAgentsMd,
    rulesFiles: [...rulesSet].sort(),
    skillsFiles: [...skillsSet].sort(),
    hasEnvJson,
    hasSkipVerify,
    detectedLinters: [...lintersSet].sort(),
    hasCodeSignals,
  };
}

/**
 * Minimal safe fallback registry reader used ONLY when lib/antigravity-projects.mjs is unavailable.
 * Reads <homeDir>/.gemini/config/projects/*.json directly and NEVER reads permissionGrants.
 */
function readAntigravityProjectsFallback({ homeDir, fleetConfig = null, isolationType = 'native' }) {
  const projectsDir = path.join(homeDir, '.gemini', 'config', 'projects');
  if (!fs.existsSync(projectsDir)) return [];

  const projectProfiles = fleetConfig?.projectProfiles || {};
  const source = isolationType === 'native' ? 'antigravity-local' : 'antigravity-host';
  let files = [];
  try {
    files = fs.readdirSync(projectsDir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }

  const results = [];
  for (const file of files) {
    const data = readJsonSafe(path.join(projectsDir, file));
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    if (data.sidecar) continue;
    if (data.id === 'outside-of-project') continue;

    const resources = Array.isArray(data.projectResources?.resources)
      ? data.projectResources.resources
      : [];
    const folders = [];
    for (const r of resources) {
      const decoded = decodeFolderUriFallback(r?.folderUri);
      if (decoded && !folders.includes(decoded)) {
        folders.push(decoded);
      }
    }
    const localPath = folders[0] || '';
    const name =
      (typeof data.name === 'string' && data.name.trim()) ||
      (localPath ? path.basename(localPath) : path.basename(file, '.json'));
    if (!name) continue;

    const inspected = inspectProjectFoldersFallback(folders);
    const profile =
      projectProfiles[name] || (inspected.hasCodeSignals ? 'code-repo' : 'docs-only');
    const projectSettings = sanitizeProjectSettings(data.settings);

    results.push({
      projectId: typeof data.id === 'string' ? data.id : null,
      name,
      repo: inspected.repo,
      localPath,
      folders,
      source,
      projectSettings,
      branch: inspected.branch,
      dirty: inspected.dirty,
      profile,
      stack: inspected.stack,
      hasAgentsMd: inspected.hasAgentsMd,
      rulesFiles: inspected.rulesFiles,
      skillsFiles: inspected.skillsFiles,
      hasEnvJson: inspected.hasEnvJson,
      hasSkipVerify: inspected.hasSkipVerify,
      detectedLinters: inspected.detectedLinters,
    });
  }
  return results;
}

/**
 * Minimal fallback remote projects builder used ONLY when lib/antigravity-projects.mjs is unavailable.
 */
function buildRemoteProjectsFallback({ fleetConfig = null, githubRepos = [] }) {
  const entries = Array.isArray(fleetConfig?.remoteProjects) ? fleetConfig.remoteProjects : [];
  const ghBySlug = new Map();
  for (const r of Array.isArray(githubRepos) ? githubRepos : []) {
    const slug = normalizeRepoSlug(r?.repo);
    if (slug) ghBySlug.set(slug, r);
  }

  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || !entry.name.trim()) {
      continue;
    }
    const name = entry.name.trim();
    const repos = Array.isArray(entry.repos)
      ? entry.repos.filter((r) => typeof r === 'string' && r.trim())
      : [];
    const matchedGh = repos
      .map((r) => ghBySlug.get(normalizeRepoSlug(r)))
      .filter(Boolean);

    const rulesSet = new Set();
    const skillsSet = new Set();
    const lintersSet = new Set();
    let hasAgentsMd = false;
    let hasEnvJson = false;
    let hasSkipVerify = false;
    let stack = 'Cloud Workspace';
    let githubUrl = null;
    let branch = null;

    for (const gh of matchedGh) {
      if (gh.hasAgentsMd) hasAgentsMd = true;
      if (gh.hasEnvJson) hasEnvJson = true;
      if (gh.hasSkipVerify) hasSkipVerify = true;
      if (stack === 'Cloud Workspace' && gh.stack) stack = gh.stack;
      if (!githubUrl && gh.url) githubUrl = gh.url;
      if (!branch && gh.defaultBranch) branch = gh.defaultBranch;
      for (const rf of gh.rulesFiles || []) rulesSet.add(rf);
      for (const sf of gh.skillsFiles || []) skillsSet.add(sf);
      for (const l of gh.detectedLinters || []) lintersSet.add(l);
    }

    out.push({
      projectId: null,
      name,
      repo: repos[0] || 'local-only',
      repos,
      localPath: '',
      folders: [],
      source: 'remote-cloud',
      projectSettings: null,
      branch,
      dirty: false,
      profile: fleetConfig?.projectProfiles?.[name] || entry.profile || (repos.length > 0 ? 'code-repo' : 'docs-only'),
      stack,
      hasAgentsMd,
      rulesFiles: [...rulesSet].sort(),
      skillsFiles: [...skillsSet].sort(),
      hasEnvJson,
      hasSkipVerify,
      detectedLinters: [...lintersSet].sort(),
      githubUrl,
      driveResources: Array.isArray(entry.driveResources) ? entry.driveResources : [],
      notes: typeof entry.notes === 'string' ? entry.notes : null,
    });
  }
  return out;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function expandHome(p, homeDir) {
  if (!p) return p;
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

function runGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function inspectGitRepo(dir) {
  if (!dir || !fs.existsSync(dir)) {
    return { sha: null, dirty: false, behindCount: 0, branch: null, remote: null };
  }
  const sha = runGit(dir, ['rev-parse', '--short', 'HEAD']);
  if (!sha) {
    return { sha: null, dirty: false, behindCount: 0, branch: null, remote: null };
  }
  const statusOut = runGit(dir, ['status', '--porcelain']);
  const dirty = Boolean(statusOut && statusOut.length > 0);
  const branch = runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const remoteUrl = runGit(dir, ['remote', 'get-url', 'origin']);
  let behindCount = 0;
  const revList = runGit(dir, ['rev-list', '--count', 'HEAD..@{u}']);
  if (revList && /^\d+$/.test(revList)) {
    behindCount = Number(revList);
  }
  return {
    sha,
    dirty,
    behindCount,
    branch,
    remote: normalizeGitRemote(remoteUrl),
  };
}

export function normalizeGitRemote(url) {
  if (typeof url !== 'string' || !url.trim()) return 'local-only';
  const raw = url.trim().replace(/\.git$/i, '');

  // SSH SCP-style: git@github.com:owner/repo (strip any userinfo before host)
  const scpMatch = raw.match(/^(?:[^@/\s]+@)?[^:/\s]+:([^/\s]+\/[^/\s]+)$/);
  if (scpMatch) {
    return scpMatch[1];
  }

  // Standard URL (https://, http://, ssh://, git://) — strip userinfo/tokens via URL parser
  try {
    const parsed = new URL(raw);
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length >= 2) {
      return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
    }
  } catch {
    // Non-URL local path or unrecognized remote
  }

  return 'local-only';
}

function parseRuleTrigger(mdText) {
  const fm = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return 'always_on';
  const match = fm[1].match(/^\s*trigger\s*:\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*$/m);
  return match ? match[1] : 'always_on';
}

function formatRelativeTime(iso) {
  if (!iso) return 'never';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  if (ms < 0) return 'just now';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 48) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function sanitizeHostId(host) {
  return String(host || 'local')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'local';
}

function detectProjectStackAndLinters(dir) {
  const detectedLinters = [];
  let stack = 'Workspace';

  const pkg = readJsonSafe(path.join(dir, 'package.json'));
  if (pkg) {
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    if (deps.next) stack = 'Next.js / TypeScript';
    else if (deps.typescript) stack = 'Node / TypeScript';
    else stack = 'Node.js';
    if (deps.eslint) detectedLinters.push('eslint');
    if (deps.prettier) detectedLinters.push('prettier');
    if (deps.biome || deps['@biomejs/biome']) detectedLinters.push('biome');
    if (deps.typescript) detectedLinters.push('tsc');
  } else if (fs.existsSync(path.join(dir, 'go.mod'))) {
    stack = 'Go';
    detectedLinters.push('go-vet');
  } else if (
    fs.existsSync(path.join(dir, 'pyproject.toml')) ||
    fs.existsSync(path.join(dir, 'requirements.txt'))
  ) {
    stack = 'Python';
    if (fs.existsSync(path.join(dir, 'ruff.toml'))) detectedLinters.push('ruff');
  } else if (fs.existsSync(path.join(dir, 'Cargo.toml'))) {
    stack = 'Rust';
    detectedLinters.push('clippy');
  }

  return { stack, detectedLinters };
}

/**
 * Fallback read-only local probe used ONLY when scripts/audit.mjs is unavailable.
 * Strictly avoids reading or emitting secrets, OAuth tokens, or auth grants.
 */
export function probeLocalSnapshotFallback({
  configRoot,
  homeDir,
  memoryDir,
  fleetConfig,
  projectsMod = null,
}) {
  const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
  const instanceMeta = readJsonSafe(path.join(geminiConfigDir, '.instance.json')) || {};
  const rawConfig = readJsonSafe(path.join(geminiConfigDir, 'config.json')) || {};
  const rawMcp = readJsonSafe(path.join(geminiConfigDir, 'mcp_config.json')) || {};
  const rawHooks = readJsonSafe(path.join(geminiConfigDir, 'hooks.json')) || {};

  const host = instanceMeta.host || os.hostname();
  const agentName = instanceMeta.agentName || 'default';
  const instanceId = instanceMeta.instanceId || `${sanitizeHostId(host)}/${agentName}`;
  const profile = instanceMeta.profile || 'personal';
  const isolationType = instanceMeta.isolationType || 'native';

  // Read ONLY permissionPreset & plugin names (NEVER tokens/grants/secrets).
  const rawPreset =
    rawConfig.userSettings?.permissionPreset ??
    rawConfig.permissionPreset ??
    rawConfig.permission_preset ??
    null;
  const permissionPreset =
    typeof rawPreset === 'string' && rawPreset.trim()
      ? rawPreset
          .trim()
          .replace(/^AGENT_PERMISSION_PRESET_/i, '')
          .toLowerCase()
          .replace(/_/g, '-')
      : 'unknown';

  const pluginSet = new Set();
  const disabledPlugins = new Set();
  const explicitlyEnabledPlugins = new Set();

  if (Array.isArray(rawConfig.plugins)) {
    for (const p of rawConfig.plugins) {
      if (typeof p === 'string' && p && !p.startsWith('.')) {
        pluginSet.add(p);
        explicitlyEnabledPlugins.add(p);
      } else if (p && typeof p.name === 'string' && !p.name.startsWith('.')) {
        if (p.enabled === false) {
          disabledPlugins.add(p.name);
        } else {
          pluginSet.add(p.name);
          if (p.enabled === true) explicitlyEnabledPlugins.add(p.name);
        }
      }
    }
  } else if (rawConfig.plugins && typeof rawConfig.plugins === 'object') {
    for (const [name, cfg] of Object.entries(rawConfig.plugins)) {
      if (!name || name.startsWith('.')) continue;
      if (cfg === false || cfg?.enabled === false) {
        disabledPlugins.add(name);
      } else {
        pluginSet.add(name);
        if (cfg === true || cfg?.enabled === true) explicitlyEnabledPlugins.add(name);
      }
    }
  }
  const pluginsDir = path.join(geminiConfigDir, 'plugins');
  if (fs.existsSync(pluginsDir)) {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (disabledPlugins.has(entry.name)) continue;
      const manifest = readJsonSafe(path.join(pluginsDir, entry.name, 'plugin.json'));
      if (manifest?.disabled === true && !explicitlyEnabledPlugins.has(entry.name)) continue;
      pluginSet.add(entry.name);
    }
  }

  // Read ONLY top-level MCP server names (never args/env).
  const mcpServerNames =
    rawMcp && typeof rawMcp.mcpServers === 'object' && rawMcp.mcpServers !== null
      ? Object.keys(rawMcp.mcpServers)
      : [];

  const loadedRules = [];
  const rulesDir = path.join(geminiConfigDir, 'rules');
  if (fs.existsSync(rulesDir)) {
    for (const file of fs.readdirSync(rulesDir).filter((f) => f.endsWith('.md')).sort()) {
      try {
        const text = fs.readFileSync(path.join(rulesDir, file), 'utf8');
        loadedRules.push({ name: file, trigger: parseRuleTrigger(text), source: 'local' });
      } catch {
        loadedRules.push({ name: file, trigger: 'always_on', source: 'local' });
      }
    }
  }

  const loadedSkills = [];
  const skillsDir = path.join(geminiConfigDir, 'skills');
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join(skillsDir, entry.name, 'SKILL.md'))) {
        loadedSkills.push({ name: entry.name, source: 'local' });
      }
    }
  }

  const loadedHooks = [];
  if (rawHooks && typeof rawHooks === 'object' && !Array.isArray(rawHooks)) {
    for (const hookName of Object.keys(rawHooks).sort((a, b) => a.localeCompare(b))) {
      const spec = rawHooks[hookName];
      if (!spec || typeof spec !== 'object' || Array.isArray(spec) || spec.enabled === false) {
        continue;
      }
      for (const event of Object.keys(spec).sort((a, b) => a.localeCompare(b))) {
        if (event === 'enabled') continue;
        const handlers = spec[event];
        if (Array.isArray(handlers) && handlers.length > 0) {
          loadedHooks.push({ name: hookName, event });
        }
      }
    }
  }

  const cfgGit = inspectGitRepo(configRoot);
  const memGit = inspectGitRepo(memoryDir);
  let memFiles = 0;
  if (fs.existsSync(memoryDir)) {
    try {
      memFiles = fs
        .readdirSync(memoryDir)
        .filter((f) => !f.startsWith('.') && f.endsWith('.md')).length;
    } catch {
      memFiles = 0;
    }
  }

  // Primary authoritative Antigravity project registry via lib/antigravity-projects.mjs
  // (falls back to minimal direct ~/.gemini/config/projects/*.json reader only if module unavailable).
  const readProjectsFn =
    typeof projectsMod?.readAntigravityProjects === 'function'
      ? projectsMod.readAntigravityProjects
      : readAntigravityProjectsFallback;

  const projects = readProjectsFn({
    homeDir,
    fleetConfig,
    isolationType,
  }).map((p) => ({
    ...p,
    projectSettings: sanitizeProjectSettings(p.projectSettings),
  }));

  // Optional secondary scan of explicit projectRoots (tagged disk-unregistered, deduped by path).
  const registeredPaths = new Set();
  for (const p of projects) {
    if (p.localPath) registeredPaths.add(normalizePathKey(p.localPath));
    for (const f of Array.isArray(p.folders) ? p.folders : []) {
      registeredPaths.add(normalizePathKey(f));
    }
  }

  if (typeof projectsMod?.scanProjectRoots === 'function') {
    const extra = projectsMod.scanProjectRoots({
      fleetConfig,
      homeDir,
      excludePaths: registeredPaths,
    });
    for (const p of extra) {
      projects.push({
        ...p,
        projectSettings: sanitizeProjectSettings(p.projectSettings),
      });
    }
  } else {
    const roots = Array.isArray(fleetConfig?.projectRoots) ? fleetConfig.projectRoots : [];
    const projectProfiles = fleetConfig?.projectProfiles || {};
    const seenNames = new Set(projects.map((p) => p.name));

    for (const rawRoot of roots) {
      const absRoot = expandHome(rawRoot, homeDir);
      if (!absRoot || !fs.existsSync(absRoot)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(absRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const projDir = path.join(absRoot, entry.name);
        if (registeredPaths.has(normalizePathKey(projDir)) || seenNames.has(entry.name)) continue;
        seenNames.add(entry.name);
        registeredPaths.add(normalizePathKey(projDir));
        const inspected = inspectProjectFoldersFallback([projDir]);
        projects.push({
          projectId: null,
          name: entry.name,
          repo: inspected.repo,
          localPath: projDir,
          folders: [projDir],
          source: 'disk-unregistered',
          projectSettings: null,
          branch: inspected.branch,
          dirty: inspected.dirty,
          profile: projectProfiles[entry.name] || (inspected.hasCodeSignals ? 'code-repo' : 'docs-only'),
          stack: inspected.stack,
          hasAgentsMd: inspected.hasAgentsMd,
          rulesFiles: inspected.rulesFiles,
          skillsFiles: inspected.skillsFiles,
          hasEnvJson: inspected.hasEnvJson,
          hasSkipVerify: inspected.hasSkipVerify,
          detectedLinters: inspected.detectedLinters,
        });
      }
    }
  }

  const memoryScope = instanceMeta.memoryScope || 'shared';
  const memoryDetail = memGit.sha
    ? `~/memory (@${memGit.sha}${memGit.behindCount > 0 ? ` · -${memGit.behindCount} behind` : ''})`
    : fs.existsSync(memoryDir)
      ? '~/memory (local directory)'
      : 'not initialized';

  return {
    schemaVersion: 1,
    reportedAt: new Date().toISOString(),
    identity: {
      instanceId,
      host,
      agentName,
      profile,
      isolationType,
      containerImage: instanceMeta.containerImage || null,
      tailscaleDns: null,
      os: `${os.type()} ${os.release()}`,
      arch: os.arch(),
      nodeVersion: process.version,
      connectHint: 'Local offline audit (start agy-hub for live multi-host fleet sync)',
    },
    config: {
      appliedSha: instanceMeta.appliedSha || cfgGit.sha,
      targetSha: cfgGit.sha,
      behindCount: cfgGit.behindCount,
      dirty: cfgGit.dirty,
      hookTestsPassed: loadedHooks.length === 0 ? null : true,
      hooksSummary: loadedHooks.length ? `${loadedHooks.length} configured` : '0 hooks',
      permissionPreset,
      plugins: Array.from(pluginSet).sort(),
      mcpServerNames: mcpServerNames.sort(),
      loadedRules,
      loadedSkills,
      loadedHooks,
    },
    memory: {
      scope: memoryScope,
      detail: memoryDetail,
      repoSha: memGit.sha,
      behindCount: memGit.behindCount,
      dirty: memGit.dirty,
      fileCount: memFiles,
    },
    projects,
  };
}

function fallbackEvaluateInstance({ snapshot, profile, targetConfigSha, targetMemorySha }) {
  const violations = [];
  const prof = profile || DEFAULT_PROFILES[snapshot.identity?.profile] || DEFAULT_PROFILES.personal;
  const cfg = snapshot.config || {};
  const mem = snapshot.memory || {};

  if (cfg.behindCount > 0) {
    violations.push({
      layer: 'base',
      field: 'configSha',
      expected: targetConfigSha || cfg.targetSha || 'latest',
      actual: `${cfg.appliedSha || 'unknown'} (-${cfg.behindCount} behind)`,
      severity: 'warn',
    });
  }
  if (cfg.dirty) {
    violations.push({
      layer: 'base',
      field: 'configDirty',
      expected: 'clean',
      actual: 'uncommitted local changes',
      severity: 'warn',
    });
  }
  if (cfg.hookTestsPassed === false) {
    violations.push({
      layer: 'base',
      field: 'hookTestsPassed',
      expected: 'true',
      actual: 'false',
      severity: 'err',
    });
  }
  if (prof.memoryScope && mem.scope && mem.scope !== prof.memoryScope) {
    violations.push({
      layer: 'memory',
      field: 'memoryScope',
      expected: prof.memoryScope,
      actual: mem.scope,
      severity: 'err',
    });
  }
  if (mem.scope === 'shared' && (mem.behindCount > 0 || mem.dirty)) {
    violations.push({
      layer: 'memory',
      field: 'memorySha',
      expected: targetMemorySha || 'clean/latest',
      actual: mem.behindCount > 0 ? `${mem.repoSha || 'unknown'} (-${mem.behindCount} behind)` : 'dirty',
      severity: 'warn',
    });
  }
  if (prof.expectedPermission && cfg.permissionPreset && cfg.permissionPreset !== prof.expectedPermission) {
    violations.push({
      layer: 'local',
      field: 'permissionPreset',
      expected: prof.expectedPermission,
      actual: cfg.permissionPreset,
      severity: 'err',
    });
  }
  const forbidden = (prof.forbiddenPlugins || []).filter((p) => (cfg.plugins || []).includes(p));
  if (forbidden.length > 0) {
    violations.push({
      layer: 'local',
      field: 'forbiddenPlugins',
      expected: `none of [${prof.forbiddenPlugins.join(', ')}]`,
      actual: `${forbidden.join(', ')} enabled`,
      severity: 'err',
    });
  }

  const hasErr = violations.some((v) => v.severity === 'err');
  const hasWarn = violations.some((v) => v.severity === 'warn');
  const status = hasErr ? 'err' : hasWarn ? 'warn' : 'ok';
  const fixCmd =
    status === 'ok'
      ? null
      : `node ~/.antigravity-src/antigravity-fleet/scripts/bootstrap.mjs --config-root ~/.antigravity-src/antigravity-config --instance ${snapshot.identity.instanceId} --profile ${snapshot.identity.profile}`;
  return { status, violations, fixCmd };
}

function fallbackEvaluateProject({ project, mountedInstances }) {
  if (project.profile === 'docs-only' || project.profile === 'ignore') {
    return { status: 'ok', issues: [] };
  }
  const issues = [];
  let status = 'ok';
  if (!project.hasAgentsMd) {
    issues.push('Missing AGENTS.md');
    status = 'warn';
  }
  if (!project.hasEnvJson) {
    issues.push('Missing .agents/environment.json');
    status = 'warn';
  }
  const risky = (mountedInstances || []).filter((i) => i.status === 'err');
  if (risky.length > 0) {
    issues.push(
      `Mounted on non-compliant instance(s): ${risky.map((i) => i.id || i.instanceId).join(', ')}`
    );
    status = 'err';
  }
  return { status, issues };
}

function normalizeViolation(v) {
  return {
    layer: v.layer || 'local',
    field: v.field || 'policy',
    expected: String(v.expected ?? ''),
    actual: String(v.actual ?? ''),
    severity: v.severity === 'err' ? 'err' : 'warn',
  };
}

/**
 * Convert a single raw snapshot + evaluation (or already-flattened Hub instance)
 * into the unified UI instance record.
 */
function normalizeInstanceRecord(raw, { defaultHost = 'local', isHubOnline = true } = {}) {
  // Shape 1: { snapshot, evaluation, online?, seen? }
  if (raw && raw.snapshot && raw.snapshot.identity) {
    const snap = raw.snapshot;
    const ev = raw.evaluation || { status: 'ok', violations: [], fixCmd: null };
    const id = snap.identity;
    const cfg = snap.config || {};
    const mem = snap.memory || {};
    const violations = Array.isArray(ev.violations) ? ev.violations.map(normalizeViolation) : [];
    const memViol = violations.find((v) => v.layer === 'memory');
    const memoryStatus = memViol
      ? memViol.severity
      : mem.behindCount > 0 || mem.dirty
        ? 'warn'
        : 'ok';
    const hooksStatus =
      id.isolationType === 'cloud'
        ? 'na'
        : cfg.hookTestsPassed === false
          ? 'err'
          : 'ok';

    return {
      id: id.instanceId,
      host: id.host || defaultHost,
      os: id.os || 'Unknown OS',
      dns: id.tailscaleDns || null,
      online: raw.online ?? isHubOnline,
      agent: id.agentName || id.instanceId.split('/')[1] || 'default',
      isolation: id.isolationType || 'native',
      image: id.containerImage || null,
      profile: id.profile || 'personal',
      configSha: cfg.appliedSha || null,
      behind: Number(cfg.behindCount || 0),
      dirty: Boolean(cfg.dirty),
      memoryScope: mem.scope || 'shared',
      memoryDetail: mem.detail || mem.scope || 'unknown',
      memorySha: mem.repoSha || null,
      memoryBehind: Number(mem.behindCount || 0),
      memoryStatus,
      permission: cfg.permissionPreset || 'unknown',
      hooksStatus,
      hooksSummary:
        cfg.hooksSummary ||
        (id.isolationType === 'cloud' ? 'Not supported in cloud' : `${(cfg.loadedHooks || []).length} hooks`),
      loadedRules: Array.isArray(cfg.loadedRules) ? cfg.loadedRules : [],
      loadedSkills: Array.isArray(cfg.loadedSkills) ? cfg.loadedSkills : [],
      loadedHooks: Array.isArray(cfg.loadedHooks) ? cfg.loadedHooks : [],
      plugins: Array.isArray(cfg.plugins) ? cfg.plugins : [],
      mcps: Array.isArray(cfg.mcpServerNames) ? cfg.mcpServerNames : [],
      projects: Array.isArray(snap.projects)
        ? snap.projects.filter((p) => p.profile !== 'ignore').map((p) => p.name)
        : [],
      reportedAt: snap.reportedAt || null,
      lastSeen: snap.reportedAt ? formatRelativeTime(snap.reportedAt) : 'never seen',
      status: ev.status || 'ok',
      violations,
      connectHint: id.connectHint || '',
      fixCmd: ev.fixCmd || null,
      seen: raw.seen !== false,
    };
  }

  // Shape 2: Flattened Hub instance record
  const instanceId = raw.id || raw.instanceId || `${sanitizeHostId(raw.host || defaultHost)}/${raw.agent || raw.agentName || 'default'}`;
  const violations = Array.isArray(raw.violations)
    ? raw.violations.map(normalizeViolation)
    : Array.isArray(raw.evaluation?.violations)
      ? raw.evaluation.violations.map(normalizeViolation)
      : [];
  const status = raw.status || raw.evaluation?.status || (violations.some((v) => v.severity === 'err') ? 'err' : violations.length ? 'warn' : 'ok');
  const memViol = violations.find((v) => v.layer === 'memory');
  const memoryScope = raw.memoryScope || raw.memory?.scope || 'shared';
  const memoryBehind = Number(raw.memoryBehind ?? raw.memory?.behindCount ?? 0);
  const memoryStatus =
    raw.memoryStatus || (memViol ? memViol.severity : memoryBehind > 0 ? 'warn' : 'ok');
  const isolation = raw.isolation || raw.isolationType || 'native';
  const loadedHooks = raw.loadedHooks || raw.config?.loadedHooks || [];
  const hooksStatus =
    raw.hooksStatus ||
    (isolation === 'cloud' ? 'na' : raw.config?.hookTestsPassed === false ? 'err' : 'ok');

  return {
    id: instanceId,
    host: raw.host || defaultHost,
    os: raw.os || 'Unknown OS',
    dns: raw.dns || raw.tailscaleDns || null,
    online: raw.online ?? (raw.seen === false ? false : isHubOnline),
    agent: raw.agent || raw.agentName || instanceId.split('/')[1] || 'default',
    isolation,
    image: raw.image || raw.containerImage || null,
    profile: raw.profile || 'personal',
    configSha: raw.configSha || raw.appliedSha || raw.config?.appliedSha || null,
    behind: Number(raw.behind ?? raw.behindCount ?? raw.config?.behindCount ?? 0),
    dirty: Boolean(raw.dirty ?? raw.config?.dirty ?? false),
    memoryScope,
    memoryDetail: raw.memoryDetail || raw.memory?.detail || memoryScope,
    memorySha: raw.memorySha || raw.memory?.repoSha || null,
    memoryBehind,
    memoryStatus,
    permission: raw.permission || raw.permissionPreset || raw.config?.permissionPreset || 'unknown',
    hooksStatus,
    hooksSummary:
      raw.hooksSummary ||
      raw.config?.hooksSummary ||
      (isolation === 'cloud' ? 'Not supported in cloud' : `${loadedHooks.length} hooks`),
    loadedRules: raw.loadedRules || raw.config?.loadedRules || [],
    loadedSkills: raw.loadedSkills || raw.config?.loadedSkills || [],
    loadedHooks,
    plugins: raw.plugins || raw.config?.plugins || [],
    mcps: raw.mcps || raw.mcpServerNames || raw.config?.mcpServerNames || [],
    projects: Array.isArray(raw.projects)
      ? raw.projects
          .filter((p) => (typeof p === 'string' ? true : p && p.profile !== 'ignore'))
          .map((p) => (typeof p === 'string' ? p : p.name))
          .filter(Boolean)
      : [],
    reportedAt: raw.reportedAt || null,
    lastSeen: raw.lastSeen || (raw.reportedAt ? formatRelativeTime(raw.reportedAt) : 'never seen'),
    status,
    violations,
    connectHint: raw.connectHint || '',
    fixCmd: raw.fixCmd || raw.evaluation?.fixCmd || null,
    seen: raw.reported !== false && raw.seen !== false,
  };
}

function groupInstancesIntoHosts(instances, { activeHubHost = null } = {}) {
  const byHost = new Map();
  for (const inst of instances) {
    const hostKey = sanitizeHostId(inst.host);
    if (!byHost.has(hostKey)) {
      byHost.set(hostKey, {
        id: hostKey,
        name: inst.host,
        os: inst.os || 'Unknown OS',
        dns: inst.dns || null,
        online: Boolean(inst.online),
        isHubHost: Boolean(
          activeHubHost &&
            sanitizeHostId(activeHubHost) === hostKey
        ),
        isCloud: inst.isolation === 'cloud',
        instances: [],
      });
    }
    const group = byHost.get(hostKey);
    group.instances.push(inst);
    if (inst.online) group.online = true;
    if (!group.dns && inst.dns) group.dns = inst.dns;
    if (group.os === 'Unknown OS' && inst.os && inst.os !== 'Unknown OS') group.os = inst.os;
    if (inst.isolation === 'cloud') group.isCloud = true;
  }
  return Array.from(byHost.values());
}

function normalizeProjectRecord(p) {
  const ev = p.evaluation || {};
  const issues = Array.isArray(p.issues)
    ? p.issues
    : Array.isArray(ev.issues)
      ? ev.issues
      : [];
  const status = p.status || ev.status || (issues.length ? 'warn' : 'ok');
  const instances = Array.isArray(p.instances)
    ? p.instances
    : Array.isArray(p.mountedInstances)
      ? p.mountedInstances.map((i) => (typeof i === 'string' ? i : i.id || i.instanceId)).filter(Boolean)
      : [];
  const branch =
    p.branch || (Array.isArray(p.branches) && p.branches.length > 0 ? p.branches[0] : null);
  const localPath =
    p.localPath ||
    (p.localPaths && typeof p.localPaths === 'object' ? Object.values(p.localPaths)[0] || null : null);
  const folders = Array.isArray(p.folders)
    ? p.folders.filter((f) => typeof f === 'string' && f.trim())
    : localPath
      ? [localPath]
      : [];
  const source =
    typeof p.source === 'string' && p.source
      ? p.source
      : instances.length > 0
        ? 'antigravity-local'
        : 'github-unregistered';
  const sources = Array.isArray(p.sources)
    ? p.sources
    : source === 'github-unregistered'
      ? ['github']
      : source === 'remote-cloud'
        ? ['remote-cloud']
        : ['local'];
  const remoteRepos = Array.isArray(p.remoteRepos)
    ? p.remoteRepos
    : Array.isArray(p.repos)
      ? p.repos
      : [];
  return {
    projectId: typeof p.projectId === 'string' ? p.projectId : null,
    name: p.name || 'unnamed',
    repo: p.repo || 'local-only',
    source,
    sources,
    localPath,
    folders,
    projectSettings: sanitizeProjectSettings(p.projectSettings),
    branch,
    dirty: Boolean(p.dirty),
    profile: p.profile || 'code-repo',
    stack: p.stack || 'Workspace',
    agentsMd: Boolean(p.agentsMd ?? p.hasAgentsMd),
    rulesFiles: Array.isArray(p.rulesFiles) ? p.rulesFiles : [],
    skillsFiles: Array.isArray(p.skillsFiles) ? p.skillsFiles : [],
    envJson: Boolean(p.envJson ?? p.hasEnvJson),
    skipVerify: Boolean(p.skipVerify ?? p.hasSkipVerify),
    detectedLinters: Array.isArray(p.detectedLinters) ? p.detectedLinters : [],
    instances,
    githubUrl: typeof p.githubUrl === 'string' ? p.githubUrl : null,
    ...(remoteRepos.length > 0 ? { remoteRepos } : {}),
    ...(Array.isArray(p.driveResources) && p.driveResources.length > 0 ? { driveResources: p.driveResources } : {}),
    ...(typeof p.notes === 'string' && p.notes.trim() ? { notes: p.notes.trim() } : {}),
    status,
    issues,
  };
}

function computeCountsBySource(projects) {
  const visible = (projects || []).filter((p) => p.profile !== 'ignore');
  const local = visible.filter(
    (p) => p.source === 'antigravity-local' || p.source === 'antigravity-host'
  ).length;
  const remoteCloud = visible.filter((p) => p.source === 'remote-cloud').length;
  const githubUnregistered = visible.filter((p) => p.source === 'github-unregistered').length;
  return {
    antigravity: local + remoteCloud,
    local,
    remoteCloud,
    githubUnregistered,
  };
}

function computeSummary(hosts, projects) {
  const instances = hosts.flatMap((h) => h.instances);
  const visibleProjects = projects.filter((p) => p.profile !== 'ignore');
  return {
    totalHosts: hosts.length,
    onlineHosts: hosts.filter((h) => h.online).length,
    totalInstances: instances.length,
    nominalInstances: instances.filter((i) => i.status === 'ok').length,
    warnInstances: instances.filter((i) => i.status === 'warn').length,
    errInstances: instances.filter((i) => i.status === 'err').length,
    totalProjects: visibleProjects.length,
    compliantProjects: visibleProjects.filter((p) => p.status === 'ok').length,
    gapProjects: visibleProjects.filter((p) => p.status === 'warn').length,
    riskProjects: visibleProjects.filter((p) => p.status === 'err').length,
  };
}

function normalizeBaseInventory(inv) {
  if (!inv || typeof inv !== 'object') {
    return { rules: [], skills: [], hooks: [] };
  }
  return {
    rules: Array.isArray(inv.rules)
      ? inv.rules.map((r) =>
          typeof r === 'string'
            ? { name: r, trigger: 'always_on', source: 'base' }
            : { name: r.name, trigger: r.trigger || 'always_on', source: r.source || 'base' }
        )
      : [],
    skills: Array.isArray(inv.skills)
      ? inv.skills.map((s) =>
          typeof s === 'string' ? { name: s, source: 'base' } : { name: s.name, source: s.source || 'base' }
        )
      : [],
    hooks: Array.isArray(inv.hooks)
      ? inv.hooks.map((h) =>
          typeof h === 'string' ? { name: h, event: 'Hook' } : { name: h.name, event: h.event || 'Hook' }
        )
      : [],
  };
}

/**
 * Normalize responses from a live Hub (/api/health, /api/fleet, /api/projects)
 * into the unified FleetDashboardState schema.
 */
export function normalizeHubData({
  discovery,
  health = {},
  fleet = {},
  projectsResp = {},
  fleetConfig = null,
  localProfiles = DEFAULT_PROFILES,
  localBaseInventory = { rules: [], skills: [], hooks: [] },
}) {
  const serviceName = health.service || fleetConfig?.hub?.serviceName || DEFAULT_HUB_SERVICE;
  const hubPort = fleetConfig?.hub?.port || DEFAULT_HUB_PORT;
  const activeHost = health.activeHost || discovery.activeHost || null;

  let hosts = [];
  if (Array.isArray(fleet.hosts)) {
    hosts = fleet.hosts.map((h) => ({
      id: h.id || sanitizeHostId(h.name),
      name: h.name || h.id || 'host',
      os: h.os || 'Unknown OS',
      dns: h.dns || h.tailscaleDns || null,
      online: h.online !== false,
      isHubHost: Boolean(
        h.isHubHost || (activeHost && sanitizeHostId(activeHost) === sanitizeHostId(h.name || h.id))
      ),
      isCloud: Boolean(h.isCloud || (h.instances || []).some((i) => (i.isolation || i.isolationType) === 'cloud')),
      instances: (h.instances || []).map((inst) =>
        normalizeInstanceRecord(inst, { defaultHost: h.name || h.id, isHubOnline: h.online !== false })
      ),
    }));
  } else if (Array.isArray(fleet.instances)) {
    const normalized = fleet.instances.map((inst) => normalizeInstanceRecord(inst));
    hosts = groupInstancesIntoHosts(normalized, { activeHubHost: activeHost });
  }

  const rawProjects = Array.isArray(projectsResp)
    ? projectsResp
    : Array.isArray(projectsResp?.projects)
      ? projectsResp.projects
      : [];
  const projects = rawProjects.map(normalizeProjectRecord);

  const ghRaw = projectsResp?.githubScanner || projectsResp?.github || projectsResp?.scanner || null;
  const githubScanner = ghRaw
    ? {
        ok: typeof ghRaw.ok === 'boolean' ? ghRaw.ok : null,
        owner: ghRaw.owner || null,
        scannedAt: ghRaw.scannedAt || null,
        repoCount: typeof ghRaw.repoCount === 'number' ? ghRaw.repoCount : null,
        error: ghRaw.error || null,
      }
    : { ok: null, owner: null, scannedAt: null, repoCount: null, error: null };

  const countsBySource =
    projectsResp?.countsBySource && typeof projectsResp.countsBySource === 'object'
      ? projectsResp.countsBySource
      : computeCountsBySource(projects);
  const remoteProjectsConfigured =
    typeof projectsResp?.remoteProjectsConfigured === 'number'
      ? projectsResp.remoteProjectsConfigured
      : Array.isArray(fleetConfig?.remoteProjects)
        ? fleetConfig.remoteProjects.length
        : 0;

  const profiles = {
    ...DEFAULT_PROFILES,
    ...(localProfiles || {}),
    ...(fleet.profiles || {}),
  };
  const baseInventory = normalizeBaseInventory(
    fleet.baseInventory || fleet.base || localBaseInventory
  );

  const targets = {
    configSha:
      fleet.targetConfigSha ||
      fleet.targets?.configSha ||
      health.targetConfigSha ||
      null,
    memorySha:
      fleet.targetMemorySha ||
      fleet.targets?.memorySha ||
      health.targetMemorySha ||
      null,
  };

  const summary = computeSummary(hosts, projects);

  return {
    schemaVersion: 1,
    mode: 'hub',
    generatedAt: new Date().toISOString(),
    hub: {
      connected: true,
      url: discovery.url,
      method: discovery.method || 'env',
      activeHost,
      tailscaleDns: health.tailscaleDns || fleet.hub?.tailscaleDns || null,
      tailnetSuffix: discovery.tailnetSuffix || health.tailnetSuffix || fleet.hub?.tailnetSuffix || null,
      serviceName,
      uptimeSec: typeof health.uptimeSec === 'number' ? health.uptimeSec : null,
      error: null,
      checked: discovery.checked || [],
      startHint: `node ~/.antigravity-src/antigravity-fleet/hub/server.mjs --config-root ~/.antigravity-src/antigravity-config`,
      tailscaleServeHint: `tailscale serve --service=svc:${serviceName} --https=443 http://127.0.0.1:${hubPort}`,
    },
    targets,
    baseInventory,
    profiles,
    hosts,
    projects,
    countsBySource,
    remoteProjectsConfigured,
    githubScanner,
    summary,
  };
}

async function fetchJsonWithTimeout(fetchImpl, url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...options, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load live Fleet Dashboard data from the auto-discovered Tailscale Hub,
 * falling back cleanly to a read-only local audit when no Hub is reachable.
 */
export async function loadFleetDashboardData({
  engineRoot = null,
  configRoot = null,
  homeDir = os.homedir(),
  memoryDir,
  env = process.env,
  fetchImpl = fetch,
  execTailscale = null,
  execGh = undefined,
  discoverHubImpl = null,
  forceHubRefresh = false,
} = {}) {
  const resolvedEngineRoot = engineRoot
    ? path.resolve(expandHome(engineRoot, homeDir))
    : resolveEngineRoot({ env, homeDir });
  const resolvedConfigRoot = configRoot
    ? path.resolve(expandHome(configRoot, homeDir))
    : resolveConfigRoot({ env, homeDir });
  const effectiveMemoryDir = memoryDir || env.AGY_MEMORY_DIR || path.join(homeDir, 'memory');
  const { discoverMod, schemaMod, policyMod, auditMod, projectsMod, githubScannerMod } =
    await loadSharedLibs(resolvedEngineRoot);
  const fleetConfig =
    readJsonSafe(path.join(resolvedConfigRoot, 'fleet.json')) ||
    readJsonSafe(path.join(resolvedConfigRoot, 'fleet.example.json'));
  const remoteSync =
    readJsonSafe(path.join(resolvedConfigRoot, 'remote-sync.json')) ||
    readJsonSafe(path.join(resolvedConfigRoot, 'remote-sync.example.json'));

  const localProfiles =
    schemaMod?.loadProfiles && fs.existsSync(path.join(resolvedConfigRoot, 'profiles'))
      ? { ...DEFAULT_PROFILES, ...schemaMod.loadProfiles(resolvedConfigRoot) }
      : { ...DEFAULT_PROFILES };

  const localBaseInventory =
    schemaMod?.loadBaseInventory && fs.existsSync(path.join(resolvedConfigRoot, 'base'))
      ? normalizeBaseInventory(schemaMod.loadBaseInventory(resolvedConfigRoot))
      : { rules: [], skills: [], hooks: [] };

  const serviceName = fleetConfig?.hub?.serviceName || DEFAULT_HUB_SERVICE;
  const hubPort = fleetConfig?.hub?.port || DEFAULT_HUB_PORT;

  // 1. Discover Hub using lib/discover-hub.mjs (or injected stub for tests).
  let discovery = {
    url: null,
    method: 'none',
    tailnetSuffix: null,
    activeHost: null,
    checked: [],
  };
  const discoverFn = discoverHubImpl || discoverMod?.discoverHub;
  if (typeof discoverFn === 'function') {
    try {
      discovery = await discoverFn({
        env,
        fleetConfig,
        fetchImpl,
        execTailscale,
      });
    } catch (err) {
      log('error', 'discover_hub_failed', { message: err.message });
    }
  } else if (env.AGY_HUB_URL) {
    discovery = {
      url: env.AGY_HUB_URL.replace(/\/+$/, ''),
      method: 'env',
      tailnetSuffix: null,
      activeHost: null,
      checked: [],
    };
  }

  // 2. If a Hub URL was discovered, query it server-side (zero iframe connectDomains needed).
  let hubError = null;
  if (discovery?.url) {
    const baseUrl = discovery.url.replace(/\/+$/, '');
    try {
      if (forceHubRefresh) {
        const headers = {};
        if (env.AGY_REPORT_TOKEN) {
          headers.Authorization = `Bearer ${env.AGY_REPORT_TOKEN}`;
        }
        try {
          await fetchJsonWithTimeout(
            fetchImpl,
            `${baseUrl}/api/refresh`,
            { method: 'POST', headers },
            5000
          );
        } catch (refreshErr) {
          log('info', 'hub_refresh_skipped', { message: refreshErr.message });
        }
      }

      const [health, fleet, projectsResp] = await Promise.all([
        fetchJsonWithTimeout(fetchImpl, `${baseUrl}/api/health`),
        fetchJsonWithTimeout(fetchImpl, `${baseUrl}/api/fleet`),
        fetchJsonWithTimeout(fetchImpl, `${baseUrl}/api/projects`),
      ]);

      return normalizeHubData({
        discovery,
        health,
        fleet,
        projectsResp,
        fleetConfig,
        localProfiles,
        localBaseInventory,
      });
    } catch (err) {
      hubError = err.message || 'Hub request failed';
      log('error', 'hub_fetch_fallback_to_local', { url: baseUrl, error: hubError });
    }
  }

  // 3. Offline / Local fallback mode: run read-only local audit + policy evaluation.
  let snapshot = null;
  if (typeof auditMod?.buildSnapshot === 'function') {
    try {
      const built = await auditMod.buildSnapshot({
        engineRoot: resolvedEngineRoot,
        configRoot: resolvedConfigRoot,
        homeDir,
        memoryDir: effectiveMemoryDir,
        env,
        execTailscale: execTailscale || undefined,
      });
      snapshot = built?.snapshot || built;
    } catch (err) {
      log('error', 'audit_build_snapshot_failed', { message: err.message });
    }
  }
  if (!snapshot) {
    snapshot = probeLocalSnapshotFallback({
      configRoot: resolvedConfigRoot,
      homeDir,
      memoryDir: effectiveMemoryDir,
      fleetConfig,
      projectsMod,
    });
  }

  const cfgGit = inspectGitRepo(resolvedConfigRoot);
  const memGit = inspectGitRepo(effectiveMemoryDir);
  const targetConfigSha = snapshot.config?.targetSha || cfgGit.sha || null;
  const targetMemorySha = memGit.sha || snapshot.memory?.repoSha || null;

  const evalInstanceFn = policyMod?.evaluateInstance || fallbackEvaluateInstance;
  const evalProjectFn = policyMod?.evaluateProject || fallbackEvaluateProject;
  const evalRemoteFn = policyMod?.evaluateRemoteParity || null;

  const localProfile =
    localProfiles[snapshot.identity?.profile] || localProfiles.personal || DEFAULT_PROFILES.personal;

  const localEval = evalInstanceFn({
    snapshot,
    profile: localProfile,
    targetConfigSha,
    targetMemorySha,
  });

  const localInstance = normalizeInstanceRecord(
    { snapshot, evaluation: localEval, online: true, seen: true },
    { defaultHost: snapshot.identity?.host || os.hostname(), isHubOnline: true }
  );

  const allInstances = [localInstance];

  // Include other declared fleet.json instances so topology stays visible offline.
  if (fleetConfig?.instances && typeof fleetConfig.instances === 'object') {
    for (const [declaredId, decl] of Object.entries(fleetConfig.instances)) {
      if (allInstances.some((i) => i.id === declaredId)) continue;
      const declProfile = localProfiles[decl.profile] || localProfiles.personal;
      const isCloud = decl.isolationType === 'cloud';

      let violations = [];
      let status = 'warn';
      let connectHint = 'Offline — start or connect agy-hub to collect snapshots from this instance';
      let configSha = null;
      let lastSeen = 'hub offline';

      if (isCloud && remoteSync && typeof evalRemoteFn === 'function') {
        const remoteEv = evalRemoteFn({
          remoteSync,
          targetConfigSha,
          baseSkills: localBaseInventory.skills.map((s) => s.name),
        });
        status = remoteEv.status || 'ok';
        violations = (remoteEv.violations || []).map(normalizeViolation);
        configSha = remoteSync.syncedConfigSha || remoteSync.appliedSha || null;
        lastSeen = remoteSync.syncedAt ? formatRelativeTime(remoteSync.syncedAt) : 'remote-sync.json';
        connectHint = 'Cloud Remote Agents (evaluated locally from remote-sync.json)';
      } else {
        violations = [
          {
            layer: 'base',
            field: 'hubConnection',
            expected: `connected ${serviceName}`,
            actual: 'offline (no hub snapshot)',
            severity: 'warn',
          },
        ];
      }

      allInstances.push({
        id: declaredId,
        host: decl.host || declaredId.split('/')[0],
        os: isCloud ? 'Google Cloud (Linux)' : 'Unknown (Hub offline)',
        dns: null,
        online: isCloud,
        agent: declaredId.split('/')[1] || 'default',
        isolation: decl.isolationType || 'native',
        image: null,
        profile: decl.profile || 'personal',
        configSha,
        behind: 0,
        dirty: false,
        memoryScope: declProfile?.memoryScope || (isCloud ? 'attached' : 'shared'),
        memoryDetail: isCloud
          ? `Attached repo (${fleetConfig?.repos?.memory || 'memory'})`
          : 'Awaiting Hub snapshot',
        memorySha: null,
        memoryBehind: 0,
        memoryStatus: 'ok',
        permission: declProfile?.expectedPermission || 'unknown',
        hooksStatus: isCloud ? 'na' : 'ok',
        hooksSummary: isCloud ? 'Not supported in cloud' : 'unknown (offline)',
        loadedRules: [],
        loadedSkills: [],
        loadedHooks: [],
        plugins: [],
        mcps: [],
        projects: [],
        reportedAt: null,
        lastSeen,
        status,
        violations,
        connectHint,
        fixCmd: null,
        seen: isCloud && Boolean(remoteSync),
      });
    }
  }

  // 3b. Live GitHub repo scan even in local-offline mode (cached, non-blocking/graceful on failure)
  const ghOwner =
    (typeof env.AGY_GITHUB_OWNER === 'string' && env.AGY_GITHUB_OWNER.trim()) ||
    (typeof fleetConfig?.repos?.config === 'string' && fleetConfig.repos.config.includes('/')
      ? fleetConfig.repos.config.split('/')[0].trim()
      : '');

  let ghScan = {
    ok: false,
    repos: [],
    scannedAt: null,
    error: 'GitHub scanner module unavailable.',
  };
  if (typeof githubScannerMod?.scanGitHubRepos === 'function') {
    try {
      ghScan = await githubScannerMod.scanGitHubRepos({
        owner: ghOwner,
        execGh,
        cacheTtlMs: 300_000,
        force: Boolean(forceHubRefresh),
      });
    } catch (err) {
      ghScan = {
        ok: false,
        repos: [],
        scannedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const githubReposList = ghScan.ok && Array.isArray(ghScan.repos) ? ghScan.repos : [];
  const ghBySlug = new Map();
  for (const r of githubReposList) {
    const slug = normalizeRepoSlug(r?.repo);
    if (slug) ghBySlug.set(slug, r);
  }

  const matchedGithubSlugs = new Set();
  const projects = [];
  const defaultLocalSource =
    snapshot.identity?.isolationType === 'native' ? 'antigravity-local' : 'antigravity-host';

  // Local / Host Antigravity projects from snapshot
  for (const rawProj of snapshot.projects || []) {
    if (!rawProj || typeof rawProj !== 'object' || !rawProj.name) continue;
    const projSource = rawProj.source || defaultLocalSource;
    const slug = normalizeRepoSlug(rawProj.repo);
    const ghMatch = slug ? ghBySlug.get(slug) : null;
    const sources = new Set(['local']);

    const mergedProj = {
      ...rawProj,
      source: projSource,
      projectSettings: sanitizeProjectSettings(rawProj.projectSettings),
      rulesFiles: [...new Set([...(rawProj.rulesFiles || []), ...(ghMatch?.rulesFiles || [])])].sort(),
      skillsFiles: [...new Set([...(rawProj.skillsFiles || []), ...(ghMatch?.skillsFiles || [])])].sort(),
      detectedLinters: [
        ...new Set([...(rawProj.detectedLinters || []), ...(ghMatch?.detectedLinters || [])]),
      ].sort(),
      hasAgentsMd: Boolean(rawProj.hasAgentsMd || ghMatch?.hasAgentsMd),
      hasEnvJson: Boolean(rawProj.hasEnvJson || ghMatch?.hasEnvJson),
      hasSkipVerify: Boolean(rawProj.hasSkipVerify || ghMatch?.hasSkipVerify),
      stack:
        rawProj.stack && rawProj.stack.toLowerCase() !== 'unknown'
          ? rawProj.stack
          : ghMatch?.stack || rawProj.stack || 'Workspace',
      githubUrl: ghMatch?.url || rawProj.githubUrl || null,
    };
    if (ghMatch) {
      sources.add('github');
    }
    if (slug && (projSource === 'antigravity-local' || projSource === 'antigravity-host' || projSource === 'remote-cloud')) {
      matchedGithubSlugs.add(slug);
    }

    const ev = evalProjectFn({
      project: mergedProj,
      mountedInstances: [{ ...localInstance, instanceId: localInstance.id }],
    });
    projects.push(
      normalizeProjectRecord({
        ...mergedProj,
        sources: [...sources].sort(),
        instances: [localInstance.id],
        status: ev.status,
        issues: ev.issues,
      })
    );
  }

  // Cloud Remote Agents projects from fleet.json enriched with live GitHub scan
  const buildRemoteFn =
    typeof projectsMod?.buildRemoteProjects === 'function'
      ? projectsMod.buildRemoteProjects
      : buildRemoteProjectsFallback;
  const remoteBuilt = buildRemoteFn({ fleetConfig, githubRepos: githubReposList });
  const declaredRemoteEntries = Array.isArray(fleetConfig?.remoteProjects)
    ? fleetConfig.remoteProjects
    : [];
  const declaredRemoteByName = new Map(
    declaredRemoteEntries
      .filter((e) => e && typeof e === 'object' && typeof e.name === 'string')
      .map((e) => [e.name.trim().toLowerCase(), e])
  );

  const cloudInst =
    allInstances.find((i) => i.id === 'remote-agents/cloud') ||
    allInstances.find((i) => i.isolation === 'cloud') || {
      id: 'remote-agents/cloud',
      instanceId: 'remote-agents/cloud',
      status: 'ok',
    };

  const remoteProjectNames = [];
  for (const rp of Array.isArray(remoteBuilt) ? remoteBuilt : []) {
    if (!rp || typeof rp !== 'object' || !rp.name) continue;
    const rawDecl = declaredRemoteByName.get(rp.name.trim().toLowerCase()) || null;
    const repoCandidates = [
      ...(Array.isArray(rp.repos) ? rp.repos : []),
      ...(Array.isArray(rawDecl?.repos) ? rawDecl.repos : []),
      ...(typeof rp.repo === 'string' && rp.repo && rp.repo !== 'local-only' ? [rp.repo] : []),
    ].filter((r) => typeof r === 'string' && r.trim());
    const uniqueRepos = [...new Set(repoCandidates)];

    const sources = new Set(['remote-cloud']);
    let githubUrl = rp.githubUrl || null;
    let branch = rp.branch || null;
    let hasAgentsMd = Boolean(rp.hasAgentsMd);
    let hasEnvJson = Boolean(rp.hasEnvJson);
    let hasSkipVerify = Boolean(rp.hasSkipVerify);
    let stack = rp.stack || 'Cloud Workspace';
    const rulesSet = new Set(Array.isArray(rp.rulesFiles) ? rp.rulesFiles : []);
    const skillsSet = new Set(Array.isArray(rp.skillsFiles) ? rp.skillsFiles : []);
    const lintersSet = new Set(Array.isArray(rp.detectedLinters) ? rp.detectedLinters : []);

    for (const r of uniqueRepos) {
      const slug = normalizeRepoSlug(r);
      if (!slug) continue;
      matchedGithubSlugs.add(slug);
      const ghMatch = ghBySlug.get(slug);
      if (ghMatch) {
        sources.add('github');
        if (!githubUrl && ghMatch.url) githubUrl = ghMatch.url;
        if (!branch && ghMatch.defaultBranch) branch = ghMatch.defaultBranch;
        if (ghMatch.hasAgentsMd) hasAgentsMd = true;
        if (ghMatch.hasEnvJson) hasEnvJson = true;
        if (ghMatch.hasSkipVerify) hasSkipVerify = true;
        if ((!stack || stack.toLowerCase() === 'unknown' || stack === 'Cloud Workspace') && ghMatch.stack) stack = ghMatch.stack;
        for (const rf of ghMatch.rulesFiles || []) rulesSet.add(rf);
        for (const sf of ghMatch.skillsFiles || []) skillsSet.add(sf);
        for (const l of ghMatch.detectedLinters || []) lintersSet.add(l);
      }
    }

    const remoteProjObj = {
      ...rp,
      repo: rp.repo || uniqueRepos[0] || 'local-only',
      remoteRepos: uniqueRepos,
      driveResources: Array.isArray(rp.driveResources)
        ? rp.driveResources
        : Array.isArray(rawDecl?.driveResources)
          ? rawDecl.driveResources
          : [],
      notes: rp.notes || rawDecl?.notes || null,
      source: 'remote-cloud',
      profile: rp.profile || rawDecl?.profile || fleetConfig?.projectProfiles?.[rp.name] || 'code-repo',
      stack,
      branch,
      hasAgentsMd,
      hasEnvJson,
      hasSkipVerify,
      rulesFiles: [...rulesSet].sort(),
      skillsFiles: [...skillsSet].sort(),
      detectedLinters: [...lintersSet].sort(),
      githubUrl,
      sources: [...sources].sort(),
    };

    const ev = evalProjectFn({
      project: remoteProjObj,
      mountedInstances: [{ ...cloudInst, instanceId: cloudInst.id || 'remote-agents/cloud' }],
    });
    const normalized = normalizeProjectRecord({
      ...remoteProjObj,
      instances: [cloudInst.id || 'remote-agents/cloud'],
      status: ev.status,
      issues: ev.issues,
    });
    projects.push(normalized);
    if (normalized.profile !== 'ignore') {
      remoteProjectNames.push(normalized.name);
    }
  }

  // Reflect configured remote projects on the cloud instance entry
  const cloudInstanceObj =
    allInstances.find((i) => i.id === 'remote-agents/cloud') ||
    allInstances.find((i) => i.isolation === 'cloud');
  if (cloudInstanceObj && remoteProjectNames.length > 0) {
    cloudInstanceObj.projects = [...new Set([...(cloudInstanceObj.projects || []), ...remoteProjectNames])];
  }

  // Unregistered GitHub repos (cleanly separated from Antigravity projects)
  for (const ghRepo of githubReposList) {
    if (!ghRepo || !ghRepo.name) continue;
    const slug = normalizeRepoSlug(ghRepo.repo);
    if (slug && matchedGithubSlugs.has(slug)) continue;
    const ghProjObj = {
      projectId: null,
      name: ghRepo.name,
      repo: ghRepo.repo || 'local-only',
      source: 'github-unregistered',
      sources: ['github'],
      localPath: null,
      folders: [],
      projectSettings: null,
      branch: ghRepo.defaultBranch || null,
      dirty: false,
      profile: fleetConfig?.projectProfiles?.[ghRepo.name] || 'code-repo',
      stack: ghRepo.stack || 'Unknown',
      hasAgentsMd: Boolean(ghRepo.hasAgentsMd),
      rulesFiles: Array.isArray(ghRepo.rulesFiles) ? ghRepo.rulesFiles : [],
      skillsFiles: Array.isArray(ghRepo.skillsFiles) ? ghRepo.skillsFiles : [],
      hasEnvJson: Boolean(ghRepo.hasEnvJson),
      hasSkipVerify: Boolean(ghRepo.hasSkipVerify),
      detectedLinters: Array.isArray(ghRepo.detectedLinters) ? ghRepo.detectedLinters : [],
      githubUrl: ghRepo.url || null,
    };
    const ev = evalProjectFn({ project: ghProjObj, mountedInstances: [] });
    projects.push(
      normalizeProjectRecord({
        ...ghProjObj,
        instances: [],
        status: ev.status,
        issues: ev.issues,
      })
    );
  }

  const hosts = groupInstancesIntoHosts(allInstances);
  const countsBySource = computeCountsBySource(projects);
  const remoteProjectsConfigured = declaredRemoteEntries.length;
  const summary = computeSummary(hosts, projects);

  return {
    schemaVersion: 1,
    mode: 'local-offline',
    generatedAt: new Date().toISOString(),
    hub: {
      connected: false,
      url: null,
      method: discovery?.method || 'none',
      activeHost: null,
      tailscaleDns: null,
      tailnetSuffix: discovery?.tailnetSuffix || null,
      serviceName,
      uptimeSec: null,
      error:
        hubError ||
        `No reachable ${serviceName} Hub found; showing live read-only local audit.`,
      checked: discovery?.checked || [],
      startHint: `node ${path.join(resolvedEngineRoot, 'hub', 'server.mjs')} --config-root ${resolvedConfigRoot}`,
      tailscaleServeHint: `tailscale serve --service=svc:${serviceName} --https=443 http://127.0.0.1:${hubPort}`,
    },
    targets: {
      configSha: targetConfigSha,
      memorySha: targetMemorySha,
    },
    baseInventory: localBaseInventory,
    profiles: localProfiles,
    hosts,
    projects,
    countsBySource,
    remoteProjectsConfigured,
    githubScanner: {
      ok: Boolean(ghScan.ok),
      owner: ghOwner || null,
      scannedAt: ghScan.scannedAt || null,
      repoCount: githubReposList.length,
      error: ghScan.ok ? null : ghScan.error || 'GitHub scan unavailable',
    },
    summary,
  };
}

/**
 * Format concise plain-text summary for the model (no secrets, stays small).
 */
export function formatModelSummary(data) {
  const s = data.summary;
  const lines = [];
  if (data.mode === 'hub') {
    lines.push(
      `Antigravity Fleet Dashboard (Hub: ${data.hub.url}, via ${data.hub.method}${data.hub.activeHost ? ` on ${data.hub.activeHost}` : ''}).`
    );
  } else {
    lines.push(
      `Antigravity Fleet Dashboard (local-offline mode — no reachable ${data.hub.serviceName} Hub; showing live local audit).`
    );
  }
  lines.push(
    `Fleet: ${s.nominalInstances}/${s.totalInstances} instances nominal (${s.errInstances} policy alerts, ${s.warnInstances} drift/stale) across ${s.onlineHosts}/${s.totalHosts} online hosts.`
  );
  const counts = data.countsBySource || computeCountsBySource(data.projects || []);
  lines.push(
    `Projects: ${counts.antigravity} Antigravity (${counts.local} local/host, ${counts.remoteCloud} remote cloud) + ${counts.githubUnregistered} unregistered GitHub repos (${s.compliantProjects}/${s.totalProjects} compliant, ${s.gapProjects} gaps, ${s.riskProjects} risk).`
  );

  const alerts = data.hosts
    .flatMap((h) => h.instances)
    .filter((i) => i.status !== 'ok')
    .slice(0, 6);
  if (alerts.length > 0) {
    lines.push('Attention needed:');
    for (const inst of alerts) {
      const top = inst.violations
        .slice(0, 3)
        .map((v) => `${v.layer}.${v.field} (${v.actual})`)
        .join(', ');
      lines.push(`- ${inst.id} [${inst.status}]: ${top || 'needs attention'}`);
    }
  }
  return lines.join('\n');
}

/**
 * Create a configured MCP Server instance for the Fleet Dashboard plugin.
 */
export function createFleetMcpServer({
  appHtmlPath = process.env.FLEET_APP_HTML || path.join(PLUGIN_ROOT, 'app', 'index.html'),
  env = process.env,
  homeDir = env.AGY_HOME_DIR || os.homedir(),
  engineRoot = resolveEngineRoot({ env, homeDir }),
  configRoot = resolveConfigRoot({ env, homeDir }),
  memoryDir = env.AGY_MEMORY_DIR || path.join(homeDir, 'memory'),
  fetchImpl = fetch,
  execTailscale = null,
  execGh = undefined,
  discoverHubImpl = null,
} = {}) {
  const server = new Server(
    { name: 'fleet-dashboard', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {} } }
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: APP_URI,
        name: 'Antigravity Fleet Dashboard UI',
        description:
          'Interactive Control Plane Matrix and Selection Config Topology dashboard.',
        mimeType: APP_MIME,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    if (req.params.uri !== APP_URI) {
      throw new Error(`Unknown resource URI: ${req.params.uri}`);
    }
    const html = await fsp.readFile(appHtmlPath, 'utf8');
    const sizeBytes = Buffer.byteLength(html, 'utf8');
    if (sizeBytes === 0) {
      throw new Error(`MCP App HTML bundle is empty: ${appHtmlPath}`);
    }
    if (sizeBytes > MAX_APP_HTML_BYTES) {
      throw new Error(`MCP App HTML bundle exceeds 10 MiB limit (${sizeBytes} bytes)`);
    }
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'open_fleet_dashboard',
        title: 'Fleet Dashboard',
        description:
          'Open the Antigravity Fleet Control Plane Matrix & Selection Config Topology dashboard. Auto-discovers the Tailscale Hub or falls back to live local audit.',
        inputSchema: {
          type: 'object',
          properties: {
            tab: {
              type: 'string',
              enum: ['fleet', 'projects', 'onboard'],
              description: 'Optional initial tab to open.',
            },
            selectedInstanceId: {
              type: 'string',
              description: 'Optional instanceId (host/agent) to focus in the Config Topology view.',
            },
            selectedProject: {
              type: 'string',
              description: 'Optional project name to focus in the Project Topology view.',
            },
          },
        },
        _meta: {
          ui: {
            resourceUri: APP_URI,
          },
          'com.google.antigravity/ui': {
            entrypoints: [
              { type: 'aux_pane', title: 'Fleet Dashboard' },
              { type: 'global', title: 'Fleet Dashboard' },
            ],
          },
        },
      },
      {
        name: 'refresh_fleet_state',
        title: 'Refresh Fleet State',
        description:
          'Re-query the Tailscale Hub or run a live local audit snapshot directly from the UI.',
        inputSchema: {
          type: 'object',
          properties: {
            forceHubRefresh: {
              type: 'boolean',
              description: 'Request POST /api/refresh on the Hub before reading updated state.',
            },
          },
        },
        _meta: {
          ui: {
            visibility: ['app'],
          },
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args = {} } = req.params;

    if (name === 'open_fleet_dashboard' || name === 'refresh_fleet_state') {
      const data = await loadFleetDashboardData({
        engineRoot,
        configRoot,
        homeDir,
        memoryDir,
        env,
        fetchImpl,
        execTailscale,
        execGh,
        discoverHubImpl,
        forceHubRefresh: name === 'refresh_fleet_state' && Boolean(args?.forceHubRefresh),
      });

      const initialView = {};
      if (typeof args?.tab === 'string' && ['fleet', 'projects', 'onboard'].includes(args.tab)) {
        initialView.tab = args.tab;
      }
      if (typeof args?.selectedInstanceId === 'string' && args.selectedInstanceId.trim()) {
        initialView.selectedInstanceId = args.selectedInstanceId.trim();
      }
      if (typeof args?.selectedProject === 'string' && args.selectedProject.trim()) {
        initialView.selectedProject = args.selectedProject.trim();
      }

      const structuredContent = {
        ...data,
        initialView,
      };

      log('info', 'fleet_tool_completed', {
        tool: name,
        mode: data.mode,
        hosts: data.summary.totalHosts,
        instances: data.summary.totalInstances,
        projects: data.summary.totalProjects,
      });

      return {
        content: [
          {
            type: 'text',
            text: formatModelSummary(data),
          },
        ],
        structuredContent,
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  });

  return server;
}

function isSamePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

const isMainModule = Boolean(process.argv[1]) && isSamePath(process.argv[1], __filename);

if (isMainModule) {
  const homeDir = process.env.AGY_HOME_DIR || os.homedir();
  const engineRoot = resolveEngineRoot({ env: process.env, homeDir });
  const configRoot = resolveConfigRoot({ env: process.env, homeDir });
  const appHtmlPath = process.env.FLEET_APP_HTML || path.join(PLUGIN_ROOT, 'app', 'index.html');
  const server = createFleetMcpServer({ appHtmlPath, engineRoot, configRoot, homeDir });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log('info', 'mcp_server_started', { engineRoot, configRoot, appHtmlPath });
}
