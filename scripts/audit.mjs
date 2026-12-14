#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultExecGit,
  detectStackAndLinters,
  inspectGitRepo,
  normalizeGitRemote,
  readAntigravityProjects,
  scanProjectRoots,
} from "../lib/antigravity-projects.mjs";
import { discoverHub, readTailscaleStatus } from "../lib/discover-hub.mjs";
import {
  resolveConfigRoot,
  resolveEngineRoot,
  resolveFleetConfigPath,
} from "../lib/paths.mjs";
import { evaluateInstance, evaluateProject } from "../lib/policy.mjs";
import {
  SCHEMA_VERSION,
  loadProfiles,
  validateFleet,
  validateSnapshot,
} from "../lib/schema.mjs";
import { expandHome, sanitizeHostSlug } from "./bootstrap.mjs";

export {
  defaultExecGit,
  detectStackAndLinters,
  inspectGitRepo,
  normalizeGitRemote as parseGitRemoteRepo,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ENGINE_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_CONFIG_ROOT = path.join(os.homedir(), ".antigravity-src", "antigravity-config");

const HOOK_EVENT_KEYS = new Set([
  "SessionStart",
  "PreToolUse",
  "PostToolUse",
  "PreInvocation",
  "PostInvocation",
  "Stop",
]);

const VALID_ISOLATION_TYPES = new Set(["native", "container", "cloud"]);
const VALID_MEMORY_SCOPES = new Set(["isolated", "readonly-shared", "shared", "attached"]);

/**
 * Normalize Antigravity permissionPreset enum values (e.g. AGENT_PERMISSION_PRESET_TURBO -> turbo).
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizePermissionPreset(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "unknown";
  return raw
    .trim()
    .replace(/^AGENT_PERMISSION_PRESET_/i, "")
    .toLowerCase()
    .replace(/_/g, "-");
}

/**
 * Parse simple key/value YAML frontmatter from a rule markdown file.
 * @param {string} content
 * @returns {{ name: string | null, trigger: string }}
 */
export function parseRuleFrontmatter(content) {
  const normalized = String(content || "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { name: null, trigger: "always_on" };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { name: null, trigger: "always_on" };
  }
  const block = normalized.slice(4, endIdx);
  let name = null;
  let trigger = "always_on";

  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const val = trimmed
      .slice(colonIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key === "name" && val) name = val;
    if (key === "trigger" && val) trigger = val;
  }

  return { name, trigger };
}

/**
 * Safely parse a JSON file, returning null on missing, empty, or invalid JSON.
 * @param {string} filePath
 * @returns {Record<string, unknown> | null}
 */
function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Inspect ONLY non-secret fields from `<home>/.gemini/config/config.json`,
 * `<home>/.gemini/config/mcp_config.json`, and `<home>/.gemini/config/plugins/`.
 * NEVER reads or emits OAuth tokens, credentials, secrets, or globalPermissionGrants.
 *
 * @param {string} configDir
 * @returns {{ permissionPreset: string, plugins: string[], mcpServerNames: string[] }}
 */
