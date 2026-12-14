import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SAFE_PROJECT_SETTINGS_KEYS } from "./schema.mjs";

const VALID_PROFILES = new Set(["code-repo", "docs-only", "ignore"]);
const SAFE_REMOTE_URL_PROTOCOLS = new Set(["http:", "https:", "ssh:", "git:"]);
const WIN_DRIVE_URI_RE = /^\/[a-zA-Z](?:%3A|:)(?:\/|$)/i;
const SAFE_OWNER_REPO_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

/**
 * Safely parse a JSON object file, returning null on missing, empty, or invalid JSON.
 * @param {string} filePath
 * @returns {Record<string, unknown> | null}
 */
function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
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
 * Expand a leading `~` using the provided home directory.
 * @param {string} rawPath
 * @param {string} homeDir
 * @returns {string}
 */
function expandHomeDir(rawPath, homeDir) {
  if (typeof rawPath !== "string" || !rawPath) return "";
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Compute a canonical deduplication key for a filesystem path.
 * @param {string} rawPath
 * @returns {string}
 */
export function canonicalPathKey(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return "";
  const resolved = path.resolve(rawPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Default git runner (injectable for deterministic unit tests).
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string | null}
 */
export function defaultExecGit(cwd, args) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 3000,
    });
  } catch {
    return null;
  }
}

/**
 * Normalize a git remote URL into `owner/repo` (stripping any credentials/tokens)
 * or `"local-only"` if unrecognized or local.
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function normalizeGitRemote(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "local-only";
  const raw = rawUrl.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!raw) return "local-only";

  // Standard URL (https://, http://, ssh://, git://) — parse via URL to strip userinfo/tokens.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (!SAFE_REMOTE_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
        return "local-only";
      }
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (segments.length >= 2) {
        return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
      }
    } catch {
      // Malformed URL
    }
    return "local-only";
  }

  // SSH SCP-style: [user@]host:owner/repo (host >= 2 chars so Windows drive paths like C:/... never match).
  const scpMatch = raw.match(/^(?:[^@/\s]+@)?([^:/\s]{2,}):\/?([^\s]+)$/);
  if (scpMatch) {
    const segments = scpMatch[2].split("/").filter(Boolean);
    if (segments.length >= 2) {
      return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
    }
  }

  return "local-only";
}

/**
 * Decode an Antigravity `folderUri` (`file:///c%3A/...`, `file:///C:/...`, `file:///home/...`)
 * into a local OS filesystem path cleanly via `fileURLToPath`. Never throws.
 * @param {unknown} uri
 * @returns {string}
 */
export function decodeFolderUri(uri) {
  if (typeof uri !== "string") return "";
  const trimmed = uri.trim();
  if (!trimmed) return "";

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }

  if (parsed.protocol.toLowerCase() !== "file:") {
    return "";
  }

  const isUnc = Boolean(parsed.hostname && parsed.hostname.toLowerCase() !== "localhost");
  const isWindowsDrive = WIN_DRIVE_URI_RE.test(parsed.pathname);
  const useWindows = isUnc || isWindowsDrive;

  let decoded = "";
  try {
    decoded = fileURLToPath(parsed, { windows: useWindows });
  } catch {
    try {
      decoded = fileURLToPath(parsed);
    } catch {
      try {
        const rawPath = decodeURIComponent(parsed.pathname);
        decoded = isWindowsDrive ? rawPath.slice(1).replace(/\//g, "\\") : rawPath;
      } catch {
        return "";
      }
    }
  }

  if (!decoded) return "";

  if (useWindows) {
    // Normalize lowercase drive letter (e.g. `c:\...` -> `C:\...`)
    if (/^[a-z]:\\/.test(decoded)) {
      decoded = decoded[0].toUpperCase() + decoded.slice(1);
    }
    if (decoded.length > 3 && decoded.endsWith("\\")) {
      decoded = decoded.replace(/\\+$/, "");
    }
  } else if (decoded.length > 1 && decoded.endsWith("/")) {
    decoded = decoded.replace(/\/+$/, "");
  }

  return decoded;
}

