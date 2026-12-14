import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  APP_MIME,
  APP_URI,
  loadFleetDashboardData,
  normalizeGitRemote,
  probeLocalSnapshotFallback,
  resolveConfigRoot,
  resolveEngineRoot,
} from '../plugins/fleet-dashboard/bin/server.mjs';
import { createHubServer } from '../hub/server.mjs';
import { clearGitHubScanCache } from '../hub/github-scanner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENGINE_ROOT = path.resolve(__dirname, '..');
const EXAMPLES_ROOT = path.join(ENGINE_ROOT, 'examples');
const PLUGIN_DIR = path.join(ENGINE_ROOT, 'plugins', 'fleet-dashboard');
const SERVER_PATH = path.join(PLUGIN_DIR, 'bin', 'server.mjs');
const APP_HTML_PATH = path.join(PLUGIN_DIR, 'app', 'index.html');

function createStdioMcpClient(envOverrides = {}) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, ...envOverrides },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  let buffer = '';
  const pending = new Map();
  const stderrLines = [];

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrLines.push(chunk);
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      }
    }
  });

  child.on('exit', (code) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(`MCP server exited prematurely with code ${code}. stderr: ${stderrLines.join('')}`));
    }
    pending.clear();
  });

  function request(method, params = {}, timeoutMs = 10000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}. stderr: ${stderrLines.join('')}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      child.stdin.write(payload);
    });
  }

  function notify(method, params = {}) {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    child.stdin.write(payload);
  }

  async function close() {
    if (child.exitCode !== null || child.killed) return;
    child.stdin.end();
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        child.kill('SIGTERM');
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
  }

  return { request, notify, close, getStderr: () => stderrLines.join('') };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSampleHomeFixture(tmpHome) {
  const configDir = path.join(tmpHome, '.gemini', 'config');
  fs.mkdirSync(path.join(configDir, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(configDir, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(configDir, 'plugins', 'fleet-dashboard'), { recursive: true });

  fs.writeFileSync(
    path.join(configDir, '.instance.json'),
    JSON.stringify({
      schemaVersion: 1,
      instanceId: 'linux-srv/sandbox',
      host: 'linux-srv',
      agentName: 'sandbox',
      profile: 'sandbox',
      isolationType: 'container',
      memoryScope: 'isolated',
      appliedSha: 'abc1234',
      updatedAt: new Date().toISOString(),
    })
  );

  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({
      userSettings: {
        permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO',
      },
      plugins: {
        gmail: { enabled: true },
        'fleet-dashboard': { enabled: true },
      },
      oauthToken: 'SECRET_OAUTH_TOKEN_DO_NOT_LEAK',
      globalPermissionGrants: { secretGrant: 'GRANT_SECRET_123' },
    })
  );

  fs.writeFileSync(
    path.join(configDir, 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        fleet: {
          command: 'node',
          args: ['server.mjs'],
          env: { API_KEY: 'MCP_SECRET_KEY_999' },
        },
      },
    })
  );

  fs.writeFileSync(path.join(configDir, 'hooks.json'), '{}');
  fs.writeFileSync(
    path.join(configDir, 'rules', 'core.md'),
    '---\nname: core\ntrigger: always_on\n---\n# Core Rule\n'
  );

  const memDir = path.join(tmpHome, 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, 'preferences.md'), '# Preferences\n');

  const projectsRegDir = path.join(configDir, 'projects');
  fs.mkdirSync(projectsRegDir, { recursive: true });

  const docsDir = path.join(tmpHome, 'Documents');
  const appDir = path.join(docsDir, 'sample-code-app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify({ name: 'sample-code-app', devDependencies: { typescript: '^5.0.0' } })
  );

  const docsProj = path.join(docsDir, 'TeamHandbook');
  fs.mkdirSync(docsProj, { recursive: true });
  fs.writeFileSync(path.join(docsProj, 'NOTES.md'), '# Notes\n');

  const multiDirA = path.join(tmpHome, 'WindowManager');
  const multiDirB = path.join(tmpHome, 'WindowManager-Docs');
  fs.mkdirSync(multiDirA, { recursive: true });
  fs.mkdirSync(multiDirB, { recursive: true });
  fs.writeFileSync(path.join(multiDirA, 'go.mod'), 'module example.com/wm\n');
  fs.writeFileSync(path.join(multiDirA, 'AGENTS.md'), '# WindowManager\n');
  fs.mkdirSync(path.join(multiDirA, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(multiDirA, '.agents', 'environment.json'), '{}');

  fs.writeFileSync(
    path.join(projectsRegDir, 'proj-code.json'),
    JSON.stringify({
      id: 'proj-code-1',
      name: 'sample-code-app',
      projectResources: { resources: [{ folderUri: pathToFileURL(appDir).href }] },
    })
  );
  fs.writeFileSync(
    path.join(projectsRegDir, 'proj-handbook.json'),
    JSON.stringify({
      id: 'proj-handbook-1',
      name: 'TeamHandbook',
      projectResources: { resources: [{ folderUri: pathToFileURL(docsProj).href }] },
    })
  );
  fs.writeFileSync(
    path.join(projectsRegDir, 'proj-wm.json'),
    JSON.stringify({
      id: 'proj-wm-1',
      name: 'WindowManager',
      projectResources: {
        resources: [
          { folderUri: pathToFileURL(multiDirA).href },
          { folderUri: pathToFileURL(multiDirB).href },
        ],
      },
      settings: {
        autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER',
        sandboxMode: false,
        fileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW',
        secretExtraField: 'SHOULD_NOT_LEAK_SETTING',
      },
      permissionGrants: {
        secretGrant: 'PROJECT_PERMISSION_GRANT_SECRET_777',
      },
    })
  );
  fs.writeFileSync(
    path.join(projectsRegDir, 'swarm-sidecar.json'),
    JSON.stringify({
      id: 'swarm-board-1',
      name: 'swarm/swarm_board',
      sidecar: true,
      projectResources: { resources: [{ folderUri: pathToFileURL(docsDir).href }] },
    })
  );
  fs.writeFileSync(
    path.join(projectsRegDir, 'outside.json'),
    JSON.stringify({
      id: 'outside-of-project',
      name: 'Outside of Project',
      projectResources: { resources: [] },
    })
  );

  return { configDir, memDir, docsDir, projectsRegDir };
}