function inspectSafeLocalConfig(configDir) {
  const configObj = readJsonSafe(path.join(configDir, "config.json"));
  const userSettings =
    configObj?.userSettings && typeof configObj.userSettings === "object"
      ? configObj.userSettings
      : null;

  // Strictly extract ONLY permissionPreset and active (non-disabled) plugin names.
  const rawPreset = userSettings?.permissionPreset ?? configObj?.permissionPreset ?? null;
  const permissionPreset = normalizePermissionPreset(rawPreset);

  const pluginSet = new Set();
  const disabledPlugins = new Set();
  const explicitlyEnabledPlugins = new Set();

  if (configObj?.plugins && typeof configObj.plugins === "object" && !Array.isArray(configObj.plugins)) {
    for (const [key, meta] of Object.entries(configObj.plugins)) {
      if (!key || key.startsWith(".")) continue;
      const isObj = meta !== null && typeof meta === "object" && !Array.isArray(meta);
      const isDisabled = isObj && (meta.enabled === false || meta.disabled === true);
      const isExplicitlyEnabled = isObj && meta.enabled === true && meta.disabled !== true;
      if (isDisabled) {
        disabledPlugins.add(key);
        continue;
      }
      pluginSet.add(key);
      if (isExplicitlyEnabled) {
        explicitlyEnabledPlugins.add(key);
      }
    }
  }
  const pluginsDir = path.join(configDir, "plugins");
  if (fs.existsSync(pluginsDir)) {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (disabledPlugins.has(entry.name)) continue;
      const manifest = readJsonSafe(path.join(pluginsDir, entry.name, "plugin.json"));
      const manifestDisabled =
        manifest !== null && (manifest.disabled === true || manifest.enabled === false);
      if (manifestDisabled && !explicitlyEnabledPlugins.has(entry.name)) {
        continue;
      }
      pluginSet.add(entry.name);
    }
  }

  // Strictly extract ONLY top-level mcpServers keys from mcp_config.json.
  const mcpObj = readJsonSafe(path.join(configDir, "mcp_config.json"));
  const mcpServerNames =
    mcpObj?.mcpServers && typeof mcpObj.mcpServers === "object" && !Array.isArray(mcpObj.mcpServers)
      ? Object.keys(mcpObj.mcpServers).sort()
      : [];

  return {
    permissionPreset,
    plugins: [...pluginSet].sort(),
    mcpServerNames,
  };
}

/**
 * Inspect loaded rules, skills, and hooks under `<home>/.gemini/config/`.
 * @param {{ configDir: string, configRoot: string, profileName: string }} params
 */
function inspectLoadedCustomizations({ configDir, configRoot, profileName }) {
  const baseRulesDir = path.join(configRoot, "base", "rules");
  const profileRulesDir = path.join(configRoot, "profiles", profileName, "rules");
  const baseSkillsDir = path.join(configRoot, "base", "skills");
  const profileSkillsDir = path.join(configRoot, "profiles", profileName, "skills");

  // 1. Rules
  const loadedRules = [];
  const rulesDir = path.join(configDir, "rules");
  if (fs.existsSync(rulesDir)) {
    const files = fs
      .readdirSync(rulesDir)
      .filter((f) => f.endsWith(".md"))
      .sort();
    for (const file of files) {
      const content = fs.readFileSync(path.join(rulesDir, file), "utf8");
      const fm = parseRuleFrontmatter(content);
      let source = "local";
      if (fs.existsSync(path.join(profileRulesDir, file))) {
        source = "profile";
      } else if (fs.existsSync(path.join(baseRulesDir, file))) {
        source = "base";
      }
      loadedRules.push({
        name: fm.name || file.replace(/\.md$/i, ""),
        trigger: fm.trigger,
        source,
      });
    }
  }

  // 2. Skills
  const loadedSkills = [];
  const skillsDir = path.join(configDir, "skills");
  if (fs.existsSync(skillsDir)) {
    const entries = fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      const fm = parseRuleFrontmatter(fs.readFileSync(skillFile, "utf8"));
      let source = "local";
      if (fs.existsSync(path.join(profileSkillsDir, entry.name, "SKILL.md"))) {
        source = "profile";
      } else if (fs.existsSync(path.join(baseSkillsDir, entry.name, "SKILL.md"))) {
        source = "base";
      }
      loadedSkills.push({ name: fm.name || entry.name, source });
    }
  }

  // 3. Hooks
  const loadedHooks = [];
  const hooksObj = readJsonSafe(path.join(configDir, "hooks.json"));
  if (hooksObj) {
    for (const hookName of Object.keys(hooksObj).sort()) {
      const spec = hooksObj[hookName];
      if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
      if (spec.enabled === false) continue;
      for (const key of Object.keys(spec).sort()) {
        if (key === "enabled") continue;
        if ((HOOK_EVENT_KEYS.has(key) || Array.isArray(spec[key])) && Array.isArray(spec[key]) && spec[key].length > 0) {
          loadedHooks.push({ name: hookName, event: key });
        }
      }
    }
  }

  const hooksSummary =
    loadedHooks.length === 0
      ? "0 hooks"
      : `${loadedHooks.length} hook(s): ${[...new Set(loadedHooks.map((h) => h.event))].join(", ")}`;

  return { loadedRules, loadedSkills, loadedHooks, hooksSummary };
}

