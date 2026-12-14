#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  expandHomePath,
  resolveConfigRoot,
  resolveEngineRoot,
} from "../lib/paths.mjs";
import { SCHEMA_VERSION, loadProfiles, validateProfile } from "../lib/schema.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ENGINE_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_CONFIG_ROOT = path.join(os.homedir(), ".antigravity-src", "antigravity-config");

const VALID_ISOLATION_TYPES = new Set(["native", "container", "cloud"]);
const VALID_MEMORY_SCOPES = new Set(["isolated", "readonly-shared", "shared", "attached"]);

/**
 * Files and patterns that bootstrap MUST NEVER overwrite, delete, or copy into backups.
 */
const PROTECTED_CONFIG_FILES = new Set(["config.json", "mcp_config.json"]);
const SECRET_FILENAME_PATTERN = /(?:oauth|token|secret|credential|auth|keychain|\.pem$|\.key$|\.p12$)/i;

/**
 * Expand a leading `~` or `~/` using the provided homeDir (never mutating real home in tests).
 * @param {string} targetPath
 * @param {string} homeDir
 * @returns {string}
 */
export function expandHome(targetPath, homeDir) {
  return expandHomePath(targetPath, homeDir);
}

/**
 * Format local timestamp as YYYYMMDD_HHMMSS for backup directory names.
 * @param {Date} [date]
 * @returns {string}
 */
export function formatBackupTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/**
 * Sanitize hostname for use in instanceId (`<host>/<agent>`).
 * @param {string} rawHost
 * @returns {string}
 */
export function sanitizeHostSlug(rawHost) {
  return (
    String(rawHost || "localhost")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "localhost"
  );
}

/**
 * Parse `<host>/<agent>` instance identifier.
 * @param {string | null | undefined} instanceArg
 * @param {string} defaultHost
 * @returns {{ instanceId: string, host: string, agentName: string }}
 */
export function resolveInstanceIdentity(instanceArg, defaultHost = os.hostname()) {
  const fallbackHost = String(defaultHost || "localhost").trim() || "localhost";
  if (!instanceArg) {
    const slug = sanitizeHostSlug(fallbackHost);
    return {
      instanceId: `${slug}/default`,
      host: fallbackHost,
      agentName: "default",
    };
  }
  const trimmed = String(instanceArg).trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    throw new Error(`Invalid --instance "${instanceArg}": expected "<host>/<agent>" format.`);
  }
  const rawHost = trimmed.slice(0, slashIdx).trim();
  const agentName = trimmed.slice(slashIdx + 1).trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(rawHost) || !/^[a-zA-Z0-9._-]+$/.test(agentName)) {
    throw new Error(
      `Invalid --instance "${instanceArg}": host and agent must match [a-zA-Z0-9._-]+.`
    );
  }
  return {
    instanceId: `${sanitizeHostSlug(rawHost)}/${agentName}`,
    host: rawHost,
    agentName,
  };
}

/**
 * Read current git HEAD SHA for a repo directory (returns null if unavailable).
 * @param {string} repoDir
 * @returns {string | null}
 */
export function readGitHeadSha(repoDir) {
  try {
    const out = execFileSync("git", ["-C", repoDir, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 3000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Defensive check ensuring a path/filename is safe to include in config backups or copies.
 * @param {string} name
 * @returns {boolean}
 */
function isSafeConfigEntryName(name) {
  if (!name || name === ".gitkeep" || name === ".git") return false;
  if (PROTECTED_CONFIG_FILES.has(name.toLowerCase())) return false;
  if (SECRET_FILENAME_PATTERN.test(name)) return false;
  return true;
}

/**
 * Recursively copy directory contents while skipping protected/secret files and `.gitkeep`.
 * @param {string} srcDir
 * @param {string} destDir
 * @param {{ skipSecretFilter?: boolean, excludedTopLevelDirs?: Set<string> }} [opts]
 * @returns {string[]} relative copied file paths
 */
function copyDirectoryFiltered(srcDir, destDir, opts = {}) {
  const { skipSecretFilter = false, excludedTopLevelDirs = new Set() } = opts;
  const copied = [];
  if (!fs.existsSync(srcDir)) return copied;

  const walk = (currentSrc, currentDest, depth) => {
    const entries = fs.readdirSync(currentSrc, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".gitkeep" || entry.name === ".git") continue;
      if (depth === 0 && entry.isDirectory() && excludedTopLevelDirs.has(entry.name)) {
        continue;
      }
      if (!skipSecretFilter && !isSafeConfigEntryName(entry.name)) {
        continue;
      }
      const srcPath = path.join(currentSrc, entry.name);
      const destPath = path.join(currentDest, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true });
        walk(srcPath, destPath, depth + 1);
      } else if (entry.isFile()) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.copyFileSync(srcPath, destPath);
        copied.push(path.relative(destDir, destPath));
      } else if (entry.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(srcPath);
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        if (fs.existsSync(destPath)) {
          fs.rmSync(destPath, { force: true });
        }
        fs.symlinkSync(linkTarget, destPath);
        copied.push(path.relative(destDir, destPath));
      }
    }
  };

  fs.mkdirSync(destDir, { recursive: true });
  walk(srcDir, destDir, 0);
  return copied;
}

