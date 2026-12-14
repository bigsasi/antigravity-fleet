import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { clearGitHubScanCache } from '../hub/github-scanner.mjs';
import { createHubServer } from '../hub/server.mjs';
import { launchBrowser } from './helpers/cdp-browser.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENGINE_ROOT = path.resolve(__dirname, '..');
const BOOTSTRAP_SCRIPT = path.join(ENGINE_ROOT, 'scripts', 'bootstrap.mjs');
const AUDIT_SCRIPT = path.join(ENGINE_ROOT, 'scripts', 'audit.mjs');

const CONFIG_SECRET_CANARY = 'CANARY_SECRET_DO_NOT_LEAK';
const GRANT_SECRET_CANARY = 'GRANT_CANARY_DO_NOT_LEAK';

const AGY_ENV_KEYS = [
  'AGY_ENGINE_ROOT',
  'AGY_CONFIG_ROOT',
  'AGY_HUB_URL',
  'AGY_HUB_HOST',
  'AGY_HUB_PORT',
  'AGY_HUB_DATA_DIR',
  'AGY_HOME_DIR',
  'AGY_MEMORY_DIR',
  'AGY_MEMORY_SCOPE',
  'AGY_PROFILE',
  'AGY_ISOLATION',
  'AGY_INSTANCE_ID',
  'AGY_REPORT_TOKEN',
  'AGY_REPORT_TOKENS',
  'AGY_GITHUB_OWNER',
  'FLEET_APP_HTML',
];

function createCleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of AGY_ENV_KEYS) {
    delete env[key];
  }
  return { ...env, ...overrides };
}

function runGit(repoDir, args) {
  return execFileSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function initGitRepoAndCommit(repoDir, message, remoteUrl = null) {
  runGit(repoDir, ['init']);
  if (remoteUrl) {
    runGit(repoDir, ['remote', 'add', 'origin', remoteUrl]);
  }
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, [
    '-c',
    'user.name=Demo User',
    '-c',
    'user.email=demo@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    message,
  ]);
  return runGit(repoDir, ['rev-parse', '--short', 'HEAD']);
}