/**
 * Recursively count non-git, non-db knowledge files inside a memory directory.
 * @param {string} memoryDir
 * @returns {number}
 */
function countMemoryFiles(memoryDir) {
  if (!memoryDir || !fs.existsSync(memoryDir)) return 0;
  let count = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".gitkeep") {
        continue;
      }
      if (/\.db(?:-shm|-wal)?$/i.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        count++;
      }
    }
  };
  walk(memoryDir);
  return count;
}

/**
 * Read registered Antigravity projects (`~/.gemini/config/projects/*.json`) as the primary source,
 * plus optional secondary loose folders from `fleetConfig.projectRoots` (deduped by resolved path,
 * tagged `source: "disk-unregistered"`).
 *
 * @param {{
 *   fleetConfig: Record<string, unknown> | null,
 *   homeDir: string,
 *   isolationType?: string,
 *   execGit?: (cwd: string, args: string[]) => string | null
 * }} params
 */
export function scanProjects({
  fleetConfig,
  homeDir,
  isolationType = "native",
  execGit = defaultExecGit,
}) {
  const registered = readAntigravityProjects({
    homeDir,
    fleetConfig,
    isolationType,
    execGit,
  });

  const excludePaths = [];
  for (const project of registered) {
    if (project.localPath) excludePaths.push(project.localPath);
    if (Array.isArray(project.folders)) {
      for (const folder of project.folders) {
        excludePaths.push(folder);
      }
    }
  }

  const unregistered = scanProjectRoots({
    fleetConfig,
    homeDir,
    execGit,
    excludePaths,
  });

  return [...registered, ...unregistered];
}

/**
 * Load and validate fleet.json (or fleet.example.json in demo mode) from configRoot.
 * Returns null if missing.
 * @param {string} configRoot
 */
export function loadFleetConfig(configRoot) {
  const fleetPath = resolveFleetConfigPath(configRoot);
  const fleet = readJsonSafe(fleetPath);
  if (!fleet) return null;
  const check = validateFleet(fleet);
  if (!check.ok) {
    throw new Error(`Invalid fleet config at ${fleetPath}: ${check.errors.join("; ")}`);
  }
  return fleet;
}

/**
 * Build a validated Antigravity instance snapshot (strictly read-only, zero secrets emitted).
 *
 * @param {{
 *   engineRoot?: string,
 *   configRoot?: string,
 *   demo?: boolean,
 *   homeDir?: string,
 *   memoryDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   execGit?: (cwd: string, args: string[]) => string | null,
 *   execTailscale?: () => string | null,
 *   now?: Date,
 *   hostname?: string
 * }} [options]
 */