/**
 * Check if a directory contains at least one non-hidden / real entry.
 * @param {string} dirPath
 * @returns {boolean}
 */
function hasAnyFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return false;
  const stat = fs.statSync(dirPath);
  if (stat.isFile()) return true;
  if (!stat.isDirectory()) return false;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".gitkeep") continue;
    const child = path.join(dirPath, entry.name);
    if (entry.isFile()) return true;
    if (entry.isDirectory() && hasAnyFiles(child)) return true;
  }
  return false;
}

/**
 * Find existing config_backup_* directories under `<home>/.gemini/`.
 * @param {string} geminiDir
 * @returns {string[]}
 */
function listExistingBackupDirs(geminiDir) {
  if (!fs.existsSync(geminiDir)) return [];
  return fs
    .readdirSync(geminiDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("config_backup_"))
    .map((d) => path.join(geminiDir, d.name))
    .sort();
}

/**
 * Back up ONLY existing managed config files (`rules`, `skills`, `agents`, `hooks`, `hooks.json`,
 * and optionally `GEMINI.md`) before first modification. NEVER backs up `config.json`,
 * `mcp_config.json`, OAuth tokens, or credentials.
 *
 * @param {{ homeDir: string, includeGeminiMd?: boolean, dryRun?: boolean, now?: Date }} params
 * @returns {{ backupDir: string | null, backedUp: string[] }}
 */
export function backupExistingConfig({
  homeDir,
  includeGeminiMd = false,
  dryRun = false,
  now = new Date(),
}) {
  const geminiDir = path.join(homeDir, ".gemini");
  const configDir = path.join(geminiDir, "config");
  const existingBackups = listExistingBackupDirs(geminiDir);
  const hasPreviousBackup = existingBackups.length > 0;
  const hasGeminiBackup = existingBackups.some((dir) =>
    fs.existsSync(path.join(dir, "GEMINI.md"))
  );

  // Only allowlisted managed targets — never secrets/config.json/mcp_config.json.
  const candidates = [];
  if (!hasPreviousBackup) {
    candidates.push(
      { src: path.join(configDir, "rules"), rel: path.join("config", "rules"), isDir: true },
      { src: path.join(configDir, "skills"), rel: path.join("config", "skills"), isDir: true },
      { src: path.join(configDir, "agents"), rel: path.join("config", "agents"), isDir: true },
      { src: path.join(configDir, "hooks"), rel: path.join("config", "hooks"), isDir: true },
      { src: path.join(configDir, "hooks.json"), rel: path.join("config", "hooks.json"), isDir: false }
    );
    if (fs.existsSync(path.join(geminiDir, "GEMINI.md"))) {
      candidates.push({
        src: path.join(geminiDir, "GEMINI.md"),
        rel: "GEMINI.md",
        isDir: false,
      });
    }
  } else if (includeGeminiMd && !hasGeminiBackup && fs.existsSync(path.join(geminiDir, "GEMINI.md"))) {
    candidates.push({
      src: path.join(geminiDir, "GEMINI.md"),
      rel: "GEMINI.md",
      isDir: false,
    });
  }

  const present = candidates.filter((c) => (c.isDir ? hasAnyFiles(c.src) : fs.existsSync(c.src)));
  if (present.length === 0) {
    return { backupDir: null, backedUp: [] };
  }

  let backupDir = path.join(geminiDir, `config_backup_${formatBackupTimestamp(now)}`);
  let suffix = 1;
  while (fs.existsSync(backupDir)) {
    backupDir = path.join(geminiDir, `config_backup_${formatBackupTimestamp(now)}_${suffix++}`);
  }

  const backedUp = [];
  for (const item of present) {
    const dest = path.join(backupDir, item.rel);
    if (dryRun) {
      backedUp.push(item.rel);
      continue;
    }
    if (item.isDir) {
      const files = copyDirectoryFiltered(item.src, dest);
      for (const f of files) {
        backedUp.push(path.join(item.rel, f));
      }
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(item.src, dest);
      backedUp.push(item.rel);
    }
  }

  return { backupDir, backedUp };
}

/**
 * Strip leading YAML frontmatter (`--- ... ---`) from a Markdown file so concatenated bundles stay clean.
 * @param {string} markdown
 * @returns {string}
 */
