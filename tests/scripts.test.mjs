import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { startEntrypoint } from "../containers/entrypoint.mjs";
import { evaluateProject } from "../lib/policy.mjs";
import { validateSnapshot } from "../lib/schema.mjs";
import {
  buildSnapshot,
  detectStackAndLinters,
  normalizePermissionPreset,
  parseGitRemoteRepo,
  pushSnapshot,
} from "../scripts/audit.mjs";
import {
  GLOBAL_GEMINI_POINTER,
  buildRemoteBundle,
  initProject,
  runBootstrap,
} from "../scripts/bootstrap.mjs";
import { generateAgentCompose } from "../scripts/spawn-agent.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENGINE_ROOT = path.resolve(__dirname, "..");

async function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Create a self-contained temp private configRoot fixture (strictly decoupled from engineRoot!).
 */
function createConfigRootFixture(rootDir) {
  fs.mkdirSync(path.join(rootDir, "base", "rules"), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "base", "rules", "core.md"),
    "---\nname: core\ntrigger: always_on\n---\n\n# Core Principles\n\nKeep code modular.\n",
    "utf8"
  );
  fs.mkdirSync(path.join(rootDir, "base", "skills", "shared-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "base", "skills", "shared-skill", "SKILL.md"),
    "---\nname: shared-skill\n---\nShared skill body.\n",
    "utf8"
  );
  fs.mkdirSync(path.join(rootDir, "base", "skills", "excluded-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "base", "skills", "excluded-skill", "SKILL.md"),
    "---\nname: excluded-skill\n---\nExcluded in dev.\n",
    "utf8"
  );
  fs.writeFileSync(path.join(rootDir, "base", "skills", ".gitkeep"), "", "utf8");
  fs.mkdirSync(path.join(rootDir, "base", "agents"), { recursive: true });
  fs.writeFileSync(path.join(rootDir, "base", "agents", ".gitkeep"), "", "utf8");
  fs.mkdirSync(path.join(rootDir, "base", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(rootDir, "base", "hooks", "base-hook.mjs"), "// base hook\n", "utf8");
  fs.writeFileSync(
    path.join(rootDir, "base", "hooks.json"),
    JSON.stringify(
      {
        "base-check": {
          PreToolUse: [
            { matcher: "run_command", hooks: [{ type: "command", command: "node ./hooks/base-hook.mjs" }] },
          ],
        },
        "disabled-hook": {
          enabled: false,
          Stop: [{ type: "command", command: "echo nope" }],
        },
      },
      null,
      2
    ),
    "utf8"
  );

  // Profiles
  fs.mkdirSync(path.join(rootDir, "profiles", "personal"), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "profiles", "personal", "profile.json"),
    JSON.stringify(
      {
        name: "personal",
        description: "Personal workstation profile",
        memoryScope: "shared",
        expectedPermission: "turbo",
        allowedPlugins: null,
        forbiddenPlugins: [],
        extraRules: [],
        extraSkills: [],
        excludedSkills: [],
      },
      null,
      2
    ),
    "utf8"
  );

  fs.mkdirSync(path.join(rootDir, "profiles", "dev", "rules"), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "profiles", "dev", "profile.json"),
    JSON.stringify(
      {
        name: "dev",
        description: "Isolated dev container profile",
        memoryScope: "isolated",
        expectedPermission: "auto",
        allowedPlugins: null,
        forbiddenPlugins: ["gmail", "gcalendar"],
        extraRules: ["dev-guard.md"],
        extraSkills: [],
        excludedSkills: ["excluded-skill"],
      },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(
    path.join(rootDir, "profiles", "dev", "rules", "dev-guard.md"),
    "---\nname: dev-guard\ntrigger: model_decision\n---\n\n# Dev Guard\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(rootDir, "profiles", "dev", "hooks.json"),
    JSON.stringify(
      {
        "dev-audit": {
          SessionStart: [{ type: "command", command: "echo dev" }],
        },
      },
      null,
      2
    ),
    "utf8"
  );

  // Project templates (custom override in configRoot)
  fs.mkdirSync(path.join(rootDir, "templates", "project", ".agents"), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "templates", "project", "AGENTS.md"),
    "# Project Agent Instructions\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(rootDir, "templates", "project", ".agents", "environment.json"),
    JSON.stringify({ setup: "npm ci", test: "npm test" }, null, 2),
    "utf8"
  );

  // Synthetic fleet.json
  fs.writeFileSync(
    path.join(rootDir, "fleet.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        repos: {
          engine: "bigsasi/antigravity-fleet",
          config: "your-org/your-config",
          memory: "your-org/your-memory",
        },
        hub: {
          serviceName: "agy-hub",
          port: 8787,
          fallbackUrls: [],
        },
        projectRoots: ["~/Documents"],
        projectProfiles: {
          HandbookDocs: "docs-only",
          ArchiveFolder: "ignore",
        },
        instances: {
          "workstation/default": {
            host: "Workstation",
            profile: "personal",
            isolationType: "native",
          },
        },
      },
      null,
      2
    ),
    "utf8"
  );
}

/**
 * Create a lightweight fake engineRoot fixture containing plugins/fleet-dashboard.
 */