export function buildSnapshot(options = {}) {
  const env = options.env || process.env;
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const engineRoot = resolveEngineRoot({
    engineRoot: options.engineRoot,
    env,
    homeDir,
    defaultRoot: DEFAULT_ENGINE_ROOT,
  });
  const configRoot = resolveConfigRoot({
    configRoot: options.configRoot,
    demo: Boolean(options.demo),
    env,
    homeDir,
    engineRoot,
    fallbackToInstanceMeta: true,
  });
  const memoryDir = path.resolve(
    expandHome(options.memoryDir || env.AGY_MEMORY_DIR || path.join(homeDir, "memory"), homeDir)
  );
  const execGit = options.execGit || defaultExecGit;
  const now = options.now instanceof Date ? options.now : new Date();
  const osHostname = options.hostname || os.hostname();

  const fleetConfig = loadFleetConfig(configRoot);
  const profiles = loadProfiles(configRoot);

  const configDir = path.join(homeDir, ".gemini", "config");
  const instanceMeta = readJsonSafe(path.join(configDir, ".instance.json"));

  // Resolve identity (prefer .instance.json, fall back to env / fleet.json / hostname).
  const defaultSlug = `${sanitizeHostSlug(osHostname)}/default`;
  const rawInstanceId =
    (typeof instanceMeta?.instanceId === "string" && instanceMeta.instanceId) ||
    env.AGY_INSTANCE_ID ||
    defaultSlug;

  const slashIdx = rawInstanceId.indexOf("/");
  const derivedHost =
    (typeof instanceMeta?.host === "string" && instanceMeta.host) ||
    fleetConfig?.instances?.[rawInstanceId]?.host ||
    (slashIdx > 0 ? rawInstanceId.slice(0, slashIdx) : osHostname);
  const derivedAgent =
    (typeof instanceMeta?.agentName === "string" && instanceMeta.agentName) ||
    env.AGY_AGENT_NAME ||
    (slashIdx > 0 ? rawInstanceId.slice(slashIdx + 1) : "default");

  const fleetDecl = fleetConfig?.instances?.[rawInstanceId] || null;
  const profileName =
    (typeof instanceMeta?.profile === "string" && instanceMeta.profile) ||
    env.AGY_PROFILE ||
    fleetDecl?.profile ||
    "personal";

  const rawIsolation =
    (typeof instanceMeta?.isolationType === "string" && instanceMeta.isolationType) ||
    env.AGY_ISOLATION ||
    fleetDecl?.isolationType ||
    (fs.existsSync("/.dockerenv") ? "container" : "native");
  const isolationType = VALID_ISOLATION_TYPES.has(rawIsolation) ? rawIsolation : "native";

  const profileObj = profiles[profileName] || null;

  // Tailscale self status (never throws).
  const tsStatus = readTailscaleStatus(options.execTailscale);
  const tailscaleDns = tsStatus?.selfDns || null;

  let connectHint;
  if (isolationType === "container") {
    const rcName = env.AGY_RC_NAME || derivedAgent;
    connectHint = tailscaleDns
      ? `agy remote-control attach ${rcName} | ssh -p ${env.AGY_SSH_PORT || "2222"} agent@${tailscaleDns}`
      : `agy remote-control attach ${rcName}`;
  } else if (isolationType === "cloud") {
    connectHint = "Antigravity Remote Agents";
  } else {
    connectHint = tailscaleDns ? `ssh ${tailscaleDns}` : `local (${derivedHost})`;
  }

  // Git status of config repo & memory repo.
  const configGit = inspectGitRepo(configRoot, execGit);
  const memoryGit = inspectGitRepo(memoryDir, execGit);

  // Local non-secret config inspection.
  const safeLocal = inspectSafeLocalConfig(configDir);
  const { loadedRules, loadedSkills, loadedHooks, hooksSummary } = inspectLoadedCustomizations({
    configDir,
    configRoot,
    profileName,
  });

  // Memory metadata.
  const rawMemoryScope =
    (typeof instanceMeta?.memoryScope === "string" && instanceMeta.memoryScope) ||
    env.AGY_MEMORY_SCOPE ||
    profileObj?.memoryScope ||
    "shared";
  const memoryScope = VALID_MEMORY_SCOPES.has(rawMemoryScope) ? rawMemoryScope : "shared";
  const memoryExists = fs.existsSync(memoryDir);
  const memoryFileCount = countMemoryFiles(memoryDir);

  let memoryDetail;
  if (memoryScope === "isolated") {
    const hasPrefs = fs.existsSync(path.join(memoryDir, "preferences.md"));
    memoryDetail = hasPrefs ? "isolated volume + preferences.md (:ro)" : "isolated volume";
  } else if (memoryScope === "readonly-shared") {
    memoryDetail = memoryExists ? "read-only shared memory mount" : "read-only shared (missing)";
  } else if (memoryScope === "attached") {
    memoryDetail = "attached remote bundle";
  } else {
    memoryDetail = memoryExists ? "shared local memory repo" : "shared memory (not initialized)";
  }

  // Projects scan (Antigravity registry primary + optional secondary projectRoots).
  const projects = scanProjects({ fleetConfig, homeDir, isolationType, execGit });

  const appliedSha =
    (typeof instanceMeta?.appliedSha === "string" && instanceMeta.appliedSha) ||
    configGit.sha ||
    null;

  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    reportedAt: now.toISOString(),
    identity: {
      instanceId: rawInstanceId,
      host: derivedHost,
      agentName: derivedAgent,
      profile: profileName,
      isolationType,
      containerImage: env.AGY_CONTAINER_IMAGE || null,
      tailscaleDns,
      os: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      connectHint,
    },
    config: {
      appliedSha,
      targetSha: configGit.sha,
      behindCount: configGit.behindCount,
      dirty: configGit.dirty,
      hookTestsPassed: null,
      hooksSummary,
      permissionPreset: safeLocal.permissionPreset,
      plugins: safeLocal.plugins,
      mcpServerNames: safeLocal.mcpServerNames,
      loadedRules,
      loadedSkills,
      loadedHooks,
    },
    memory: {
      scope: memoryScope,
      detail: memoryDetail,
      repoSha: memoryGit.sha,
      behindCount: memoryGit.behindCount,
      dirty: memoryGit.dirty,
      fileCount: memoryFileCount,
    },
    projects,
  };

  const validation = validateSnapshot(snapshot);
  if (!validation.ok) {
    throw new Error(`Generated snapshot failed schema validation: ${validation.errors.join("; ")}`);
  }

  const evaluation = profileObj
    ? evaluateInstance({
        snapshot,
        profile: profileObj,
        targetConfigSha: configGit.sha,
        targetMemorySha: memoryGit.sha,
      })
    : null;

  return {
    snapshot,
    fleetConfig,
    profile: profileObj,
    evaluation,
    configRoot,
    engineRoot,
  };
}

