import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SCHEMA_VERSION,
  PROJECT_SOURCES,
  SAFE_PROJECT_SETTINGS_KEYS,
  validateSnapshot,
  validateProfile,
  validateFleet,
  loadProfiles,
  loadBaseInventory,
} from "../lib/schema.mjs";
import {
  normalizeGitRemote,
  decodeFolderUri,
  extractSafeProjectSettings,
  readAntigravityProjects,
  buildRemoteProjects,
} from "../lib/antigravity-projects.mjs";
import {
  evaluateInstance,
  evaluateProject,
  evaluateRemoteParity,
} from "../lib/policy.mjs";
import { readTailscaleStatus, discoverHub } from "../lib/discover-hub.mjs";
import {
  resolveConfigRoot,
  resolveEngineRoot,
  resolveFleetConfigPath,
  resolveRemoteSyncPath,
} from "../lib/paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = path.resolve(__dirname, "..");
const EXAMPLES_ROOT = path.join(ENGINE_ROOT, "examples");

function makeValidSnapshot(overrides = {}) {
  const base = {
    schemaVersion: 1,
    reportedAt: "2026-12-13T19:55:00.000Z",
    identity: {
      instanceId: "workstation/default",
      host: "workstation",
      agentName: "default",
      profile: "personal",
      isolationType: "native",
      containerImage: null,
      tailscaleDns: "workstation.example.ts.net",
      os: "win32",
      arch: "x64",
      nodeVersion: "v24.12.0",
      connectHint: "local",
    },
    config: {
      appliedSha: "abc1234",
      targetSha: "abc1234",
      behindCount: 0,
      dirty: false,
      hookTestsPassed: null,
      hooksSummary: "0 hooks",
      permissionPreset: "turbo",
      plugins: ["fleet-dashboard"],
      mcpServerNames: ["fleet"],
      loadedRules: [{ name: "core", trigger: "always_on", source: "base" }],
      loadedSkills: [],
      loadedHooks: [],
    },
    memory: {
      scope: "shared",
      detail: "~/memory",
      repoSha: "mem5678",
      behindCount: 0,
      dirty: false,
      fileCount: 4,
    },
    projects: [
      {
        name: "acme/web-app",
        repo: "acme/web-app",
        localPath: "/workspaces/acme/web-app",
        branch: "main",
        dirty: false,
        profile: "code-repo",
        stack: "node",
        hasAgentsMd: true,
        rulesFiles: [],
        skillsFiles: [],
        hasEnvJson: true,
        hasSkipVerify: false,
        detectedLinters: ["eslint"],
      },
    ],
  };

  return {
    ...base,
    ...overrides,
    identity: { ...base.identity, ...(overrides.identity ?? {}) },
    config: { ...base.config, ...(overrides.config ?? {}) },
    memory: { ...base.memory, ...(overrides.memory ?? {}) },
    projects: overrides.projects ?? base.projects,
  };
}

function makeJsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() {
      return body;
    },
  };
}

