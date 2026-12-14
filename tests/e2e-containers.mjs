#!/usr/bin/env node
/**
 * End-to-End Docker Container Test Suite (Hub + Isolated Agent)
 *
 * Intentionally named `e2e-containers.mjs` (NOT `*.test.mjs`) so `npm test` on
 * developer machines without Docker never fails. Invoked via:
 *   npm run test:containers
 *
 * Zero external dependencies — pure Node 24 ESM using `node:assert/strict` and
 * `node:child_process`.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SCHEMA_VERSION, validateSnapshot } from "../lib/schema.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const HUB_IMAGE = "agy-hub-e2e:test";
const AGENT_IMAGE = "agy-agent-e2e:test";
const HUB_HOST_PORT = Number(process.env.AGY_E2E_HUB_PORT || "18787");
const HUB_BASE_URL = `http://127.0.0.1:${HUB_HOST_PORT}`;
const REPORT_TOKEN = "e2e-tok";
const TARGET_INSTANCE_ID = "ci-host/dev-e2e";
const AGENT_SSH_PORT = 2222;

const EXTERNAL_CDN_RE = /<(?:script|link|img)[^>]+(?:src|href)\s*=\s*['"]https?:/i;

function log(msg) {
  process.stdout.write(`[e2e-containers] ${msg}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run a Docker CLI command cleanly without shell interpolation.
 */
function docker(args, { cwd = REPO_ROOT, inherit = false, allowFail = false, timeout = 300_000 } = {}) {
  const res = spawnSync("docker", args, {
    cwd,
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });

  if (res.error) {
    throw new Error(`Failed to execute "docker ${args.join(" ")}": ${res.error.message}`);
  }

  const status = res.status ?? 1;
  const stdout = res.stdout || "";
  const stderr = res.stderr || "";

  if (status !== 0 && !allowFail) {
    throw new Error(
      `Command "docker ${args.join(" ")}" failed (exit ${status}).` +
        (stdout.trim() ? `\n--- stdout ---\n${stdout.trim()}` : "") +
        (stderr.trim() ? `\n--- stderr ---\n${stderr.trim()}` : "")
    );
  }

  return { status, stdout, stderr };
}

function dumpContainerLogs(containerName) {
  if (!containerName) return;
  try {
    const res = docker(["logs", containerName], { allowFail: true, timeout: 15_000 });
    process.stderr.write(`\n===== docker logs ${containerName} (exit=${res.status}) =====\n`);
    if (res.stdout) process.stderr.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    process.stderr.write(`===== end logs ${containerName} =====\n\n`);
  } catch (err) {
    process.stderr.write(`[e2e-containers] Could not fetch logs for ${containerName}: ${err.message}\n`);
  }
}

function inspectContainerState(containerName) {
  const res = docker(
    ["inspect", "-f", "{{.State.Running}}|{{.State.ExitCode}}|{{.State.Status}}", containerName],
    { allowFail: true, timeout: 10_000 }
  );
  if (res.status !== 0) return null;
  const [runningRaw, exitCodeRaw, status] = res.stdout.trim().split("|");
  return {
    running: runningRaw === "true",
    exitCode: Number(exitCodeRaw),
    status: status || "unknown",
  };
}

/**
 * Generate a cryptographically valid OpenSSH ed25519 public key in memory.
 * The throwaway private key is never serialized or written to disk.
 */
function generateSyntheticSshPublicKey() {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  assert.equal(spki.length, 44, "Expected 44-byte Ed25519 SPKI DER public key");
  const rawPub = spki.subarray(12);

  const encodeSshString = (buf) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(buf.length, 0);
    return Buffer.concat([len, buf]);
  };

  const keyType = Buffer.from("ssh-ed25519", "ascii");
  const wire = Buffer.concat([encodeSshString(keyType), encodeSshString(rawPub)]);
  return `ssh-ed25519 ${wire.toString("base64")} agent@example.com\n`;
}

/**
 * Ensure host temp fixtures are world-readable so container UID 1001 (`agent`)
 * can always read bind-mounted config/preferences/authorized_keys regardless of host UID.
 */