function stripFrontmatter(markdown) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return normalized.trim();
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx === -1) return normalized.trim();
  return normalized.slice(endIdx + 5).trim();
}

/**
 * Build `<home>/.gemini/config/dist/remote-GEMINI.md` by concatenating `base/rules/*.md`
 * plus `<memoryDir>/preferences.md` (when present) for Remote Agents parity.
 *
 * @param {{
 *   configRoot: string,
 *   homeDir: string,
 *   memoryDir?: string,
 *   appliedSha?: string | null,
 *   profileName?: string,
 *   dryRun?: boolean
 * }} params
 * @returns {{ outputPath: string, sources: string[], content: string }}
 */
export function buildRemoteBundle({
  configRoot,
  homeDir,
  memoryDir = path.join(homeDir, "memory"),
  appliedSha = null,
  profileName = "personal",
  dryRun = false,
}) {
  const rulesDir = path.join(configRoot, "base", "rules");
  const sources = [];
  const sections = [];

  sections.push(
    `<!-- Generated by antigravity-fleet scripts/bootstrap.mjs | profile: ${profileName} | sha: ${appliedSha || "unknown"} -->`
  );

  if (fs.existsSync(rulesDir)) {
    const ruleFiles = fs
      .readdirSync(rulesDir)
      .filter((f) => f.endsWith(".md"))
      .sort();
    for (const file of ruleFiles) {
      const fullPath = path.join(rulesDir, file);
      const raw = fs.readFileSync(fullPath, "utf8");
      const body = stripFrontmatter(raw);
      if (body) {
        sections.push(`<!-- source: base/rules/${file} -->\n\n${body}`);
        sources.push(`base/rules/${file}`);
      }
    }
  }

  const prefsPath = path.join(memoryDir, "preferences.md");
  if (fs.existsSync(prefsPath)) {
    const rawPrefs = fs.readFileSync(prefsPath, "utf8").replace(/\r\n/g, "\n").trim();
    if (rawPrefs) {
      sections.push(`<!-- source: memory/preferences.md -->\n\n${rawPrefs}`);
      sources.push("memory/preferences.md");
    }
  }

  const content = `${sections.join("\n\n---\n\n")}\n`;
  const outputPath = path.join(homeDir, ".gemini", "config", "dist", "remote-GEMINI.md");

  if (!dryRun) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, content, "utf8");
  }

  return { outputPath, sources, content };
}

/**
 * Non-destructively copy project templates (`AGENTS.md` and `.agents/environment.json`)
 * into a target project directory. Prefers `<configRoot>/templates/project/` and falls back
 * to `<engineRoot>/templates/project/` if not customized in the user's config repo.
 * Existing files are skipped unless `force` is true.
 *
 * @param {{
 *   configRoot?: string,
 *   engineRoot?: string,
 *   projectDir: string,
 *   homeDir?: string,
 *   force?: boolean,
 *   dryRun?: boolean
 * }} params
 * @returns {{ projectDir: string, copied: string[], skipped: string[] }}
 */