function createStdioMcpClient(serverScriptPath, env) {
  const child = spawn(process.execPath, [serverScriptPath], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let nextId = 1;
  let buffer = '';
  const pending = new Map();
  const stderrChunks = [];

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk);
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`MCP JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      }
    }
  });

  child.on('exit', (code) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(
        new Error(
          `Bootstrapped MCP server exited early (code=${code}).\nstderr:\n${stderrChunks.join('')}`
        )
      );
    }
    pending.clear();
  });

  function request(method, params = {}, timeoutMs = 15_000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for MCP ${method}.\nstderr:\n${stderrChunks.join('')}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async function close() {
    if (child.exitCode !== null || child.killed) return;
    child.stdin.end();
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
  }

  return { request, notify, close, getStderr: () => stderrChunks.join('') };
}

function assertNoSecretCanaries(payload, label) {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const forbidden of [
    CONFIG_SECRET_CANARY,
    GRANT_SECRET_CANARY,
    'unsafeSecretSetting',
    'globalPermissionGrants',
    'permissionGrants',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `${label} must NEVER contain "${forbidden}"`
    );
  }
}

describe('full cross-component pipeline E2E (bootstrap -> hub -> audit --push -> MCP stdio -> real Chrome)', () => {
  it('runs the complete isolated chain end-to-end with zero secret leaks and zero browser errors', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-pipeline-'));
    const tmpCfg = path.join(tmpRoot, 'antigravity-config');
    const tmpMem = path.join(tmpRoot, 'memory');
    const tmpHome = path.join(tmpRoot, 'home');
    const tmpHubData = path.join(tmpRoot, 'hub-data');

    let hub = null;
    let mcpClient = null;
    let browser = null;

    try {
      // -------------------------------------------------------------------
      // (a) Build isolated synthetic temp config repo, memory repo, and $HOME
      // -------------------------------------------------------------------
      fs.mkdirSync(path.join(tmpCfg, 'base', 'rules'), { recursive: true });
      fs.mkdirSync(path.join(tmpCfg, 'profiles', 'dev'), { recursive: true });
      fs.mkdirSync(tmpMem, { recursive: true });
      fs.mkdirSync(tmpHubData, { recursive: true });

      fs.writeFileSync(
        path.join(tmpCfg, 'fleet.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            repos: {
              engine: 'bigsasi/antigravity-fleet',
              config: 'acme/antigravity-config',
              memory: 'acme/antigravity-memory',
            },
            hub: {
              serviceName: 'agy-hub',
              port: 8787,
              fallbackUrls: [],
            },
            projectRoots: [],
            projectProfiles: {
              'acme-handbook': 'docs-only',
            },
            remoteProjects: [],
            instances: {
              'workstation/dev': {
                host: 'workstation',
                profile: 'dev',
                isolationType: 'container',
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      fs.writeFileSync(
        path.join(tmpCfg, 'base', 'rules', 'core.md'),
        '---\nname: core\ntrigger: always_on\n---\n\n# Core Principles\nKeep diffs clean and tested.\n',
        'utf8'
      );

      fs.writeFileSync(
        path.join(tmpCfg, 'base', 'hooks.json'),
        JSON.stringify(
          {
            'safety-guard': {
              PreToolUse: [
                {
                  matcher: 'run_command',
                  hooks: [{ type: 'command', command: 'echo ok' }],
                },
              ],
            },
          },
          null,
          2
        ),
        'utf8'
      );

      fs.writeFileSync(
        path.join(tmpCfg, 'profiles', 'dev', 'profile.json'),
        JSON.stringify(
          {
            name: 'dev',
            description: 'Synthetic dev profile forbidding gmail and expecting auto permissions.',
            memoryScope: 'isolated',
            expectedPermission: 'auto',
            allowedPlugins: null,
            forbiddenPlugins: ['gmail', 'gcalendar'],
            extraRules: [],
            extraSkills: [],
            excludedSkills: [],
          },
          null,
          2
        ),
        'utf8'
      );

      const configSha = initGitRepoAndCommit(tmpCfg, 'init synthetic config repo');
      assert.match(configSha, /^[0-9a-f]{7,}$/i, 'Config repo must have a real git SHA');

      fs.writeFileSync(
        path.join(tmpMem, 'preferences.md'),
        '# Preferences\nPrefer minimal zero-dependency implementations.\n',
        'utf8'
      );
      const memorySha = initGitRepoAndCommit(tmpMem, 'init synthetic memory repo');
      assert.match(memorySha, /^[0-9a-f]{7,}$/i, 'Memory repo must have a real git SHA');

      // Seed temp $HOME/.gemini/config with config.json (violation + secret canary) and projects/*.json
      const geminiConfigDir = path.join(tmpHome, '.gemini', 'config');
      const projectsRegDir = path.join(geminiConfigDir, 'projects');
      fs.mkdirSync(projectsRegDir, { recursive: true });

      const originalConfigJson = JSON.stringify(
        {
          userSettings: {
            permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO',
            globalPermissionGrants: {
              shell: CONFIG_SECRET_CANARY,
            },
          },
          globalPermissionGrants: {
            rootGrant: CONFIG_SECRET_CANARY,
          },
          plugins: {
            gmail: { enabled: true },
          },
        },
        null,
        2
      );
      const configJsonPath = path.join(geminiConfigDir, 'config.json');
      fs.writeFileSync(configJsonPath, originalConfigJson, 'utf8');

      // Project 1: code-repo with AGENTS.md, .agents/rules, .agents/environment.json, safe settings + canary grant
      const codeRepoDir = path.join(tmpHome, 'workspaces', 'acme-web-app');
      fs.mkdirSync(path.join(codeRepoDir, '.agents', 'rules'), { recursive: true });
      fs.writeFileSync(path.join(codeRepoDir, 'AGENTS.md'), '# Acme Web App\n', 'utf8');
      fs.writeFileSync(
        path.join(codeRepoDir, '.agents', 'rules', 'api-contracts.md'),
        '# API Contracts\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(codeRepoDir, '.agents', 'environment.json'),
        JSON.stringify({ setup: 'npm ci', test: 'npm test' }, null, 2),
        'utf8'
      );
      fs.writeFileSync(
        path.join(codeRepoDir, 'package.json'),
        JSON.stringify({ name: 'acme-web-app', devDependencies: { typescript: '^5.0.0' } }, null, 2),
        'utf8'
      );
      fs.writeFileSync(path.join(codeRepoDir, 'tsconfig.json'), '{}\n', 'utf8');
      initGitRepoAndCommit(codeRepoDir, 'init synthetic web app', 'https://github.com/acme/web-app.git');

      // Project 2: docs-only project
      const docsRepoDir = path.join(tmpHome, 'workspaces', 'acme-handbook');
      fs.mkdirSync(docsRepoDir, { recursive: true });
      fs.writeFileSync(path.join(docsRepoDir, 'README.md'), '# Acme Engineering Handbook\n', 'utf8');

      fs.writeFileSync(
        path.join(projectsRegDir, 'acme-web-app.json'),
        JSON.stringify(
          {
            id: 'proj-acme-web-app',
            name: 'acme-web-app',
            projectResources: {
              resources: [{ folderUri: pathToFileURL(codeRepoDir).href }],
            },
            settings: {
              autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER',
              sandboxMode: false,
              fileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW',
              unsafeSecretSetting: GRANT_SECRET_CANARY,
            },
            permissionGrants: {
              exec: GRANT_SECRET_CANARY,
            },
          },
          null,
          2
        ),
        'utf8'
      );

      fs.writeFileSync(
        path.join(projectsRegDir, 'acme-handbook.json'),
        JSON.stringify(
          {
            id: 'proj-acme-handbook',
            name: 'acme-handbook',
            projectResources: {
              resources: [{ folderUri: pathToFileURL(docsRepoDir).href }],
            },
          },
          null,
          2
        ),
        'utf8'
      );

      // Must be skipped: internal sidecar project
      fs.writeFileSync(
        path.join(projectsRegDir, 'sidecar-board.json'),
        JSON.stringify(
          {
            id: 'sidecar-board-1',
            name: 'swarm/sidecar-board',
            sidecar: true,
            projectResources: {
              resources: [{ folderUri: pathToFileURL(tmpHome).href }],
            },
          },
          null,
          2
        ),
        'utf8'
      );

      // Must be skipped: outside-of-project entry
      fs.writeFileSync(
        path.join(projectsRegDir, 'outside-of-project.json'),
        JSON.stringify(
          {
            id: 'outside-of-project',
            name: 'Outside of Project',
            projectResources: { resources: [] },
          },
          null,
          2
        ),
        'utf8'
      );

      // -------------------------------------------------------------------
      // (b) Run real scripts/bootstrap.mjs against temp $HOME + temp config repo
      // -------------------------------------------------------------------
      const bootstrapOut = execFileSync(
        process.execPath,
        [
          BOOTSTRAP_SCRIPT,
          '--config-root',
          tmpCfg,
          '--home',
          tmpHome,
          '--memory-dir',
          tmpMem,
          '--instance',
          'workstation/dev',
          '--profile',
          'dev',
          '--isolation',
          'container',
        ],
        {
          cwd: ENGINE_ROOT,
          env: createCleanEnv(),
          encoding: 'utf8',
          windowsHide: true,
        }
      );
      assert.match(bootstrapOut, /Bootstrapped workstation\/dev/);

      const instanceMeta = JSON.parse(
        fs.readFileSync(path.join(geminiConfigDir, '.instance.json'), 'utf8')
      );
      assert.equal(instanceMeta.instanceId, 'workstation/dev');
      assert.equal(instanceMeta.profile, 'dev');
      assert.equal(instanceMeta.isolationType, 'container');
      assert.equal(instanceMeta.memoryScope, 'isolated');
      assert.equal(instanceMeta.appliedSha, configSha);
      assert.equal(path.resolve(instanceMeta.configRoot), path.resolve(tmpCfg));
      assert.equal(path.resolve(instanceMeta.engineRoot), path.resolve(ENGINE_ROOT));

      const installedPluginDir = path.join(geminiConfigDir, 'plugins', 'fleet-dashboard');
      const installedServerPath = path.join(installedPluginDir, 'bin', 'server.mjs');
      const runtimePathsFile = path.join(installedPluginDir, 'runtime-paths.json');
      assert.equal(fs.existsSync(path.join(installedPluginDir, 'plugin.json')), true);
      assert.equal(fs.existsSync(installedServerPath), true);
      assert.equal(fs.existsSync(path.join(installedPluginDir, 'app', 'index.html')), true);
      assert.equal(fs.existsSync(runtimePathsFile), true);

      const runtimePaths = JSON.parse(fs.readFileSync(runtimePathsFile, 'utf8'));
      assert.equal(path.resolve(runtimePaths.engineRoot), path.resolve(ENGINE_ROOT));
      assert.equal(path.resolve(runtimePaths.configRoot), path.resolve(tmpCfg));

      // Verify bootstrap left user config.json byte-for-byte untouched.
      assert.equal(
        fs.readFileSync(configJsonPath, 'utf8'),
        originalConfigJson,
        'bootstrap.mjs must NEVER modify local config.json'
      );

      // -------------------------------------------------------------------
      // (c) Start real hub/server.mjs on port 0 pointed at temp config repo
      // -------------------------------------------------------------------
      clearGitHubScanCache();
      hub = createHubServer({
        engineRoot: ENGINE_ROOT,
        configRoot: tmpCfg,
        dataDir: tmpHubData,
        memoryDir: tmpMem,
        host: '127.0.0.1',
        port: 0,
        hostname: 'linux-srv',
        execTailscale: () => '',
        execGh: async () => '[]',
      });
      const { url: hubUrl } = await hub.start();

      // -------------------------------------------------------------------
      // (d) Run real scripts/audit.mjs --push against the live Hub
      //     (async execFile so the in-process Hub event loop handles POST /api/report)
      // -------------------------------------------------------------------
      const { stdout: auditOut } = await execFileAsync(
        process.execPath,
        [
          AUDIT_SCRIPT,
          '--push',
          '--hub-url',
          hubUrl,
          '--config-root',
          tmpCfg,
          '--home',
          tmpHome,
          '--memory-dir',
          tmpMem,
        ],
        {
          cwd: ENGINE_ROOT,
          env: createCleanEnv(),
          encoding: 'utf8',
          windowsHide: true,
        }
      );
      assert.match(auditOut, /Reported workstation\/dev/);

      // Check Hub REST API responses directly for correctness + zero canary leakage.
      const [healthRaw, fleetRaw, projectsRaw] = await Promise.all([
        fetch(`${hubUrl}/api/health`).then((r) => {
          assert.equal(r.status, 200);
          return r.text();
        }),
        fetch(`${hubUrl}/api/fleet`).then((r) => {
          assert.equal(r.status, 200);
          return r.text();
        }),
        fetch(`${hubUrl}/api/projects`).then((r) => {
          assert.equal(r.status, 200);
          return r.text();
        }),
      ]);

      assertNoSecretCanaries(healthRaw, 'Hub GET /api/health');
      assertNoSecretCanaries(fleetRaw, 'Hub GET /api/fleet');
      assertNoSecretCanaries(projectsRaw, 'Hub GET /api/projects');

      const healthJson = JSON.parse(healthRaw);
      const fleetJson = JSON.parse(fleetRaw);
      const projectsJson = JSON.parse(projectsRaw);
      assert.equal(healthJson.targetConfigSha, configSha);
      assert.equal(healthJson.targetMemorySha, memorySha);
      assert.equal(fleetJson.instances.length, 1);
      assert.equal(projectsJson.projects.length, 2);

      // -------------------------------------------------------------------
      // (e) Spawn bootstrapped MCP plugin server over stdio & invoke open_fleet_dashboard
      // -------------------------------------------------------------------
      mcpClient = createStdioMcpClient(
        installedServerPath,
        createCleanEnv({
          AGY_HUB_URL: hubUrl,
          AGY_HOME_DIR: tmpHome,
        })
      );

      const initRes = await mcpClient.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'e2e-pipeline-test', version: '1.0.0' },
      });
      assert.equal(initRes.serverInfo.name, 'fleet-dashboard');
      mcpClient.notify('notifications/initialized');

      const openRes = await mcpClient.request('tools/call', {
        name: 'open_fleet_dashboard',
        arguments: {},
      });
      assertNoSecretCanaries(openRes, 'MCP open_fleet_dashboard response');

      const sc = openRes.structuredContent;
      assert.equal(sc.mode, 'hub');
      assert.equal(sc.hub.connected, true);
      assert.equal(sc.hub.url, hubUrl);

      const allInstances = sc.hosts.flatMap((h) => h.instances);
      assert.equal(allInstances.length, 1);
      const inst = allInstances[0];
      assert.equal(inst.id, 'workstation/dev');
      assert.equal(inst.configSha, configSha);
      assert.equal(inst.status, 'err');

      const permViol = inst.violations.find((v) => v.field === 'config.permissionPreset');
      assert.ok(permViol, 'Expected config.permissionPreset violation');
      assert.equal(permViol.layer, 'local');
      assert.equal(permViol.expected, 'auto');
      assert.equal(permViol.actual, 'turbo');
      assert.equal(permViol.severity, 'err');

      const pluginViol = inst.violations.find(
        (v) => v.field === 'config.plugins' && v.actual === 'gmail'
      );
      assert.ok(pluginViol, 'Expected forbiddenPlugins gmail violation');
      assert.equal(pluginViol.layer, 'local');
      assert.equal(pluginViol.severity, 'err');
      assert.equal(inst.violations.length, 2, 'Expected exactly 2 policy violations');

      // Exact 2 Antigravity projects, 0 sidecars, 0 outside-of-project, safe projectSettings preserved
      assert.equal(sc.projects.length, 2);
      assert.equal(sc.countsBySource.antigravity, 2);
      assert.deepEqual(
        sc.projects.map((p) => p.name).sort(),
        ['acme-handbook', 'acme-web-app']
      );
      assert.equal(
        sc.projects.some((p) => p.name.includes('sidecar') || p.name === 'Outside of Project'),
        false
      );

      const webProj = sc.projects.find((p) => p.name === 'acme-web-app');
      assert.equal(webProj.profile, 'code-repo');
      assert.equal(webProj.repo, 'acme/web-app');
      assert.equal(webProj.agentsMd, true);
      assert.equal(webProj.envJson, true);
      assert.deepEqual(webProj.rulesFiles, ['api-contracts.md']);
      assert.deepEqual(webProj.projectSettings, {
        autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER',
        sandboxMode: false,
        fileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW',
      });

      const docsProj = sc.projects.find((p) => p.name === 'acme-handbook');
      assert.equal(docsProj.profile, 'docs-only');
      assert.equal(docsProj.status, 'ok');

      // -------------------------------------------------------------------
      // (f) Open the live Hub URL in real headless Chrome & verify rendered UI
      // -------------------------------------------------------------------
      await t.test(
        'renders bootstrapped instance, SVG policy drift alerts, and 2 Antigravity projects in real Chrome with 0 errors',
        async (subT) => {
          browser = await launchBrowser({ testContext: subT, width: 1280, height: 900 });
          if (!browser) return;

          await browser.navigate(`${hubUrl}/`);
          await browser.waitFor(
            () =>
              document.querySelector('tr.data-row[data-id="workstation/dev"]') !== null &&
              document.querySelector('svg[role="img"]') !== null
          );

          const fleetUi = await browser.evaluate(() => ({
            rowText: document.querySelector('tr.data-row[data-id="workstation/dev"]')?.textContent || '',
            svgAria: document.querySelector('svg[role="img"]')?.getAttribute('aria-label') || '',
            svgText: document.querySelector('svg[role="img"]')?.textContent || '',
          }));
          assert.match(fleetUi.rowText, /workstation\/dev/);
          assert.match(fleetUi.rowText, /2 alerts/);
          assert.equal(fleetUi.svgAria, 'Config resolution topology for workstation/dev');
          assert.match(fleetUi.svgText, new RegExp(`base/ @${configSha}`));
          assert.match(fleetUi.svgText, /ALERT:/);
          assert.match(fleetUi.svgText, /2 policy \/ sync drift items/);

          // Click local layer node in SVG and confirm exact policy drift details
          await browser.click('svg[role="img"] g.topo-node[data-action="select-node"][data-node="local"]');
          await browser.waitFor(() =>
            document.querySelector('.topo-detail-card')?.textContent?.includes('Layer 4')
          );
          const localDetail = await browser.evaluate(
            () => document.querySelector('.topo-detail-card')?.textContent || ''
          );
          assert.match(localDetail, /config\.permissionPreset/);
          assert.match(localDetail, /auto/);
          assert.match(localDetail, /turbo/);
          assert.match(localDetail, /gmail \(forbidden\)/);

          // Switch to Projects Matrix and confirm exact 2 Antigravity projects render
          await browser.click('button.tab-btn[data-action="switch-tab"][data-tab="projects"]');
          await browser.waitFor(
            () => document.querySelectorAll('table.matrix tbody tr.data-row').length === 2
          );

          const projectNames = await browser.evaluate(() =>
            Array.from(document.querySelectorAll('table.matrix tbody tr.data-row')).map((row) =>
              row.getAttribute('data-project')
            )
          );
          assert.deepEqual([...projectNames].sort(), ['acme-handbook', 'acme-web-app']);

          await browser.click('tr.data-row[data-action="select-project"][data-project="acme-web-app"]');
          await browser.waitFor(
            () =>
              document.querySelector('svg[role="img"]')?.getAttribute('aria-label') ===
              'Project config topology for acme-web-app'
          );

          const projUi = await browser.evaluate(() => ({
            svgText: document.querySelector('svg[role="img"]')?.textContent || '',
            detailText: document.querySelector('.topo-detail-card')?.textContent || '',
            fullHtml: document.documentElement.innerHTML,
          }));
          assert.match(projUi.svgText, /AGENTS\.md present/);
          assert.match(projUi.svgText, /api-contracts\.md/);
          assert.match(projUi.svgText, /\.agents\/environment\.json/);
          assert.match(projUi.detailText, /CASCADE_COMMANDS_AUTO_EXECUTION_EAGER/);
          assertNoSecretCanaries(projUi.fullHtml, 'Live Hub Chrome DOM');

          const { consoleErrors, pageErrors, httpErrors } = browser.getErrors();
          assert.deepEqual(consoleErrors, [], `Console errors: ${JSON.stringify(consoleErrors)}`);
          assert.deepEqual(pageErrors, [], `Page errors: ${JSON.stringify(pageErrors)}`);
          assert.deepEqual(httpErrors, [], `HTTP errors: ${JSON.stringify(httpErrors)}`);
        }
      );
    } finally {
      if (browser) {
        await browser.close();
      }
      if (mcpClient) {
        await mcpClient.close();
      }
      if (hub) {
        await hub.stop();
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
    }
  });
});
