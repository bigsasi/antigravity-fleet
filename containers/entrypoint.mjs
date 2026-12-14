#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ENGINE_ROOT = path.resolve(__dirname, "..");

/**
 * Default structured logger writing concise JSON lines to stdout/stderr.
 * @param {"info" | "warn" | "error"} level
 * @param {string} message
 * @param {Record<string, unknown>} [meta]
 */
export function defaultLogger(level, message, meta = {}) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    component: "agy-entrypoint",
    level,
    message,
    ...meta,
  });
  const stream = level === "info" ? process.stdout : process.stderr;
  stream.write(`${line}\n`);
}

/**
 * Check whether an executable exists on PATH (or at an explicit absolute path).
 * @param {string} binary
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function findExecutable(binary, env = process.env) {
  if (!binary) return null;
  if (path.isAbsolute(binary)) {
    return fs.existsSync(binary) ? binary : null;
  }
  const pathEnv = env.PATH || env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
      : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${binary}${ext}`);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

/**
 * Ensure a user-owned ed25519 SSH host key exists so non-root `sshd` can start cleanly.
 * @param {{
 *   sshDir: string,
 *   execFileSyncFn?: typeof execFileSync,
 *   logger?: typeof defaultLogger
 * }} params
 * @returns {string | null}
 */
export function ensureSshHostKey({
  sshDir,
  fallbackDir = path.join(os.tmpdir(), "agy-ssh"),
  execFileSyncFn = execFileSync,
  logger = defaultLogger,
}) {
  const primaryKeyPath = path.join(sshDir, "ssh_host_ed25519_key");
  if (fs.existsSync(primaryKeyPath)) {
    return primaryKeyPath;
  }

  const dirsToTry = [sshDir];
  if (fallbackDir && path.resolve(fallbackDir) !== path.resolve(sshDir)) {
    dirsToTry.push(fallbackDir);
  }

  let lastErr = null;
  for (const dir of dirsToTry) {
    const hostKeyPath = path.join(dir, "ssh_host_ed25519_key");
    if (fs.existsSync(hostKeyPath)) {
      return hostKeyPath;
    }
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      execFileSyncFn("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", hostKeyPath], {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10000,
      });
      logger("info", "Generated ed25519 SSH host key", { hostKeyPath });
      return hostKeyPath;
    } catch (err) {
      lastErr = err;
    }
  }

  logger("warn", "Unable to generate SSH host key; sshd disabled", {
    error: lastErr?.message || String(lastErr),
  });
  return null;
}

/**
 * Derive agent name from instanceId `<host>/<agent>` or fallback `"agent"`.
 * @param {string} instanceId
 * @returns {string}
 */
function extractAgentName(instanceId) {
  const idx = String(instanceId || "").indexOf("/");
  if (idx > 0 && idx < instanceId.length - 1) {
    return instanceId.slice(idx + 1);
  }
  return "agent";
}

/**
 * Resolve container configRoot cleanly:
 * 1. Explicit `AGY_CONFIG_ROOT` when its `profiles/` dir exists (or if explicitly passed outside container)
 * 2. `/opt/antigravity-config` if mounted with `profiles/`
 * 3. Bundled `engineRoot/examples` fallback
 */
function resolveContainerConfigRoot(env, engineRoot) {
  if (env.AGY_CONFIG_ROOT) {
    const candidate = path.resolve(env.AGY_CONFIG_ROOT);
    if (fs.existsSync(path.join(candidate, "profiles")) || candidate !== "/opt/antigravity-config") {
      return candidate;
    }
  }
  if (fs.existsSync(path.join("/opt/antigravity-config", "profiles"))) {
    return "/opt/antigravity-config";
  }
  return path.join(engineRoot, "examples");
}