export function initProject({
  configRoot,
  engineRoot = DEFAULT_ENGINE_ROOT,
  projectDir,
  homeDir = os.homedir(),
  force = false,
  dryRun = false,
}) {
  const resolvedProjectDir = path.resolve(expandHome(projectDir, homeDir));
  const resolvedEngineRoot = path.resolve(engineRoot);
  const resolvedConfigRoot = configRoot ? path.resolve(configRoot) : null;
  const templateFiles = ["AGENTS.md", path.join(".agents", "environment.json")];

  const copied = [];
  const skipped = [];

  for (const relPath of templateFiles) {
    const configCandidate = resolvedConfigRoot
      ? path.join(resolvedConfigRoot, "templates", "project", relPath)
      : null;
    const engineCandidate = path.join(resolvedEngineRoot, "templates", "project", relPath);
    const src =
      configCandidate && fs.existsSync(configCandidate)
        ? configCandidate
        : fs.existsSync(engineCandidate)
          ? engineCandidate
          : null;

    if (!src) {
      throw new Error(
        `Missing project template file "${relPath}" in ${configCandidate || "(no configRoot)"} or ${engineCandidate}`
      );
    }
    const dest = path.join(resolvedProjectDir, relPath);
    if (fs.existsSync(dest) && !force) {
      skipped.push(relPath);
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
    copied.push(relPath);
  }

  return { projectDir: resolvedProjectDir, copied, skipped };
}

/**
 * Safely read and parse a JSON object file; returns `{}` when file does not exist.
 * @param {string} filePath
 * @returns {Record<string, unknown>}
 */
function readJsonObjectOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

/**
 * Replace contents of a managed subdirectory (`rules`, `skills`, `agents`, `hooks`) cleanly.
 * Never touches sibling files or protected config files.
 * @param {string} dirPath
 */
function clearManagedSubdir(dirPath) {
  if (fs.existsSync(dirPath)) {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * Copy an extra rule referenced in `profile.extraRules`.
 * Supports either a filename inside `profiles/<profile>/rules/` or a path relative to `configRoot`.
 * @param {string} configRoot
 * @param {string} profileDir
 * @param {string} ruleRef
 * @param {string} destRulesDir
 * @param {boolean} dryRun
 */
function copyExtraRule(configRoot, profileDir, ruleRef, destRulesDir, dryRun) {
  const candidates = [
    path.join(profileDir, "rules", ruleRef),
    path.resolve(configRoot, ruleRef),
  ];
  const src = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
  if (!src) return false;
  const dest = path.join(destRulesDir, path.basename(src));
  if (!dryRun) {
    fs.mkdirSync(destRulesDir, { recursive: true });
    fs.copyFileSync(src, dest);
  }
  return true;
}

/**
 * Copy an extra skill referenced in `profile.extraSkills`.
 * @param {string} configRoot
 * @param {string} profileDir
 * @param {string} skillRef
 * @param {string} destSkillsDir
 * @param {Set<string>} excludedSkills
 * @param {boolean} dryRun
 */
function copyExtraSkill(configRoot, profileDir, skillRef, destSkillsDir, excludedSkills, dryRun) {
  const candidates = [
    path.join(profileDir, "skills", skillRef),
    path.resolve(configRoot, skillRef),
  ];
  const src = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isDirectory());
  if (!src) return false;
  const skillName = path.basename(src);
  if (excludedSkills.has(skillName)) return false;
  if (!dryRun) {
    copyDirectoryFiltered(src, path.join(destSkillsDir, skillName));
  }
  return true;
}

/**
 * Short pointer written to `<home>/.gemini/GEMINI.md` ONLY when `--replace-global-gemini` is passed.
 */
export const GLOBAL_GEMINI_POINTER = `# Global Antigravity Instructions

Universal engineering rules are managed under \`~/.gemini/config/rules/\` (applied by \`antigravity-fleet\`).

@[Preferences](~/memory/preferences.md)
`;

/**
 * Install production dependencies for a copied plugin when `node_modules/` is absent
 * (e.g., on a fresh git clone where `plugins/<name>/node_modules/` is gitignored).
 * @param {string} pluginDir
 * @returns {{ installed: boolean, skipped: boolean, warning: string | null }}
 */
export function defaultInstallPluginDeps(pluginDir) {
  const pkgPath = path.join(pluginDir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    return { installed: false, skipped: true, warning: null };
  }
  const nodeModulesDir = path.join(pluginDir, "node_modules");
  if (fs.existsSync(nodeModulesDir)) {
    return { installed: false, skipped: true, warning: null };
  }

  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch {
    return { installed: false, skipped: true, warning: null };
  }
  const deps = pkg?.dependencies;
  if (!deps || typeof deps !== "object" || Object.keys(deps).length === 0) {
    return { installed: false, skipped: true, warning: null };
  }

  const hasLockfile = fs.existsSync(path.join(pluginDir, "package-lock.json"));
  const npmArgs = [hasLockfile ? "ci" : "install", "--omit=dev", "--no-audit", "--no-fund"];

  try {
    const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (fs.existsSync(npmCli)) {
      execFileSync(process.execPath, [npmCli, ...npmArgs], {
        cwd: pluginDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        timeout: 120_000,
      });
    } else {
      execFileSync("npm", npmArgs, {
        cwd: pluginDir,
        stdio: ["ignore", "pipe", "pipe"],
        shell: process.platform === "win32",
        windowsHide: true,
        timeout: 120_000,
      });
    }
    return { installed: true, skipped: false, warning: null };
  } catch (err) {
    return {
      installed: false,
      skipped: false,
      warning: `Could not install plugin dependencies in ${pluginDir}: ${err?.message || String(err)}. Run "npm --prefix \\"${pluginDir}\\" ${hasLockfile ? "ci" : "install"} --omit=dev" when online.`,
    };
  }
}

/**
 * Execute full bootstrap composition for an Antigravity instance.
 * Reads `base/`, `profiles/`, `fleet.json`, and `templates/` from `configRoot`,
 * and installs `plugins/fleet-dashboard/` from `engineRoot`.
 *
 * @param {{
 *   engineRoot?: string,
 *   configRoot?: string,
 *   demo?: boolean,
 *   homeDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   instance?: string,
 *   profile?: string,
 *   isolation?: string,
 *   memoryDir?: string,
 *   memoryScope?: string,
 *   dryRun?: boolean,
 *   replaceGlobalGemini?: boolean,
 *   now?: Date,
 *   appliedSha?: string | null,
 *   installPluginDeps?: typeof defaultInstallPluginDeps,
 *   removeDir?: typeof fs.rmSync
 * }} [options]
 */
export function runBootstrap(options = {}) {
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
  });

  const profileName = options.profile || env.AGY_PROFILE || "personal";
  const isolationType = options.isolation || env.AGY_ISOLATION || "native";
  const memoryDir = path.resolve(
    expandHome(options.memoryDir || env.AGY_MEMORY_DIR || path.join(homeDir, "memory"), homeDir)
  );
  const dryRun = Boolean(options.dryRun);
  const replaceGlobalGemini = Boolean(options.replaceGlobalGemini);
  const now = options.now instanceof Date ? options.now : new Date();

  if (!VALID_ISOLATION_TYPES.has(isolationType)) {
    throw new Error(
      `Invalid --isolation "${isolationType}": must be one of ${[...VALID_ISOLATION_TYPES].join(", ")}.`
    );
  }

  const profiles = loadProfiles(configRoot);
  const profileObj = profiles[profileName];
  if (!profileObj) {
    throw new Error(
      `Unknown profile "${profileName}" in ${configRoot}. Available profiles: ${Object.keys(profiles).sort().join(", ") || "(none)"}. Pass --config-root <path> or --demo.`
    );
  }
  const profileValidation = validateProfile(profileObj);
  if (!profileValidation.ok) {
    throw new Error(`Invalid profile "${profileName}": ${profileValidation.errors.join("; ")}`);
  }

  const memoryScope = options.memoryScope || profileObj.memoryScope;
  if (!VALID_MEMORY_SCOPES.has(memoryScope)) {
    throw new Error(
      `Invalid memoryScope "${memoryScope}": must be one of ${[...VALID_MEMORY_SCOPES].join(", ")}.`
    );
  }

  const geminiDir = path.join(homeDir, ".gemini");
  const configDir = path.join(geminiDir, "config");

  // Preserve existing .instance.json identity if --instance was not explicitly passed.
  let existingInstanceId = null;
  const instanceJsonPath = path.join(configDir, ".instance.json");
  if (!options.instance && !env.AGY_INSTANCE_ID && fs.existsSync(instanceJsonPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(instanceJsonPath, "utf8"));
      if (typeof existing?.instanceId === "string" && existing.instanceId.includes("/")) {
        existingInstanceId = existing.instanceId;
      }
    } catch {
      // Ignore corrupt existing .instance.json; we will overwrite it cleanly.
    }
  }

  const identity = resolveInstanceIdentity(
    options.instance || env.AGY_INSTANCE_ID || existingInstanceId,
    os.hostname()
  );

  const appliedSha = options.appliedSha !== undefined ? options.appliedSha : readGitHeadSha(configRoot);

  // 1. Backup existing managed files before first modification (NEVER secrets/config.json/mcp_config.json).
  const { backupDir, backedUp } = backupExistingConfig({
    homeDir,
    includeGeminiMd: replaceGlobalGemini,
    dryRun,
    now,
  });

  const baseDir = path.join(configRoot, "base");
  const profileDir = path.join(configRoot, "profiles", profileName);
  const excludedSkills = new Set(profileObj.excludedSkills || []);

  const destRules = path.join(configDir, "rules");
  const destSkills = path.join(configDir, "skills");
  const destAgents = path.join(configDir, "agents");
  const destHooks = path.join(configDir, "hooks");
  const destHooksJson = path.join(configDir, "hooks.json");

  // 2. Merge hooks.json (base + optional profile override).
  const mergedHooks = {
    ...readJsonObjectOrEmpty(path.join(baseDir, "hooks.json")),
    ...readJsonObjectOrEmpty(path.join(profileDir, "hooks.json")),
  };

  // Compute planned/applied inventories.
  const composedRules = new Set();
  const composedSkills = new Set();
  const composedAgents = new Set();
  const composedHooks = new Set();

  if (!dryRun) {
    fs.mkdirSync(configDir, { recursive: true });
    clearManagedSubdir(destRules);
    clearManagedSubdir(destSkills);
    clearManagedSubdir(destAgents);
    clearManagedSubdir(destHooks);

    for (const f of copyDirectoryFiltered(path.join(baseDir, "rules"), destRules)) {
      composedRules.add(f);
    }
    for (const f of copyDirectoryFiltered(path.join(profileDir, "rules"), destRules)) {
      composedRules.add(f);
    }
    for (const extraRule of profileObj.extraRules || []) {
      if (copyExtraRule(configRoot, profileDir, extraRule, destRules, false)) {
        composedRules.add(path.basename(extraRule));
      }
    }

    for (const f of copyDirectoryFiltered(path.join(baseDir, "skills"), destSkills, {
      excludedTopLevelDirs: excludedSkills,
    })) {
      composedSkills.add(f.split(path.sep)[0]);
    }
    for (const f of copyDirectoryFiltered(path.join(profileDir, "skills"), destSkills, {
      excludedTopLevelDirs: excludedSkills,
    })) {
      composedSkills.add(f.split(path.sep)[0]);
    }
    for (const extraSkill of profileObj.extraSkills || []) {
      if (copyExtraSkill(configRoot, profileDir, extraSkill, destSkills, excludedSkills, false)) {
        composedSkills.add(path.basename(extraSkill));
      }
    }

    for (const f of copyDirectoryFiltered(path.join(baseDir, "agents"), destAgents)) {
      composedAgents.add(f);
    }
    for (const f of copyDirectoryFiltered(path.join(profileDir, "agents"), destAgents)) {
      composedAgents.add(f);
    }

    for (const f of copyDirectoryFiltered(path.join(baseDir, "hooks"), destHooks)) {
      composedHooks.add(f);
    }
    for (const f of copyDirectoryFiltered(path.join(profileDir, "hooks"), destHooks)) {
      composedHooks.add(f);
    }

    fs.writeFileSync(destHooksJson, `${JSON.stringify(mergedHooks, null, 2)}\n`, "utf8");
  } else {
    // Dry-run inventory projection without filesystem mutation.
    for (const srcDir of [path.join(baseDir, "rules"), path.join(profileDir, "rules")]) {
      if (fs.existsSync(srcDir)) {
        for (const f of fs.readdirSync(srcDir)) {
          if (f.endsWith(".md") && isSafeConfigEntryName(f)) composedRules.add(f);
        }
      }
    }
    for (const extraRule of profileObj.extraRules || []) {
      if (copyExtraRule(configRoot, profileDir, extraRule, destRules, true)) {
        composedRules.add(path.basename(extraRule));
      }
    }
    for (const srcDir of [path.join(baseDir, "skills"), path.join(profileDir, "skills")]) {
      if (fs.existsSync(srcDir)) {
        for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
          if (entry.isDirectory() && !excludedSkills.has(entry.name) && isSafeConfigEntryName(entry.name)) {
            composedSkills.add(entry.name);
          }
        }
      }
    }
  }

  // 3. Install plugins/fleet-dashboard/ from engineRoot — NEVER touch other plugins!
  const pluginSrcDir = path.join(engineRoot, "plugins", "fleet-dashboard");
  const pluginManifest = path.join(pluginSrcDir, "plugin.json");
  const installPluginDeps = options.installPluginDeps || defaultInstallPluginDeps;
  const removeDir = options.removeDir || fs.rmSync;
  let fleetDashboardInstalled = false;
  let fleetDashboardDepsResult = { installed: false, skipped: true, warning: null };
  let runtimePathsPath = null;
  if (fs.existsSync(pluginManifest)) {
    fleetDashboardInstalled = true;
    if (!dryRun) {
      const pluginDestDir = path.join(configDir, "plugins", "fleet-dashboard");
      let removedCleanly = false;
      if (fs.existsSync(pluginDestDir)) {
        try {
          removeDir(pluginDestDir, { recursive: true, force: true });
          removedCleanly = true;
        } catch (err) {
          if (err?.code !== "EPERM" && err?.code !== "EBUSY") {
            throw err;
          }
          // On Windows, an active Antigravity MCP server process running bin/server.mjs
          // holds the plugin directory open; fall back to an in-place file update.
        }
      }

      let preserveExistingNodeModules = false;
      if (!removedCleanly && fs.existsSync(path.join(pluginDestDir, "node_modules"))) {
        const srcLock = path.join(pluginSrcDir, "package-lock.json");
        const destLock = path.join(pluginDestDir, "package-lock.json");
        if (fs.existsSync(srcLock) && fs.existsSync(destLock)) {
          try {
            preserveExistingNodeModules = fs.readFileSync(srcLock).equals(fs.readFileSync(destLock));
          } catch {
            preserveExistingNodeModules = false;
          }
        } else {
          preserveExistingNodeModules = true;
        }
      }

      fs.mkdirSync(removedCleanly ? path.dirname(pluginDestDir) : pluginDestDir, { recursive: true });
      fs.cpSync(pluginSrcDir, pluginDestDir, {
        recursive: true,
        force: true,
        filter: (src) => {
          const base = path.basename(src);
          if (base === ".git") return false;
          if (preserveExistingNodeModules && base === "node_modules") return false;
          return true;
        },
      });
      // Persist engineRoot + configRoot so the installed MCP App locates both repos reliably.
      runtimePathsPath = path.join(pluginDestDir, "runtime-paths.json");
      fs.writeFileSync(
        runtimePathsPath,
        `${JSON.stringify(
          {
            schemaVersion: SCHEMA_VERSION,
            engineRoot,
            configRoot,
            updatedAt: now.toISOString(),
          },
          null,
          2
        )}\n`,
        "utf8"
      );
      fleetDashboardDepsResult = installPluginDeps(pluginDestDir);
    }
  }

  // 4. Write <home>/.gemini/config/.instance.json (including decoupled engineRoot & configRoot).
  const instanceMeta = {
    schemaVersion: SCHEMA_VERSION,
    instanceId: identity.instanceId,
    host: identity.host,
    agentName: identity.agentName,
    profile: profileName,
    isolationType,
    memoryScope,
    appliedSha,
    engineRoot,
    configRoot,
    updatedAt: now.toISOString(),
  };
  if (!dryRun) {
    fs.writeFileSync(instanceJsonPath, `${JSON.stringify(instanceMeta, null, 2)}\n`, "utf8");
  }

  // 5. Generate <home>/.gemini/config/dist/remote-GEMINI.md for Remote Agents parity.
  const remoteBundle = buildRemoteBundle({
    configRoot,
    homeDir,
    memoryDir,
    appliedSha,
    profileName,
    dryRun,
  });

  // 6. Optional clean replacement of <home>/.gemini/GEMINI.md (only when explicitly requested!).
  let replacedGlobalGemini = false;
  if (replaceGlobalGemini) {
    replacedGlobalGemini = true;
    if (!dryRun) {
      fs.mkdirSync(geminiDir, { recursive: true });
      fs.writeFileSync(path.join(geminiDir, "GEMINI.md"), GLOBAL_GEMINI_POINTER, "utf8");
    }
  }

  return {
    dryRun,
    engineRoot,
    configRoot,
    homeDir,
    configDir,
    instanceMeta,
    backupDir,
    backedUp,
    runtimePathsPath,
    composed: {
      rules: [...composedRules].sort(),
      skills: [...composedSkills].sort(),
      agents: [...composedAgents].sort(),
      hooks: [...composedHooks].sort(),
      hooksJsonKeys: Object.keys(mergedHooks).sort(),
      fleetDashboardInstalled,
      fleetDashboardDepsInstalled: fleetDashboardDepsResult.installed,
      fleetDashboardDepsWarning: fleetDashboardDepsResult.warning,
    },
    remoteBundlePath: remoteBundle.outputPath,
    replacedGlobalGemini,
  };
}