function createEngineRootFixture(engineDir) {
  fs.mkdirSync(path.join(engineDir, "plugins", "fleet-dashboard", "app"), { recursive: true });
  fs.writeFileSync(
    path.join(engineDir, "plugins", "fleet-dashboard", "plugin.json"),
    JSON.stringify({ name: "fleet-dashboard", version: "1.0.0" }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(engineDir, "plugins", "fleet-dashboard", "app", "index.html"),
    "<!doctype html><title>Fleet</title>",
    "utf8"
  );
}

describe("scripts/bootstrap.mjs", () => {
  it("reads base/profiles from configRoot, installs fleet-dashboard from engineRoot, persists runtime-paths.json, and protects secrets", async () => {
    await withTempDir("agy-bootstrap-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const engineRoot = path.join(tmp, "engine-repo");
      const homeDir = path.join(tmp, "home");
      const memoryDir = path.join(homeDir, "memory");
      createConfigRootFixture(configRoot);
      createEngineRootFixture(engineRoot);

      fs.mkdirSync(memoryDir, { recursive: true });
      fs.writeFileSync(path.join(memoryDir, "preferences.md"), "# Preferences\nUse ESM.\n", "utf8");

      const geminiDir = path.join(homeDir, ".gemini");
      const configDir = path.join(geminiDir, "config");
      fs.mkdirSync(path.join(configDir, "rules"), { recursive: true });
      fs.mkdirSync(path.join(configDir, "plugins", "other-plugin"), { recursive: true });

      const originalConfigJson = JSON.stringify({
        userSettings: {
          permissionPreset: "AGENT_PERMISSION_PRESET_AUTO",
          globalPermissionGrants: { secret: "DO_NOT_TOUCH" },
        },
        plugins: { "other-plugin": {} },
      });
      const originalMcpJson = JSON.stringify({
        mcpServers: { secretSrv: { env: { TOKEN: "TOP_SECRET_123" } } },
      });
      const originalOauth = '{"access_token":"OAUTH_SECRET_XYZ"}';
      const originalGeminiMd = "# User Custom GEMINI.md\nKeep untouched by default.\n";

      fs.writeFileSync(path.join(configDir, "config.json"), originalConfigJson, "utf8");
      fs.writeFileSync(path.join(configDir, "mcp_config.json"), originalMcpJson, "utf8");
      fs.writeFileSync(path.join(configDir, "oauth_tokens.json"), originalOauth, "utf8");
      fs.writeFileSync(path.join(configDir, "rules", "legacy.md"), "# Legacy Rule\n", "utf8");
      fs.writeFileSync(path.join(configDir, "hooks.json"), '{"old":{}}', "utf8");
      fs.writeFileSync(
        path.join(configDir, "plugins", "other-plugin", "plugin.json"),
        '{"name":"other-plugin"}',
        "utf8"
      );
      fs.writeFileSync(path.join(geminiDir, "GEMINI.md"), originalGeminiMd, "utf8");

      const res = runBootstrap({
        engineRoot,
        configRoot,
        homeDir,
        memoryDir,
        instance: "workstation/dev1",
        profile: "dev",
        isolation: "container",
        appliedSha: "abc1234",
        now: new Date("2026-04-01T10:15:30Z"),
      });

      // 1. Safe backup excludes config.json / mcp_config.json / oauth_tokens.json
      assert.ok(res.backupDir);
      assert.match(path.basename(res.backupDir), /^config_backup_\d{8}_\d{6}$/);
      assert.equal(fs.existsSync(path.join(res.backupDir, "config", "rules", "legacy.md")), true);
      assert.equal(fs.existsSync(path.join(res.backupDir, "config", "hooks.json")), true);
      assert.equal(fs.existsSync(path.join(res.backupDir, "GEMINI.md")), true);
      assert.equal(fs.existsSync(path.join(res.backupDir, "config", "config.json")), false);
      assert.equal(fs.existsSync(path.join(res.backupDir, "config", "mcp_config.json")), false);
      assert.equal(fs.existsSync(path.join(res.backupDir, "config", "oauth_tokens.json")), false);

      // 2. Protected files & sibling plugins untouched
      assert.equal(fs.readFileSync(path.join(configDir, "config.json"), "utf8"), originalConfigJson);
      assert.equal(fs.readFileSync(path.join(configDir, "mcp_config.json"), "utf8"), originalMcpJson);
      assert.equal(fs.readFileSync(path.join(configDir, "oauth_tokens.json"), "utf8"), originalOauth);
      assert.equal(
        fs.readFileSync(path.join(configDir, "plugins", "other-plugin", "plugin.json"), "utf8"),
        '{"name":"other-plugin"}'
      );
      assert.equal(fs.readFileSync(path.join(geminiDir, "GEMINI.md"), "utf8"), originalGeminiMd);
      assert.equal(res.replacedGlobalGemini, false);

      // 3. Base + profile composed cleanly
      assert.equal(fs.existsSync(path.join(configDir, "rules", "core.md")), true);
      assert.equal(fs.existsSync(path.join(configDir, "rules", "dev-guard.md")), true);
      assert.equal(fs.existsSync(path.join(configDir, "skills", "shared-skill", "SKILL.md")), true);
      assert.equal(fs.existsSync(path.join(configDir, "skills", "excluded-skill")), false);
      assert.equal(fs.existsSync(path.join(configDir, "skills", ".gitkeep")), false);
      assert.equal(fs.existsSync(path.join(configDir, "hooks", "base-hook.mjs")), true);

      const mergedHooks = JSON.parse(fs.readFileSync(path.join(configDir, "hooks.json"), "utf8"));
      assert.ok(mergedHooks["base-check"]);
      assert.ok(mergedHooks["dev-audit"]);

      // 4. fleet-dashboard installed from engineRoot + runtime-paths.json persisted
      assert.equal(res.composed.fleetDashboardInstalled, true);
      assert.equal(
        fs.existsSync(path.join(configDir, "plugins", "fleet-dashboard", "plugin.json")),
        true
      );
      const rtPaths = JSON.parse(
        fs.readFileSync(
          path.join(configDir, "plugins", "fleet-dashboard", "runtime-paths.json"),
          "utf8"
        )
      );
      assert.equal(rtPaths.engineRoot, engineRoot);
      assert.equal(rtPaths.configRoot, configRoot);

      // 5. .instance.json includes decoupled engineRoot & configRoot
      const meta = JSON.parse(fs.readFileSync(path.join(configDir, ".instance.json"), "utf8"));
      assert.deepEqual(meta, {
        schemaVersion: 1,
        instanceId: "workstation/dev1",
        host: "workstation",
        agentName: "dev1",
        profile: "dev",
        isolationType: "container",
        memoryScope: "isolated",
        appliedSha: "abc1234",
        engineRoot,
        configRoot,
        updatedAt: "2026-04-01T10:15:30.000Z",
      });

      // 6. remote-GEMINI.md generated
      const remoteBundle = fs.readFileSync(res.remoteBundlePath, "utf8");
      assert.match(remoteBundle, /# Core Principles/);
      assert.match(remoteBundle, /# Preferences/);
      assert.doesNotMatch(remoteBundle, /trigger: always_on/);

      // 7. Second run does NOT create another backup directory
      const res2 = runBootstrap({
        engineRoot,
        configRoot,
        homeDir,
        memoryDir,
        instance: "workstation/dev1",
        profile: "dev",
        isolation: "container",
        appliedSha: "abc1234",
      });
      assert.equal(res2.backupDir, null);
    });
  });

  it("supports --demo mode falling back to bundled examples/", async () => {
    await withTempDir("agy-bootstrap-demo-", async (tmp) => {
      const homeDir = path.join(tmp, "home");
      fs.mkdirSync(homeDir, { recursive: true });

      const res = runBootstrap({
        demo: true,
        homeDir,
        profile: "personal",
        dryRun: true,
      });
      assert.equal(res.configRoot, path.join(ENGINE_ROOT, "examples"));
      assert.ok(res.composed.rules.includes("core.md"));
    });
  });

  it("replaces GEMINI.md ONLY when --replace-global-gemini is set and backs up existing first", async () => {
    await withTempDir("agy-gemini-replace-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const engineRoot = path.join(tmp, "engine-repo");
      const homeDir = path.join(tmp, "home");
      createConfigRootFixture(configRoot);
      createEngineRootFixture(engineRoot);

      const geminiMdPath = path.join(homeDir, ".gemini", "GEMINI.md");
      fs.mkdirSync(path.dirname(geminiMdPath), { recursive: true });
      fs.writeFileSync(geminiMdPath, "# Old Global Rules\n", "utf8");

      const res = runBootstrap({
        engineRoot,
        configRoot,
        homeDir,
        profile: "personal",
        replaceGlobalGemini: true,
      });

      assert.equal(res.replacedGlobalGemini, true);
      assert.ok(res.backupDir);
      assert.equal(
        fs.readFileSync(path.join(res.backupDir, "GEMINI.md"), "utf8"),
        "# Old Global Rules\n"
      );
      const replaced = fs.readFileSync(geminiMdPath, "utf8");
      assert.equal(replaced, GLOBAL_GEMINI_POINTER);
      assert.match(replaced, /~\/\.gemini\/config\/rules\//);
      assert.match(replaced, /@\[Preferences\]\(~\/memory\/preferences\.md\)/);
    });
  });

  it("supports --dry-run without creating or modifying any files", async () => {
    await withTempDir("agy-dry-run-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const homeDir = path.join(tmp, "home");
      createConfigRootFixture(configRoot);
      fs.mkdirSync(homeDir, { recursive: true });

      const res = runBootstrap({
        configRoot,
        homeDir,
        profile: "dev",
        dryRun: true,
      });

      assert.equal(res.dryRun, true);
      assert.equal(fs.existsSync(path.join(homeDir, ".gemini")), false);
      assert.ok(res.composed.rules.includes("core.md"));
      assert.ok(res.composed.rules.includes("dev-guard.md"));
    });
  });

  it("initializes project templates non-destructively, honors --force, and falls back to engineRoot/templates", async () => {
    await withTempDir("agy-init-proj-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const projectDir = path.join(tmp, "my-app");
      createConfigRootFixture(configRoot);
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(path.join(projectDir, "AGENTS.md"), "# Custom Existing AGENTS\n", "utf8");

      const res1 = initProject({ configRoot, projectDir, force: false });
      assert.deepEqual(res1.skipped, ["AGENTS.md"]);
      assert.deepEqual(res1.copied, [path.join(".agents", "environment.json")]);
      assert.equal(
        fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8"),
        "# Custom Existing AGENTS\n"
      );
      assert.equal(fs.existsSync(path.join(projectDir, ".agents", "environment.json")), true);

      const res2 = initProject({ configRoot, projectDir, force: true });
      assert.deepEqual(res2.skipped, []);
      assert.equal(res2.copied.length, 2);
      assert.equal(
        fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8"),
        "# Project Agent Instructions\n"
      );

      // Fallback to engineRoot/templates when configRoot has no templates/
      const bareCfg = path.join(tmp, "bare-cfg");
      const projectDir2 = path.join(tmp, "fallback-app");
      fs.mkdirSync(bareCfg, { recursive: true });
      fs.mkdirSync(projectDir2, { recursive: true });
      const res3 = initProject({ configRoot: bareCfg, engineRoot: ENGINE_ROOT, projectDir: projectDir2 });
      assert.equal(res3.copied.length, 2);
      assert.ok(fs.existsSync(path.join(projectDir2, "AGENTS.md")));
    });
  });

  it("builds remote bundle only via --build-remote-bundle without modifying managed config or .instance.json", async () => {
    await withTempDir("agy-remote-bundle-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const homeDir = path.join(tmp, "home");
      const memoryDir = path.join(tmp, "custom-memory");
      createConfigRootFixture(configRoot);

      fs.mkdirSync(memoryDir, { recursive: true });
      fs.writeFileSync(path.join(memoryDir, "preferences.md"), "# Standing Prefs\nPrefer strict checks.\n", "utf8");

      const configDir = path.join(homeDir, ".gemini", "config");
      fs.mkdirSync(path.join(configDir, "rules"), { recursive: true });
      fs.writeFileSync(path.join(configDir, "rules", "existing.md"), "# Keep Me\n", "utf8");
      const sentinelInstance = '{"sentinel":true}';
      fs.writeFileSync(path.join(configDir, ".instance.json"), sentinelInstance, "utf8");

      const dryOut = execFileSync(
        process.execPath,
        [
          path.join(ENGINE_ROOT, "scripts", "bootstrap.mjs"),
          "--config-root",
          configRoot,
          "--home",
          homeDir,
          "--memory-dir",
          memoryDir,
          "--profile",
          "remote",
          "--build-remote-bundle",
          "--dry-run",
        ],
        { encoding: "utf8" }
      );
      assert.match(dryOut, /\[dry-run\] Built remote bundle/);
      const bundlePath = path.join(configDir, "dist", "remote-GEMINI.md");
      assert.equal(fs.existsSync(bundlePath), false);

      const liveOut = execFileSync(
        process.execPath,
        [
          path.join(ENGINE_ROOT, "scripts", "bootstrap.mjs"),
          "--config-root",
          configRoot,
          "--home",
          homeDir,
          "--memory-dir",
          memoryDir,
          "--profile",
          "remote",
          "--build-remote-bundle",
        ],
        { encoding: "utf8" }
      );
      assert.match(liveOut, /^Built remote bundle /);
      assert.equal(fs.existsSync(bundlePath), true);
      const bundleText = fs.readFileSync(bundlePath, "utf8");
      assert.match(bundleText, /profile: remote/);
      assert.match(bundleText, /# Core Principles/);
      assert.match(bundleText, /# Standing Prefs/);

      assert.equal(fs.readFileSync(path.join(configDir, "rules", "existing.md"), "utf8"), "# Keep Me\n");
      assert.equal(fs.existsSync(path.join(configDir, "rules", "core.md")), false);
      assert.equal(fs.readFileSync(path.join(configDir, ".instance.json"), "utf8"), sentinelInstance);

      const direct = buildRemoteBundle({
        configRoot,
        homeDir,
        memoryDir,
        profileName: "remote",
        appliedSha: "deadbee",
      });
      assert.deepEqual(direct.sources, ["base/rules/core.md", "memory/preferences.md"]);
    });
  });

  it("invokes installPluginDeps when fleet-dashboard is copied from a fresh clone without node_modules", async () => {
    await withTempDir("agy-plugin-deps-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const engineRoot = path.join(tmp, "engine-repo");
      const homeDir = path.join(tmp, "home");
      createConfigRootFixture(configRoot);
      createEngineRootFixture(engineRoot);
      fs.writeFileSync(
        path.join(engineRoot, "plugins", "fleet-dashboard", "package.json"),
        JSON.stringify({ name: "fleet-dashboard", dependencies: { "@modelcontextprotocol/sdk": "^1.0.0" } }),
        "utf8"
      );

      const installCalls = [];
      const res = runBootstrap({
        engineRoot,
        configRoot,
        homeDir,
        profile: "personal",
        installPluginDeps: (dir) => {
          installCalls.push(dir);
          return { installed: true, skipped: false, warning: null };
        },
      });

      assert.equal(res.composed.fleetDashboardInstalled, true);
      assert.equal(res.composed.fleetDashboardDepsInstalled, true);
      assert.equal(res.composed.fleetDashboardDepsWarning, null);
      assert.deepEqual(installCalls, [
        path.join(homeDir, ".gemini", "config", "plugins", "fleet-dashboard"),
      ]);
    });
  });

  it("falls back to in-place plugin update when fleet-dashboard dir is locked (Windows EPERM/EBUSY)", async () => {
    await withTempDir("agy-plugin-locked-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const engineRoot = path.join(tmp, "engine-repo");
      const homeDir = path.join(tmp, "home");
      createConfigRootFixture(configRoot);
      createEngineRootFixture(engineRoot);

      fs.mkdirSync(path.join(engineRoot, "plugins", "fleet-dashboard", "bin"), { recursive: true });
      fs.writeFileSync(
        path.join(engineRoot, "plugins", "fleet-dashboard", "bin", "server.mjs"),
        "// updated-v2\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(engineRoot, "plugins", "fleet-dashboard", "package-lock.json"),
        '{"lockfileVersion":3}\n',
        "utf8"
      );

      const destPlugin = path.join(homeDir, ".gemini", "config", "plugins", "fleet-dashboard");
      fs.mkdirSync(path.join(destPlugin, "bin"), { recursive: true });
      fs.mkdirSync(path.join(destPlugin, "node_modules", "demo-dep"), { recursive: true });
      fs.writeFileSync(path.join(destPlugin, "bin", "server.mjs"), "// old-v1\n", "utf8");
      fs.writeFileSync(path.join(destPlugin, "package-lock.json"), '{"lockfileVersion":3}\n', "utf8");
      fs.writeFileSync(path.join(destPlugin, "node_modules", "demo-dep", "index.js"), "export {};\n", "utf8");

      const res = runBootstrap({
        engineRoot,
        configRoot,
        homeDir,
        profile: "personal",
        appliedSha: "d241fdc",
        removeDir: () => {
          const err = new Error("EPERM: directory busy");
          err.code = "EPERM";
          throw err;
        },
      });

      assert.equal(res.composed.fleetDashboardInstalled, true);
      assert.equal(
        fs.readFileSync(path.join(destPlugin, "bin", "server.mjs"), "utf8"),
        "// updated-v2\n"
      );
      assert.equal(
        fs.existsSync(path.join(destPlugin, "node_modules", "demo-dep", "index.js")),
        true
      );
      const meta = JSON.parse(
        fs.readFileSync(path.join(homeDir, ".gemini", "config", ".instance.json"), "utf8")
      );
      assert.equal(meta.appliedSha, "d241fdc");
    });
  });

  it("rejects invalid profile, isolation, and instance values", async () => {
    await withTempDir("agy-bootstrap-err-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const homeDir = path.join(tmp, "home");
      createConfigRootFixture(configRoot);

      assert.throws(
        () => runBootstrap({ configRoot, homeDir, profile: "nonexistent" }),
        /Unknown profile/
      );
      assert.throws(
        () => runBootstrap({ configRoot, homeDir, profile: "personal", isolation: "vm" }),
        /Invalid --isolation/
      );
      assert.throws(
        () => runBootstrap({ configRoot, homeDir, profile: "personal", instance: "no-slash" }),
        /Invalid --instance/
      );
    });
  });
});