function chmodTree(targetPath, dirMode = 0o755, fileMode = 0o644) {
  if (process.platform === "win32") return;
  const stat = fs.statSync(targetPath);
  if (stat.isDirectory()) {
    fs.chmodSync(targetPath, dirMode);
    for (const entry of fs.readdirSync(targetPath)) {
      chmodTree(path.join(targetPath, entry), dirMode, fileMode);
    }
  } else if (stat.isFile()) {
    fs.chmodSync(targetPath, fileMode);
  }
}

/**
 * Build a schema-valid synthetic instance snapshot for Hub auth boundary testing.
 */
function buildSyntheticSnapshot(instanceId, overrides = {}) {
  const [host, agentName] = instanceId.split("/");
  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    reportedAt: new Date().toISOString(),
    identity: {
      instanceId,
      host,
      agentName,
      profile: "dev",
      isolationType: "container",
      containerImage: null,
      tailscaleDns: null,
      os: "linux",
      arch: "x64",
      nodeVersion: process.version,
      connectHint: `agy remote-control attach ${agentName}`,
      ...(overrides.identity || {}),
    },
    config: {
      appliedSha: "e2e0001",
      targetSha: "e2e0001",
      behindCount: 0,
      dirty: false,
      hookTestsPassed: null,
      hooksSummary: "0 hooks",
      permissionPreset: "auto",
      plugins: ["fleet-dashboard"],
      mcpServerNames: [],
      loadedRules: [{ name: "core", trigger: "always_on", source: "base" }],
      loadedSkills: [],
      loadedHooks: [],
      ...(overrides.config || {}),
    },
    memory: {
      scope: "isolated",
      detail: "isolated volume + preferences.md (:ro)",
      repoSha: null,
      behindCount: 0,
      dirty: false,
      fileCount: 1,
      ...(overrides.memory || {}),
    },
    projects: overrides.projects || [],
  };

  const check = validateSnapshot(snapshot);
  assert.equal(check.ok, true, `Synthetic snapshot invalid: ${check.errors.join("; ")}`);
  return snapshot;
}