/**
 * Extract ONLY safe, allowlisted keys from Antigravity project `settings`.
 * NEVER reads or emits `permissionGrants` or any non-allowlisted keys.
 * @param {unknown} rawSettings
 * @returns {Record<string, string | boolean | number> | null}
 */
export function extractSafeProjectSettings(rawSettings) {
  if (!rawSettings || typeof rawSettings !== "object" || Array.isArray(rawSettings)) {
    return null;
  }

  const safe = {};
  for (const key of SAFE_PROJECT_SETTINGS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(rawSettings, key)) continue;
    const val = rawSettings[key];
    if (val === undefined || val === null) continue;
    if (typeof val === "string") {
      if (val.trim().length > 0) {
        safe[key] = val;
      }
    } else if (typeof val === "boolean" || typeof val === "number") {
      safe[key] = val;
    }
  }

  return Object.keys(safe).length > 0 ? safe : null;
}

/**
 * Inspect git status of a repository directory safely (never throws if git/remote is missing).
 * @param {string} dirPath
 * @param {(cwd: string, args: string[]) => string | null} [execGit]
 * @returns {{ isRepo: boolean, sha: string | null, branch: string | null, behindCount: number, dirty: boolean, remoteRepo: string }}
 */
export function inspectGitRepo(dirPath, execGit = defaultExecGit) {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return {
      isRepo: false,
      sha: null,
      branch: null,
      behindCount: 0,
      dirty: false,
      remoteRepo: "local-only",
    };
  }

  const topLevel = execGit(dirPath, ["rev-parse", "--show-toplevel"]);
  if (!topLevel || !topLevel.trim()) {
    return {
      isRepo: false,
      sha: null,
      branch: null,
      behindCount: 0,
      dirty: false,
      remoteRepo: "local-only",
    };
  }

  const shaRaw = execGit(dirPath, ["rev-parse", "--short", "HEAD"]);
  const sha = shaRaw ? shaRaw.trim() || null : null;

  const branchRaw = execGit(dirPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRaw ? branchRaw.trim() || null : null;

  const porcelain = execGit(dirPath, ["status", "--porcelain"]);
  const dirty = typeof porcelain === "string" && porcelain.trim().length > 0;

  let behindCount = 0;
  const behindRaw = execGit(dirPath, ["rev-list", "--count", "HEAD..@{u}"]);
  if (behindRaw && /^\d+$/.test(behindRaw.trim())) {
    behindCount = Number.parseInt(behindRaw.trim(), 10);
  }

  const remoteRaw = execGit(dirPath, ["remote", "get-url", "origin"]);
  const remoteRepo = normalizeGitRemote(remoteRaw);

  return {
    isRepo: true,
    sha,
    branch,
    behindCount,
    dirty,
    remoteRepo,
  };
}

/**
 * Detect programming stack and configured linters in a project directory.
 * Reads ONLY manifest/config structure — never secrets or `.env` files.
 * @param {string} projectPath
 * @returns {{ stack: string, detectedLinters: string[], hasCodeManifest: boolean }}
 */