/**
 * Push a validated snapshot to the Antigravity Hub (`POST <hubUrl>/api/report`).
 * Never crashes silently if no Hub is reachable; returns a structured status object.
 */
export async function pushSnapshot({
  snapshot,
  fleetConfig = null,
  hubUrl = null,
  token = null,
  env = process.env,
  fetchImpl = fetch,
  execTailscale = null,
  timeoutMs = 5000,
}) {
  let targetUrl = hubUrl ? String(hubUrl).trim().replace(/\/+$/, "") : null;
  let method = targetUrl ? "flag" : "none";
  let discovery = null;

  if (!targetUrl) {
    discovery = await discoverHub({
      env,
      fleetConfig,
      fetchImpl,
      execTailscale,
      timeoutMs: Math.min(timeoutMs, 2000),
    });
    targetUrl = discovery.url ? discovery.url.replace(/\/+$/, "") : null;
    method = discovery.method || "none";
  }

  if (!targetUrl) {
    const checkedSummary = discovery?.checked?.length
      ? discovery.checked.map((c) => `${c.url} (${c.error || "unreachable"})`).join(", ")
      : "no candidates configured";
    return {
      ok: false,
      pushed: false,
      hubUrl: null,
      method,
      statusCode: null,
      evaluation: null,
      message: `No Antigravity Hub reachable (${checkedSummary}). Start the Hub or pass --hub-url <url> / set AGY_HUB_URL.`,
      discovery,
    };
  }

  const reportToken = token ?? env.AGY_REPORT_TOKEN ?? null;
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (reportToken) {
    headers.authorization = `Bearer ${reportToken}`;
  }

  const endpoint = `${targetUrl}/api/report`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(snapshot),
      signal: controller.signal,
    });
    clearTimeout(timer);

    let body = null;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }

    if (!resp.ok) {
      const detail = body?.error || resp.statusText || `HTTP ${resp.status}`;
      return {
        ok: false,
        pushed: false,
        hubUrl: targetUrl,
        method,
        statusCode: resp.status,
        evaluation: null,
        message: `Hub rejected report (${resp.status}) at ${endpoint}: ${detail}`,
        discovery,
      };
    }

    return {
      ok: true,
      pushed: true,
      hubUrl: targetUrl,
      method,
      statusCode: resp.status,
      evaluation: body?.evaluation || null,
      message: `Reported ${snapshot.identity.instanceId} to ${targetUrl} via ${method}.`,
      discovery,
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      pushed: false,
      hubUrl: targetUrl,
      method,
      statusCode: null,
      evaluation: null,
      message: `Failed to reach Hub at ${endpoint}: ${err?.name === "AbortError" ? "request timed out" : err?.message || String(err)}`,
      discovery,
    };
  }
}

/**
 * Parse CLI arguments for audit.mjs.
 * @param {string[]} argv
 */