/**
 * Run container startup sequence:
 * 1. Bootstrap config (`engineRoot/scripts/bootstrap.mjs --isolation container --config-root ...`)
 * 2. Initial audit report (`engineRoot/scripts/audit.mjs --push --config-root ...`, non-fatal if Hub is offline)
 * 3. Start non-root `sshd` if `AGY_ENABLE_SSH=1`
 * 4. Start `agy remote-control start --name <AGY_RC_NAME>` if `agy` is on PATH
 * 5. Stay alive cleanly and handle SIGTERM / SIGINT by stopping all child processes
 */
export function startEntrypoint(options = {}) {
  const env = options.env || process.env;
  const nodeBin = options.nodeBin || process.execPath;
  const spawnFn = options.spawnFn || spawn;
  const execFileSyncFn = options.execFileSyncFn || execFileSync;
  const findExecFn = options.findExecFn || findExecutable;
  const logger = options.logger || defaultLogger;
  const sshdConfigPath = options.sshdConfigPath || "/etc/ssh/sshd_config.agent";
  const signalTarget = options.signalTarget || process;
  const keepAlive = options.keepAlive !== false;

  const engineRoot = path.resolve(env.AGY_ENGINE_ROOT || DEFAULT_ENGINE_ROOT);
  const configRoot = resolveContainerConfigRoot(env, engineRoot);
  const homeDir = path.resolve(env.AGY_HOME || env.HOME || os.homedir());
  const profile = env.AGY_PROFILE || "dev";
  const instanceId = env.AGY_INSTANCE_ID || `${os.hostname().toLowerCase()}/agent`;
  const memoryDir = path.resolve(env.AGY_MEMORY_DIR || path.join(homeDir, "memory"));
  const enableSsh = (env.AGY_ENABLE_SSH ?? "1") === "1";
  const sshPort = String(env.AGY_SSH_PORT || "2222");
  const enableRc = (env.AGY_ENABLE_RC ?? "1") !== "0";
  const rcName = env.AGY_RC_NAME || extractAgentName(instanceId);

  // 1. Run bootstrap.mjs --isolation container from engineRoot against configRoot
  const bootstrapScript = path.join(engineRoot, "scripts", "bootstrap.mjs");
  const bootstrapArgs = [
    bootstrapScript,
    "--isolation",
    "container",
    "--profile",
    profile,
    "--instance",
    instanceId,
    "--engine-root",
    engineRoot,
    "--config-root",
    configRoot,
    "--home",
    homeDir,
    "--memory-dir",
    memoryDir,
  ];
  if (env.AGY_MEMORY_SCOPE) {
    bootstrapArgs.push("--memory-scope", env.AGY_MEMORY_SCOPE);
  }

  logger("info", "Running container bootstrap", { instanceId, profile, engineRoot, configRoot });
  execFileSyncFn(nodeBin, bootstrapArgs, {
    env,
    stdio: "inherit",
  });

  // 2. Push initial audit snapshot (non-fatal if Hub is offline or unreachable)
  const auditScript = path.join(engineRoot, "scripts", "audit.mjs");
  const auditArgs = [
    auditScript,
    "--push",
    "--engine-root",
    engineRoot,
    "--config-root",
    configRoot,
    "--home",
    homeDir,
    "--memory-dir",
    memoryDir,
  ];
  if (env.AGY_HUB_URL) {
    auditArgs.push("--hub-url", env.AGY_HUB_URL);
  }

  let auditPushed = false;
  try {
    execFileSyncFn(nodeBin, auditArgs, {
      env,
      stdio: "inherit",
    });
    auditPushed = true;
  } catch (err) {
    logger("warn", "Initial audit push failed (continuing startup; Hub may be offline)", {
      error: err?.message || String(err),
    });
  }

  const children = [];
  let shuttingDown = false;

  // 3. Start non-root sshd when enabled
  let sshdStarted = false;
  if (enableSsh) {
    const sshdBin = findExecFn("/usr/sbin/sshd", env) || findExecFn("sshd", env);
    if (!sshdBin) {
      logger("warn", "AGY_ENABLE_SSH=1 but sshd binary not found on PATH; skipping SSH");
    } else {
      const sshDir = path.join(homeDir, ".ssh");
      const hostKeyPath = ensureSshHostKey({ sshDir, execFileSyncFn, logger });
      if (hostKeyPath) {
        const sshdArgs = [
          "-D",
          "-e",
          "-f",
          sshdConfigPath,
          "-p",
          sshPort,
          "-o",
          `AuthorizedKeysFile=${path.join(sshDir, "authorized_keys")}`,
        ];
        // Avoid duplicating the default HostKey directive already declared in sshd_config.agent.
        if (hostKeyPath !== "/home/agent/.ssh/ssh_host_ed25519_key") {
          sshdArgs.push("-h", hostKeyPath);
        }
        logger("info", "Starting non-root sshd", { port: sshPort, config: sshdConfigPath });
        const sshdProc = spawnFn(sshdBin, sshdArgs, { env, stdio: "inherit" });
        children.push({ name: "sshd", proc: sshdProc });
        sshdStarted = true;
        sshdProc.on?.("exit", (code, signal) => {
          if (!shuttingDown) {
            logger("warn", "sshd exited unexpectedly", { code, signal });
          }
        });
      }
    }
  }

  // 4. Start `agy remote-control start --name <AGY_RC_NAME>` when `agy` is installed
  let rcStarted = false;
  if (enableRc) {
    const agyBin = findExecFn("agy", env);
    if (!agyBin) {
      logger(
        "warn",
        "Antigravity CLI (`agy`) not found on PATH. Install or bind-mount `agy` into /usr/local/bin/agy, then run `agy auth login` and `agy remote-control start --name " +
          `${rcName}\`.`,
        { rcName }
      );
    } else {
      logger("info", "Starting Antigravity Remote Control", { rcName });
      const rcProc = spawnFn(agyBin, ["remote-control", "start", "--name", rcName], {
        env,
        stdio: "inherit",
      });
      children.push({ name: "agy-remote-control", proc: rcProc });
      rcStarted = true;
      rcProc.on?.("exit", (code, signal) => {
        if (!shuttingDown && code !== 0) {
          logger(
            "warn",
            `agy remote-control exited (code=${code}, signal=${signal}). If not yet authenticated, run: docker exec -it <container> agy auth login && agy remote-control start --name ${rcName}`,
            { code, signal, rcName }
          );
        }
      });
    }
  }

  // 5. Keep container alive cleanly and handle SIGTERM/SIGINT gracefully
  let keepAliveTimer = null;
  if (keepAlive) {
    keepAliveTimer = setInterval(() => {
      // Intentional lightweight heartbeat keeping event loop alive even if agy awaits auth.
    }, 60_000);
  }

  let shutdownResolver;
  const donePromise = new Promise((resolve) => {
    shutdownResolver = resolve;
  });

  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger("info", "Received shutdown signal; stopping agent services", { signal: sig });
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    for (const child of children) {
      try {
        if (child.proc && !child.proc.killed) {
          child.proc.kill("SIGTERM");
        }
      } catch {
        // Ignore already-exited child processes
      }
    }
    signalTarget.removeListener?.("SIGTERM", onSigterm);
    signalTarget.removeListener?.("SIGINT", onSigint);
    shutdownResolver({ signal: sig, stoppedChildren: children.map((c) => c.name) });
  };

  const onSigterm = () => shutdown("SIGTERM");
  const onSigint = () => shutdown("SIGINT");
  signalTarget.on("SIGTERM", onSigterm);
  signalTarget.on("SIGINT", onSigint);

  return {
    instanceId,
    profile,
    engineRoot,
    configRoot,
    auditPushed,
    sshdStarted,
    rcStarted,
    children,
    shutdown,
    done: donePromise,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  try {
    const handle = startEntrypoint();
    handle.done.then(() => {
      process.exit(0);
    });
  } catch (err) {
    defaultLogger("error", "Fatal container entrypoint error", {
      error: err?.message || String(err),
    });
    process.exit(1);
  }
}
