#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfigRoot, resolveEngineRoot } from "../lib/paths.mjs";
import { loadProfiles, validateProfile } from "../lib/schema.mjs";
import { expandHome, sanitizeHostSlug } from "./bootstrap.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ENGINE_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_CONFIG_ROOT = path.join(os.homedir(), ".antigravity-src", "antigravity-config");

const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ALLOWED_CONTAINER_PROFILES = new Set(["dev", "ops", "sandbox", "personal"]);
const VALID_MEMORY_SCOPES = new Set(["isolated", "readonly-shared", "shared"]);

/**
 * Normalize a host path for Docker Compose YAML bind mounts (forward slashes avoid YAML escapes on Windows).
 * @param {string} rawPath
 * @returns {string}
 */
function toDockerPath(rawPath) {
  return String(rawPath).replace(/\\/g, "/");
}

/**
 * Safely quote a YAML string value.
 * @param {string} value
 * @returns {string}
 */
function yamlQuote(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Replace a delimited template block (`# --- BEGIN <TAG> ---` .. `# --- END <TAG> ---`).
 * @param {string} content
 * @param {string} tag
 * @param {string} replacement
 * @returns {string}
 */
function replaceTemplateBlock(content, tag, replacement) {
  const pattern = new RegExp(
    `^[ \\t]*# --- BEGIN ${tag} ---\\r?\\n[\\s\\S]*?^[ \\t]*# --- END ${tag} ---(?:\\r?\\n)?`,
    "m"
  );
  if (!pattern.test(content)) {
    throw new Error(`Compose template missing block markers for ${tag}`);
  }
  const block = replacement ? `${replacement.replace(/\r?\n$/, "")}\n` : "";
  return content.replace(pattern, block);
}

/**
 * Generate a ready-to-run `docker-compose.<name>.yml` from `engineRoot/containers/docker-compose.agent.yml`
 * parameterized for an isolated Antigravity container agent using profiles from `configRoot`.
 *
 * @param {{
 *   name: string,
 *   profile?: string,
 *   workspace?: string,
 *   memoryScope?: string | null,
 *   memoryDir?: string,
 *   engineRoot?: string,
 *   configRoot?: string,
 *   demo?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   homeDir?: string,
 *   host?: string,
 *   sshPort?: number | string,
 *   hubUrl?: string,
 *   tailscaleSidecar?: boolean,
 *   outDir?: string,
 *   dryRun?: boolean
 * }} options
 */
export function generateAgentCompose(options) {
  if (!options || typeof options !== "object") {
    throw new TypeError("options must be an object");
  }

  const agentName = String(options.name || "").trim();
  if (!AGENT_NAME_RE.test(agentName)) {
    throw new Error(
      `Invalid --name "${options.name || ""}": must match ${AGENT_NAME_RE.source} (lowercase alphanumeric, - or _).`
    );
  }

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
  const profileName = String(options.profile || "dev").trim();

  if (!ALLOWED_CONTAINER_PROFILES.has(profileName)) {
    throw new Error(
      `Invalid --profile "${profileName}": must be one of ${[...ALLOWED_CONTAINER_PROFILES].join(", ")}.`
    );
  }

  const profiles = loadProfiles(configRoot);
  const profileObj = profiles[profileName];
  if (!profileObj) {
    throw new Error(
      `Profile "${profileName}" not found under ${path.join(configRoot, "profiles")}. Pass --config-root <path> or --demo.`
    );
  }
  const profileCheck = validateProfile(profileObj);
  if (!profileCheck.ok) {
    throw new Error(`Invalid profile "${profileName}": ${profileCheck.errors.join("; ")}`);
  }

  // Determine effective memory scope (explicit override or profile default; containers default to isolated if attached).
  const defaultScope = VALID_MEMORY_SCOPES.has(profileObj.memoryScope)
    ? profileObj.memoryScope
    : "isolated";
  const memoryScope = options.memoryScope ? String(options.memoryScope).trim() : defaultScope;
  if (!VALID_MEMORY_SCOPES.has(memoryScope)) {
    throw new Error(
      `Invalid --memory-scope "${memoryScope}": must be one of ${[...VALID_MEMORY_SCOPES].join(", ")}.`
    );
  }

  const workspaceRaw = options.workspace ? expandHome(options.workspace, homeDir) : process.cwd();
  const workspacePath = toDockerPath(path.resolve(workspaceRaw));
  const memoryDirRaw = options.memoryDir
    ? expandHome(options.memoryDir, homeDir)
    : path.join(homeDir, "memory");
  const memoryDirPath = toDockerPath(path.resolve(memoryDirRaw));
  const memoryPrefsPath = toDockerPath(path.join(path.resolve(memoryDirRaw), "preferences.md"));
  const configMountPath = toDockerPath(configRoot);

  const hostSlug = sanitizeHostSlug(options.host || os.hostname());
  const instanceId = `${hostSlug}/${agentName}`;
  const tailscaleSidecar = Boolean(options.tailscaleSidecar);
  const sshPort = Number.parseInt(String(options.sshPort ?? 2222), 10);
  if (!Number.isInteger(sshPort) || sshPort < 1024 || sshPort > 65535) {
    throw new Error(`Invalid --ssh-port "${options.sshPort}": must be an integer between 1024 and 65535.`);
  }

  const templatePath = path.join(engineRoot, "containers", "docker-compose.agent.yml");
  if (!fs.existsSync(templatePath)) {
    throw new Error(`Compose template not found at ${templatePath}`);
  }
  const templateRaw = fs.readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n");

  const geminiVolume = `agy-${agentName}-gemini`;
  const memoryVolume = `agy-${agentName}-memory`;
  const tsStateVolume = `agy-${agentName}-ts-state`;
  const serviceName = `agent-${agentName}`;
  const containerName = `agy-${agentName}`;
  const buildContext = toDockerPath(engineRoot);

  let yaml = templateRaw;

  // Replace leading comment banner with concrete generated header
  yaml = yaml.replace(
    /^# Reference Docker Compose template[\s\S]*?\n\n(?=services:)/,
    `# Generated by antigravity-fleet scripts/spawn-agent.mjs\n` +
      `# Agent: ${agentName} | Profile: ${profileName} | Memory Scope: ${memoryScope} | Tailscale Sidecar: ${tailscaleSidecar}\n` +
      `# Instance ID: ${instanceId}\n\n`
  );

  // Tailscale sidecar service block
  if (tailscaleSidecar) {
    yaml = replaceTemplateBlock(
      yaml,
      "TAILSCALE SIDECAR",
      [
        `  tailscale:`,
        `    image: tailscale/tailscale:stable`,
        `    container_name: ${containerName}-tailscale`,
        `    hostname: ${containerName}`,
        `    environment:`,
        `      - TS_STATE_DIR=/var/lib/tailscale`,
        `      - TS_USERSPACE=false`,
        `      - TS_AUTHKEY=\${TS_AUTHKEY:?Set TS_AUTHKEY in environment or .env}`,
        `    volumes:`,
        `      - ${tsStateVolume}:/var/lib/tailscale`,
        `    devices:`,
        `      - /dev/net/tun:/dev/net/tun`,
        `    cap_add:`,
        `      - NET_ADMIN`,
        `    restart: unless-stopped`,
        ``,
      ].join("\n")
    );
  } else {
    yaml = replaceTemplateBlock(yaml, "TAILSCALE SIDECAR", "");
  }

  // Rename agent service, build context (engineRoot), container_name, and gemini volume
  yaml = yaml.replace(/^  agent:/m, `  ${serviceName}:`);
  yaml = yaml.replace(/^      context: \.\.$/m, `      context: ${yamlQuote(buildContext)}`);
  yaml = yaml.replace(/^    container_name: agy-agent$/m, `    container_name: ${containerName}`);
  yaml = yaml.replace(/agy-agent-gemini/g, geminiVolume);

  // Hostname & networking (Docker forbids hostname + ports when network_mode: service:tailscale is used)
  if (tailscaleSidecar) {
    yaml = replaceTemplateBlock(yaml, "HOSTNAME", "");
    yaml = replaceTemplateBlock(
      yaml,
      "NETWORKING",
      [
        `    network_mode: "service:tailscale"`,
        `    depends_on:`,
        `      - tailscale`,
      ].join("\n")
    );
  } else {
    yaml = replaceTemplateBlock(yaml, "HOSTNAME", `    hostname: ${containerName}`);
    yaml = replaceTemplateBlock(
      yaml,
      "NETWORKING",
      [
        `    ports:`,
        `      - "127.0.0.1:${sshPort}:2222"`,
      ].join("\n")
    );
  }

  // Parameterize AGY_* environment variables
  yaml = yaml.replace(/AGY_PROFILE=\$\{AGY_PROFILE:-dev\}/, `AGY_PROFILE=${profileName}`);
  yaml = yaml.replace(/AGY_INSTANCE_ID=\$\{AGY_INSTANCE_ID:-docker\/agent\}/, `AGY_INSTANCE_ID=${instanceId}`);
  yaml = yaml.replace(/AGY_MEMORY_SCOPE=\$\{AGY_MEMORY_SCOPE:-isolated\}/, `AGY_MEMORY_SCOPE=${memoryScope}`);
  yaml = yaml.replace(/AGY_ENABLE_SSH=\$\{AGY_ENABLE_SSH:-1\}/, `AGY_ENABLE_SSH=1`);
  yaml = yaml.replace(/AGY_SSH_PORT=\$\{AGY_SSH_PORT:-2222\}/, `AGY_SSH_PORT=2222`);
  yaml = yaml.replace(/AGY_ENABLE_RC=\$\{AGY_ENABLE_RC:-1\}/, `AGY_ENABLE_RC=1`);
  yaml = yaml.replace(/AGY_RC_NAME=\$\{AGY_RC_NAME:-agent\}/, `AGY_RC_NAME=${agentName}`);
  if (options.hubUrl) {
    yaml = yaml.replace(/AGY_HUB_URL=\$\{AGY_HUB_URL:-\}/, `AGY_HUB_URL=${options.hubUrl}`);
  }

  // Private config repo bind mount (read-only)
  yaml = replaceTemplateBlock(
    yaml,
    "CONFIG MOUNT",
    `      - ${yamlQuote(`${configMountPath}:/opt/antigravity-config:ro`)}`
  );

  // Workspace bind mount
  yaml = replaceTemplateBlock(
    yaml,
    "WORKSPACE MOUNT",
    `      - ${yamlQuote(`${workspacePath}:/workspace`)}`
  );

  // Memory mounts + memory volume obeying effective memoryScope
  if (memoryScope === "isolated") {
    yaml = replaceTemplateBlock(
      yaml,
      "MEMORY MOUNTS",
      [
        `      - ${memoryVolume}:/home/agent/memory`,
        `      - ${yamlQuote(`${memoryPrefsPath}:/home/agent/memory/preferences.md:ro`)}`,
      ].join("\n")
    );
    yaml = replaceTemplateBlock(
      yaml,
      "MEMORY VOLUME",
      [`  ${memoryVolume}:`, `    name: ${memoryVolume}`].join("\n")
    );
  } else if (memoryScope === "readonly-shared") {
    yaml = replaceTemplateBlock(
      yaml,
      "MEMORY MOUNTS",
      `      - ${yamlQuote(`${memoryDirPath}:/home/agent/memory:ro`)}`
    );
    yaml = replaceTemplateBlock(yaml, "MEMORY VOLUME", "");
  } else {
    // shared
    yaml = replaceTemplateBlock(
      yaml,
      "MEMORY MOUNTS",
      `      - ${yamlQuote(`${memoryDirPath}:/home/agent/memory:rw`)}`
    );
    yaml = replaceTemplateBlock(yaml, "MEMORY VOLUME", "");
  }

  // Tailscale state volume
  if (tailscaleSidecar) {
    yaml = replaceTemplateBlock(
      yaml,
      "TAILSCALE VOLUME",
      [`  ${tsStateVolume}:`, `    name: ${tsStateVolume}`].join("\n")
    );
  } else {
    yaml = replaceTemplateBlock(yaml, "TAILSCALE VOLUME", "");
  }

  // Clean up any accidental triple blank lines
  yaml = yaml.replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";

  const outDir = path.resolve(expandHome(options.outDir || process.cwd(), homeDir));
  const outputPath = path.join(outDir, `docker-compose.${agentName}.yml`);
  const dryRun = Boolean(options.dryRun);

  if (!dryRun) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outputPath, yaml, "utf8");
  }

  return {
    agentName,
    profile: profileName,
    memoryScope,
    instanceId,
    engineRoot,
    configRoot,
    tailscaleSidecar,
    outputPath,
    yaml,
    written: !dryRun,
  };
}