export function detectStackAndLinters(projectPath) {
  let entryNames = [];
  try {
    entryNames = fs.readdirSync(projectPath);
  } catch {
    return { stack: "unknown", detectedLinters: [], hasCodeManifest: false };
  }
  const names = new Set(entryNames);
  const stacks = [];
  const linters = new Set();

  // Node.js / TypeScript
  if (names.has("package.json")) {
    const pkg = readJsonSafe(path.join(projectPath, "package.json"));
    const allDeps = {
      ...(pkg?.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {}),
      ...(pkg?.devDependencies && typeof pkg.devDependencies === "object"
        ? pkg.devDependencies
        : {}),
    };
    const isTs = names.has("tsconfig.json") || Boolean(allDeps.typescript);
    stacks.push(isTs ? "TypeScript / Node.js" : "Node.js");
    if (isTs) linters.add("tsc");
    if (
      allDeps.eslint ||
      entryNames.some((n) => /^\.eslintrc(?:\.|$)|^eslint\.config\./.test(n))
    ) {
      linters.add("eslint");
    }
    if (
      allDeps.prettier ||
      entryNames.some((n) => /^\.prettierrc(?:\.|$)|^prettier\.config\./.test(n))
    ) {
      linters.add("prettier");
    }
    if (allDeps["@biomejs/biome"] || names.has("biome.json") || names.has("biome.jsonc")) {
      linters.add("biome");
    }
    if (allDeps.oxlint) {
      linters.add("oxlint");
    }
  } else if (names.has("tsconfig.json")) {
    stacks.push("TypeScript");
    linters.add("tsc");
  }

  // Go
  if (names.has("go.mod")) {
    stacks.push("Go");
    if (names.has(".golangci.yml") || names.has(".golangci.yaml")) {
      linters.add("golangci-lint");
    }
  }

  // Python
  if (names.has("pyproject.toml") || names.has("requirements.txt") || names.has("setup.py")) {
    stacks.push("Python");
    let pyText = "";
    if (names.has("pyproject.toml")) {
      try {
        pyText = fs.readFileSync(path.join(projectPath, "pyproject.toml"), "utf8");
      } catch {
        pyText = "";
      }
    }
    if (names.has("ruff.toml") || names.has(".ruff.toml") || /\[tool\.ruff/i.test(pyText)) {
      linters.add("ruff");
    }
    if (names.has(".flake8") || /\[tool\.flake8/i.test(pyText)) linters.add("flake8");
    if (names.has("mypy.ini") || names.has(".mypy.ini") || /\[tool\.mypy/i.test(pyText)) {
      linters.add("mypy");
    }
    if (names.has("pyrightconfig.json") || /\[tool\.pyright/i.test(pyText)) {
      linters.add("pyright");
    }
    if (/\[tool\.black/i.test(pyText)) linters.add("black");
  }

  // Rust
  if (names.has("Cargo.toml")) {
    stacks.push("Rust");
    if (names.has("clippy.toml") || names.has(".clippy.toml")) linters.add("clippy");
    if (names.has("rustfmt.toml") || names.has(".rustfmt.toml")) linters.add("rustfmt");
  }

  // JVM / .NET / Ruby / PHP / C++ / Make
  if (names.has("pom.xml") || names.has("build.gradle") || names.has("build.gradle.kts")) {
    stacks.push("Java / JVM");
  }
  if (entryNames.some((n) => /\.(?:csproj|sln)$/i.test(n))) {
    stacks.push(".NET");
  }
  if (names.has("Gemfile")) {
    stacks.push("Ruby");
    if (names.has(".rubocop.yml")) linters.add("rubocop");
  }
  if (names.has("composer.json")) {
    stacks.push("PHP");
  }
  if (names.has("CMakeLists.txt")) {
    stacks.push("C/C++");
  } else if (names.has("Makefile") && stacks.length === 0) {
    stacks.push("Make");
  }

  return {
    stack: stacks.length > 0 ? stacks.join(", ") : "unknown",
    detectedLinters: [...linters].sort(),
    hasCodeManifest: stacks.length > 0,
  };
}

/**
 * Inspect git, Antigravity metadata, stack, and linters across one or more project folders (deduped).
 * @param {string[]} folders
 * @param {(cwd: string, args: string[]) => string | null} [execGit]
 */
function inspectProjectFolders(folders, execGit = defaultExecGit) {
  let hasGitRepo = false;
  let repo = "local-only";
  let branch = null;
  let dirty = false;
  let hasAgentsMd = false;
  let hasEnvJson = false;
  let hasSkipVerify = false;
  let hasCodeManifest = false;

  const rulesSet = new Set();
  const skillsSet = new Set();
  const lintersSet = new Set();
  const stacksList = [];
  const stacksSeen = new Set();

  for (const folder of folders) {
    if (!folder || !fs.existsSync(folder)) continue;

    if (fs.existsSync(path.join(folder, ".git"))) {
      hasGitRepo = true;
      const gitInfo = inspectGitRepo(folder, execGit);
      if (repo === "local-only" && gitInfo.remoteRepo && gitInfo.remoteRepo !== "local-only") {
        repo = gitInfo.remoteRepo;
      }
      if (branch === null && gitInfo.branch) {
        branch = gitInfo.branch;
      }
      if (gitInfo.dirty) {
        dirty = true;
      }
    }

    if (fs.existsSync(path.join(folder, "AGENTS.md"))) {
      hasAgentsMd = true;
    }
    if (fs.existsSync(path.join(folder, ".agents", "environment.json"))) {
      hasEnvJson = true;
    }
    if (fs.existsSync(path.join(folder, ".skip_auto_verify"))) {
      hasSkipVerify = true;
    }

    const rulesDir = path.join(folder, ".agents", "rules");
    if (fs.existsSync(rulesDir)) {
      try {
        for (const f of fs.readdirSync(rulesDir)) {
          if (f.endsWith(".md")) rulesSet.add(f);
        }
      } catch {
        // Ignore unreadable rules directory
      }
    }

    const skillsDir = path.join(folder, ".agents", "skills");
    if (fs.existsSync(skillsDir)) {
      try {
        for (const sEntry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
          if (sEntry.name.startsWith(".")) continue;
          if (sEntry.isDirectory() && fs.existsSync(path.join(skillsDir, sEntry.name, "SKILL.md"))) {
            skillsSet.add(sEntry.name);
          } else if (sEntry.isFile() && sEntry.name.endsWith(".md")) {
            skillsSet.add(sEntry.name);
          }
        }
      } catch {
        // Ignore unreadable skills directory
      }
    }

    const detected = detectStackAndLinters(folder);
    if (detected.hasCodeManifest) {
      hasCodeManifest = true;
    }
    if (detected.stack && detected.stack !== "unknown") {
      for (const part of detected.stack.split(", ")) {
        if (part && !stacksSeen.has(part)) {
          stacksSeen.add(part);
          stacksList.push(part);
        }
      }
    }
    for (const linter of detected.detectedLinters) {
      lintersSet.add(linter);
    }
  }

  return {
    hasGitRepo,
    repo,
    branch,
    dirty,
    hasAgentsMd,
    rulesFiles: [...rulesSet].sort(),
    skillsFiles: [...skillsSet].sort(),
    hasEnvJson,
    hasSkipVerify,
    hasCodeManifest,
    stack: stacksList.length > 0 ? stacksList.join(", ") : "unknown",
    detectedLinters: [...lintersSet].sort(),
  };
}

/**
 * Read real Antigravity projects from `<homeDir>/.gemini/config/projects/*.json`.
 * Skips internal sidecar and `outside-of-project` entries. Never reads or emits `permissionGrants`.
 *
 * @param {{
 *   homeDir?: string,
 *   fleetConfig?: Record<string, unknown> | null,
 *   isolationType?: string,
 *   execGit?: (cwd: string, args: string[]) => string | null
 * }} [options]
 * @returns {Array<Record<string, unknown>>}
 */
export function readAntigravityProjects({
  homeDir = os.homedir(),
  fleetConfig = null,
  isolationType = "native",
  execGit = defaultExecGit,
} = {}) {
  const projectsDir = path.join(homeDir, ".gemini", "config", "projects");
  if (!fs.existsSync(projectsDir)) {
    return [];
  }

  let fileNames;
  try {
    fileNames = fs
      .readdirSync(projectsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }

  const projectProfiles =
    fleetConfig?.projectProfiles && typeof fleetConfig.projectProfiles === "object"
      ? fleetConfig.projectProfiles
      : {};
  const source = isolationType === "native" ? "antigravity-local" : "antigravity-host";

  const projects = [];
  for (const fileName of fileNames) {
    const data = readJsonSafe(path.join(projectsDir, fileName));
    if (!data) continue;

    // Skip internal sidecar & outside-of-project entries.
    if (Boolean(data.sidecar) || data.id === "outside-of-project") {
      continue;
    }

    const projectId =
      typeof data.id === "string" && data.id.trim().length > 0 ? data.id.trim() : null;

    const rawResources = Array.isArray(data.projectResources?.resources)
      ? data.projectResources.resources
      : [];
    const folders = [];
    const seenFolderKeys = new Set();
    for (const resource of rawResources) {
      if (!resource || typeof resource !== "object") continue;
      const decoded = decodeFolderUri(resource.folderUri);
      if (!decoded) continue;
      const key = process.platform === "win32" ? decoded.toLowerCase() : decoded;
      if (seenFolderKeys.has(key)) continue;
      seenFolderKeys.add(key);
      folders.push(decoded);
    }

    const localPath = folders[0] || "";
    const name =
      typeof data.name === "string" && data.name.trim().length > 0
        ? data.name.trim()
        : localPath
          ? path.basename(localPath)
          : projectId || "";
    if (!name) continue;

    // Strictly extract ONLY safe allowlisted settings keys — NEVER touch permissionGrants.
    const projectSettings = extractSafeProjectSettings(data.settings);

    const inspected = inspectProjectFolders(folders, execGit);

    const explicitProfile = projectProfiles[name];
    let profile;
    if (VALID_PROFILES.has(explicitProfile)) {
      profile = explicitProfile;
    } else if (inspected.hasGitRepo || inspected.hasCodeManifest) {
      profile = "code-repo";
    } else {
      profile = "docs-only";
    }

    const stack =
      inspected.stack === "unknown" && profile === "docs-only" ? "markdown/docs" : inspected.stack;

    projects.push({
      projectId,
      source,
      name,
      repo: inspected.repo,
      localPath,
      folders,
      branch: inspected.branch,
      dirty: inspected.dirty,
      profile,
      stack,
      hasAgentsMd: inspected.hasAgentsMd,
      rulesFiles: inspected.rulesFiles,
      skillsFiles: inspected.skillsFiles,
      hasEnvJson: inspected.hasEnvJson,
      hasSkipVerify: inspected.hasSkipVerify,
      detectedLinters: inspected.detectedLinters,
      projectSettings,
    });
  }

  projects.sort(
    (a, b) =>
      String(a.name).localeCompare(String(b.name)) ||
      String(a.projectId || "").localeCompare(String(b.projectId || ""))
  );

  return projects;
}

/**
 * Optional secondary scan of `fleetConfig.projectRoots` (depth 1) for unregistered folders on disk.
 * Skips any path already registered in Antigravity (via `excludePaths`).
 * Every returned project is tagged `source: "disk-unregistered"`.
 *
 * @param {{
 *   fleetConfig?: Record<string, unknown> | null,
 *   homeDir?: string,
 *   execGit?: (cwd: string, args: string[]) => string | null,
 *   excludePaths?: Iterable<string>
 * }} [options]
 * @returns {Array<Record<string, unknown>>}
 */
export function scanProjectRoots({
  fleetConfig = null,
  homeDir = os.homedir(),
  execGit = defaultExecGit,
  excludePaths = [],
} = {}) {
  const roots = Array.isArray(fleetConfig?.projectRoots) ? fleetConfig.projectRoots : [];
  if (roots.length === 0) return [];

  const projectProfiles =
    fleetConfig?.projectProfiles && typeof fleetConfig.projectProfiles === "object"
      ? fleetConfig.projectProfiles
      : {};

  const seenKeys = new Set();
  for (const p of excludePaths) {
    const key = canonicalPathKey(p);
    if (key) seenKeys.add(key);
  }

  const projects = [];
  for (const rawRoot of roots) {
    if (typeof rawRoot !== "string" || !rawRoot.trim()) continue;
    const expandedRoot = path.resolve(expandHomeDir(rawRoot.trim(), homeDir));
    if (!fs.existsSync(expandedRoot)) continue;

    let dirEntries;
    try {
      dirEntries = fs.readdirSync(expandedRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of dirEntries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const localPath = path.join(expandedRoot, entry.name);
      const key = canonicalPathKey(localPath);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const inspected = inspectProjectFolders([localPath], execGit);

      let profile = projectProfiles[entry.name];
      if (!VALID_PROFILES.has(profile)) {
        if (
          inspected.hasGitRepo ||
          inspected.hasCodeManifest ||
          inspected.hasAgentsMd ||
          inspected.rulesFiles.length > 0 ||
          inspected.hasEnvJson
        ) {
          profile = "code-repo";
        } else {
          let hasMd = false;
          try {
            hasMd = fs.readdirSync(localPath).some((n) => n.toLowerCase().endsWith(".md"));
          } catch {
            hasMd = false;
          }
          profile = hasMd ? "docs-only" : "ignore";
        }
      }

      projects.push({
        projectId: null,
        source: "disk-unregistered",
        name: entry.name,
        repo: inspected.repo,
        localPath,
        folders: [localPath],
        branch: inspected.branch,
        dirty: inspected.dirty,
        profile,
        stack:
          inspected.stack === "unknown" && profile === "docs-only"
            ? "markdown/docs"
            : inspected.stack,
        hasAgentsMd: inspected.hasAgentsMd,
        rulesFiles: inspected.rulesFiles,
        skillsFiles: inspected.skillsFiles,
        hasEnvJson: inspected.hasEnvJson,
        hasSkipVerify: inspected.hasSkipVerify,
        detectedLinters: inspected.detectedLinters,
        projectSettings: null,
      });
    }
  }

  return projects;
}

/**
 * Normalize a declared `remoteProjects[].repos[]` entry into `owner/repo` when possible.
 * @param {string} ref
 * @returns {string}
 */
function normalizeRepoRef(ref) {
  const trimmed = ref.trim();
  if (!trimmed) return "";
  if (SAFE_OWNER_REPO_RE.test(trimmed)) {
    return trimmed;
  }
  const normalized = normalizeGitRemote(trimmed);
  return normalized !== "local-only" ? normalized : trimmed;
}

/**
 * Convert declarative `fleetConfig.remoteProjects` entries into normalized `remote-cloud` projects,
 * enriching `.agents/` metadata, stack, and linters from matching `githubRepos` (case-insensitive `owner/repo`).
 *
 * @param {{
 *   fleetConfig?: Record<string, unknown> | null,
 *   githubRepos?: Array<Record<string, unknown>>
 * }} [options]
 * @returns {Array<Record<string, unknown>>}
 */
export function buildRemoteProjects({ fleetConfig = null, githubRepos = [] } = {}) {
  const declared = Array.isArray(fleetConfig?.remoteProjects) ? fleetConfig.remoteProjects : [];
  if (declared.length === 0) return [];

  const projectProfiles =
    fleetConfig?.projectProfiles && typeof fleetConfig.projectProfiles === "object"
      ? fleetConfig.projectProfiles
      : {};

  const ghByRepo = new Map();
  for (const gh of Array.isArray(githubRepos) ? githubRepos : []) {
    if (!gh || typeof gh !== "object") continue;
    const rawKey =
      typeof gh.repo === "string" && gh.repo.trim()
        ? gh.repo.trim()
        : typeof gh.nameWithOwner === "string" && gh.nameWithOwner.trim()
          ? gh.nameWithOwner.trim()
          : "";
    if (!rawKey) continue;
    ghByRepo.set(rawKey.toLowerCase(), gh);
  }

  const projects = [];
  for (const entry of declared) {
    if (!entry || typeof entry !== "object") continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name) continue;

    const repos = [];
    const seenRepos = new Set();
    if (Array.isArray(entry.repos)) {
      for (const r of entry.repos) {
        if (typeof r !== "string" || !r.trim()) continue;
        const norm = normalizeRepoRef(r);
        if (!norm) continue;
        const key = norm.toLowerCase();
        if (seenRepos.has(key)) continue;
        seenRepos.add(key);
        repos.push(norm);
      }
    }

    const driveResources = Array.isArray(entry.driveResources)
      ? entry.driveResources
          .filter((d) => typeof d === "string" && d.trim().length > 0)
          .map((d) => d.trim())
      : [];
    const notes = typeof entry.notes === "string" ? entry.notes : "";

    const matchedGh = repos.map((r) => ghByRepo.get(r.toLowerCase())).filter(Boolean);

    const rulesSet = new Set();
    const skillsSet = new Set();
    const lintersSet = new Set();
    const stacksList = [];
    const stacksSeen = new Set();

    let hasAgentsMd = false;
    let hasEnvJson = false;
    let hasSkipVerify = false;
    let branch = null;
    let githubUrl = null;

    for (const gh of matchedGh) {
      if (gh.hasAgentsMd) hasAgentsMd = true;
      if (gh.hasEnvJson) hasEnvJson = true;
      if (gh.hasSkipVerify) hasSkipVerify = true;
      for (const r of Array.isArray(gh.rulesFiles) ? gh.rulesFiles : []) rulesSet.add(r);
      for (const s of Array.isArray(gh.skillsFiles) ? gh.skillsFiles : []) skillsSet.add(s);
      for (const l of Array.isArray(gh.detectedLinters) ? gh.detectedLinters : []) lintersSet.add(l);
      if (typeof gh.stack === "string" && gh.stack.trim() && gh.stack.toLowerCase() !== "unknown") {
        for (const part of gh.stack.split(", ")) {
          if (part && !stacksSeen.has(part)) {
            stacksSeen.add(part);
            stacksList.push(part);
          }
        }
      }
      if (branch === null && typeof gh.defaultBranch === "string" && gh.defaultBranch.trim()) {
        branch = gh.defaultBranch.trim();
      }
      if (githubUrl === null && typeof gh.url === "string" && gh.url.trim()) {
        githubUrl = gh.url.trim();
      }
    }

    if (githubUrl === null && repos.length > 0 && SAFE_OWNER_REPO_RE.test(repos[0])) {
      githubUrl = `https://github.com/${repos[0]}`;
    }

    let profile;
    if (VALID_PROFILES.has(entry.profile)) {
      profile = entry.profile;
    } else if (VALID_PROFILES.has(projectProfiles[name])) {
      profile = projectProfiles[name];
    } else {
      profile = repos.length > 0 ? "code-repo" : "docs-only";
    }

    let stack = stacksList.length > 0 ? stacksList.join(", ") : "unknown";
    if (stack === "unknown" && profile === "docs-only") {
      stack = driveResources.length > 0 ? "Google Drive / Docs" : "markdown/docs";
    }

    projects.push({
      projectId: null,
      source: "remote-cloud",
      name,
      repo: repos[0] || "local-only",
      repos,
      driveResources,
      notes,
      githubUrl,
      localPath: "",
      folders: [],
      branch,
      dirty: false,
      profile,
      stack,
      hasAgentsMd,
      rulesFiles: [...rulesSet].sort(),
      skillsFiles: [...skillsSet].sort(),
      hasEnvJson,
      hasSkipVerify,
      detectedLinters: [...lintersSet].sort(),
      projectSettings: null,
    });
  }

  projects.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return projects;
}
