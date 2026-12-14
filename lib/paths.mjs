import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Expand a leading `~` or `~/` using the provided home directory.
 * @param {string} rawPath
 * @param {string} [homeDir]
 * @returns {string}
 */
export function expandHomePath(rawPath, homeDir = os.homedir()) {
  if (typeof rawPath !== "string" || !rawPath) return rawPath;
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Resolve the Antigravity Fleet engine root (this public repository).
 * Priority: explicit `engineRoot` -> `env.AGY_ENGINE_ROOT` -> `defaultRoot`.
 * @param {{ engineRoot?: string | null, env?: Record<string, string | undefined>, homeDir?: string, defaultRoot: string }} options
 * @returns {string}
 */
export function resolveEngineRoot({
  engineRoot = null,
  env = process.env,
  homeDir = os.homedir(),
  defaultRoot,
}) {
  if (typeof engineRoot === "string" && engineRoot.trim()) {
    return path.resolve(expandHomePath(engineRoot.trim(), homeDir));
  }
  if (typeof env?.AGY_ENGINE_ROOT === "string" && env.AGY_ENGINE_ROOT.trim()) {
    return path.resolve(expandHomePath(env.AGY_ENGINE_ROOT.trim(), homeDir));
  }
  return path.resolve(defaultRoot);
}

/**
 * Resolve the user's private Antigravity config repository root cleanly decoupled from engineRoot.
 * Priority:
 * 1. Explicit `configRoot` (--config-root)
 * 2. `engineRoot/examples` ONLY when `demo: true` is passed
 * 3. `env.AGY_CONFIG_ROOT`
 * 4. Optional persisted `configRoot` in `<homeDir>/.gemini/config/.instance.json` (when `fallbackToInstanceMeta` is true)
 * 5. Default `<homeDir>/.antigravity-src/antigravity-config`
 *
 * @param {{
 *   configRoot?: string | null,
 *   demo?: boolean,
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   engineRoot: string,
 *   fallbackToInstanceMeta?: boolean
 * }} options
 * @returns {string}
 */
export function resolveConfigRoot({
  configRoot = null,
  demo = false,
  env = process.env,
  homeDir = os.homedir(),
  engineRoot,
  fallbackToInstanceMeta = false,
}) {
  const resolvedHome = path.resolve(homeDir);
  if (typeof configRoot === "string" && configRoot.trim()) {
    return path.resolve(expandHomePath(configRoot.trim(), resolvedHome));
  }
  if (demo) {
    return path.join(path.resolve(engineRoot), "examples");
  }
  if (typeof env?.AGY_CONFIG_ROOT === "string" && env.AGY_CONFIG_ROOT.trim()) {
    return path.resolve(expandHomePath(env.AGY_CONFIG_ROOT.trim(), resolvedHome));
  }
  if (fallbackToInstanceMeta) {
    const instanceMetaPath = path.join(resolvedHome, ".gemini", "config", ".instance.json");
    if (fs.existsSync(instanceMetaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(instanceMetaPath, "utf8"));
        if (typeof meta?.configRoot === "string" && meta.configRoot.trim()) {
          const candidate = path.resolve(expandHomePath(meta.configRoot.trim(), resolvedHome));
          if (fs.existsSync(candidate)) {
            return candidate;
          }
        }
      } catch {
        // Ignore corrupt .instance.json and fall back to default path
      }
    }
  }
  return path.join(resolvedHome, ".antigravity-src", "antigravity-config");
}

/**
 * Locate fleet.json (falling back to fleet.example.json when reading an examples/ directory).
 * @param {string} configRoot
 * @returns {string}
 */
export function resolveFleetConfigPath(configRoot) {
  const primary = path.join(configRoot, "fleet.json");
  if (fs.existsSync(primary)) return primary;
  const example = path.join(configRoot, "fleet.example.json");
  if (fs.existsSync(example)) return example;
  return primary;
}

/**
 * Locate remote-sync.json (falling back to remote-sync.example.json when reading an examples/ directory).
 * @param {string} configRoot
 * @returns {string}
 */
export function resolveRemoteSyncPath(configRoot) {
  const primary = path.join(configRoot, "remote-sync.json");
  if (fs.existsSync(primary)) return primary;
  const example = path.join(configRoot, "remote-sync.example.json");
  if (fs.existsSync(example)) return example;
  return primary;
}