test('plugin manifests and bundled HTML satisfy Antigravity MCP App spec', () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  assert.equal(pluginJson.name, 'fleet-dashboard');
  assert.equal(pluginJson.displayName, 'Fleet Dashboard');
  assert.equal(pluginJson.version, '1.0.0');
  assert.ok(typeof pluginJson.description === 'string' && pluginJson.description.length > 10);
  assert.ok(Array.isArray(pluginJson.suggestedPrompts) && pluginJson.suggestedPrompts.length >= 2);

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpConfig.mcpServers.fleet.command, 'node');
  assert.deepEqual(mcpConfig.mcpServers.fleet.args, ['${PLUGIN_ROOT}/bin/server.mjs']);

  assert.ok(fs.existsSync(APP_HTML_PATH), 'Built app/index.html must exist');
  const html = fs.readFileSync(APP_HTML_PATH, 'utf8');
  const byteSize = Buffer.byteLength(html, 'utf8');
  assert.ok(byteSize > 1000, 'Bundled HTML must be non-empty');
  assert.ok(byteSize < 10 * 1024 * 1024, 'Bundled HTML must stay under 10 MiB limit');

  assert.equal(
    /<(?:script|link|img)[^>]+(?:src|href)\s*=\s*['"]https?:/i.test(html),
    false,
    'Bundled HTML must have zero external CDN scripts, links, or images'
  );

  for (const cssVar of [
    '--color-background-primary',
    '--color-background-secondary',
    '--color-text-primary',
    '--color-text-secondary',
    '--color-border-primary',
    '--color-text-danger',
    '--color-text-warning',
    '--color-text-success',
    '--font-sans',
  ]) {
    assert.ok(html.includes(cssVar), `Bundled HTML must reference host CSS variable ${cssVar}`);
  }

  const clientSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'client.mjs'), 'utf8');
  const connectIdx = clientSrc.indexOf('await app.connect()');
  assert.ok(connectIdx > 0, 'client.mjs must call await app.connect()');
  assert.ok(clientSrc.indexOf('app.ontoolinput') < connectIdx);
  assert.ok(clientSrc.indexOf('app.ontoolresult') < connectIdx);
  assert.ok(clientSrc.indexOf('app.onhostcontextchanged') < connectIdx);
  assert.ok(clientSrc.includes('getHostCapabilities()'));
  assert.ok(clientSrc.includes('hostCaps?.message'));
  assert.ok(clientSrc.includes('set-project-filter'));
  assert.ok(clientSrc.includes('Ask Agent to Register Remote Projects'));
  assert.ok(clientSrc.includes('Workspace Folders'));
  assert.ok(clientSrc.includes('Project Settings Overrides'));
  assert.ok(html.includes('Ask Agent to Register Remote Projects'));
  assert.ok(html.includes('Remote Cloud'));
});