/**
 * Parse CLI arguments for bootstrap.mjs.
 * @param {string[]} argv
 */
export function parseBootstrapArgs(argv) {
  const args = {
    engineRoot: null,
    configRoot: null,
    demo: false,
    homeDir: os.homedir(),
    instance: null,
    profile: process.env.AGY_PROFILE || "personal",
    isolation: process.env.AGY_ISOLATION || "native",
    memoryDir: null,
    memoryScope: null,
    dryRun: false,
    buildRemoteBundle: false,
    replaceGlobalGemini: false,
    initProject: null,
    force: false,
    push: false,
    hubUrl: null,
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
      case "--instance":
        args.instance = requireValue(arg, i);
        i++;
        break;
      case "--profile":
        args.profile = requireValue(arg, i);
        i++;
        break;
      case "--isolation":
        args.isolation = requireValue(arg, i);
        i++;
        break;
      case "--memory-dir":
        args.memoryDir = requireValue(arg, i);
        i++;
        break;
      case "--memory-scope":
        args.memoryScope = requireValue(arg, i);
        i++;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--build-remote-bundle":
        args.buildRemoteBundle = true;
        break;
      case "--replace-global-gemini":
        args.replaceGlobalGemini = true;
        break;
      case "--init-project":
        args.initProject = requireValue(arg, i);
        i++;
        break;
      case "--force":
        args.force = true;
        break;
      case "--push":
        args.push = true;
        break;
      case "--hub-url":
        args.hubUrl = requireValue(arg, i);
        i++;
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

const USAGE = `Usage: node scripts/bootstrap.mjs [options]

Options:
  --config-root <dir>       Path to private antigravity-config repo (or AGY_CONFIG_ROOT)
  --engine-root <dir>       Path to antigravity-fleet engine repo (default: this repo)
  --demo                    Use bundled examples/ as configRoot
  --home <dir>              Target home directory (default: os.homedir())
  --instance <host/agent>   Instance ID (default: <hostname>/default)
  --profile <name>          Profile name (default: personal)
  --isolation <type>        native | container | cloud (default: native)
  --memory-dir <dir>        Path to memory directory (default: <home>/memory)
  --memory-scope <scope>    Override profile memoryScope
  --dry-run                 Plan changes without modifying the filesystem
  --build-remote-bundle     Generate <home>/.gemini/config/dist/remote-GEMINI.md
  --replace-global-gemini   Backup and replace <home>/.gemini/GEMINI.md with pointer
  --init-project <dir>      Copy project AGENTS.md & .agents/environment.json
  --force                   Overwrite existing files with --init-project
  --push                    Run audit snapshot & push to Hub after bootstrap
  --hub-url <url>           Explicit Hub URL when using --push
  -h, --help                Show help
`;

async function main() {
  const args = parseBootstrapArgs(process.argv.slice(2));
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
  });

  if (args.initProject) {
    const res = initProject({
      configRoot,
      engineRoot,
      projectDir: args.initProject,
      homeDir,
      force: args.force,
      dryRun: args.dryRun,
    });
    const prefix = args.dryRun ? "[dry-run] " : "";
    process.stdout.write(
      `${prefix}Initialized project ${res.projectDir}\n` +
        `  copied:  ${res.copied.length ? res.copied.join(", ") : "(none)"}\n` +
        `  skipped: ${res.skipped.length ? res.skipped.join(", ") : "(none)"}\n`
    );
    return;
  }

  if (args.buildRemoteBundle) {
    const memoryDir = path.resolve(
      expandHome(args.memoryDir || process.env.AGY_MEMORY_DIR || path.join(homeDir, "memory"), homeDir)
    );
    const res = buildRemoteBundle({
      configRoot,
      homeDir,
      memoryDir,
      appliedSha: readGitHeadSha(configRoot),
      profileName: args.profile,
      dryRun: args.dryRun,
    });
    const prefix = args.dryRun ? "[dry-run] " : "";
    process.stdout.write(
      `${prefix}Built remote bundle ${res.outputPath}\n` +
        `  profile: ${args.profile}\n` +
        `  sources: ${res.sources.length ? res.sources.join(", ") : "(none)"}\n`
    );
    return;
  }

  const result = runBootstrap({
    engineRoot,
    configRoot,
    demo: args.demo,
    homeDir,
    instance: args.instance,
    profile: args.profile,
    isolation: args.isolation,
    memoryDir: args.memoryDir || path.join(homeDir, "memory"),
    memoryScope: args.memoryScope || undefined,
    dryRun: args.dryRun,
    replaceGlobalGemini: args.replaceGlobalGemini,
  });

  const prefix = result.dryRun ? "[dry-run] " : "";
  process.stdout.write(
    `${prefix}Bootstrapped ${result.instanceMeta.instanceId} (profile=${result.instanceMeta.profile}, isolation=${result.instanceMeta.isolationType})\n` +
      `  engineRoot:      ${result.engineRoot}\n` +
      `  configRoot:      ${result.configRoot}\n` +
      `  configDir:       ${result.configDir}\n` +
      `  backupDir:       ${result.backupDir || "(not needed)"}\n` +
      `  rules:           ${result.composed.rules.join(", ") || "(none)"}\n` +
      `  skills:          ${result.composed.skills.join(", ") || "(none)"}\n` +
      `  hooks.json keys: ${result.composed.hooksJsonKeys.join(", ") || "(none)"}\n` +
      `  fleet-dashboard: ${result.composed.fleetDashboardInstalled ? "installed" : "not present"}${result.composed.fleetDashboardDepsInstalled ? " (prod deps installed)" : ""}\n` +
      (result.composed.fleetDashboardDepsWarning
        ? `  plugin warning:  ${result.composed.fleetDashboardDepsWarning}\n`
        : "") +
      `  remote bundle:   ${result.remoteBundlePath}\n` +
      `  GEMINI.md:       ${result.replacedGlobalGemini ? "replaced (backed up)" : "untouched"}\n`
  );

  if (args.push && !result.dryRun) {
    const { buildSnapshot, pushSnapshot } = await import("./audit.mjs");
    const { snapshot, fleetConfig } = buildSnapshot({
      engineRoot,
      configRoot,
      homeDir,
      memoryDir: args.memoryDir || path.join(homeDir, "memory"),
    });
    const pushRes = await pushSnapshot({
      snapshot,
      fleetConfig,
      hubUrl: args.hubUrl,
    });
    if (pushRes.pushed) {
      process.stdout.write(
        `Reported ${snapshot.identity.instanceId} to ${pushRes.hubUrl} (status=${pushRes.evaluation?.status ?? "ok"})\n`
      );
    } else {
      process.stderr.write(`Audit push skipped/offline: ${pushRes.message}\n`);
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`bootstrap error: ${err.message}\n`);
    process.exitCode = 1;
  });
}