describe("scripts/audit.mjs", () => {
  it("builds valid snapshot, redacts all secrets/tokens/grants, detects stacks & profiles, and evaluates policy", async () => {
    await withTempDir("agy-audit-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const engineRoot = path.join(tmp, "engine-repo");
      const homeDir = path.join(tmp, "home");
      const memoryDir = path.join(homeDir, "memory");
      createConfigRootFixture(configRoot);
      createEngineRootFixture(engineRoot);

      fs.mkdirSync(path.join(memoryDir, "projects"), { recursive: true });
      fs.writeFileSync(path.join(memoryDir, "preferences.md"), "# Prefs\n", "utf8");
      fs.writeFileSync(path.join(memoryDir, "projects", "web-app.md"), "# WebApp\n", "utf8");
      fs.writeFileSync(path.join(memoryDir, "cache.db"), "ignored binary", "utf8");

      runBootstrap({
        engineRoot,
        configRoot,
        homeDir,
        memoryDir,
        instance: "workstation/dev1",
        profile: "dev",
        isolation: "container",
        appliedSha: "1122334",
      });

      const configDir = path.join(homeDir, ".gemini", "config");
      fs.writeFileSync(
        path.join(configDir, "config.json"),
        JSON.stringify({
          userSettings: {
            permissionPreset: "AGENT_PERMISSION_PRESET_AUTO",
            globalPermissionGrants: { secretGrant: "SUPER_SECRET_GRANT_VALUE_9876" },
          },
          plugins: {
            gmail: { accessToken: "SECRET_GMAIL_TOKEN_XYZ" },
            context7: { apiKey: "SECRET_CONTEXT7_KEY_ABC" },
          },
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(configDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            github: { command: "npx", env: { GITHUB_TOKEN: "demo_secret_mcp_token" } },
            postgres: { url: "postgres://admin:DB_SECRET_PASS@localhost/prod" },
          },
        }),
        "utf8"
      );

      const docsDir = path.join(homeDir, "Documents");
      const tsApp = path.join(docsDir, "AlphaApp");
      fs.mkdirSync(path.join(tsApp, ".agents", "rules"), { recursive: true });
      fs.mkdirSync(path.join(tsApp, ".agents", "skills", "deploy"), { recursive: true });
      fs.writeFileSync(path.join(tsApp, "AGENTS.md"), "# AlphaApp\n", "utf8");
      fs.writeFileSync(path.join(tsApp, ".agents", "environment.json"), "{}", "utf8");
      fs.writeFileSync(path.join(tsApp, ".agents", "rules", "api.md"), "# API\n", "utf8");
      fs.writeFileSync(path.join(tsApp, ".agents", "skills", "deploy", "SKILL.md"), "# Deploy\n", "utf8");
      fs.writeFileSync(
        path.join(tsApp, "package.json"),
        JSON.stringify({ devDependencies: { typescript: "^5.0.0", eslint: "^9.0.0", prettier: "^3.0.0" } }),
        "utf8"
      );
      fs.writeFileSync(path.join(tsApp, "tsconfig.json"), "{}", "utf8");

      const pyApp = path.join(docsDir, "PyTool");
      fs.mkdirSync(pyApp, { recursive: true });
      fs.writeFileSync(path.join(pyApp, "pyproject.toml"), "[tool.ruff]\n[tool.mypy]\n", "utf8");
      fs.writeFileSync(path.join(pyApp, ".skip_auto_verify"), "", "utf8");

      const docsProj = path.join(docsDir, "HandbookDocs");
      fs.mkdirSync(docsProj, { recursive: true });
      fs.writeFileSync(path.join(docsProj, "README.md"), "# Notes\n", "utf8");

      const archiveDir = path.join(docsDir, "ArchiveFolder");
      fs.mkdirSync(archiveDir, { recursive: true });

      const fakeExecGit = (cwd, args) => {
        if (cwd === configRoot) {
          if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return configRoot;
          if (args[0] === "rev-parse" && args[1] === "--short") return "1122334\n";
          if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "main\n";
          if (args[0] === "status") return "";
          if (args[0] === "rev-list") return "0\n";
          if (args[0] === "remote") return "https://demo_leaked_token@github.com/your-org/your-config.git\n";
        }
        return null;
      };
      const fakeExecTailscale = () =>
        JSON.stringify({
          Self: { HostName: "workstation", DNSName: "workstation.example.ts.net." },
          MagicDNSSuffix: "example.ts.net",
          Peer: {},
        });

      const { snapshot, evaluation } = buildSnapshot({
        configRoot,
        homeDir,
        memoryDir,
        execGit: fakeExecGit,
        execTailscale: fakeExecTailscale,
        hostname: "Workstation",
      });

      const validated = validateSnapshot(snapshot);
      assert.equal(validated.ok, true, `Validation errors: ${validated.errors.join("; ")}`);

      const serialized = JSON.stringify(snapshot);
      for (const secret of [
        "SUPER_SECRET_GRANT_VALUE_9876",
        "SECRET_GMAIL_TOKEN_XYZ",
        "SECRET_CONTEXT7_KEY_ABC",
        "demo_secret_mcp_token",
        "DB_SECRET_PASS",
        "demo_leaked_token",
        "globalPermissionGrants",
      ]) {
        assert.equal(serialized.includes(secret), false, `Snapshot leaked secret: ${secret}`);
      }

      assert.equal(snapshot.identity.instanceId, "workstation/dev1");
      assert.equal(snapshot.identity.tailscaleDns, "workstation.example.ts.net");
      assert.equal(snapshot.config.permissionPreset, "auto");
      assert.deepEqual(snapshot.config.mcpServerNames, ["github", "postgres"]);
      assert.ok(snapshot.config.plugins.includes("gmail"));
      assert.ok(snapshot.config.plugins.includes("context7"));
      assert.ok(snapshot.config.plugins.includes("fleet-dashboard"));
      assert.deepEqual(snapshot.config.loadedRules, [
        { name: "core", trigger: "always_on", source: "base" },
        { name: "dev-guard", trigger: "model_decision", source: "profile" },
      ]);
      assert.deepEqual(snapshot.config.loadedSkills, [{ name: "shared-skill", source: "base" }]);
      assert.deepEqual(snapshot.config.loadedHooks, [
        { name: "base-check", event: "PreToolUse" },
        { name: "dev-audit", event: "SessionStart" },
      ]);

      assert.equal(snapshot.memory.scope, "isolated");
      assert.equal(snapshot.memory.fileCount, 2);

      const byName = Object.fromEntries(snapshot.projects.map((p) => [p.name, p]));
      assert.equal(byName.AlphaApp.source, "disk-unregistered");
      assert.equal(byName.AlphaApp.projectId, null);
      assert.equal(byName.AlphaApp.profile, "code-repo");
      assert.equal(byName.AlphaApp.stack, "TypeScript / Node.js");
      assert.deepEqual(byName.AlphaApp.detectedLinters, ["eslint", "prettier", "tsc"]);
      assert.equal(byName.AlphaApp.hasAgentsMd, true);
      assert.equal(byName.AlphaApp.hasEnvJson, true);
      assert.deepEqual(byName.AlphaApp.rulesFiles, ["api.md"]);
      assert.deepEqual(byName.AlphaApp.skillsFiles, ["deploy"]);

      assert.equal(byName.PyTool.profile, "code-repo");
      assert.equal(byName.PyTool.stack, "Python");
      assert.deepEqual(byName.PyTool.detectedLinters, ["mypy", "ruff"]);
      assert.equal(byName.PyTool.hasSkipVerify, true);

      assert.equal(byName.HandbookDocs.profile, "docs-only");
      assert.equal(byName.ArchiveFolder.profile, "ignore");

      assert.equal(evaluation.status, "err");
      assert.ok(
        evaluation.violations.some((v) => v.field === "config.plugins" && v.actual === "gmail")
      );

      const pyEval = evaluateProject({ project: byName.PyTool, mountedInstances: [] });
      assert.equal(pyEval.status, "warn");
      const docsEval = evaluateProject({ project: byName.HandbookDocs, mountedInstances: [] });
      assert.equal(docsEval.status, "ok");
    });
  });

  it("excludes disabled plugins from snapshot.config.plugins and avoids false forbiddenPlugins errors", async () => {
    await withTempDir("agy-audit-disabled-plugins-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const engineRoot = path.join(tmp, "engine-repo");
      const homeDir = path.join(tmp, "home");
      createConfigRootFixture(configRoot);
      createEngineRootFixture(engineRoot);

      runBootstrap({
        engineRoot,
        configRoot,
        homeDir,
        instance: "workstation/dev-clean",
        profile: "dev",
        isolation: "container",
        appliedSha: "abc1234",
      });

      const configDir = path.join(homeDir, ".gemini", "config");
      fs.mkdirSync(path.join(configDir, "plugins", "gmail"), { recursive: true });
      fs.writeFileSync(
        path.join(configDir, "plugins", "gmail", "plugin.json"),
        JSON.stringify({ name: "gmail" }),
        "utf8"
      );
      fs.mkdirSync(path.join(configDir, "plugins", "manifest-off"), { recursive: true });
      fs.writeFileSync(
        path.join(configDir, "plugins", "manifest-off", "plugin.json"),
        JSON.stringify({ name: "manifest-off", disabled: true }),
        "utf8"
      );
      fs.mkdirSync(path.join(configDir, "plugins", "manifest-override"), { recursive: true });
      fs.writeFileSync(
        path.join(configDir, "plugins", "manifest-override", "plugin.json"),
        JSON.stringify({ name: "manifest-override", disabled: true }),
        "utf8"
      );

      fs.writeFileSync(
        path.join(configDir, "config.json"),
        JSON.stringify({
          userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_AUTO" },
          plugins: {
            gmail: { enabled: false },
            gcalendar: { disabled: true },
            "manifest-override": { enabled: true },
            context7: { installedFrom: {} },
          },
        }),
        "utf8"
      );

      const { snapshot, evaluation } = buildSnapshot({
        configRoot,
        homeDir,
        execGit: (cwd, args) => {
          if (cwd === configRoot && args[0] === "rev-parse" && args[1] === "--show-toplevel") return configRoot;
          if (cwd === configRoot && args[0] === "rev-parse" && args[1] === "--short") return "abc1234\n";
          return null;
        },
        execTailscale: () => null,
        hostname: "Workstation",
      });

      assert.equal(validateSnapshot(snapshot).ok, true);
      assert.equal(snapshot.config.plugins.includes("gmail"), false);
      assert.equal(snapshot.config.plugins.includes("gcalendar"), false);
      assert.equal(snapshot.config.plugins.includes("manifest-off"), false);
      assert.equal(snapshot.config.plugins.includes("manifest-override"), true);
      assert.equal(snapshot.config.plugins.includes("context7"), true);
      assert.equal(snapshot.config.plugins.includes("fleet-dashboard"), true);
      assert.equal(evaluation.status, "ok", `Unexpected violations: ${JSON.stringify(evaluation.violations)}`);
      assert.deepEqual(evaluation.violations, []);
    });
  });

  it("handles empty 0-byte mcp_config.json and missing .instance.json gracefully", async () => {
    await withTempDir("agy-audit-empty-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const homeDir = path.join(tmp, "home");
      createConfigRootFixture(configRoot);

      const configDir = path.join(homeDir, ".gemini", "config");
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(path.join(configDir, "mcp_config.json"), "", "utf8");

      const { snapshot } = buildSnapshot({
        configRoot,
        homeDir,
        execGit: () => null,
        execTailscale: () => null,
        hostname: "Workstation",
      });
      assert.equal(validateSnapshot(snapshot).ok, true);
      assert.equal(snapshot.identity.instanceId, "workstation/default");
      assert.deepEqual(snapshot.config.mcpServerNames, []);
      assert.equal(snapshot.config.permissionPreset, "unknown");
    });
  });

  it("normalizes permissionPreset and parses git remotes without leaking credentials", () => {
    assert.equal(normalizePermissionPreset("AGENT_PERMISSION_PRESET_TURBO"), "turbo");
    assert.equal(
      normalizePermissionPreset("AGENT_PERMISSION_PRESET_PROCEED_IN_SANDBOX"),
      "proceed-in-sandbox"
    );
    assert.equal(normalizePermissionPreset("auto"), "auto");
    assert.equal(normalizePermissionPreset(null), "unknown");

    assert.equal(parseGitRemoteRepo("https://github.com/acme/web-app.git"), "acme/web-app");
    assert.equal(
      parseGitRemoteRepo("https://user:demo_secret123@github.com/acme/web-app.git"),
      "acme/web-app"
    );
    assert.equal(parseGitRemoteRepo("git@github.com:acme/web-app.git"), "acme/web-app");
    assert.equal(parseGitRemoteRepo(""), "local-only");
    assert.equal(parseGitRemoteRepo(null), "local-only");
  });

  it("detects Go and Rust stacks with linters", async () => {
    await withTempDir("agy-stacks-", async (tmp) => {
      const goDir = path.join(tmp, "go-svc");
      fs.mkdirSync(goDir);
      fs.writeFileSync(path.join(goDir, "go.mod"), "module example.com/svc\n", "utf8");
      fs.writeFileSync(path.join(goDir, ".golangci.yml"), "run:\n", "utf8");
      assert.deepEqual(detectStackAndLinters(goDir), {
        stack: "Go",
        detectedLinters: ["golangci-lint"],
        hasCodeManifest: true,
      });

      const rustDir = path.join(tmp, "rust-cli");
      fs.mkdirSync(rustDir);
      fs.writeFileSync(path.join(rustDir, "Cargo.toml"), '[package]\nname="cli"\n', "utf8");
      fs.writeFileSync(path.join(rustDir, "rustfmt.toml"), "", "utf8");
      assert.deepEqual(detectStackAndLinters(rustDir), {
        stack: "Rust",
        detectedLinters: ["rustfmt"],
        hasCodeManifest: true,
      });
    });
  });

  it("pushes snapshot to Hub with Bearer token and handles unreachable Hub without crashing", async () => {
    await withTempDir("agy-push-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const homeDir = path.join(tmp, "home");
      createConfigRootFixture(configRoot);

      const { snapshot, fleetConfig } = buildSnapshot({
        configRoot,
        homeDir,
        execGit: () => null,
        execTailscale: () => null,
        hostname: "Workstation",
      });

      const offlineRes = await pushSnapshot({
        snapshot,
        fleetConfig,
        env: {},
        execTailscale: () => null,
      });
      assert.equal(offlineRes.pushed, false);
      assert.equal(offlineRes.ok, false);
      assert.match(offlineRes.message, /No Antigravity Hub reachable/i);

      let receivedAuth = null;
      let receivedBody = null;
      const server = http.createServer((req, res) => {
        if (req.method === "GET" && req.url === "/api/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, activeHost: "mock-hub" }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/report") {
          receivedAuth = req.headers.authorization || null;
          let chunks = "";
          req.on("data", (c) => (chunks += c));
          req.on("end", () => {
            receivedBody = JSON.parse(chunks);
            if (receivedAuth !== "Bearer valid-scoped-token") {
              res.writeHead(403, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "forbidden token" }));
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                instanceId: receivedBody.identity.instanceId,
                evaluation: { status: "ok", violations: [] },
              })
            );
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      const hubUrl = `http://127.0.0.1:${port}`;

      try {
        const okRes = await pushSnapshot({
          snapshot,
          fleetConfig,
          env: { AGY_HUB_URL: hubUrl, AGY_REPORT_TOKEN: "valid-scoped-token" },
          execTailscale: () => null,
        });
        assert.equal(okRes.ok, true);
        assert.equal(okRes.pushed, true);
        assert.equal(okRes.method, "env");
        assert.equal(receivedAuth, "Bearer valid-scoped-token");
        assert.equal(receivedBody.identity.instanceId, snapshot.identity.instanceId);

        const errRes = await pushSnapshot({
          snapshot,
          hubUrl,
          env: { AGY_REPORT_TOKEN: "wrong-token" },
        });
        assert.equal(errRes.ok, false);
        assert.equal(errRes.pushed, false);
        assert.equal(errRes.statusCode, 403);
        assert.match(errRes.message, /403/);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it("prioritizes ~/.gemini/config/projects/*.json, deduplicates projectRoots, preserves safe projectSettings, and redacts permissionGrants", async () => {
    await withTempDir("agy-audit-registry-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const homeDir = path.join(tmp, "home");
      createConfigRootFixture(configRoot);

      const docsDir = path.join(homeDir, "Documents");
      const registeredCodeDir = path.join(docsDir, "WindowManager");
      const registeredDocsDir = path.join(homeDir, "Handbook");
      const unregisteredLooseDir = path.join(docsDir, "LooseDiskApp");

      fs.mkdirSync(path.join(registeredCodeDir, ".git"), { recursive: true });
      fs.writeFileSync(path.join(registeredCodeDir, "go.mod"), "module example.com/wm\n", "utf8");
      fs.mkdirSync(registeredDocsDir, { recursive: true });
      fs.writeFileSync(path.join(registeredDocsDir, "DESIGN.md"), "# Design\n", "utf8");
      fs.mkdirSync(unregisteredLooseDir, { recursive: true });
      fs.writeFileSync(path.join(unregisteredLooseDir, "package.json"), "{}", "utf8");

      const toFileUri = (p) => {
        const norm = p.replace(/\\/g, "/");
        return /^[a-zA-Z]:\//.test(norm)
          ? `file:///${norm[0].toLowerCase()}%3A${norm.slice(2)}`
          : `file://${norm}`;
      };

      const projectsDir = path.join(homeDir, ".gemini", "config", "projects");
      fs.mkdirSync(projectsDir, { recursive: true });

      fs.writeFileSync(
        path.join(projectsDir, "uuid-wm.json"),
        JSON.stringify({
          id: "uuid-wm",
          name: "WindowManager",
          projectResources: { resources: [{ folderUri: toFileUri(registeredCodeDir) }] },
          permissionGrants: { dangerous: "SECRET_WM_GRANT_LEAK" },
          settings: {
            fileAccessPolicy: "AGENT_SETTING_POLICY_ALLOW",
            sandboxMode: false,
            autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
          },
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(projectsDir, "uuid-handbook.json"),
        JSON.stringify({
          id: "uuid-handbook",
          name: "Handbook",
          projectResources: { resources: [{ folderUri: toFileUri(registeredDocsDir) }] },
          settings: {},
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(projectsDir, "uuid-sidecar.json"),
        JSON.stringify({
          id: "uuid-sidecar",
          name: "swarm/swarm_board",
          sidecar: { sidecarId: "swarm/swarm_board" },
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(projectsDir, "outside-of-project.json"),
        JSON.stringify({ id: "outside-of-project", name: "Outside of Project" }),
        "utf8"
      );

      const { snapshot } = buildSnapshot({
        configRoot,
        homeDir,
        execGit: (cwd, args) => {
          if (cwd.toLowerCase() === registeredCodeDir.toLowerCase()) {
            if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return registeredCodeDir;
            if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "main\n";
            if (args[0] === "remote") return "git@github.com:acme/window-manager.git\n";
          }
          return null;
        },
        execTailscale: () => null,
        hostname: "Workstation",
      });

      const validation = validateSnapshot(snapshot);
      assert.equal(validation.ok, true, validation.errors.join("; "));

      const raw = JSON.stringify(snapshot);
      assert.equal(raw.includes("SECRET_WM_GRANT_LEAK"), false);
      assert.equal(raw.includes("permissionGrants"), false);

      const names = snapshot.projects.map((p) => p.name);
      assert.deepEqual(names, ["Handbook", "WindowManager", "LooseDiskApp"]);

      const byName = Object.fromEntries(snapshot.projects.map((p) => [p.name, p]));
      assert.equal(byName.WindowManager.source, "antigravity-local");
      assert.equal(byName.WindowManager.projectId, "uuid-wm");
      assert.equal(byName.WindowManager.repo, "acme/window-manager");
      assert.equal(byName.WindowManager.profile, "code-repo");
      assert.deepEqual(byName.WindowManager.projectSettings, {
        autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
        sandboxMode: false,
        fileAccessPolicy: "AGENT_SETTING_POLICY_ALLOW",
      });

      assert.equal(byName.Handbook.source, "antigravity-local");
      assert.equal(byName.Handbook.profile, "docs-only");
      assert.equal(byName.Handbook.projectSettings, null);

      assert.equal(byName.LooseDiskApp.source, "disk-unregistered");
      assert.equal(byName.LooseDiskApp.projectId, null);
    });
  });

  it("emits valid JSON when invoked via CLI with --config-root and --demo", async () => {
    await withTempDir("agy-audit-cli-", async (tmp) => {
      const configRoot = path.join(tmp, "config-repo");
      const homeDir = path.join(tmp, "home");
      createConfigRootFixture(configRoot);
      fs.mkdirSync(homeDir, { recursive: true });

      const out = execFileSync(
        process.execPath,
        [
          path.join(ENGINE_ROOT, "scripts", "audit.mjs"),
          "--config-root",
          configRoot,
          "--home",
          homeDir,
          "--json",
        ],
        { encoding: "utf8" }
      );
      const parsed = JSON.parse(out);
      assert.equal(validateSnapshot(parsed).ok, true);

      const demoOut = execFileSync(
        process.execPath,
        [
          path.join(ENGINE_ROOT, "scripts", "audit.mjs"),
          "--demo",
          "--home",
          homeDir,
          "--json",
        ],
        { encoding: "utf8" }
      );
      assert.equal(validateSnapshot(JSON.parse(demoOut)).ok, true);
    });
  });
});

describe("scripts/spawn-agent.mjs", () => {
  it("reads template from engineRoot, reads profiles from configRoot, and mounts private config read-only", async () => {
    await withTempDir("agy-spawn-", async (tmp) => {
      const configRoot = path.join(tmp, "private-config");
      const workspace = path.join(tmp, "repo");
      const memoryDir = path.join(tmp, "memory");
      const outDir = path.join(tmp, "out");
      createConfigRootFixture(configRoot);
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(memoryDir, { recursive: true });

      const res = generateAgentCompose({
        name: "api-dev",
        profile: "dev",
        workspace,
        memoryDir,
        engineRoot: ENGINE_ROOT,
        configRoot,
        host: "linux-srv",
        outDir,
      });

      assert.equal(res.written, true);
      assert.equal(res.memoryScope, "isolated");
      assert.equal(res.instanceId, "linux-srv/api-dev");
      assert.equal(fs.existsSync(res.outputPath), true);
      assert.equal(path.basename(res.outputPath), "docker-compose.api-dev.yml");

      const yaml = fs.readFileSync(res.outputPath, "utf8");
      assert.match(yaml, /agy-api-dev-gemini:\/home\/agent\/\.gemini/);
      assert.match(yaml, /agy-api-dev-memory:\/home\/agent\/memory/);
      assert.match(yaml, /preferences\.md:\/home\/agent\/memory\/preferences\.md:ro/);
      assert.match(yaml, /:\/opt\/antigravity-config:ro"/);
      assert.match(yaml, /AGY_ENGINE_ROOT=\/opt\/antigravity-fleet/);
      assert.match(yaml, /AGY_CONFIG_ROOT=\/opt\/antigravity-config/);
      assert.match(yaml, /\/workspace"/);
      assert.match(yaml, /user: agent/);
      assert.match(yaml, /cap_drop:\n\s+- ALL/);
      assert.match(yaml, /AGY_PROFILE=dev/);
      assert.match(yaml, /AGY_INSTANCE_ID=linux-srv\/api-dev/);
      assert.match(yaml, /AGY_ENABLE_SSH=1/);
      assert.match(yaml, /AGY_ENABLE_RC=1/);
      assert.match(yaml, /AGY_RC_NAME=api-dev/);
      assert.match(yaml, /127\.0\.0\.1:2222:2222/);
      assert.doesNotMatch(yaml, /network_mode: "service:tailscale"/);
      assert.doesNotMatch(yaml, /# --- BEGIN/);
    });
  });

  it("supports --demo, readonly-shared, shared memory scopes, Tailscale sidecar, and --dry-run", async () => {
    await withTempDir("agy-spawn-opts-", async (tmp) => {
      const workspace = path.join(tmp, "work");
      const memoryDir = path.join(tmp, "mem");
      const outDir = path.join(tmp, "out");

      const roRes = generateAgentCompose({
        name: "ops-ro",
        profile: "ops",
        workspace,
        memoryDir,
        memoryScope: "readonly-shared",
        demo: true,
        tailscaleSidecar: true,
        outDir,
        dryRun: true,
      });

      assert.equal(roRes.written, false);
      assert.equal(fs.existsSync(roRes.outputPath), false);
      assert.match(roRes.yaml, /:\/home\/agent\/memory:ro"/);
      assert.doesNotMatch(roRes.yaml, /agy-ops-ro-memory/);
      assert.match(roRes.yaml, /image: tailscale\/tailscale:stable/);
      assert.match(roRes.yaml, /network_mode: "service:tailscale"/);
      assert.match(roRes.yaml, /agy-ops-ro-ts-state:\/var\/lib\/tailscale/);
      assert.doesNotMatch(roRes.yaml, /127\.0\.0\.1:2222:2222/);

      const rwRes = generateAgentCompose({
        name: "personal-box",
        profile: "personal",
        workspace,
        memoryDir,
        demo: true,
        dryRun: true,
      });
      assert.equal(rwRes.memoryScope, "shared");
      assert.match(rwRes.yaml, /:\/home\/agent\/memory:rw"/);
      assert.doesNotMatch(rwRes.yaml, /agy-personal-box-memory/);
    });
  });

  it("rejects invalid names and profiles", () => {
    assert.throws(
      () => generateAgentCompose({ name: "Bad Name!", profile: "dev", demo: true, dryRun: true }),
      /Invalid --name/
    );
    assert.throws(
      () => generateAgentCompose({ name: "good-agent", profile: "remote", demo: true, dryRun: true }),
      /Invalid --profile/
    );
  });
});

describe("containers/ Dockerfile, compose template, and entrypoint.mjs", () => {
  it("Dockerfile uses Debian bookworm glibc (never Alpine/musl) with split engine + config mounts", () => {
    const dockerfile = fs.readFileSync(path.join(ENGINE_ROOT, "containers", "Dockerfile"), "utf8");
    assert.match(dockerfile, /^FROM node:24-bookworm-slim/m);
    assert.doesNotMatch(dockerfile, /^FROM\s+.*(?:alpine|musl)/im);
    for (const pkg of ["git", "curl", "ca-certificates", "openssh-server", "ripgrep", "gh"]) {
      assert.match(dockerfile, new RegExp(`\\b${pkg}\\b`));
    }
    assert.match(dockerfile, /useradd.*agent/);
    assert.match(dockerfile, /^USER agent$/m);
    assert.match(dockerfile, /AllowTcpForwarding yes/);
    assert.match(dockerfile, /PasswordAuthentication no/);
    assert.match(dockerfile, /PubkeyAuthentication yes/);
    assert.match(dockerfile, /PermitRootLogin no/);
    assert.match(dockerfile, /AGY_ENGINE_ROOT=\/opt\/antigravity-fleet/);
    assert.match(dockerfile, /AGY_CONFIG_ROOT=\/opt\/antigravity-config/);
    assert.match(
      dockerfile,
      /ENTRYPOINT \["node", "\/opt\/antigravity-fleet\/containers\/entrypoint\.mjs"\]/
    );
  });

  it("docker-compose.agent.yml contains isolation defaults, config mount, and commented tailscale sidecar", () => {
    const template = fs.readFileSync(
      path.join(ENGINE_ROOT, "containers", "docker-compose.agent.yml"),
      "utf8"
    );
    assert.match(template, /user: agent/);
    assert.match(template, /cap_drop:\r?\n\s+- ALL/);
    assert.match(template, /agy-agent-gemini:\/home\/agent\/\.gemini/);
    assert.match(template, /\/opt\/antigravity-config:ro/);
    assert.match(template, /preferences\.md\}?:\/home\/agent\/memory\/preferences\.md:ro/);
    assert.match(template, /#   image: tailscale\/tailscale:stable/);
  });

  it("entrypoint.mjs bootstraps from engineRoot with configRoot, tolerates offline Hub, starts sshd & agy RC, and handles SIGTERM", async () => {
    await withTempDir("agy-entry-", async (tmp) => {
      const homeDir = path.join(tmp, "home");
      const configRoot = path.join(tmp, "private-config");
      createConfigRootFixture(configRoot);
      fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });
      fs.writeFileSync(path.join(homeDir, ".ssh", "ssh_host_ed25519_key"), "fake-key", "utf8");

      const execCalls = [];
      const spawned = [];
      const logs = [];
      const fakeSignals = new EventEmitter();

      const fakeExecFileSync = (cmd, args) => {
        execCalls.push({ cmd, args });
        if (args[0] && String(args[0]).endsWith("audit.mjs")) {
          throw new Error("Hub offline");
        }
        return "";
      };

      const fakeSpawn = (cmd, args) => {
        const proc = new EventEmitter();
        proc.killed = false;
        proc.kill = (sig) => {
          proc.killed = true;
          proc.lastSignal = sig;
        };
        spawned.push({ cmd, args, proc });
        return proc;
      };

      const fakeFindExec = (bin) => {
        if (bin === "/usr/sbin/sshd") return "/usr/sbin/sshd";
        if (bin === "agy") return "/usr/local/bin/agy";
        return null;
      };

      const handle = startEntrypoint({
        env: {
          AGY_ENGINE_ROOT: ENGINE_ROOT,
          AGY_CONFIG_ROOT: configRoot,
          AGY_HOME: homeDir,
          AGY_PROFILE: "dev",
          AGY_INSTANCE_ID: "docker/worker1",
          AGY_ENABLE_SSH: "1",
          AGY_SSH_PORT: "2222",
          AGY_ENABLE_RC: "1",
          AGY_RC_NAME: "worker1",
        },
        execFileSyncFn: fakeExecFileSync,
        spawnFn: fakeSpawn,
        findExecFn: fakeFindExec,
        logger: (level, message, meta) => logs.push({ level, message, meta }),
        signalTarget: fakeSignals,
        keepAlive: false,
      });

      assert.equal(execCalls.length, 2);
      assert.equal(execCalls[0].args[0], path.join(ENGINE_ROOT, "scripts", "bootstrap.mjs"));
      assert.ok(execCalls[0].args.includes("--config-root"));
      assert.ok(execCalls[0].args.includes(configRoot));
      assert.ok(execCalls[0].args.includes("--isolation"));
      assert.ok(execCalls[0].args.includes("container"));
      assert.ok(execCalls[0].args.includes("dev"));
      assert.ok(execCalls[0].args.includes("docker/worker1"));

      assert.equal(execCalls[1].args[0], path.join(ENGINE_ROOT, "scripts", "audit.mjs"));
      assert.ok(execCalls[1].args.includes("--push"));
      assert.equal(handle.auditPushed, false);
      assert.ok(logs.some((l) => l.level === "warn" && /Hub may be offline/i.test(l.message)));

      assert.equal(handle.sshdStarted, true);
      assert.equal(handle.rcStarted, true);
      assert.equal(spawned.length, 2);
      assert.equal(spawned[0].cmd, "/usr/sbin/sshd");
      assert.equal(spawned[1].cmd, "/usr/local/bin/agy");
      assert.deepEqual(spawned[1].args, ["remote-control", "start", "--name", "worker1"]);

      fakeSignals.emit("SIGTERM");
      const shutdownResult = await handle.done;
      assert.equal(shutdownResult.signal, "SIGTERM");
      assert.deepEqual(shutdownResult.stoppedChildren, ["sshd", "agy-remote-control"]);
      assert.equal(spawned[0].proc.lastSignal, "SIGTERM");
      assert.equal(spawned[1].proc.lastSignal, "SIGTERM");
    });
  });

  it("entrypoint.mjs logs clear setup instructions when agy CLI is absent", async () => {
    await withTempDir("agy-entry-no-agy-", async (tmp) => {
      const homeDir = path.join(tmp, "home");
      const logs = [];
      const fakeSignals = new EventEmitter();

      const handle = startEntrypoint({
        env: {
          AGY_ENGINE_ROOT: ENGINE_ROOT,
          AGY_HOME: homeDir,
          AGY_PROFILE: "sandbox",
          AGY_INSTANCE_ID: "docker/sbx1",
          AGY_ENABLE_SSH: "0",
          AGY_ENABLE_RC: "1",
          AGY_RC_NAME: "sbx1",
        },
        execFileSyncFn: () => "",
        spawnFn: () => {
          throw new Error("should not spawn when ssh disabled and agy missing");
        },
        findExecFn: () => null,
        logger: (level, message, meta) => logs.push({ level, message, meta }),
        signalTarget: fakeSignals,
        keepAlive: false,
      });

      assert.equal(handle.sshdStarted, false);
      assert.equal(handle.rcStarted, false);
      assert.ok(logs.some((l) => l.level === "warn" && /agy auth login/i.test(l.message)));
      fakeSignals.emit("SIGTERM");
      await handle.done;
    });
  });
});