describe("repository layout & public engine artifacts", () => {
  it("root package.json is MIT ESM with zero external dependencies and required scripts", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ENGINE_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.name, "antigravity-fleet");
    assert.equal(pkg.type, "module");
    assert.equal(pkg.license, "MIT");
    assert.equal(pkg.scripts.test, "node --test tests/*.test.mjs");
    assert.equal(pkg.scripts.demo, "node hub/server.mjs --demo");
    assert.equal(pkg.scripts.hub, "node hub/server.mjs");
    assert.equal(pkg.scripts.audit, "node scripts/audit.mjs");
    assert.equal(pkg.scripts.bootstrap, "node scripts/bootstrap.mjs");
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);
  });

  it("LICENSE is MIT and .github/workflows/ci.yml runs node --test tests/*.test.mjs on Node 24", () => {
    const license = fs.readFileSync(path.join(ENGINE_ROOT, "LICENSE"), "utf8");
    assert.match(license, /MIT License/);
    assert.match(license, /Copyright \(c\) 2026 bigsasi/);

    const ci = fs.readFileSync(path.join(ENGINE_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    assert.match(ci, /node-version:\s*24/);
    assert.match(ci, /node --test tests\/\*\.test\.mjs/);
  });

  it("examples/fleet.example.json passes validateFleet() with optional repos.engine", () => {
    const fleet = JSON.parse(
      fs.readFileSync(path.join(EXAMPLES_ROOT, "fleet.example.json"), "utf8")
    );
    const result = validateFleet(fleet);
    assert.equal(result.ok, true, result.errors.join("; "));
    assert.equal(fleet.repos.engine, "bigsasi/antigravity-fleet");
    assert.equal(fleet.repos.config, "your-org/your-config");
    assert.equal(fleet.repos.memory, "your-org/your-memory");
    assert.equal(fleet.hub.serviceName, "agy-hub");
    assert.equal(fleet.hub.port, 8787);
    assert.deepEqual(fleet.projectRoots, []);
    assert.ok(Array.isArray(fleet.remoteProjects) && fleet.remoteProjects.length >= 1);
  });

  it("examples/remote-sync.example.json is valid JSON with expected parity fields", () => {
    const remoteSync = JSON.parse(
      fs.readFileSync(path.join(EXAMPLES_ROOT, "remote-sync.example.json"), "utf8")
    );
    assert.equal(remoteSync.schemaVersion, 1);
    assert.ok(typeof remoteSync.syncedConfigSha === "string");
    assert.ok(Array.isArray(remoteSync.syncedSkills));
  });

  it("loads all five example profiles with required security postures", () => {
    const profiles = loadProfiles(EXAMPLES_ROOT);
    assert.deepEqual(Object.keys(profiles).sort(), [
      "dev",
      "ops",
      "personal",
      "remote",
      "sandbox",
    ]);

    assert.equal(profiles.personal.memoryScope, "shared");
    assert.equal(profiles.personal.expectedPermission, "turbo");
    assert.deepEqual(profiles.personal.forbiddenPlugins, []);

    assert.equal(profiles.dev.memoryScope, "isolated");
    assert.equal(profiles.dev.expectedPermission, "auto");
    assert.deepEqual(profiles.dev.forbiddenPlugins, ["gmail", "gcalendar"]);

    assert.equal(profiles.ops.memoryScope, "isolated");
    assert.equal(profiles.ops.expectedPermission, "proceed-in-sandbox");
    assert.deepEqual(profiles.ops.forbiddenPlugins, ["gmail", "gcalendar", "gdrive"]);

    assert.equal(profiles.sandbox.memoryScope, "isolated");
    assert.equal(profiles.sandbox.expectedPermission, "proceed-in-sandbox");
    assert.deepEqual(profiles.sandbox.forbiddenPlugins, [
      "gmail",
      "gcalendar",
      "gdrive",
      "gdocs",
      "gsheets",
    ]);

    assert.equal(profiles.remote.memoryScope, "attached");
    assert.equal(profiles.remote.expectedPermission, "turbo");
    assert.deepEqual(profiles.remote.forbiddenPlugins, []);
  });

  it("loads examples base inventory and generic templates/project without personal templates", () => {
    const inventory = loadBaseInventory(EXAMPLES_ROOT);
    assert.deepEqual(inventory.rules, [
      { name: "core", trigger: "always_on", source: "base" },
    ]);
    assert.deepEqual(inventory.skills, []);
    assert.deepEqual(inventory.hooks, []);

    const coreMd = fs.readFileSync(
      path.join(EXAMPLES_ROOT, "base", "rules", "core.md"),
      "utf8"
    );
    assert.match(coreMd, /^---\r?\n[\s\S]*trigger:\s*always_on[\s\S]*\r?\n---/);
    assert.match(coreMd, /## P1\./);
    assert.match(coreMd, /## P10\./);

    const hooksJson = JSON.parse(
      fs.readFileSync(path.join(EXAMPLES_ROOT, "base", "hooks.json"), "utf8")
    );
    assert.deepEqual(hooksJson, {});

    const envTemplate = JSON.parse(
      fs.readFileSync(
        path.join(ENGINE_ROOT, "templates", "project", ".agents", "environment.json"),
        "utf8"
      )
    );
    assert.equal(envTemplate.schemaVersion, 1);
    assert.ok(fs.existsSync(path.join(ENGINE_ROOT, "templates", "project", "AGENTS.md")));
    assert.equal(
      fs.existsSync(path.join(ENGINE_ROOT, "templates", "project", "typescript-constitution.md")),
      false
    );
  });
});

describe("lib/paths.mjs", () => {
  it("resolves engineRoot and configRoot cleanly across explicit, demo, env, instance meta, and default", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-paths-test-"));
    try {
      const customCfg = path.join(tmp, "my-private-cfg");
      fs.mkdirSync(customCfg, { recursive: true });

      assert.equal(
        resolveEngineRoot({ env: {}, defaultRoot: ENGINE_ROOT }),
        ENGINE_ROOT
      );
      assert.equal(
        resolveEngineRoot({ env: { AGY_ENGINE_ROOT: customCfg }, defaultRoot: ENGINE_ROOT }),
        customCfg
      );

      // 1. Explicit configRoot wins over demo & env
      assert.equal(
        resolveConfigRoot({
          configRoot: customCfg,
          demo: true,
          env: { AGY_CONFIG_ROOT: "/ignored" },
          homeDir: tmp,
          engineRoot: ENGINE_ROOT,
        }),
        customCfg
      );

      // 2. --demo falls back to engineRoot/examples
      assert.equal(
        resolveConfigRoot({
          demo: true,
          env: { AGY_CONFIG_ROOT: customCfg },
          homeDir: tmp,
          engineRoot: ENGINE_ROOT,
        }),
        EXAMPLES_ROOT
      );

      // 3. AGY_CONFIG_ROOT env var
      assert.equal(
        resolveConfigRoot({
          env: { AGY_CONFIG_ROOT: customCfg },
          homeDir: tmp,
          engineRoot: ENGINE_ROOT,
        }),
        customCfg
      );

      // 4. Default ~/.antigravity-src/antigravity-config
      assert.equal(
        resolveConfigRoot({
          env: {},
          homeDir: tmp,
          engineRoot: ENGINE_ROOT,
        }),
        path.join(tmp, ".antigravity-src", "antigravity-config")
      );

      // 5. Fallback to .instance.json configRoot when enabled
      const instDir = path.join(tmp, ".gemini", "config");
      fs.mkdirSync(instDir, { recursive: true });
      fs.writeFileSync(
        path.join(instDir, ".instance.json"),
        JSON.stringify({ configRoot: customCfg })
      );
      assert.equal(
        resolveConfigRoot({
          env: {},
          homeDir: tmp,
          engineRoot: ENGINE_ROOT,
          fallbackToInstanceMeta: true,
        }),
        customCfg
      );

      // Fleet / remote-sync file resolvers fall back to *.example.json in examples/
      assert.equal(
        resolveFleetConfigPath(EXAMPLES_ROOT),
        path.join(EXAMPLES_ROOT, "fleet.example.json")
      );
      assert.equal(
        resolveRemoteSyncPath(EXAMPLES_ROOT),
        path.join(EXAMPLES_ROOT, "remote-sync.example.json")
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("lib/schema.mjs", () => {
  it("exports SCHEMA_VERSION = 1", () => {
    assert.equal(SCHEMA_VERSION, 1);
  });

  it("validateSnapshot accepts a valid snapshot and returns a cloned value", () => {
    const snapshot = makeValidSnapshot();
    const res = validateSnapshot(snapshot);
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.value, snapshot);
    assert.notEqual(res.value, snapshot);
  });

  it("validateSnapshot rejects malformed snapshots with clear errors", () => {
    assert.equal(validateSnapshot(null).ok, false);

    const invalid = makeValidSnapshot({
      schemaVersion: 2,
      reportedAt: "not-a-date",
      identity: { instanceId: "missing-slash", isolationType: "vm" },
      config: {
        behindCount: -1,
        dirty: "no",
        loadedRules: [{ name: "", trigger: "always_on", source: "base" }],
      },
      memory: { scope: "invalid-scope", fileCount: 1.5 },
      projects: [{ ...makeValidSnapshot().projects[0], profile: "unknown" }],
    });

    const res = validateSnapshot(invalid);
    assert.equal(res.ok, false);
    assert.equal(res.value, undefined);
    assert.ok(res.errors.some((e) => e.includes("schemaVersion")));
    assert.ok(res.errors.some((e) => e.includes("reportedAt")));
    assert.ok(res.errors.some((e) => e.includes("identity.instanceId")));
    assert.ok(res.errors.some((e) => e.includes("identity.isolationType")));
    assert.ok(res.errors.some((e) => e.includes("config.behindCount")));
    assert.ok(res.errors.some((e) => e.includes("memory.scope")));
    assert.ok(res.errors.some((e) => e.includes("projects[0].profile")));
  });

  it("validateProfile validates valid and invalid profiles", () => {
    const okProfile = {
      name: "custom",
      description: "Custom profile",
      memoryScope: "isolated",
      expectedPermission: "auto",
      allowedPlugins: ["fleet-dashboard"],
      forbiddenPlugins: ["gmail"],
      extraRules: [],
      extraSkills: [],
      excludedSkills: [],
    };
    assert.equal(validateProfile(okProfile).ok, true);

    const badProfile = {
      ...okProfile,
      name: "",
      memoryScope: "cloud",
      allowedPlugins: [123],
      forbiddenPlugins: "gmail",
    };
    const res = validateProfile(badProfile);
    assert.equal(res.ok, false);
    assert.ok(res.errors.length >= 4);
  });

  it("validateSnapshot accepts extended project registry fields and rejects unsafe settings or grants", () => {
    const valid = makeValidSnapshot({
      projects: [
        {
          ...makeValidSnapshot().projects[0],
          projectId: "5e35d458-144e-413c-99c7-a4ac99c37f09",
          source: "antigravity-local",
          folders: ["/workspaces/acme/web-app", "/workspaces/acme/design-tokens"],
          projectSettings: {
            autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
            sandboxMode: false,
            fileAccessPolicy: "AGENT_SETTING_POLICY_ALLOW",
          },
        },
        {
          ...makeValidSnapshot().projects[0],
          name: "acme/handbook",
          projectId: null,
          source: "remote-cloud",
          folders: [],
          projectSettings: null,
        },
      ],
    });
    const okRes = validateSnapshot(valid);
    assert.equal(okRes.ok, true, okRes.errors.join("; "));
    assert.ok(PROJECT_SOURCES.has("antigravity-local"));
    assert.ok(SAFE_PROJECT_SETTINGS_KEYS.has("autoExecutionPolicy"));

    const invalid = makeValidSnapshot({
      projects: [
        {
          ...makeValidSnapshot().projects[0],
          projectId: 123,
          source: "unknown-source",
          folders: [42],
          permissionGrants: { secret: "NEVER" },
          projectSettings: {
            autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
            permissionGrants: { secret: "LEAK" },
            sandboxMode: { nested: true },
          },
        },
      ],
    });
    const badRes = validateSnapshot(invalid);
    assert.equal(badRes.ok, false);
    assert.ok(badRes.errors.some((e) => e.includes("projectId")));
    assert.ok(badRes.errors.some((e) => e.includes("source")));
    assert.ok(badRes.errors.some((e) => e.includes("folders")));
    assert.ok(badRes.errors.some((e) => e.includes("permissionGrants is forbidden")));
    assert.ok(badRes.errors.some((e) => e.includes('disallowed key "permissionGrants"')));
    assert.ok(badRes.errors.some((e) => e.includes("projectSettings.sandboxMode")));
  });

  it("validateFleet accepts optional repos.engine and valid remoteProjects, and rejects malformed ones", () => {
    const validFleet = {
      schemaVersion: 1,
      repos: {
        engine: "bigsasi/antigravity-fleet",
        config: "your-org/your-config",
        memory: "your-org/your-memory",
      },
      hub: { serviceName: "agy-hub", port: 8787, fallbackUrls: [] },
      projectRoots: [],
      projectProfiles: { "acme/handbook": "docs-only" },
      remoteProjects: [
        {
          name: "acme/cloud-app",
          repos: ["acme/cloud-app"],
          driveResources: ["Design Spec Doc"],
          profile: "code-repo",
          notes: "Managed in Remote Agents",
        },
        { name: "MinimalRemote" },
      ],
      instances: {},
    };
    assert.equal(validateFleet(validFleet).ok, true);

    const badFleet = {
      ...validFleet,
      repos: { ...validFleet.repos, engine: "" },
      remoteProjects: [
        { name: "", repos: [""], driveResources: [123], profile: "bad", notes: 99 },
      ],
    };
    const badRes = validateFleet(badFleet);
    assert.equal(badRes.ok, false);
    assert.ok(badRes.errors.some((e) => e.includes("repos.engine")));
    assert.ok(badRes.errors.some((e) => e.includes("remoteProjects[0].name")));
    assert.ok(badRes.errors.some((e) => e.includes("remoteProjects[0].repos")));
    assert.ok(badRes.errors.some((e) => e.includes("remoteProjects[0].driveResources")));
    assert.ok(badRes.errors.some((e) => e.includes("remoteProjects[0].profile")));
    assert.ok(badRes.errors.some((e) => e.includes("remoteProjects[0].notes")));
  });

  it("validateFleet rejects invalid ports, instance keys, and project profiles", () => {
    const res = validateFleet({
      schemaVersion: 1,
      repos: { config: "acme/config", memory: "" },
      hub: { serviceName: "agy-hub", port: 70000, fallbackUrls: [] },
      projectRoots: ["~/Documents"],
      projectProfiles: { Demo: "bogus" },
      instances: { badkey: { host: "H", profile: "dev", isolationType: "native" } },
    });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("repos.memory")));
    assert.ok(res.errors.some((e) => e.includes("hub.port")));
    assert.ok(res.errors.some((e) => e.includes("projectProfiles.Demo")));
    assert.ok(res.errors.some((e) => e.includes("badkey")));
  });

  it("loadBaseInventory parses rules frontmatter, skills, and enabled hooks from temp dir", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-schema-test-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "base", "rules"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "base", "skills", "deploy-check"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "base", "skills", "plain-skill"), { recursive: true });

      fs.writeFileSync(
        path.join(tmpDir, "base", "rules", "alpha.md"),
        '---\nname: "alpha-rule"\ntrigger: model_decision\n---\n# Alpha\n'
      );
      fs.writeFileSync(path.join(tmpDir, "base", "rules", "beta.md"), "# No frontmatter\n");
      fs.writeFileSync(
        path.join(tmpDir, "base", "skills", "deploy-check", "SKILL.md"),
        "---\nname: deploy-check\n---\nInstructions\n"
      );
      fs.writeFileSync(
        path.join(tmpDir, "base", "skills", "plain-skill", "SKILL.md"),
        "# Plain skill\n"
      );
      fs.writeFileSync(
        path.join(tmpDir, "base", "hooks.json"),
        JSON.stringify({
          "lint-guard": {
            PostToolUse: [{ matcher: "run_command", hooks: [{ command: "echo ok" }] }],
          },
          "disabled-hook": {
            enabled: false,
            PreToolUse: [{ matcher: "*", hooks: [{ command: "echo no" }] }],
          },
        })
      );

      const inv = loadBaseInventory(tmpDir);
      assert.deepEqual(inv.rules, [
        { name: "alpha-rule", trigger: "model_decision", source: "base" },
        { name: "beta", trigger: "always_on", source: "base" },
      ]);
      assert.deepEqual(inv.skills, [
        { name: "deploy-check", source: "base" },
        { name: "plain-skill", source: "base" },
      ]);
      assert.deepEqual(inv.hooks, [{ name: "lint-guard", event: "PostToolUse" }]);
      assert.deepEqual(loadProfiles(tmpDir), {});
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("lib/policy.mjs", () => {
  const profiles = loadProfiles(EXAMPLES_ROOT);

  it("evaluateInstance returns ok with null fixCmd for compliant instance", () => {
    const snapshot = makeValidSnapshot();
    const res = evaluateInstance({
      snapshot,
      profile: profiles.personal,
      targetConfigSha: "abc1234",
      targetMemorySha: "mem5678",
    });
    assert.equal(res.status, "ok");
    assert.deepEqual(res.violations, []);
    assert.equal(res.fixCmd, null);
  });

  it("evaluateInstance warns on config behind/dirty and shared memory behind/dirty with split-repo fixCmd", () => {
    const snapshot = makeValidSnapshot({
      config: { behindCount: 2, dirty: true, appliedSha: "old111" },
      memory: { scope: "shared", behindCount: 1, dirty: true, repoSha: "oldmem" },
    });
    const res = evaluateInstance({
      snapshot,
      profile: profiles.personal,
      targetConfigSha: "new222",
      targetMemorySha: "newmem",
    });
    assert.equal(res.status, "warn");
    assert.ok(res.fixCmd && res.fixCmd.includes("antigravity-fleet/scripts/bootstrap.mjs"));
    assert.ok(res.fixCmd.includes("--config-root"));
    const fields = res.violations.map((v) => `${v.layer}:${v.field}:${v.severity}`);
    assert.ok(fields.includes("base:config.behindCount:warn"));
    assert.ok(fields.includes("base:config.appliedSha:warn"));
    assert.ok(fields.includes("base:config.dirty:warn"));
    assert.ok(fields.includes("memory:memory.behindCount:warn"));
    assert.ok(fields.includes("memory:memory.repoSha:warn"));
    assert.ok(fields.includes("memory:memory.dirty:warn"));
  });

  it("evaluateInstance does not warn on dirty/behind isolated memory", () => {
    const snapshot = makeValidSnapshot({
      identity: { profile: "dev", isolationType: "container" },
      config: { permissionPreset: "auto", plugins: ["fleet-dashboard"] },
      memory: { scope: "isolated", behindCount: 3, dirty: true, repoSha: null },
    });
    const res = evaluateInstance({
      snapshot,
      profile: profiles.dev,
      targetConfigSha: "abc1234",
      targetMemorySha: "mem5678",
    });
    assert.equal(res.status, "ok");
    assert.deepEqual(res.violations, []);
  });

  it("evaluateInstance flags err on memoryScope mismatch, permission mismatch, forbidden plugins, and failed hook tests", () => {
    const snapshot = makeValidSnapshot({
      identity: { profile: "sandbox", isolationType: "container" },
      config: {
        permissionPreset: "turbo",
        plugins: ["fleet-dashboard", "Gmail", "gdrive"],
        hookTestsPassed: false,
      },
      memory: { scope: "shared" },
    });
    const res = evaluateInstance({
      snapshot,
      profile: profiles.sandbox,
      targetConfigSha: "abc1234",
      targetMemorySha: "mem5678",
    });
    assert.equal(res.status, "err");
    assert.ok(res.fixCmd);
    assert.ok(res.violations.some((v) => v.layer === "base" && v.field === "config.hookTestsPassed" && v.severity === "err"));
    assert.ok(res.violations.some((v) => v.layer === "memory" && v.field === "memory.scope" && v.severity === "err"));
    assert.ok(res.violations.some((v) => v.layer === "local" && v.field === "config.permissionPreset" && v.severity === "err"));
    const pluginErrors = res.violations.filter((v) => v.layer === "local" && v.field === "config.plugins");
    assert.equal(pluginErrors.length, 2);
  });

  it("evaluateProject respects docs-only/ignore exemptions and checks code-repo compliance", () => {
    const docsProject = { name: "acme/handbook", profile: "docs-only", hasAgentsMd: false, hasEnvJson: false };
    assert.deepEqual(
      evaluateProject({ project: docsProject, mountedInstances: [{ instanceId: "a/b", status: "err" }] }),
      { status: "ok", issues: [] }
    );

    const ignoredProject = { name: "scratch", profile: "ignore", hasAgentsMd: false, hasEnvJson: false };
    assert.deepEqual(evaluateProject({ project: ignoredProject }), { status: "ok", issues: [] });

    const okCodeRepo = { name: "acme/web-app", profile: "code-repo", hasAgentsMd: true, hasEnvJson: true };
    assert.deepEqual(
      evaluateProject({ project: okCodeRepo, mountedInstances: [{ instanceId: "a/b", status: "ok" }] }),
      { status: "ok", issues: [] }
    );

    const missingFiles = { name: "acme/legacy-service", profile: "code-repo", hasAgentsMd: false, hasEnvJson: false };
    const warnRes = evaluateProject({ project: missingFiles });
    assert.equal(warnRes.status, "warn");
    assert.equal(warnRes.issues.length, 2);

    const errRes = evaluateProject({
      project: okCodeRepo,
      mountedInstances: [{ snapshot: { identity: { instanceId: "linux-srv/sandbox" } }, evaluation: { status: "err" } }],
    });
    assert.equal(errRes.status, "err");
    assert.ok(errRes.issues.some((i) => i.includes("linux-srv/sandbox")));
  });

  it("evaluateRemoteParity checks syncedConfigSha and baseSkills", () => {
    const okRes = evaluateRemoteParity({
      remoteSync: { syncedConfigSha: "sha1", syncedSkills: ["skill-a", "skill-b"] },
      targetConfigSha: "sha1",
      baseSkills: [{ name: "skill-a", source: "base" }, "skill-b"],
    });
    assert.deepEqual(okRes, { status: "ok", violations: [] });

    const driftRes = evaluateRemoteParity({
      remoteSync: { syncedConfigSha: "old", syncedSkills: ["skill-a"] },
      targetConfigSha: "sha1",
      baseSkills: [{ name: "skill-a", source: "base" }, { name: "skill-b", source: "base" }],
    });
    assert.equal(driftRes.status, "warn");
    assert.equal(driftRes.violations.length, 2);
    assert.ok(driftRes.violations.some((v) => v.field === "remoteSync.syncedConfigSha"));
    assert.ok(driftRes.violations.some((v) => v.field === "remoteSync.syncedSkills" && v.expected === "skill-b"));

    assert.equal(evaluateRemoteParity({ remoteSync: null, targetConfigSha: "sha1" }).status, "warn");
  });
});

describe("lib/discover-hub.mjs", () => {
  it("readTailscaleStatus parses Tailscale JSON and never throws on errors", () => {
    const sample = JSON.stringify({
      Self: { HostName: "workstation", DNSName: "workstation.example.ts.net.", OS: "linux", Online: true },
      CurrentTailnet: { MagicDNSSuffix: "example.ts.net" },
      Peer: {
        key1: {
          HostName: "linux-srv",
          DNSName: "linux-srv.example.ts.net.",
          OS: "linux",
          Online: true,
          Tags: ["tag:agy-hub"],
        },
        key2: {
          HostName: "laptop",
          DNSName: "laptop.example.ts.net.",
          OS: "macos",
          Online: false,
        },
      },
    });

    const status = readTailscaleStatus(() => sample);
    assert.equal(status.selfHost, "workstation");
    assert.equal(status.selfDns, "workstation.example.ts.net");
    assert.equal(status.tailnetSuffix, "example.ts.net");
    assert.equal(status.peers.length, 2);
    assert.deepEqual(status.peers[0], {
      host: "linux-srv",
      dns: "linux-srv.example.ts.net",
      os: "linux",
      online: true,
      tags: ["tag:agy-hub"],
    });

    const failed = readTailscaleStatus(() => {
      throw new Error("tailscale missing");
    });
    assert.deepEqual(failed, { selfHost: null, selfDns: null, tailnetSuffix: null, peers: [] });
  });

  it("discoverHub resolves tier 1 (env.AGY_HUB_URL)", async () => {
    const res = await discoverHub({
      env: { AGY_HUB_URL: "http://127.0.0.1:8787/" },
      fetchImpl: async (url) => {
        assert.equal(url, "http://127.0.0.1:8787/api/health");
        return makeJsonResponse({ ok: true, activeHost: "workstation" });
      },
    });
    assert.equal(res.url, "http://127.0.0.1:8787");
    assert.equal(res.method, "env");
    assert.equal(res.activeHost, "workstation");
    assert.deepEqual(res.checked, [{ url: "http://127.0.0.1:8787", ok: true }]);
  });

  it("discoverHub resolves tier 2 (MagicDNS)", async () => {
    const execTailscale = () => ({
      Self: { HostName: "workstation", DNSName: "workstation.example.ts.net." },
      MagicDNSSuffix: "example.ts.net",
      Peer: {},
    });
    const res = await discoverHub({
      env: {},
      fleetConfig: { hub: { serviceName: "agy-hub", port: 8787, fallbackUrls: [] } },
      execTailscale,
      fetchImpl: async (url) => {
        if (url === "https://agy-hub.example.ts.net/api/health") {
          return makeJsonResponse({ ok: true, activeHost: "linux-srv" });
        }
        throw new Error("unexpected url");
      },
    });
    assert.equal(res.url, "https://agy-hub.example.ts.net");
    assert.equal(res.method, "magicdns");
    assert.equal(res.tailnetSuffix, "example.ts.net");
    assert.equal(res.activeHost, "linux-srv");
  });

  it("discoverHub resolves tier 3 (online Tailscale peer by tag or name) and skips offline peers", async () => {
    const execTailscale = () => ({
      Self: { HostName: "workstation", DNSName: "workstation.example.ts.net." },
      MagicDNSSuffix: "example.ts.net",
      Peer: {
        offlinePeer: {
          HostName: "agy-hub-old",
          DNSName: "agy-hub-old.example.ts.net.",
          Online: false,
          Tags: ["tag:agy-hub"],
        },
        taggedPeer: {
          HostName: "linux-srv",
          DNSName: "linux-srv.example.ts.net.",
          Online: true,
          Tags: ["tag:agy-hub"],
        },
      },
    });

    const res = await discoverHub({
      env: {},
      fleetConfig: { hub: { serviceName: "agy-hub", port: 8787, fallbackUrls: [] } },
      execTailscale,
      fetchImpl: async (url) => {
        if (url === "http://linux-srv.example.ts.net:8787/api/health") {
          return makeJsonResponse({ ok: true, activeHost: "linux-srv" });
        }
        return makeJsonResponse({}, { ok: false, status: 503 });
      },
    });

    assert.equal(res.url, "http://linux-srv.example.ts.net:8787");
    assert.equal(res.method, "tailscale-peer");
    assert.equal(res.activeHost, "linux-srv");
    assert.ok(!res.checked.some((c) => c.url.includes("agy-hub-old")));

    const byName = await discoverHub({
      env: {},
      execTailscale: () => ({
        Self: { HostName: "workstation", DNSName: "workstation.example.ts.net." },
        MagicDNSSuffix: "example.ts.net",
        Peer: {
          namedPeer: {
            HostName: "agy-hub-eu",
            DNSName: "agy-hub-eu.example.ts.net.",
            Online: true,
            Tags: [],
          },
        },
      }),
      fetchImpl: async (url) => {
        if (url === "https://agy-hub-eu.example.ts.net/api/health") {
          return makeJsonResponse({ ok: true, activeHost: "agy-hub-eu" });
        }
        return makeJsonResponse({}, { ok: false, status: 404 });
      },
    });
    assert.equal(byName.url, "https://agy-hub-eu.example.ts.net");
    assert.equal(byName.method, "tailscale-peer");
    assert.equal(byName.activeHost, "agy-hub-eu");
  });

  it("discoverHub resolves tier 4 (fallbackUrls) and returns method none when all fail", async () => {
    const execTailscale = () => {
      throw new Error("no tailscale");
    };

    const okFallback = await discoverHub({
      env: {},
      fleetConfig: { hub: { serviceName: "agy-hub", port: 8787, fallbackUrls: ["http://127.0.0.1:9999"] } },
      execTailscale,
      fetchImpl: async (url) => {
        if (url === "http://127.0.0.1:9999/api/health") {
          return makeJsonResponse({ ok: true, activeHost: "fallback-host" });
        }
        throw new Error("down");
      },
    });
    assert.equal(okFallback.url, "http://127.0.0.1:9999");
    assert.equal(okFallback.method, "fallback");
    assert.equal(okFallback.activeHost, "fallback-host");

    const noneRes = await discoverHub({
      env: {},
      fleetConfig: { hub: { serviceName: "agy-hub", port: 8787, fallbackUrls: ["http://127.0.0.1:9999"] } },
      execTailscale,
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    assert.equal(noneRes.url, null);
    assert.equal(noneRes.method, "none");
    assert.equal(noneRes.activeHost, null);
    assert.equal(noneRes.checked.length, 1);
    assert.equal(noneRes.checked[0].ok, false);
    assert.match(noneRes.checked[0].error, /ECONNREFUSED/);
  });

  it("discoverHub aborts slow health probes using timeoutMs", async () => {
    const res = await discoverHub({
      env: { AGY_HUB_URL: "http://127.0.0.1:12345" },
      execTailscale: () => null,
      timeoutMs: 30,
      fetchImpl: (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });
    assert.equal(res.url, null);
    assert.equal(res.method, "none");
    assert.match(res.checked[0].error, /timeout/i);
  });
});

describe("lib/antigravity-projects.mjs", () => {
  it("normalizeGitRemote strips credentials/userinfo, supports SCP SSH, and falls back to local-only", () => {
    assert.equal(normalizeGitRemote("https://github.com/acme/web-app.git"), "acme/web-app");
    assert.equal(normalizeGitRemote("https://demo_token_xyz@github.com/acme/web-app.git"), "acme/web-app");
    assert.equal(normalizeGitRemote("https://user:demo_pass@git.example.com/acme/api-service/"), "acme/api-service");
    assert.equal(normalizeGitRemote("ssh://git@github.com/acme/web-app.git"), "acme/web-app");
    assert.equal(normalizeGitRemote("git@github.com:acme/web-app.git"), "acme/web-app");
    assert.equal(normalizeGitRemote("https://demo_token@host.example.com/single"), "local-only");
    assert.equal(normalizeGitRemote("file:///C:/Users/demo/repo"), "local-only");
    assert.equal(normalizeGitRemote("C:/Users/demo/repo"), "local-only");
    assert.equal(normalizeGitRemote("/local/path/repo"), "local-only");
    assert.equal(normalizeGitRemote(""), "local-only");
    assert.equal(normalizeGitRemote(null), "local-only");
  });

  it("decodeFolderUri handles Windows encoded/plain URIs, POSIX URIs, and invalid inputs without throwing", () => {
    assert.equal(
      decodeFolderUri("file:///c%3A/Users/demo/handbook"),
      "C:\\Users\\demo\\handbook"
    );
    assert.equal(
      decodeFolderUri("file:///C:/Users/demo/My%20Docs/"),
      "C:\\Users\\demo\\My Docs"
    );
    assert.equal(
      decodeFolderUri("file:///home/agent/work/my%20app"),
      "/home/agent/work/my app"
    );
    assert.equal(decodeFolderUri("https://example.com/foo"), "");
    assert.equal(decodeFolderUri("not-a-uri"), "");
    assert.equal(decodeFolderUri(""), "");
    assert.equal(decodeFolderUri(null), "");
  });

  it("extractSafeProjectSettings allowlists safe keys and strips unknown/secret fields", () => {
    assert.equal(extractSafeProjectSettings({}), null);
    assert.equal(extractSafeProjectSettings(null), null);
    assert.deepEqual(
      extractSafeProjectSettings({
        fileAccessPolicy: "AGENT_SETTING_POLICY_ALLOW",
        sandboxMode: false,
        autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
        permissionGrants: { token: "SECRET_GRANT_NEVER" },
        oauthToken: "SECRET_OAUTH_NEVER",
        nestedEvil: { a: 1 },
      }),
      {
        autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
        sandboxMode: false,
        fileAccessPolicy: "AGENT_SETTING_POLICY_ALLOW",
      }
    );
  });

  it("readAntigravityProjects reads ~/.gemini/config/projects/*.json, skips internal entries, aggregates multi-folder repos, and never emits permissionGrants", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-proj-reg-"));
    try {
      const projectsDir = path.join(tmpHome, ".gemini", "config", "projects");
      fs.mkdirSync(projectsDir, { recursive: true });

      const appFolderA = path.join(tmpHome, "code", "multi-a");
      const appFolderB = path.join(tmpHome, "code", "multi-b");
      const docsFolder = path.join(tmpHome, "notes", "TeamDocs");
      const makeFolder = path.join(tmpHome, "tools", "MakeTool");

      fs.mkdirSync(path.join(appFolderA, ".git"), { recursive: true });
      fs.mkdirSync(path.join(appFolderA, ".agents", "rules"), { recursive: true });
      fs.writeFileSync(path.join(appFolderA, "AGENTS.md"), "# Multi\n");
      fs.writeFileSync(path.join(appFolderA, ".agents", "rules", "a.md"), "# Rule A\n");
      fs.writeFileSync(path.join(appFolderA, "go.mod"), "module example.com/a\n");

      fs.mkdirSync(path.join(appFolderB, ".agents", "rules"), { recursive: true });
      fs.mkdirSync(path.join(appFolderB, ".agents", "skills", "deploy"), { recursive: true });
      fs.writeFileSync(path.join(appFolderB, ".agents", "environment.json"), "{}");
      fs.writeFileSync(path.join(appFolderB, ".agents", "rules", "a.md"), "# Dup Rule A\n");
      fs.writeFileSync(path.join(appFolderB, ".agents", "rules", "b.md"), "# Rule B\n");
      fs.writeFileSync(path.join(appFolderB, ".agents", "skills", "deploy", "SKILL.md"), "# Deploy\n");
      fs.writeFileSync(
        path.join(appFolderB, "package.json"),
        JSON.stringify({ devDependencies: { typescript: "^5.0.0", eslint: "^9.0.0" } })
      );

      fs.mkdirSync(docsFolder, { recursive: true });
      fs.writeFileSync(path.join(docsFolder, "README.md"), "# Docs\n");

      fs.mkdirSync(makeFolder, { recursive: true });
      fs.writeFileSync(path.join(makeFolder, "Makefile"), "all:\n\techo hi\n");

      const toFileUri = (p) => {
        const normalized = p.replace(/\\/g, "/");
        if (/^[a-zA-Z]:\//.test(normalized)) {
          return `file:///${normalized[0].toLowerCase()}%3A${normalized.slice(2)}`;
        }
        return `file://${normalized}`;
      };

      fs.writeFileSync(
        path.join(projectsDir, "1111-multi.json"),
        JSON.stringify({
          id: "1111-multi",
          name: "MultiApp",
          projectResources: {
            resources: [
              { folderUri: toFileUri(appFolderA) },
              { folderUri: toFileUri(appFolderB) },
            ],
          },
          permissionGrants: { terminalAllow: ["CANARY_PERMISSION_GRANT_SECRET"] },
          settings: {
            fileAccessPolicy: "AGENT_SETTING_POLICY_ALLOW",
            sandboxMode: false,
            autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
            secretSetting: "CANARY_SECRET_SETTING",
          },
        })
      );

      fs.writeFileSync(
        path.join(projectsDir, "2222-docs.json"),
        JSON.stringify({
          id: "2222-docs",
          name: "TeamDocs",
          projectResources: { resources: [{ folderUri: toFileUri(docsFolder) }] },
          settings: {},
        })
      );

      fs.writeFileSync(
        path.join(projectsDir, "3333-make.json"),
        JSON.stringify({
          id: "3333-make",
          name: "MakeTool",
          projectResources: { resources: [{ folderUri: toFileUri(makeFolder) }] },
          settings: {},
        })
      );

      fs.writeFileSync(
        path.join(projectsDir, "4444-sidecar.json"),
        JSON.stringify({
          id: "4444-sidecar",
          name: "swarm/swarm_board",
          sidecar: { sidecarId: "swarm/swarm_board" },
          projectResources: {},
          settings: { artifactReviewMode: "ARTIFACT_REVIEW_MODE_TURBO" },
        })
      );

      fs.writeFileSync(
        path.join(projectsDir, "outside-of-project.json"),
        JSON.stringify({
          id: "outside-of-project",
          name: "Outside of Project",
        })
      );

      fs.writeFileSync(path.join(projectsDir, "broken.json"), "{not-json");

      const fakeExecGit = (cwd, args) => {
        if (cwd.toLowerCase() === appFolderA.toLowerCase()) {
          if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return appFolderA;
          if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "main\n";
          if (args[0] === "status") return " M main.go\n";
          if (args[0] === "remote") return "https://canary_tok_demo@github.com/acme/multi-app.git\n";
        }
        return null;
      };

      const localProjects = readAntigravityProjects({
        homeDir: tmpHome,
        fleetConfig: { projectProfiles: { MakeTool: "docs-only" } },
        isolationType: "native",
        execGit: fakeExecGit,
      });

      assert.deepEqual(
        localProjects.map((p) => p.name),
        ["MakeTool", "MultiApp", "TeamDocs"]
      );

      const serialized = JSON.stringify(localProjects);
      assert.equal(serialized.includes("CANARY_PERMISSION_GRANT_SECRET"), false);
      assert.equal(serialized.includes("CANARY_SECRET_SETTING"), false);
      assert.equal(serialized.includes("canary_tok_demo"), false);
      assert.equal(serialized.includes("permissionGrants"), false);

      const multi = localProjects.find((p) => p.name === "MultiApp");
      assert.equal(multi.projectId, "1111-multi");
      assert.equal(multi.source, "antigravity-local");
      assert.equal(multi.repo, "acme/multi-app");
      assert.equal(multi.branch, "main");
      assert.equal(multi.dirty, true);
      assert.equal(multi.profile, "code-repo");
      assert.equal(multi.folders.length, 2);
      assert.equal(multi.localPath, multi.folders[0]);
      assert.equal(multi.hasAgentsMd, true);
      assert.equal(multi.hasEnvJson, true);
      assert.deepEqual(multi.rulesFiles, ["a.md", "b.md"]);
      assert.deepEqual(multi.skillsFiles, ["deploy"]);
      assert.equal(multi.stack, "Go, TypeScript / Node.js");
      assert.deepEqual(multi.detectedLinters, ["eslint", "tsc"]);
      assert.deepEqual(multi.projectSettings, {
        autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
        sandboxMode: false,
        fileAccessPolicy: "AGENT_SETTING_POLICY_ALLOW",
      });

      const teamDocs = localProjects.find((p) => p.name === "TeamDocs");
      assert.equal(teamDocs.profile, "docs-only");
      assert.equal(teamDocs.projectSettings, null);

      const makeTool = localProjects.find((p) => p.name === "MakeTool");
      assert.equal(makeTool.profile, "docs-only");

      const hostProjects = readAntigravityProjects({
        homeDir: tmpHome,
        fleetConfig: null,
        isolationType: "container",
        execGit: fakeExecGit,
      });
      const hostMake = hostProjects.find((p) => p.name === "MakeTool");
      assert.equal(hostMake.profile, "code-repo");
      assert.equal(hostMake.source, "antigravity-host");
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("buildRemoteProjects creates remote-cloud entries enriched case-insensitively from githubRepos", () => {
    const fleetConfig = {
      remoteProjects: [
        {
          name: "CloudBackend",
          repos: ["Acme/Api-Service", "acme/shared-lib"],
          driveResources: ["Architecture RFC"],
          notes: "Primary cloud workspace",
        },
        {
          name: "TeamHandbook",
          driveResources: ["Handbook Doc"],
          notes: "Docs only",
        },
      ],
    };

    const githubRepos = [
      {
        name: "api-service",
        repo: "acme/api-service",
        defaultBranch: "main",
        url: "https://github.com/acme/api-service",
        stack: "TypeScript",
        hasAgentsMd: true,
        rulesFiles: ["api.md"],
        skillsFiles: ["release"],
        hasEnvJson: true,
        hasSkipVerify: false,
        detectedLinters: ["biome"],
      },
      {
        name: "shared-lib",
        repo: "ACME/SHARED-LIB",
        defaultBranch: "main",
        url: "https://github.com/ACME/SHARED-LIB",
        stack: "Go",
        hasAgentsMd: false,
        rulesFiles: ["go.md", "api.md"],
        skillsFiles: [],
        hasEnvJson: false,
        hasSkipVerify: false,
        detectedLinters: ["golangci-lint"],
      },
    ];

    const remotes = buildRemoteProjects({ fleetConfig, githubRepos });
    assert.deepEqual(
      remotes.map((p) => p.name),
      ["CloudBackend", "TeamHandbook"]
    );

    const backend = remotes[0];
    assert.equal(backend.source, "remote-cloud");
    assert.equal(backend.projectId, null);
    assert.equal(backend.repo, "Acme/Api-Service");
    assert.deepEqual(backend.repos, ["Acme/Api-Service", "acme/shared-lib"]);
    assert.equal(backend.profile, "code-repo");
    assert.equal(backend.hasAgentsMd, true);
    assert.equal(backend.hasEnvJson, true);
    assert.deepEqual(backend.rulesFiles, ["api.md", "go.md"]);
    assert.deepEqual(backend.skillsFiles, ["release"]);
    assert.deepEqual(backend.detectedLinters, ["biome", "golangci-lint"]);
    assert.equal(backend.stack, "TypeScript, Go");
    assert.equal(backend.branch, "main");
    assert.deepEqual(backend.driveResources, ["Architecture RFC"]);
    assert.equal(backend.projectSettings, null);

    const handbook = remotes[1];
    assert.equal(handbook.source, "remote-cloud");
    assert.equal(handbook.repo, "local-only");
    assert.equal(handbook.profile, "docs-only");
    assert.equal(handbook.stack, "Google Drive / Docs");
    assert.equal(handbook.hasAgentsMd, false);
  });
});