/**
 * Parse CLI arguments for spawn-agent.mjs.
 * @param {string[]} argv
 */
export function parseSpawnArgs(argv) {
  const args = {
    name: null,
    profile: "dev",
    workspace: null,
    memoryScope: null,
    memoryDir: null,
    engineRoot: null,
    configRoot: null,
    demo: false,
    homeDir: os.homedir(),
    host: null,
    sshPort: 2222,
    hubUrl: null,
    tailscaleSidecar: false,
    outDir: process.cwd(),
    dryRun: false,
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
      case "--name":
        args.name = requireValue(arg, i);
        i++;
        break;
      case "--profile":
        args.profile = requireValue(arg, i);
        i++;
        break;
      case "--workspace":
        args.workspace = requireValue(arg, i);
        i++;
        break;
      case "--memory-scope":
        args.memoryScope = requireValue(arg, i);
        i++;
        break;
      case "--memory-dir":
        args.memoryDir = requireValue(arg, i);
        i++;
        break;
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
      case "--host":
        args.host = requireValue(arg, i);
        i++;
        break;
      case "--ssh-port":
        args.sshPort = requireValue(arg, i);
        i++;
        break;
      case "--hub-url":
        args.hubUrl = requireValue(arg, i);
        i++;
        break;
      case "--tailscale-sidecar":
        args.tailscaleSidecar = true;
        break;
      case "--out-dir":
        args.outDir = requireValue(arg, i);
        i++;
        break;
      case "--dry-run":
        args.dryRun = true;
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

const USAGE = `Usage: node scripts/spawn-agent.mjs --name <agent> [options]

Options:
  --name <agent>            Agent name (required; lowercase [a-z0-9_-])
  --profile <name>          dev | ops | sandbox | personal (default: dev)
  --workspace <path>        Host workspace directory mounted at /workspace
  --memory-scope <scope>    isolated | readonly-shared | shared (default: profile scope)
  --memory-dir <path>       Host memory directory (default: <home>/memory)
  --config-root <dir>       Path to private antigravity-config repo (or AGY_CONFIG_ROOT)
  --engine-root <dir>       Path to antigravity-fleet engine repo (default: this repo)
  --demo                    Use bundled examples/ as configRoot
  --home <dir>              Home directory for ~ expansion
  --host <host>             Host slug for AGY_INSTANCE_ID (default: os.hostname())
  --ssh-port <port>         Localhost SSH host port when not using Tailscale (default: 2222)
  --hub-url <url>           Optional Hub URL to bake into AGY_HUB_URL
  --tailscale-sidecar       Enable Tailscale sidecar service + network_mode: service:tailscale
  --out-dir <dir>           Output directory for docker-compose.<agent>.yml (default: cwd)
  --dry-run                 Print generated compose YAML without writing file
  -h, --help                Show help
`;

function main() {
  const args = parseSpawnArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  const res = generateAgentCompose(args);
  if (args.dryRun) {
    process.stdout.write(res.yaml);
    return;
  }

  process.stdout.write(
    `Generated ${res.outputPath}\n` +
      `  instanceId:        ${res.instanceId}\n` +
      `  profile:           ${res.profile}\n` +
      `  memoryScope:       ${res.memoryScope}\n` +
      `  configRoot:        ${res.configRoot}\n` +
      `  tailscaleSidecar:  ${res.tailscaleSidecar}\n` +
      `  run:               docker compose -f "${res.outputPath}" up -d --build\n`
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`spawn-agent error: ${err.message}\n`);
    process.exitCode = 1;
  }
}