export function parseAuditArgs(argv) {
  const args = {
    engineRoot: null,
    configRoot: null,
    demo: false,
    homeDir: os.homedir(),
    memoryDir: null,
    push: false,
    hubUrl: null,
    json: false,
    help: false,
  };

  const requireValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--engine-root":
        args.engineRoot = requireValue(arg, i);
        i++;
        break;
      case "--config-root":
        args.configRoot = requireValue(arg, i);
        i++;
        break;
      case "--demo":
        args.demo = true;
        break;
      case "--home":
        args.homeDir = requireValue(arg, i);
        i++;
        break;
      case "--memory-dir":
        args.memoryDir = requireValue(arg, i);
        i++;
        break;
      case "--push":
        args.push = true;
        break;
      case "--hub-url":
        args.hubUrl = requireValue(arg, i);
        i++;
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return args;
}

const USAGE = `Usage: node scripts/audit.mjs [options]

Options:
  --config-root <dir>   Path to private antigravity-config repo (or AGY_CONFIG_ROOT)
  --engine-root <dir>   Path to antigravity-fleet engine repo (default: this repo)
  --demo                Use bundled examples/ as configRoot
  --home <dir>          Home directory to inspect (default: os.homedir())
  --memory-dir <dir>    Memory directory to inspect (default: <home>/memory)
  --push                Discover Hub (or use --hub-url) and POST snapshot
  --hub-url <url>       Explicit Hub URL for --push
  --json                Print snapshot JSON to stdout
  -h, --help            Show help
`;

async function main() {
  const args = parseAuditArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  const homeDir = path.resolve(args.homeDir);
  const engineRoot = resolveEngineRoot({
    engineRoot: args.engineRoot,
    homeDir,
    defaultRoot: DEFAULT_ENGINE_ROOT,
  });
  const configRoot = resolveConfigRoot({
    configRoot: args.configRoot,
    demo: args.demo,
    homeDir,
    engineRoot,
    fallbackToInstanceMeta: true,
  });
  const memoryDir = args.memoryDir
    ? path.resolve(expandHome(args.memoryDir, homeDir))
    : path.join(homeDir, "memory");

  const { snapshot, fleetConfig, evaluation } = buildSnapshot({
    engineRoot,
    configRoot,
    demo: args.demo,
    homeDir,
    memoryDir,
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
  } else {
    const projWarnings = snapshot.projects
      .map((p) => ({
        p,
        ev: evaluateProject({
          project: p,
          mountedInstances: evaluation ? [{ status: evaluation.status }] : [],
        }),
      }))
      .filter((x) => x.ev.status !== "ok");

    process.stdout.write(
      `Audit Snapshot: ${snapshot.identity.instanceId}\n` +
        `  profile:    ${snapshot.identity.profile} (${snapshot.identity.isolationType})\n` +
        `  config:     sha=${snapshot.config.appliedSha || "none"} target=${snapshot.config.targetSha || "none"} behind=${snapshot.config.behindCount} dirty=${snapshot.config.dirty}\n` +
        `  posture:    permission=${snapshot.config.permissionPreset} plugins=${snapshot.config.plugins.length} mcp=${snapshot.config.mcpServerNames.length}\n` +
        `  loaded:     rules=${snapshot.config.loadedRules.length} skills=${snapshot.config.loadedSkills.length} hooks=${snapshot.config.loadedHooks.length}\n` +
        `  memory:     scope=${snapshot.memory.scope} files=${snapshot.memory.fileCount} sha=${snapshot.memory.repoSha || "none"} dirty=${snapshot.memory.dirty}\n` +
        `  projects:   ${snapshot.projects.length} scanned (${projWarnings.length} with findings)\n` +
        `  policy:     ${evaluation ? `${evaluation.status} (${evaluation.violations.length} violations)` : "profile not found"}\n`
    );
  }

  if (args.push) {
    const pushRes = await pushSnapshot({
      snapshot,
      fleetConfig,
      hubUrl: args.hubUrl,
    });
    const out = args.json ? process.stderr : process.stdout;
    if (pushRes.pushed) {
      out.write(`${pushRes.message}\n`);
    } else {
      process.stderr.write(`${pushRes.message}\n`);
      // Explicit HTTP rejection (e.g. 401/403/500) sets non-zero exit code;
      // unreachable / not-yet-started Hub stays non-fatal with clear status.
      if (pushRes.statusCode !== null) {
        process.exitCode = 1;
      }
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`audit error: ${err.message}\n`);
    process.exitCode = 1;
  });
}