async function waitForHubHealth(containerName, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";

  while (Date.now() < deadline) {
    const state = inspectContainerState(containerName);
    if (state && !state.running) {
      dumpContainerLogs(containerName);
      throw new Error(
        `Hub container ${containerName} exited early before becoming healthy (status=${state.status}, exitCode=${state.exitCode})`
      );
    }

    try {
      const resp = await fetch(`${HUB_BASE_URL}/api/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (resp.ok) {
        const body = await resp.json();
        if (body && body.ok === true) {
          return body;
        }
        lastError = `unexpected payload: ${JSON.stringify(body)}`;
      } else {
        lastError = `HTTP ${resp.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    await sleep(250);
  }

  dumpContainerLogs(containerName);
  throw new Error(`Hub health check timed out after ${timeoutMs}ms (${lastError})`);
}

async function waitForAgentReady(agentContainer, hubContainer, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let lastDetail = "starting";

  // Single pure-Node probe checking both bootstrap completion and live SSH banner on 127.0.0.1:2222
  const probeScript = [
    "import fs from 'node:fs';",
    "import net from 'node:net';",
    "if (!fs.existsSync('/home/agent/.gemini/config/.instance.json')) {",
    "  process.stderr.write('waiting for .instance.json');",
    "  process.exit(2);",
    "}",
    `const sock = net.createConnection({ host: '127.0.0.1', port: ${AGENT_SSH_PORT} });`,
    "sock.setTimeout(1500);",
    "let banner = '';",
    "sock.on('data', (chunk) => {",
    "  banner += chunk.toString('utf8');",
    "  if (banner.startsWith('SSH-2.0-')) {",
    "    process.stdout.write(banner.trim());",
    "    sock.destroy();",
    "    process.exit(0);",
    "  }",
    "});",
    "sock.on('timeout', () => { sock.destroy(); process.stderr.write('ssh banner timeout'); process.exit(3); });",
    "sock.on('error', (err) => { process.stderr.write(err.message); process.exit(4); });",
  ].join(" ");

  while (Date.now() < deadline) {
    const state = inspectContainerState(agentContainer);
    if (state && !state.running) {
      dumpContainerLogs(agentContainer);
      dumpContainerLogs(hubContainer);
      throw new Error(
        `Agent container ${agentContainer} exited early (status=${state.status}, exitCode=${state.exitCode})`
      );
    }

    const probe = docker(["exec", agentContainer, "node", "--input-type=module", "-e", probeScript], {
      allowFail: true,
      timeout: 5_000,
    });
    if (probe.status === 0 && probe.stdout.trim().startsWith("SSH-2.0-")) {
      return probe.stdout.trim();
    }
    lastDetail = probe.stderr.trim() || probe.stdout.trim() || `exit ${probe.status}`;
    await sleep(300);
  }

  dumpContainerLogs(agentContainer);
  dumpContainerLogs(hubContainer);
  throw new Error(`Agent container did not become ready within ${timeoutMs}ms (${lastDetail})`);
}

async function run() {
  // Pre-flight: verify Docker daemon is reachable.
  log("Checking Docker daemon availability...");
  docker(["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 });

  const runId = crypto.randomBytes(4).toString("hex");
  const networkName = `agy-e2e-net-${runId}`;
  const hubContainer = `agy-hub-e2e-${runId}`;
  const agentContainer = `agy-agent-e2e-${runId}`;
  const geminiVolume = `agy-agent-e2e-gemini-${runId}`;
  const memoryVolume = `agy-agent-e2e-memory-${runId}`;

  let tmpRoot = null;
  let networkCreated = false;
  let hubStarted = false;
  let agentStarted = false;
  let volumesCreated = false;

  try {
    // =========================================================================
    // TEST 1: Hub Container E2E
    // =========================================================================
    log("=== Test 1: Hub Container E2E ===");
    log(`Building ${HUB_IMAGE} from hub/Dockerfile...`);
    docker(["build", "-f", "hub/Dockerfile", "-t", HUB_IMAGE, "."], {
      cwd: REPO_ROOT,
      inherit: true,
      timeout: 600_000,
    });

    log(`Creating isolated Docker network ${networkName}...`);
    docker(["network", "create", networkName]);
    networkCreated = true;

    const reportTokensJson = JSON.stringify({ [REPORT_TOKEN]: TARGET_INSTANCE_ID });
    log(`Starting Hub container ${hubContainer} on 127.0.0.1:${HUB_HOST_PORT} (--demo)...`);
    docker([
      "run",
      "-d",
      "--name",
      hubContainer,
      "--network",
      networkName,
      "--network-alias",
      "agy-hub",
      "--cap-drop=ALL",
      "--security-opt",
      "no-new-privileges:true",
      "-p",
      `127.0.0.1:${HUB_HOST_PORT}:8787`,
      "-e",
      "AGY_HUB_HOST=0.0.0.0",
      "-e",
      "AGY_HUB_PORT=8787",
      "-e",
      `AGY_REPORT_TOKENS=${reportTokensJson}`,
      HUB_IMAGE,
      "--demo",
    ]);
    hubStarted = true;

    const health = await waitForHubHealth(hubContainer, 20_000);
    assert.equal(health.ok, true, "GET /api/health must return ok: true");
    assert.equal(health.service, "agy-hub");
    assert.equal(health.demo, true, "Hub container must run in --demo mode");
    assert.equal(health.schemaVersion, SCHEMA_VERSION);
    log(`Hub healthy (demo=${health.demo}, instances=${health.instanceCount})`);

    // Verify Hub container runs as non-root user (`node`)
    const hubUid = docker(["exec", hubContainer, "id", "-u"]).stdout.trim();
    const hubUser = docker(["exec", hubContainer, "whoami"]).stdout.trim();
    assert.notEqual(hubUid, "0", "Hub container must not run as root");
    assert.equal(hubUser, "node", "Hub container must run as user 'node'");

    // Verify GET /
    const indexRes = await fetch(`${HUB_BASE_URL}/`);
    assert.equal(indexRes.status, 200, "GET / must return 200");
    const indexCt = indexRes.headers.get("content-type") || "";
    assert.match(indexCt, /text\/html/i, `GET / content-type must be HTML, got: ${indexCt}`);
    const indexHtml = await indexRes.text();
    assert.match(indexHtml, /<!doctype html>/i, "GET / must serve HTML document");
    assert.equal(
      EXTERNAL_CDN_RE.test(indexHtml),
      false,
      "GET / HTML must contain zero external CDN script/style/image links"
    );

    // Verify GET /api/fleet
    const fleetRes = await fetch(`${HUB_BASE_URL}/api/fleet`);
    assert.equal(fleetRes.status, 200, "GET /api/fleet must return 200");
    const fleetBody = await fleetRes.json();
    assert.equal(fleetBody.ok, true);
    assert.ok(Array.isArray(fleetBody.hosts) && fleetBody.hosts.length > 0, "GET /api/fleet must return hosts");
    assert.ok(
      Array.isArray(fleetBody.instances) && fleetBody.instances.length > 0,
      "GET /api/fleet must return instances"
    );

    // Verify GET /api/projects
    const projectsRes = await fetch(`${HUB_BASE_URL}/api/projects`);
    assert.equal(projectsRes.status, 200, "GET /api/projects must return 200");
    const projectsBody = await projectsRes.json();
    assert.equal(projectsBody.ok, true);
    assert.ok(
      Array.isArray(projectsBody.projects) && projectsBody.projects.length > 0,
      "GET /api/projects must return demo projects"
    );

    // Verify GET /onboard.ps1 and GET /onboard.sh dynamic host rendering
    const onboardPs1Res = await fetch(`${HUB_BASE_URL}/onboard.ps1`);
    assert.equal(onboardPs1Res.status, 200, "GET /onboard.ps1 must return 200");
    const onboardPs1 = await onboardPs1Res.text();
    assert.ok(
      onboardPs1.includes(HUB_BASE_URL),
      `GET /onboard.ps1 must embed dynamic Hub URL ${HUB_BASE_URL}`
    );

    const onboardShRes = await fetch(`${HUB_BASE_URL}/onboard.sh`);
    assert.equal(onboardShRes.status, 200, "GET /onboard.sh must return 200");
    const onboardSh = await onboardShRes.text();
    assert.match(onboardSh, /^#!\/usr\/bin\/env sh/m);
    assert.ok(
      onboardSh.includes(HUB_BASE_URL),
      `GET /onboard.sh must embed dynamic Hub URL ${HUB_BASE_URL}`
    );

    // Verify GET /favicon.ico -> 204
    const faviconRes = await fetch(`${HUB_BASE_URL}/favicon.ico`);
    assert.equal(faviconRes.status, 204, "GET /favicon.ico must return 204");

    // Verify mutation auth boundary inside Docker (Docker bridge source IP is non-loopback)
    log("Verifying Hub mutation auth boundary across Docker bridge (401 / 403 / 200)...");
    const matchingSnapshot = buildSyntheticSnapshot(TARGET_INSTANCE_ID);
    const wrongInstanceSnapshot = buildSyntheticSnapshot("ci-host/other-agent");

    const noAuthRes = await fetch(`${HUB_BASE_URL}/api/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(matchingSnapshot),
    });
    assert.equal(
      noAuthRes.status,
      401,
      "POST /api/report without Authorization header over Docker bridge MUST return 401"
    );

    const badTokenRes = await fetch(`${HUB_BASE_URL}/api/report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer invalid-token",
      },
      body: JSON.stringify(matchingSnapshot),
    });
    assert.equal(badTokenRes.status, 401, "POST /api/report with invalid Bearer token MUST return 401");

    const wrongScopeRes = await fetch(`${HUB_BASE_URL}/api/report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${REPORT_TOKEN}`,
      },
      body: JSON.stringify(wrongInstanceSnapshot),
    });
    assert.equal(
      wrongScopeRes.status,
      403,
      "POST /api/report with scoped token for mismatched instanceId MUST return 403"
    );

    const scopedRefreshRes = await fetch(`${HUB_BASE_URL}/api/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${REPORT_TOKEN}` },
    });
    assert.equal(
      scopedRefreshRes.status,
      403,
      "POST /api/refresh with instance-scoped token MUST return 403"
    );

    const validReportRes = await fetch(`${HUB_BASE_URL}/api/report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${REPORT_TOKEN}`,
      },
      body: JSON.stringify(matchingSnapshot),
    });
    assert.equal(
      validReportRes.status,
      200,
      `POST /api/report with matching scoped token MUST return 200 (got ${validReportRes.status})`
    );
    const validReportBody = await validReportRes.json();
    assert.equal(validReportBody.ok, true);
    assert.equal(validReportBody.instanceId, TARGET_INSTANCE_ID);
    assert.equal(validReportBody.reportCount, 1);

    const fleetAfterDirectRes = await fetch(`${HUB_BASE_URL}/api/fleet`);
    assert.equal(fleetAfterDirectRes.status, 200);
    const fleetAfterDirect = await fleetAfterDirectRes.json();
    const directInst = fleetAfterDirect.instances.find((i) => i.instanceId === TARGET_INSTANCE_ID);
    assert.ok(directInst, `Expected ${TARGET_INSTANCE_ID} to appear in GET /api/fleet after POST /api/report`);
    assert.equal(directInst.reported, true);
    assert.equal(directInst.reportCount, 1);

    log("PASS: Test 1 — Hub Container E2E");

    // =========================================================================
    // TEST 2: Isolated Agent Container E2E
    // =========================================================================
    log("=== Test 2: Isolated Agent Container E2E ===");
    log(`Building ${AGENT_IMAGE} from containers/Dockerfile...`);
    docker(["build", "-f", "containers/Dockerfile", "-t", AGENT_IMAGE, "."], {
      cwd: REPO_ROOT,
      inherit: true,
      timeout: 600_000,
    });

    // Prepare synthetic host mounts (config repo copy, RO preferences.md, workspace, SSH pubkey)
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-agent-e2e-"));
    const hostConfigDir = path.join(tmpRoot, "config");
    const hostPrefsDir = path.join(tmpRoot, "prefs");
    const hostPrefsFile = path.join(hostPrefsDir, "preferences.md");
    const hostWorkspaceDir = path.join(tmpRoot, "workspace");
    const hostSshDir = path.join(tmpRoot, "ssh");
    const hostPubKeyFile = path.join(hostSshDir, "id_ed25519.pub");

    fs.cpSync(path.join(REPO_ROOT, "examples"), hostConfigDir, { recursive: true });
    fs.mkdirSync(hostPrefsDir, { recursive: true });
    fs.writeFileSync(
      hostPrefsFile,
      "# Synthetic Agent Preferences\n\n- Prefer minimal, well-tested changes.\n",
      "utf8"
    );
    fs.mkdirSync(hostWorkspaceDir, { recursive: true });
    fs.mkdirSync(hostSshDir, { recursive: true });
    fs.writeFileSync(hostPubKeyFile, generateSyntheticSshPublicKey(), "utf8");

    chmodTree(tmpRoot, 0o755, 0o644);
    if (process.platform !== "win32") {
      fs.chmodSync(hostWorkspaceDir, 0o777);
    }

    // Create dedicated isolated named volumes for .gemini and agent-private memory
    docker(["volume", "create", geminiVolume]);
    docker(["volume", "create", memoryVolume]);
    volumesCreated = true;

    log(`Starting isolated Agent container ${agentContainer} (--cap-drop=ALL, non-root agent)...`);
    docker([
      "run",
      "-d",
      "--name",
      agentContainer,
      "--network",
      networkName,
      "--cap-drop=ALL",
      "--security-opt",
      "no-new-privileges:true",
      "-e",
      `AGY_INSTANCE_ID=${TARGET_INSTANCE_ID}`,
      "-e",
      "AGY_PROFILE=dev",
      "-e",
      "AGY_ENABLE_SSH=1",
      "-e",
      `AGY_SSH_PORT=${AGENT_SSH_PORT}`,
      "-e",
      "AGY_ENABLE_RC=1",
      "-e",
      `AGY_CONTAINER_IMAGE=${AGENT_IMAGE}`,
      "-e",
      "AGY_HUB_URL=http://agy-hub:8787",
      "-e",
      `AGY_REPORT_TOKEN=${REPORT_TOKEN}`,
      "-v",
      `${geminiVolume}:/home/agent/.gemini`,
      "-v",
      `${memoryVolume}:/home/agent/memory`,
      "-v",
      `${hostPrefsFile}:/home/agent/memory/preferences.md:ro`,
      "-v",
      `${hostConfigDir}:/opt/antigravity-config:ro`,
      "-v",
      `${hostWorkspaceDir}:/workspace`,
      "-v",
      `${hostPubKeyFile}:/home/agent/.ssh/authorized_keys:ro`,
      AGENT_IMAGE,
    ]);
    agentStarted = true;

    const sshBanner = await waitForAgentReady(agentContainer, hubContainer, 25_000);
    assert.match(sshBanner, /^SSH-2\.0-OpenSSH/, `Expected OpenSSH banner on port ${AGENT_SSH_PORT}, got: ${sshBanner}`);
    log(`Agent container ready (SSH banner: ${sshBanner})`);

    // 1. Verify non-root user identity (`agent`, UID != 0)
    const agentUid = docker(["exec", agentContainer, "id", "-u"]).stdout.trim();
    const agentUser = docker(["exec", agentContainer, "whoami"]).stdout.trim();
    assert.notEqual(agentUid, "0", "Agent container MUST NOT run as root (UID 0)");
    assert.equal(agentUser, "agent", "Agent container MUST run as user 'agent'");

    // 2. Verify Debian glibc >= 2.26 (never musl)
    const lddVersion = docker(["exec", agentContainer, "ldd", "--version"]).stdout;
    assert.doesNotMatch(lddVersion, /musl/i, "Agent container MUST NOT use musl libc");
    const glibcMatch = /(?:GLIBC|GNU libc)[^\d]*(\d+)\.(\d+)/i.exec(lddVersion);
    assert.ok(glibcMatch, `Expected GLIBC version in ldd --version output, got:\n${lddVersion}`);
    const glibcMajor = Number(glibcMatch[1]);
    const glibcMinor = Number(glibcMatch[2]);
    assert.ok(
      glibcMajor > 2 || (glibcMajor === 2 && glibcMinor >= 26),
      `Expected glibc >= 2.26, got ${glibcMajor}.${glibcMinor}`
    );
    log(`Verified Debian glibc ${glibcMajor}.${glibcMinor}`);

    // 3. Verify materialized .instance.json and base/rules/core.md
    const instanceMetaRaw = docker([
      "exec",
      agentContainer,
      "cat",
      "/home/agent/.gemini/config/.instance.json",
    ]).stdout;
    const instanceMeta = JSON.parse(instanceMetaRaw);
    assert.equal(instanceMeta.instanceId, TARGET_INSTANCE_ID);
    assert.equal(instanceMeta.profile, "dev");
    assert.equal(instanceMeta.isolationType, "container");
    assert.equal(instanceMeta.memoryScope, "isolated");

    const coreRule = docker([
      "exec",
      agentContainer,
      "cat",
      "/home/agent/.gemini/config/rules/core.md",
    ]).stdout;
    assert.ok(coreRule.trim().length > 20, "Materialized /home/agent/.gemini/config/rules/core.md must be non-empty");

    // 4. Verify :ro isolation on preferences.md & config repo, while isolated memory volume is writable
    const prefsContent = docker([
      "exec",
      agentContainer,
      "cat",
      "/home/agent/memory/preferences.md",
    ]).stdout;
    assert.match(prefsContent, /Synthetic Agent Preferences/);

    const roPrefsWrite = docker(
      [
        "exec",
        agentContainer,
        "node",
        "--input-type=module",
        "-e",
        "import fs from 'node:fs'; fs.appendFileSync('/home/agent/memory/preferences.md', '\\ntamper\\n');",
      ],
      { allowFail: true }
    );
    assert.notEqual(
      roPrefsWrite.status,
      0,
      "Writing to read-only /home/agent/memory/preferences.md MUST fail"
    );

    const roConfigWrite = docker(
      [
        "exec",
        agentContainer,
        "node",
        "--input-type=module",
        "-e",
        "import fs from 'node:fs'; fs.writeFileSync('/opt/antigravity-config/tamper.txt', 'x');",
      ],
      { allowFail: true }
    );
    assert.notEqual(
      roConfigWrite.status,
      0,
      "Writing to read-only /opt/antigravity-config MUST fail"
    );

    docker([
      "exec",
      agentContainer,
      "node",
      "--input-type=module",
      "-e",
      "import fs from 'node:fs'; fs.writeFileSync('/home/agent/memory/isolated-note.md', 'agent-only note\\n');",
    ]);

    // 5. Verify audit.mjs --config-root /opt/antigravity-config --json inside container
    const auditOut = docker([
      "exec",
      agentContainer,
      "node",
      "/opt/antigravity-fleet/scripts/audit.mjs",
      "--config-root",
      "/opt/antigravity-config",
      "--json",
    ]).stdout;
    const auditSnapshot = JSON.parse(auditOut);
    const auditValidation = validateSnapshot(auditSnapshot);
    assert.equal(
      auditValidation.ok,
      true,
      `In-container audit snapshot failed schema validation: ${auditValidation.errors.join("; ")}`
    );
    assert.equal(auditSnapshot.identity.instanceId, TARGET_INSTANCE_ID);
    assert.equal(auditSnapshot.identity.profile, "dev");
    assert.equal(auditSnapshot.identity.isolationType, "container");
    assert.equal(auditSnapshot.memory.scope, "isolated");
    assert.match(auditSnapshot.memory.detail, /preferences\.md \(:ro\)/);
    assert.ok(
      auditSnapshot.config.loadedRules.some((r) => r.source === "base"),
      "Audit snapshot must report loaded base rules"
    );

    // 6. Verify Agent container ACTUALLY pushed its real audit snapshot to the Hub container
    const fleetAfterAgentRes = await fetch(`${HUB_BASE_URL}/api/fleet`);
    assert.equal(fleetAfterAgentRes.status, 200);
    const fleetAfterAgent = await fleetAfterAgentRes.json();
    const liveInst = fleetAfterAgent.instances.find((i) => i.instanceId === TARGET_INSTANCE_ID);
    assert.ok(liveInst, `Expected ${TARGET_INSTANCE_ID} in Hub /api/fleet after Agent boot push`);
    assert.equal(liveInst.reported, true);
    assert.ok(
      liveInst.reportCount >= 2,
      `Expected Hub reportCount >= 2 (Test 1 direct POST + Test 2 real Agent container push), got ${liveInst.reportCount}`
    );
    assert.equal(
      liveInst.containerImage,
      AGENT_IMAGE,
      `Expected Hub snapshot containerImage=${AGENT_IMAGE} from real Agent container`
    );
    assert.equal(liveInst.isolationType, "container");
    assert.equal(liveInst.memory.scope, "isolated");
    log(`Verified real container-to-Hub audit push (reportCount=${liveInst.reportCount})`);

    // 7. Verify live sshd process via /proc + effective config (`AllowTcpForwarding yes`)
    const sshdProcCheck = docker([
      "exec",
      agentContainer,
      "node",
      "--input-type=module",
      "-e",
      [
        "import fs from 'node:fs';",
        "const matches = [];",
        "for (const entry of fs.readdirSync('/proc')) {",
        "  if (!/^\\d+$/.test(entry)) continue;",
        "  const pid = Number(entry);",
        "  if (pid === process.pid) continue;",
        "  try {",
        "    const parts = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\\0').filter(Boolean);",
        "    const argv0 = parts[0] || '';",
        "    if (argv0 === 'sshd' || argv0.endsWith('/sshd') || argv0.startsWith('sshd:')) {",
        "      matches.push({ pid, cmd: parts.join(' ') });",
        "    }",
        "  } catch {}",
        "}",
        "process.stdout.write(JSON.stringify(matches));",
      ].join(" "),
    ]).stdout;
    const sshdProcs = JSON.parse(sshdProcCheck);
    assert.ok(sshdProcs.length >= 1, "Expected live sshd process in container /proc table");

    const effectiveSshdCfg = docker([
      "exec",
      agentContainer,
      "/usr/sbin/sshd",
      "-T",
      "-f",
      "/etc/ssh/sshd_config.agent",
    ]).stdout;
    assert.match(effectiveSshdCfg, /^allowtcpforwarding yes$/im, "Effective sshd config must enable AllowTcpForwarding");
    assert.match(effectiveSshdCfg, /^passwordauthentication no$/im, "Effective sshd config must disable password auth");
    assert.match(effectiveSshdCfg, /^permitrootlogin no$/im, "Effective sshd config must disable root login");
    assert.match(effectiveSshdCfg, /^pubkeyauthentication yes$/im, "Effective sshd config must enable pubkey auth");
    assert.match(
      effectiveSshdCfg,
      new RegExp(`^port ${AGENT_SSH_PORT}$`, "im"),
      `Effective sshd config must listen on port ${AGENT_SSH_PORT}`
    );
    log("Verified non-root sshd live process, TCP banner, and effective config");

    // 8. Verify graceful SIGTERM exit on `docker stop`
    log("Verifying graceful SIGTERM shutdown for Agent and Hub containers...");
    docker(["stop", "-t", "10", agentContainer], { timeout: 30_000 });
    const agentStopped = inspectContainerState(agentContainer);
    assert.ok(agentStopped, "Agent container metadata must be inspectable after stop");
    assert.equal(agentStopped.running, false, "Agent container must be stopped");
    assert.equal(
      agentStopped.exitCode,
      0,
      `Agent container must exit cleanly on SIGTERM (expected exitCode 0, got ${agentStopped.exitCode})`
    );

    docker(["stop", "-t", "10", hubContainer], { timeout: 30_000 });
    const hubStopped = inspectContainerState(hubContainer);
    assert.ok(hubStopped, "Hub container metadata must be inspectable after stop");
    assert.equal(hubStopped.running, false, "Hub container must be stopped");
    assert.equal(
      hubStopped.exitCode,
      0,
      `Hub container must exit cleanly on SIGTERM (expected exitCode 0, got ${hubStopped.exitCode})`
    );

    log("PASS: Test 2 — Isolated Agent Container E2E");
    log("ALL DOCKER CONTAINER E2E TESTS PASSED!");
  } catch (err) {
    if (agentStarted) dumpContainerLogs(agentContainer);
    if (hubStarted) dumpContainerLogs(hubContainer);
    throw err;
  } finally {
    log("Cleaning up containers, volumes, network, and temporary files...");
    if (agentStarted) {
      docker(["rm", "-fv", agentContainer], { allowFail: true, timeout: 20_000 });
    }
    if (hubStarted) {
      docker(["rm", "-fv", hubContainer], { allowFail: true, timeout: 20_000 });
    }
    if (volumesCreated) {
      docker(["volume", "rm", "-f", geminiVolume, memoryVolume], { allowFail: true, timeout: 20_000 });
    }
    if (networkCreated) {
      docker(["network", "rm", networkName], { allowFail: true, timeout: 20_000 });
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}

run().catch((err) => {
  process.stderr.write(`[e2e-containers] FAILED: ${err?.stack || err?.message || String(err)}\n`);
  process.exit(1);
});