test('resolveEngineRoot and resolveConfigRoot decouple engine & config repos from source tree, env, runtime-paths.json, and ~/.antigravity-src/', () => {
  // 1. Source tree layout -> engineRoot resolves to ENGINE_ROOT
  assert.equal(
    path.resolve(resolveEngineRoot({ env: {}, pluginRoot: PLUGIN_DIR })),
    path.resolve(ENGINE_ROOT)
  );

  const tmpDir = makeTempDir('agy-plugin-loc-');
  try {
    const fakeInstalledPlugin = path.join(tmpDir, '.gemini', 'config', 'plugins', 'fleet-dashboard');
    fs.mkdirSync(fakeInstalledPlugin, { recursive: true });

    // 2. Explicit env overrides
    assert.equal(
      path.resolve(
        resolveEngineRoot({
          env: { AGY_ENGINE_ROOT: ENGINE_ROOT },
          pluginRoot: fakeInstalledPlugin,
          homeDir: tmpDir,
        })
      ),
      path.resolve(ENGINE_ROOT)
    );
    assert.equal(
      path.resolve(
        resolveConfigRoot({
          env: { AGY_CONFIG_ROOT: EXAMPLES_ROOT },
          pluginRoot: fakeInstalledPlugin,
          homeDir: tmpDir,
        })
      ),
      path.resolve(EXAMPLES_ROOT)
    );

    // 3. runtime-paths.json persisted by bootstrap.mjs
    const customEngine = path.join(tmpDir, 'custom-engine');
    const customConfig = path.join(tmpDir, 'custom-config');
    fs.mkdirSync(path.join(customEngine, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(customEngine, 'lib', 'discover-hub.mjs'), 'export {};\n');
    fs.mkdirSync(path.join(customConfig, 'profiles'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeInstalledPlugin, 'runtime-paths.json'),
      JSON.stringify({ engineRoot: customEngine, configRoot: customConfig })
    );

    assert.equal(
      path.resolve(resolveEngineRoot({ env: {}, pluginRoot: fakeInstalledPlugin, homeDir: tmpDir })),
      path.resolve(customEngine)
    );
    assert.equal(
      path.resolve(resolveConfigRoot({ env: {}, pluginRoot: fakeInstalledPlugin, homeDir: tmpDir })),
      path.resolve(customConfig)
    );

    // 4. Default ~/.antigravity-src/{antigravity-fleet,antigravity-config} when runtime-paths.json absent
    fs.rmSync(path.join(fakeInstalledPlugin, 'runtime-paths.json'));
    const defaultEngine = path.join(tmpDir, '.antigravity-src', 'antigravity-fleet');
    const defaultConfig = path.join(tmpDir, '.antigravity-src', 'antigravity-config');
    fs.mkdirSync(path.join(defaultEngine, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(defaultEngine, 'lib', 'discover-hub.mjs'), 'export {};\n');
    fs.mkdirSync(defaultConfig, { recursive: true });
    fs.writeFileSync(path.join(defaultConfig, 'fleet.json'), '{}');

    assert.equal(
      path.resolve(resolveEngineRoot({ env: {}, pluginRoot: fakeInstalledPlugin, homeDir: tmpDir })),
      path.resolve(defaultEngine)
    );
    assert.equal(
      path.resolve(resolveConfigRoot({ env: {}, pluginRoot: fakeInstalledPlugin, homeDir: tmpDir })),
      path.resolve(defaultConfig)
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP stdio protocol handshake, resources, tools, and mock Hub HTTP server', async () => {
  let refreshCount = 0;
  let fleetFetchCount = 0;

  const mockHub = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(200, {
        ok: true,
        service: 'agy-hub',
        activeHost: 'linux-srv',
        tailscaleDns: 'linux-srv.example.ts.net',
        tailnetSuffix: 'example.ts.net',
        uptimeSec: 120,
        targetConfigSha: 'a4f2c19',
        targetMemorySha: '9e11b04',
        instanceCount: 2,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      refreshCount += 1;
      return json(200, { ok: true, refreshedAt: new Date().toISOString() });
    }

    if (req.method === 'GET' && url.pathname === '/api/fleet') {
      fleetFetchCount += 1;
      return json(200, {
        ok: true,
        targetConfigSha: 'a4f2c19',
        targetMemorySha: '9e11b04',
        hub: {
          service: 'agy-hub',
          activeHost: 'linux-srv',
          tailnetSuffix: 'example.ts.net',
        },
        baseInventory: {
          rules: [{ name: 'core.md', trigger: 'always_on', source: 'base' }],
          skills: [{ name: 'code-review', source: 'base' }],
          hooks: [],
        },
        hosts: [
          {
            id: 'linux-srv',
            name: 'linux-srv',
            os: 'Ubuntu 24.04',
            dns: 'linux-srv.example.ts.net',
            online: true,
            isHubHost: true,
            isCloud: false,
            instances: [
              {
                instanceId: 'linux-srv/dev',
                host: 'linux-srv',
                agentName: 'dev',
                profile: 'dev',
                isolationType: 'container',
                containerImage: 'antigravity-agent:bookworm',
                online: true,
                reported: true,
                reportedAt: new Date().toISOString(),
                config: {
                  appliedSha: 'a4f2c19',
                  behindCount: 0,
                  dirty: false,
                  hookTestsPassed: null,
                  hooksSummary: '0 hooks',
                  permissionPreset: 'auto',
                  plugins: ['fleet-dashboard'],
                  mcpServerNames: ['fleet'],
                  loadedRules: [{ name: 'core.md', trigger: 'always_on', source: 'base' }],
                  loadedSkills: [{ name: 'code-review', source: 'base' }],
                  loadedHooks: [],
                },
                memory: {
                  scope: 'isolated',
                  detail: 'isolated volume + preferences.md (:ro)',
                  repoSha: null,
                  behindCount: 0,
                  dirty: false,
                  fileCount: 2,
                },
                projects: [{ name: 'acme/api-service', profile: 'code-repo' }],
                status: 'ok',
                violations: [],
                fixCmd: null,
              },
              {
                instanceId: 'linux-srv/sandbox',
                host: 'linux-srv',
                agentName: 'sandbox',
                profile: 'sandbox',
                isolationType: 'container',
                online: true,
                reported: true,
                reportedAt: new Date().toISOString(),
                config: {
                  appliedSha: '7c80e12',
                  behindCount: 2,
                  dirty: false,
                  hookTestsPassed: null,
                  hooksSummary: '0 hooks',
                  permissionPreset: 'turbo',
                  plugins: ['gmail', 'fleet-dashboard'],
                  mcpServerNames: ['fleet'],
                  loadedRules: [{ name: 'core.md', trigger: 'always_on', source: 'base' }],
                  loadedSkills: [],
                  loadedHooks: [],
                },
                memory: {
                  scope: 'isolated',
                  detail: 'isolated volume',
                  repoSha: null,
                  behindCount: 0,
                  dirty: false,
                  fileCount: 1,
                },
                projects: [{ name: 'external/eval-pr', profile: 'code-repo' }],
                status: 'err',
                violations: [
                  {
                    layer: 'local',
                    field: 'config.permissionPreset',
                    expected: 'proceed-in-sandbox',
                    actual: 'turbo',
                    severity: 'err',
                  },
                  {
                    layer: 'local',
                    field: 'config.plugins',
                    expected: 'forbidden plugin absent (gmail)',
                    actual: 'gmail',
                    severity: 'err',
                  },
                ],
                fixCmd: 'node ~/.antigravity-src/antigravity-fleet/scripts/bootstrap.mjs --config-root ~/.antigravity-src/antigravity-config --profile sandbox --instance linux-srv/sandbox --push',
              },
            ],
          },
        ],
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/projects') {
      return json(200, {
        ok: true,
        github: { ok: true, owner: 'acme', scannedAt: new Date().toISOString(), error: null },
        projects: [
          {
            name: 'acme/api-service',
            repo: 'acme/api-service',
            profile: 'code-repo',
            stack: 'Go',
            hasAgentsMd: true,
            rulesFiles: ['service-slos.md'],
            skillsFiles: [],
            hasEnvJson: true,
            hasSkipVerify: false,
            detectedLinters: ['golangci-lint'],
            branches: ['main'],
            instances: ['linux-srv/dev'],
            status: 'ok',
            issues: [],
          },
          {
            name: 'external/eval-pr',
            repo: 'external/eval-pr',
            profile: 'code-repo',
            stack: 'Python',
            hasAgentsMd: false,
            rulesFiles: [],
            skillsFiles: [],
            hasEnvJson: false,
            hasSkipVerify: false,
            detectedLinters: [],
            branches: ['main'],
            instances: ['linux-srv/sandbox'],
            status: 'err',
            issues: ['Missing AGENTS.md at project root', 'Mounted instance linux-srv/sandbox has policy errors'],
          },
        ],
      });
    }

    return json(404, { ok: false, error: 'not found' });
  });

  await new Promise((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
  const { port } = mockHub.address();
  const mockHubUrl = `http://127.0.0.1:${port}`;

  const client = createStdioMcpClient({
    AGY_HUB_URL: mockHubUrl,
    AGY_CONFIG_ROOT: EXAMPLES_ROOT,
  });

  try {
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'mcp-app-test', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo.name, 'fleet-dashboard');
    assert.ok(initRes.capabilities.tools);
    assert.ok(initRes.capabilities.resources);
    client.notify('notifications/initialized');

    const resList = await client.request('resources/list');
    assert.equal(resList.resources.length, 1);
    assert.equal(resList.resources[0].uri, APP_URI);
    assert.equal(resList.resources[0].mimeType, APP_MIME);

    const resRead = await client.request('resources/read', { uri: APP_URI });
    assert.equal(resRead.contents.length, 1);
    assert.equal(resRead.contents[0].mimeType, APP_MIME);
    assert.ok(resRead.contents[0].text.includes('id="app-root"'));

    const toolsList = await client.request('tools/list');
    const openTool = toolsList.tools.find((t) => t.name === 'open_fleet_dashboard');
    const refreshTool = toolsList.tools.find((t) => t.name === 'refresh_fleet_state');
    assert.ok(openTool);
    assert.ok(refreshTool);

    assert.equal(openTool._meta?.ui?.resourceUri, APP_URI);
    assert.deepEqual(openTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'aux_pane', title: 'Fleet Dashboard' },
      { type: 'global', title: 'Fleet Dashboard' },
    ]);
    assert.equal(openTool.inputSchema.required, undefined);
    assert.deepEqual(refreshTool._meta?.ui?.visibility, ['app']);

    const openRes = await client.request('tools/call', {
      name: 'open_fleet_dashboard',
      arguments: {},
    });
    assert.ok(Array.isArray(openRes.content) && openRes.content[0].type === 'text');
    assert.ok(openRes.content[0].text.includes(mockHubUrl));
    assert.ok(openRes.content[0].text.includes('linux-srv/sandbox'));

    const sc = openRes.structuredContent;
    assert.equal(sc.mode, 'hub');
    assert.equal(sc.hub.connected, true);
    assert.equal(sc.hub.url, mockHubUrl);
    assert.equal(sc.hub.activeHost, 'linux-srv');
    assert.equal(sc.hosts.length, 1);
    assert.equal(sc.hosts[0].instances.length, 2);
    assert.equal(sc.summary.nominalInstances, 1);
    assert.equal(sc.summary.errInstances, 1);
    assert.equal(sc.projects.length, 2);
    assert.ok(Buffer.byteLength(JSON.stringify(openRes), 'utf8') < 1024 * 1024);

    const refreshRes = await client.request('tools/call', {
      name: 'refresh_fleet_state',
      arguments: { forceHubRefresh: true },
    });
    assert.equal(refreshCount, 1);
    assert.equal(fleetFetchCount, 2);
    assert.equal(refreshRes.structuredContent.mode, 'hub');
  } finally {
    await client.close();
    await new Promise((resolve) => mockHub.close(resolve));
  }
});

test('FLEET_APP_HTML env var overrides bundled HTML for live dev iteration', async () => {
  const tmpDir = makeTempDir('agy-dev-html-');
  const devHtmlPath = path.join(tmpDir, 'dev.html');
  const devHtml = '<!DOCTYPE html><html><body>LIVE_DEV_HTML_MARKER</body></html>';
  fs.writeFileSync(devHtmlPath, devHtml, 'utf8');

  const client = createStdioMcpClient({ FLEET_APP_HTML: devHtmlPath });
  try {
    await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'mcp-app-dev-test', version: '1.0.0' },
    });
    client.notify('notifications/initialized');

    const readRes = await client.request('resources/read', { uri: APP_URI });
    assert.equal(readRes.contents[0].text, devHtml);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('local-offline fallback audits Antigravity projects + live GitHub scan cleanly with zero secret leaks', async () => {
  const tmpHome = makeTempDir('agy-offline-home-');
  const { memDir } = createSampleHomeFixture(tmpHome);
  const tmpCfg = makeTempDir('agy-offline-cfg-');
  clearGitHubScanCache();

  try {
    fs.cpSync(path.join(EXAMPLES_ROOT, 'base'), path.join(tmpCfg, 'base'), { recursive: true });
    fs.cpSync(path.join(EXAMPLES_ROOT, 'profiles'), path.join(tmpCfg, 'profiles'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpCfg, 'fleet.json'),
      JSON.stringify({
        schemaVersion: 1,
        repos: { engine: 'bigsasi/antigravity-fleet', config: 'acme/config', memory: 'acme/memory' },
        hub: { serviceName: 'unreachable-test-hub-99999', port: 1, fallbackUrls: [] },
        projectRoots: [],
        projectProfiles: { TeamHandbook: 'docs-only' },
        remoteProjects: [
          {
            name: 'Cloud Research',
            repos: ['acme/cloud-research'],
            driveResources: ['Specs Doc'],
            profile: 'code-repo',
            notes: 'Cloud remote workspace',
          },
        ],
        instances: {
          'remote-agents/cloud': { host: 'Remote Agents', profile: 'remote', isolationType: 'cloud' },
        },
      })
    );

    const data = await loadFleetDashboardData({
      engineRoot: ENGINE_ROOT,
      configRoot: tmpCfg,
      homeDir: tmpHome,
      memoryDir: memDir,
      env: {},
      execTailscale: () => '',
      execGh: async (args) => {
        if (args[0] === 'repo' && args[1] === 'list') {
          return JSON.stringify([
            {
              name: 'cloud-research',
              nameWithOwner: 'acme/cloud-research',
              defaultBranchRef: { name: 'main' },
              isPrivate: true,
              isArchived: false,
              primaryLanguage: { name: 'Python' },
              url: 'https://github.com/acme/cloud-research',
            },
            {
              name: 'unregistered-gh-repo',
              nameWithOwner: 'acme/unregistered-gh-repo',
              defaultBranchRef: { name: 'main' },
              isPrivate: false,
              isArchived: false,
              primaryLanguage: { name: 'TypeScript' },
              url: 'https://github.com/acme/unregistered-gh-repo',
            },
          ]);
        }
        if (args[0] === 'api' && args[1].includes('acme/cloud-research')) {
          return JSON.stringify({
            tree: [
              { path: 'AGENTS.md', type: 'blob' },
              { path: '.agents/environment.json', type: 'blob' },
              { path: '.agents/rules/python.md', type: 'blob' },
              { path: 'pyproject.toml', type: 'blob' },
            ],
          });
        }
        return JSON.stringify({ tree: [{ path: 'tsconfig.json', type: 'blob' }] });
      },
    });

    assert.equal(data.mode, 'local-offline');
    assert.equal(data.hub.connected, false);
    assert.ok(data.hub.startHint.includes('hub'));
    assert.ok(data.hub.startHint.includes('--config-root'));
    assert.ok(data.hub.tailscaleServeHint.includes('tailscale serve'));
    assert.equal(data.githubScanner.ok, true);

    const instances = data.hosts.flatMap((h) => h.instances);
    const localInst = instances.find((i) => i.id === 'linux-srv/sandbox');
    assert.ok(localInst);
    assert.equal(localInst.status, 'err');
    assert.ok(localInst.violations.some((v) => v.field === 'config.permissionPreset'));
    assert.ok(localInst.violations.some((v) => v.field === 'config.plugins' && v.actual === 'gmail'));

    assert.equal(data.projects.some((p) => p.name === 'swarm/swarm_board'), false);
    assert.equal(data.projects.some((p) => p.name === 'Outside of Project'), false);

    const codeProj = data.projects.find((p) => p.name === 'sample-code-app');
    assert.ok(codeProj);
    assert.equal(codeProj.source, 'antigravity-host');
    assert.equal(codeProj.status, 'err');
    assert.ok(codeProj.issues.some((i) => i.includes('AGENTS.md')));

    const docsProj = data.projects.find((p) => p.name === 'TeamHandbook');
    assert.ok(docsProj);
    assert.equal(docsProj.profile, 'docs-only');
    assert.equal(docsProj.status, 'ok');

    const wmProj = data.projects.find((p) => p.name === 'WindowManager');
    assert.ok(wmProj);
    assert.equal(wmProj.projectId, 'proj-wm-1');
    assert.equal(wmProj.folders.length, 2);
    assert.deepEqual(wmProj.projectSettings, {
      autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER',
      sandboxMode: false,
      fileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW',
    });

    const cloudProj = data.projects.find((p) => p.name === 'Cloud Research');
    assert.ok(cloudProj);
    assert.equal(cloudProj.source, 'remote-cloud');
    assert.equal(cloudProj.agentsMd, true);
    assert.equal(cloudProj.envJson, true);
    assert.deepEqual(cloudProj.rulesFiles, ['python.md']);
    assert.deepEqual(cloudProj.instances, ['remote-agents/cloud']);
    assert.equal(data.projects.filter((p) => p.repo === 'acme/cloud-research').length, 1);

    const ghProj = data.projects.find((p) => p.name === 'unregistered-gh-repo');
    assert.ok(ghProj);
    assert.equal(ghProj.source, 'github-unregistered');
    assert.deepEqual(ghProj.instances, []);

    assert.deepEqual(data.countsBySource, {
      antigravity: 4,
      local: 3,
      remoteCloud: 1,
      githubUnregistered: 1,
    });

    const serialized = JSON.stringify(data);
    assert.equal(serialized.includes('SECRET_OAUTH_TOKEN_DO_NOT_LEAK'), false);
    assert.equal(serialized.includes('GRANT_SECRET_123'), false);
    assert.equal(serialized.includes('MCP_SECRET_KEY_999'), false);
    assert.equal(serialized.includes('PROJECT_PERMISSION_GRANT_SECRET_777'), false);
    assert.equal(serialized.includes('SHOULD_NOT_LEAK_SETTING'), false);
    assert.equal(serialized.includes('permissionGrants'), false);

    // Minimal fallback when shared libs are unavailable
    const fallbackSnap = probeLocalSnapshotFallback({
      configRoot: path.join(tmpHome, 'nonexistent-config-root'),
      homeDir: tmpHome,
      memoryDir: memDir,
      fleetConfig: null,
      projectsMod: null,
    });
    assert.equal(fallbackSnap.projects.length, 3);
    assert.equal(fallbackSnap.projects.some((p) => p.name === 'swarm/swarm_board'), false);
    assert.equal(JSON.stringify(fallbackSnap).includes('PROJECT_PERMISSION_GRANT_SECRET_777'), false);

    // End-to-end stdio subprocess offline check
    const client = createStdioMcpClient({
      AGY_ENGINE_ROOT: ENGINE_ROOT,
      AGY_CONFIG_ROOT: tmpCfg,
      AGY_HOME_DIR: tmpHome,
      AGY_MEMORY_DIR: memDir,
      AGY_HUB_URL: '',
    });
    try {
      await client.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'mcp-app-offline-test', version: '1.0.0' },
      });
      client.notify('notifications/initialized');

      const callRes = await client.request('tools/call', {
        name: 'open_fleet_dashboard',
        arguments: { tab: 'fleet', selectedInstanceId: 'linux-srv/sandbox' },
      });
      assert.equal(callRes.structuredContent.mode, 'local-offline');
      assert.equal(callRes.structuredContent.hub.connected, false);
      assert.equal(callRes.structuredContent.initialView.tab, 'fleet');
      assert.equal(callRes.structuredContent.initialView.selectedInstanceId, 'linux-srv/sandbox');
      const offlineInst = callRes.structuredContent.hosts
        .flatMap((h) => h.instances)
        .find((i) => i.id === 'linux-srv/sandbox');
      assert.ok(offlineInst);
      assert.equal(offlineInst.status, 'err');
      const wire = JSON.stringify(callRes);
      assert.equal(wire.includes('SECRET_OAUTH_TOKEN_DO_NOT_LEAK'), false);
      assert.equal(wire.includes('GRANT_SECRET_123'), false);
      assert.equal(wire.includes('MCP_SECRET_KEY_999'), false);
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCfg, { recursive: true, force: true });
  }
});

test('MCP App server interoperates cleanly with real hub/server.mjs in --demo mode', async () => {
  clearGitHubScanCache();
  const hub = createHubServer({
    demo: true,
    port: 0,
    host: '127.0.0.1',
  });

  try {
    const { url } = await hub.start();

    const dashboardData = await loadFleetDashboardData({
      engineRoot: ENGINE_ROOT,
      configRoot: EXAMPLES_ROOT,
      env: { AGY_HUB_URL: url },
      execTailscale: () => '',
    });

    assert.equal(dashboardData.mode, 'hub');
    assert.equal(dashboardData.hub.connected, true);
    assert.equal(dashboardData.hub.url, url);
    const instances = dashboardData.hosts.flatMap((h) => h.instances);
    assert.equal(instances.length, 6);
    assert.ok(instances.some((i) => i.id === 'linux-srv/sandbox' && i.status === 'err'));
    const webApp = dashboardData.projects.find((p) => p.name === 'acme/web-app');
    assert.ok(webApp);
    assert.equal(webApp.agentsMd, true);
    assert.equal(webApp.envJson, true);
    assert.equal(dashboardData.githubScanner.ok, true);
  } finally {
    await hub.stop();
  }
});

test('regression: normalizeGitRemote strips credentials and returns local-only for unrecognized remotes', () => {
  assert.equal(normalizeGitRemote('https://demo_tok_xyz@github.com/acme/web-app.git'), 'acme/web-app');
  assert.equal(normalizeGitRemote('https://user:demo_pass@git.example.com/acme/api-service'), 'acme/api-service');
  assert.equal(normalizeGitRemote('ssh://git@github.com/acme/web-app.git'), 'acme/web-app');
  assert.equal(normalizeGitRemote('git@github.com:acme/web-app.git'), 'acme/web-app');
  assert.equal(normalizeGitRemote('https://demo_tok_xyz@host.example.com/single'), 'local-only');
  assert.equal(normalizeGitRemote('/local/path/to/repo'), 'local-only');
  assert.equal(normalizeGitRemote(''), 'local-only');
  assert.equal(normalizeGitRemote(null), 'local-only');
});

test('regression: offline fallback parses Antigravity 2.0 hooks.json and excludes disabled plugins', () => {
  const tmpHome = makeTempDir('agy-fallback-reg-');
  try {
    const configDir = path.join(tmpHome, '.gemini', 'config');
    fs.mkdirSync(path.join(configDir, 'plugins', 'gmail'), { recursive: true });
    fs.mkdirSync(path.join(configDir, 'plugins', 'fleet-dashboard'), { recursive: true });
    fs.mkdirSync(path.join(configDir, 'plugins', 'opt-out'), { recursive: true });
    fs.mkdirSync(path.join(configDir, 'plugins', 're-enabled'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'plugins', 'opt-out', 'plugin.json'), JSON.stringify({ name: 'opt-out', disabled: true }));
    fs.writeFileSync(path.join(configDir, 'plugins', 're-enabled', 'plugin.json'), JSON.stringify({ name: 're-enabled', disabled: true }));

    fs.writeFileSync(
      path.join(configDir, '.instance.json'),
      JSON.stringify({
        schemaVersion: 1,
        instanceId: 'linux-srv/dev',
        host: 'linux-srv',
        agentName: 'dev',
        profile: 'dev',
        isolationType: 'container',
        memoryScope: 'isolated',
      })
    );

    fs.writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({
        userSettings: { permissionPreset: 'AGENT_PERMISSION_PRESET_AUTO' },
        plugins: {
          gmail: { enabled: false },
          'fleet-dashboard': { enabled: true },
          're-enabled': { enabled: true },
        },
      })
    );

    fs.writeFileSync(
      path.join(configDir, 'hooks.json'),
      JSON.stringify({
        safety_guard: {
          PreToolUse: [{ command: 'node safety_guard.mjs' }],
          PostToolUse: [{ command: 'node post_format.mjs' }],
        },
        disabled_guard: {
          enabled: false,
          Stop: [{ command: 'node stop.mjs' }],
        },
        empty_guard: {
          PreInvocation: [],
        },
      })
    );

    const snapshot = probeLocalSnapshotFallback({
      configRoot: EXAMPLES_ROOT,
      homeDir: tmpHome,
      memoryDir: path.join(tmpHome, 'memory'),
      fleetConfig: { projectRoots: [], projectProfiles: {} },
    });

    assert.deepEqual(snapshot.config.plugins, ['fleet-dashboard', 're-enabled']);
    assert.equal(snapshot.config.plugins.includes('gmail'), false);
    assert.equal(snapshot.config.plugins.includes('opt-out'), false);
    assert.deepEqual(snapshot.config.loadedHooks, [
      { name: 'safety_guard', event: 'PostToolUse' },
      { name: 'safety_guard', event: 'PreToolUse' },
    ]);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
