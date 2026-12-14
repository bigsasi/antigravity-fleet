import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createStore } from '../hub/store.mjs';
import { scanGitHubRepos, clearGitHubScanCache } from '../hub/github-scanner.mjs';
import { createHubServer } from '../hub/server.mjs';
import { SCHEMA_VERSION } from '../lib/schema.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENGINE_ROOT = path.resolve(__dirname, '..');
const EXAMPLES_ROOT = path.join(ENGINE_ROOT, 'examples');

function makeTempDir(prefix = 'agy-hub-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSnapshot(overrides = {}) {
  const base = {
    schemaVersion: SCHEMA_VERSION,
    reportedAt: '2026-12-13T20:00:00.000Z',
    identity: {
      instanceId: 'workstation/default',
      host: 'Workstation',
      agentName: 'default',
      profile: 'personal',
      isolationType: 'native',
      containerImage: null,
      tailscaleDns: 'workstation.example.ts.net',
      os: 'win32',
      arch: 'x64',
      nodeVersion: 'v24.12.0',
      connectHint: 'Native Desktop App',
    },
    config: {
      appliedSha: 'a4f2c19',
      targetSha: 'a4f2c19',
      behindCount: 0,
      dirty: false,
      hookTestsPassed: true,
      hooksSummary: '2 hook(s): PreToolUse, PostToolUse',
      permissionPreset: 'turbo',
      plugins: ['fleet-dashboard'],
      mcpServerNames: ['fleet-dashboard'],
      loadedRules: [{ name: 'core', trigger: 'always_on', source: 'base' }],
      loadedSkills: [{ name: 'code-review', source: 'base' }],
      loadedHooks: [{ name: 'safety_guard', event: 'PreToolUse' }],
    },
    memory: {
      scope: 'shared',
      detail: '~/memory (RW @9e11b04)',
      repoSha: '9e11b04',
      behindCount: 0,
      dirty: false,
      fileCount: 12,
    },
    projects: [
      {
        name: 'acme/web-app',
        repo: 'acme/web-app',
        localPath: '/workspaces/acme/web-app',
        branch: 'main',
        dirty: false,
        profile: 'code-repo',
        stack: 'TypeScript',
        hasAgentsMd: true,
        rulesFiles: ['api-contracts.md'],
        skillsFiles: [],
        hasEnvJson: true,
        hasSkipVerify: false,
        detectedLinters: ['eslint'],
      },
    ],
  };

  return {
    ...base,
    ...overrides,
    identity: { ...base.identity, ...(overrides.identity || {}) },
    config: { ...base.config, ...(overrides.config || {}) },
    memory: { ...base.memory, ...(overrides.memory || {}) },
    projects: overrides.projects ?? base.projects,
  };
}

// ---------------------------------------------------------------------------
// 1. hub/store.mjs
// ---------------------------------------------------------------------------
describe('hub/store.mjs', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = makeTempDir('agy-store-');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists snapshots atomically, tracks report history, and reloads from disk', () => {
    let tick = Date.parse('2026-12-13T20:00:00.000Z');
    const clock = () => {
      const d = new Date(tick);
      tick += 60_000;
      return d;
    };

    const store = createStore({ dataDir: tmpDir, maxHistory: 3, now: clock });
    const snap1 = makeSnapshot({ identity: { instanceId: 'host-a/default' } });

    const rec1 = store.upsertSnapshot(snap1);
    assert.equal(rec1.instanceId, 'host-a/default');
    assert.equal(rec1.reportCount, 1);
    assert.equal(rec1.recentReports.length, 1);

    snap1.config.permissionPreset = 'MUTATED';
    rec1.snapshot.config.permissionPreset = 'MUTATED_REC';
    assert.equal(store.getSnapshot('host-a/default').snapshot.config.permissionPreset, 'turbo');

    for (let i = 0; i < 4; i += 1) {
      store.upsertSnapshot(makeSnapshot({ identity: { instanceId: 'host-a/default' } }));
    }
    const afterMany = store.getSnapshot('host-a/default');
    assert.equal(afterMany.reportCount, 5);
    assert.equal(afterMany.recentReports.length, 3);
    assert.equal(afterMany.firstSeenAt, '2026-12-13T20:00:00.000Z');

    store.upsertSnapshot(makeSnapshot({ identity: { instanceId: 'alpha/dev' } }));
    const listed = store.listSnapshots();
    assert.deepEqual(listed.map((r) => r.instanceId), ['alpha/dev', 'host-a/default']);
    store.close();

    const reloaded = createStore({ dataDir: tmpDir });
    assert.equal(reloaded.listSnapshots().length, 2);
    assert.equal(reloaded.getSnapshot('host-a/default').reportCount, 5);
    assert.equal(reloaded.deleteSnapshot('alpha/dev'), true);
    assert.equal(reloaded.deleteSnapshot('nonexistent/inst'), false);
    assert.equal(reloaded.listSnapshots().length, 1);
    reloaded.close();

    assert.throws(() => reloaded.listSnapshots(), /closed/i);
  });

  it('recovers gracefully from corrupt snapshots.json without crashing', () => {
    const filePath = path.join(tmpDir, 'snapshots.json');
    fs.writeFileSync(filePath, '{ not valid json', 'utf8');

    const warnings = [];
    const store = createStore({ dataDir: tmpDir, onWarning: (w) => warnings.push(w) });
    assert.deepEqual(store.listSnapshots(), []);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].event, 'store_corrupt_reset');
    assert.ok(fs.existsSync(warnings[0].backupPath));
    store.close();
  });
});

// ---------------------------------------------------------------------------
// 2. hub/github-scanner.mjs
// ---------------------------------------------------------------------------
describe('hub/github-scanner.mjs', () => {
  beforeEach(() => {
    clearGitHubScanCache();
  });

  it('discovers active repos, inspects .agents/ files, skips archived, and uses cache TTL', async () => {
    const calls = [];
    const mockExecGh = async (args) => {
      calls.push(args);
      if (args[0] === 'repo' && args[1] === 'list') {
        return JSON.stringify([
          {
            name: 'web-app',
            nameWithOwner: 'acme/web-app',
            defaultBranchRef: { name: 'main' },
            isPrivate: true,
            isArchived: false,
            primaryLanguage: { name: 'TypeScript' },
            updatedAt: '2026-12-13T19:00:00Z',
            url: 'https://github.com/acme/web-app',
          },
          {
            name: 'old-archived',
            nameWithOwner: 'acme/old-archived',
            defaultBranchRef: { name: 'main' },
            isPrivate: false,
            isArchived: true,
            primaryLanguage: { name: 'Go' },
          },
          {
            name: 'empty-repo',
            nameWithOwner: 'acme/empty-repo',
            defaultBranchRef: { name: 'main' },
            isPrivate: true,
            isArchived: false,
          },
        ]);
      }
      if (args[0] === 'api' && args[1].includes('acme/web-app/git/trees')) {
        return JSON.stringify({
          tree: [
            { path: 'AGENTS.md', type: 'blob' },
            { path: '.agents/environment.json', type: 'blob' },
            { path: '.agents/rules/ts-strict.md', type: 'blob' },
            { path: '.agents/skills/db-migrate/SKILL.md', type: 'blob' },
            { path: 'tsconfig.json', type: 'blob' },
            { path: 'biome.json', type: 'blob' },
          ],
        });
      }
      if (args[0] === 'api' && args[1].includes('acme/empty-repo/git/trees')) {
        throw new Error('HTTP 409: Git Repository is empty.');
      }
      throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    };

    let nowMs = 1_000_000;
    const res1 = await scanGitHubRepos({
      owner: 'acme',
      execGh: mockExecGh,
      cacheTtlMs: 60_000,
      now: () => nowMs,
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.repos.length, 2);
    const webApp = res1.repos.find((r) => r.name === 'web-app');
    assert.equal(webApp.hasAgentsMd, true);
    assert.equal(webApp.hasEnvJson, true);
    assert.deepEqual(webApp.rulesFiles, ['ts-strict.md']);
    assert.deepEqual(webApp.skillsFiles, ['db-migrate']);
    assert.deepEqual(webApp.detectedLinters, ['biome']);
    assert.equal(webApp.stack, 'TypeScript');

    const emptyRepo = res1.repos.find((r) => r.name === 'empty-repo');
    assert.equal(emptyRepo.hasAgentsMd, false);
    assert.equal(emptyRepo.hasEnvJson, false);

    const callsAfterFirst = calls.length;

    nowMs += 10_000;
    const res2 = await scanGitHubRepos({
      owner: 'acme',
      execGh: mockExecGh,
      cacheTtlMs: 60_000,
      now: () => nowMs,
    });
    assert.equal(res2.ok, true);
    assert.equal(calls.length, callsAfterFirst);

    const res3 = await scanGitHubRepos({
      owner: 'acme',
      execGh: mockExecGh,
      cacheTtlMs: 60_000,
      force: true,
      now: () => nowMs,
    });
    assert.equal(res3.ok, true);
    assert.ok(calls.length > callsAfterFirst);
  });

  it('never throws on gh failure and returns degraded ok:false payload', async () => {
    const failingGh = async () => {
      const err = new Error('not logged in');
      err.stderr = 'To get started with GitHub CLI, please run: gh auth login';
      throw err;
    };

    const res = await scanGitHubRepos({ owner: 'acme', execGh: failingGh, cacheTtlMs: 0 });
    assert.equal(res.ok, false);
    assert.deepEqual(res.repos, []);
    assert.match(res.error, /gh auth login/i);
    assert.ok(res.scannedAt);
  });
});

// ---------------------------------------------------------------------------
// 3. hub/server.mjs end-to-end API, --demo mode & Security Boundary tests
// ---------------------------------------------------------------------------
describe('hub/server.mjs', () => {
  let tmpDir;
  let hub;
  let baseUrl;
  let simulatedRemoteAddr;
  let mockGhShouldFail;
  let mockTailscaleOnline;

  beforeEach(async () => {
    tmpDir = makeTempDir('agy-hub-srv-');
    simulatedRemoteAddr = null;
    mockGhShouldFail = false;
    mockTailscaleOnline = true;
    clearGitHubScanCache();

    hub = createHubServer({
      configRoot: EXAMPLES_ROOT,
      dataDir: tmpDir,
      memoryDir: null,
      host: '127.0.0.1',
      port: 0,
      hostname: 'linux-srv',
      reportTokens: {
        'tok-sandbox-only': 'linux-srv/sandbox',
        'tok-admin-all': '*',
      },
      githubOwner: 'acme',
      githubCacheTtlMs: 300_000,
      getGitSha: (dir) => (dir === EXAMPLES_ROOT ? 'a4f2c19' : '9e11b04'),
      getRemoteAddress: (req) => simulatedRemoteAddr ?? req.socket?.remoteAddress ?? '',
      execTailscale: () =>
        JSON.stringify({
          MagicDNSSuffix: 'example.ts.net',
          Self: {
            HostName: 'linux-srv',
            DNSName: 'linux-srv.example.ts.net.',
          },
          Peer: {
            p1: {
              HostName: 'Workstation',
              DNSName: 'workstation.example.ts.net.',
              OS: 'windows',
              Online: mockTailscaleOnline,
              Tags: [],
            },
            p2: {
              HostName: 'laptop',
              DNSName: 'laptop.example.ts.net.',
              OS: 'macos',
              Online: false,
              Tags: [],
            },
          },
        }),
      execGh: async (args) => {
        if (mockGhShouldFail) {
          throw new Error('HTTP 401: Bad credentials');
        }
        if (args[0] === 'repo' && args[1] === 'list') {
          return JSON.stringify([
            {
              name: 'web-app',
              nameWithOwner: 'acme/web-app',
              defaultBranchRef: { name: 'main' },
              isPrivate: true,
              isArchived: false,
              primaryLanguage: { name: 'TypeScript' },
              url: 'https://github.com/acme/web-app',
            },
            {
              name: 'legacy-service',
              nameWithOwner: 'acme/legacy-service',
              defaultBranchRef: { name: 'main' },
              isPrivate: false,
              isArchived: false,
              primaryLanguage: { name: 'Go' },
              url: 'https://github.com/acme/legacy-service',
            },
          ]);
        }
        if (args[0] === 'api' && args[1].includes('acme/web-app')) {
          return JSON.stringify({
            tree: [
              { path: 'AGENTS.md', type: 'blob' },
              { path: '.agents/environment.json', type: 'blob' },
            ],
          });
        }
        return JSON.stringify({
          tree: [{ path: 'go.mod', type: 'blob' }],
        });
      },
    });

    const started = await hub.start();
    baseUrl = started.url;
  });

  afterEach(async () => {
    if (hub) {
      await hub.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GET /api/health returns live hub metadata and target SHAs', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, 'agy-hub');
    assert.equal(body.activeHost, 'linux-srv');
    assert.equal(body.tailscaleDns, 'linux-srv.example.ts.net');
    assert.equal(body.targetConfigSha, 'a4f2c19');
    assert.equal(typeof body.uptimeSec, 'number');
    assert.ok(body.instanceCount >= 2);
  });

  it('POST /api/report validates schema, persists snapshot, and GET /api/fleet merges declared + reported + policy', async () => {
    const badRes = await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, identity: { instanceId: 'bad' } }),
    });
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.equal(badBody.ok, false);
    assert.ok(Array.isArray(badBody.errors) && badBody.errors.length > 0);

    const wsSnap = makeSnapshot({
      identity: {
        instanceId: 'workstation/default',
        host: 'Workstation',
        profile: 'personal',
      },
    });
    const okRes = await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(wsSnap),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.instanceId, 'workstation/default');
    assert.equal(okBody.evaluation.status, 'ok');

    const sandboxSnap = makeSnapshot({
      identity: {
        instanceId: 'linux-srv/sandbox',
        host: 'linux-srv',
        agentName: 'sandbox',
        profile: 'sandbox',
        isolationType: 'container',
        containerImage: 'antigravity-agent:bookworm',
        tailscaleDns: 'linux-srv.example.ts.net',
        os: 'linux',
      },
      config: {
        appliedSha: '7c80e12',
        behindCount: 2,
        permissionPreset: 'turbo',
        plugins: ['gmail', 'fleet-dashboard'],
      },
      memory: {
        scope: 'isolated',
        detail: 'preferences.md (:ro) + vol agy-sandbox-mem',
        repoSha: null,
        behindCount: 0,
        dirty: false,
        fileCount: 1,
      },
      projects: [
        {
          name: 'external/eval-pr',
          repo: 'external/eval-pr',
          localPath: '/work/eval-pr',
          branch: 'main',
          dirty: false,
          profile: 'code-repo',
          stack: 'Python',
          hasAgentsMd: false,
          rulesFiles: [],
          skillsFiles: [],
          hasEnvJson: false,
          hasSkipVerify: false,
          detectedLinters: [],
        },
      ],
    });

    const sbRes = await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-sandbox-only',
      },
      body: JSON.stringify(sandboxSnap),
    });
    assert.equal(sbRes.status, 200);
    const sbBody = await sbRes.json();
    assert.equal(sbBody.evaluation.status, 'err');

    const fleetRes = await fetch(`${baseUrl}/api/fleet`);
    assert.equal(fleetRes.status, 200);
    const fleet = await fleetRes.json();
    assert.equal(fleet.ok, true);
    assert.ok(fleet.baseInventory && Array.isArray(fleet.baseInventory.rules));
    assert.ok(fleet.profiles && fleet.profiles.sandbox && fleet.profiles.personal);
    assert.ok(fleet.remoteParity && typeof fleet.remoteParity.status === 'string');

    const declaredNeverSeen = fleet.instances.find((i) => i.instanceId === 'laptop/default');
    assert.ok(declaredNeverSeen, 'declared fleet.example.json instance must appear');
    assert.equal(declaredNeverSeen.reported, false);
    assert.equal(declaredNeverSeen.status, 'warn');

    const sandboxInst = fleet.instances.find((i) => i.instanceId === 'linux-srv/sandbox');
    assert.equal(sandboxInst.status, 'err');
    assert.ok(sandboxInst.violations.some((v) => v.layer === 'local' && v.field === 'config.permissionPreset'));
    assert.ok(sandboxInst.violations.some((v) => v.layer === 'local' && v.field === 'config.plugins'));
  });

  it('enforces auth boundary on POST /api/report and POST /api/refresh', async () => {
    const snap = makeSnapshot({ identity: { instanceId: 'workstation/default' } });

    const proxiedRes = await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.42',
      },
      body: JSON.stringify(snap),
    });
    assert.equal(proxiedRes.status, 401);

    const tsServeRes = await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.9',
        'Tailscale-User-Login': 'owner@example.com',
      },
      body: JSON.stringify(snap),
    });
    assert.equal(tsServeRes.status, 200);

    const badTokRes = await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer totally-wrong-token',
      },
      body: JSON.stringify(snap),
    });
    assert.equal(badTokRes.status, 401);

    const wrongScopeRes = await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-sandbox-only',
      },
      body: JSON.stringify(snap),
    });
    assert.equal(wrongScopeRes.status, 403);

    const scopedRefreshRes = await fetch(`${baseUrl}/api/refresh`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-sandbox-only' },
    });
    assert.equal(scopedRefreshRes.status, 403);

    simulatedRemoteAddr = '192.0.2.99';
    const spoofedRes = await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Tailscale-User-Login': 'spoofed@example.com',
      },
      body: JSON.stringify(snap),
    });
    assert.equal(spoofedRes.status, 401);

    const adminRemoteRes = await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-admin-all',
      },
      body: JSON.stringify(snap),
    });
    assert.equal(adminRemoteRes.status, 200);
    simulatedRemoteAddr = null;
  });

  it('GET /api/projects correlates local + remote + GitHub projects, evaluates compliance, and surfaces GitHub degradation', async () => {
    await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        makeSnapshot({
          projects: [
            {
              name: 'acme/web-app',
              repo: 'acme/web-app',
              localPath: '/workspaces/acme/web-app',
              branch: 'main',
              dirty: false,
              profile: 'code-repo',
              stack: 'TypeScript',
              hasAgentsMd: true,
              rulesFiles: ['api-contracts.md'],
              skillsFiles: [],
              hasEnvJson: true,
              hasSkipVerify: false,
              detectedLinters: ['eslint'],
            },
            {
              name: 'ScratchArchive',
              repo: 'local-only',
              localPath: '/workspaces/scratch-archive',
              branch: null,
              dirty: false,
              profile: 'ignore',
              stack: 'Unknown',
              hasAgentsMd: false,
              rulesFiles: [],
              skillsFiles: [],
              hasEnvJson: false,
              hasSkipVerify: false,
              detectedLinters: [],
            },
          ],
        })
      ),
    });

    await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        makeSnapshot({
          identity: {
            instanceId: 'linux-srv/sandbox',
            host: 'linux-srv',
            agentName: 'sandbox',
            profile: 'sandbox',
            isolationType: 'container',
          },
          config: { permissionPreset: 'turbo', plugins: ['gmail'] },
          memory: { scope: 'isolated', detail: 'isolated', repoSha: null, behindCount: 0, dirty: false, fileCount: 0 },
          projects: [
            {
              name: 'external/eval-pr',
              repo: 'external/eval-pr',
              localPath: '/work/eval-pr',
              branch: 'main',
              dirty: false,
              profile: 'code-repo',
              stack: 'Python',
              hasAgentsMd: false,
              rulesFiles: [],
              skillsFiles: [],
              hasEnvJson: false,
              hasSkipVerify: false,
              detectedLinters: [],
            },
          ],
        })
      ),
    });

    const projRes = await fetch(`${baseUrl}/api/projects`);
    assert.equal(projRes.status, 200);
    const data = await projRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.github.ok, true);
    assert.equal(data.summary.ignoredCount, 1);

    const webApp = data.projects.find((p) => p.name === 'acme/web-app');
    assert.ok(webApp);
    assert.equal(webApp.status, 'ok');
    assert.equal(webApp.source, 'antigravity-local');
    assert.deepEqual(webApp.sources, ['github', 'local']);

    const handbook = data.projects.find((p) => p.name === 'acme/handbook');
    assert.ok(handbook);
    assert.equal(handbook.status, 'ok');
    assert.equal(handbook.source, 'remote-cloud');

    const legacy = data.projects.find((p) => p.name === 'legacy-service');
    assert.ok(legacy);
    assert.equal(legacy.status, 'warn');
    assert.equal(legacy.source, 'github-unregistered');
    assert.deepEqual(legacy.instances, []);

    const evalPr = data.projects.find((p) => p.name === 'external/eval-pr');
    assert.ok(evalPr);
    assert.equal(evalPr.status, 'err');
    assert.equal(evalPr.source, 'antigravity-host');

    assert.deepEqual(data.countsBySource, {
      antigravity: 3,
      local: 2,
      remoteCloud: 1,
      githubUnregistered: 1,
    });
    assert.equal(data.remoteProjectsConfigured, 1);

    mockGhShouldFail = true;
    const refreshRes = await fetch(`${baseUrl}/api/refresh`, { method: 'POST' });
    assert.equal(refreshRes.status, 200);
    const refreshBody = await refreshRes.json();
    assert.equal(refreshBody.ok, true);
    assert.equal(refreshBody.github.ok, false);
    assert.match(refreshBody.github.error, /401|credentials/i);
  });

  it('GET /onboard.ps1 and /onboard.sh clone BOTH antigravity-fleet and config repo with zero personal defaults', async () => {
    const psRes = await fetch(`${baseUrl}/onboard.ps1`, {
      headers: {
        'X-Forwarded-Host': 'agy-hub.example.ts.net',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(psRes.status, 200);
    const psText = await psRes.text();
    assert.match(psText, /\$env:AGY_HUB_URL = 'https:\/\/agy-hub\.example\.ts\.net'/);
    assert.match(psText, /bigsasi\/antigravity-fleet/);
    assert.match(psText, /your-org\/your-config/);
    assert.match(psText, /antigravity-fleet/);
    assert.match(psText, /antigravity-config/);
    assert.match(psText, /scripts\/bootstrap\.mjs.*--config-root.*--push/);

    const shRes = await fetch(`${baseUrl}/onboard.sh`, {
      headers: {
        'X-Forwarded-Host': 'agy-hub.example.ts.net',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(shRes.status, 200);
    const shText = await shRes.text();
    assert.match(shText, /export AGY_HUB_URL='https:\/\/agy-hub\.example\.ts\.net'/);
    assert.match(shText, /bigsasi\/antigravity-fleet/);
    assert.match(shText, /your-org\/your-config/);
    assert.match(shText, /scripts\/bootstrap\.mjs" --config-root "\$\{CONFIG_DIR\}" --push/);

    // Malicious header injection is rejected safely
    const injectedRes = await fetch(`${baseUrl}/onboard.sh`, {
      headers: { 'X-Forwarded-Host': "evil.com'; rm -rf / #" },
    });
    assert.equal(injectedRes.status, 200);
    const injectedText = await injectedRes.text();
    assert.doesNotMatch(injectedText, /rm -rf/);

    // When configRoot has no fleet.json and no AGY_CONFIG_REPO, uses safe placeholder
    const bareDir = makeTempDir('agy-bare-cfg-');
    const bareData = makeTempDir('agy-bare-data-');
    const bareHub = createHubServer({
      configRoot: bareDir,
      dataDir: bareData,
      env: {},
      port: 0,
      execTailscale: () => '',
    });
    try {
      const { url } = await bareHub.start();
      const barePs = await (await fetch(`${url}/onboard.ps1`)).text();
      assert.match(barePs, /<your-user>\/antigravity-config/);
      assert.match(barePs, /bigsasi\/antigravity-fleet/);
    } finally {
      await bareHub.stop();
      fs.rmSync(bareDir, { recursive: true, force: true });
      fs.rmSync(bareData, { recursive: true, force: true });
    }
  });

  it('GET / serves self-contained offline dashboard HTML with zero external CDN dependencies', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/i);
    assert.ok(res.headers.get('content-security-policy'));
    const html = await res.text();
    assert.match(html, /Fleet Matrix/);
    assert.match(html, /Projects Matrix/);
    assert.match(html, /Config Topology/);
    assert.match(html, /prefers-color-scheme/);
    assert.match(html, /cycle-theme/);
    assert.match(html, /<link[^>]+rel=["']icon["'][^>]+href=["']data:image\/svg\+xml/i);
    assert.doesNotMatch(html, /<script[^>]+src=["']https?:\/\//i);
    assert.doesNotMatch(html, /<link[^>]+href=["']https?:\/\//i);
    assert.doesNotMatch(html, /tailwindcss\.min\.js/i);

    const favRes = await fetch(`${baseUrl}/favicon.ico`);
    assert.equal(favRes.status, 204);

    const fnMatch = html.match(/function getVisibleInstanceProjectNames\(inst\)\s*\{[\s\S]*?\n\s*\}/);
    assert.ok(fnMatch, 'getVisibleInstanceProjectNames helper must exist');
    const getVisible = new Function(`${fnMatch[0]}; return getVisibleInstanceProjectNames;`)();
    const filtered = getVisible({
      projects: [
        { name: 'acme/web-app', profile: 'code-repo' },
        { name: 'ScratchArchive', profile: 'ignore' },
        { name: 'acme/handbook', profile: 'docs-only' },
      ],
    });
    assert.deepEqual(filtered, ['acme/web-app', 'acme/handbook']);
    assert.doesNotMatch(html, /\(inst\.projects \|\| \[\]\)\.map/);

    assert.match(html, /set-project-filter/);
    assert.match(html, /Local &amp; Hosts|Local & Hosts/);
    assert.match(html, /Remote Cloud/);
    assert.match(html, /GitHub Repos/);
    assert.match(html, /Host\/SSH/);
    assert.match(html, /remoteProjects/);
    assert.match(html, /Workspace Folders/);
    assert.match(html, /Project Settings Overrides/);

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Dashboard must contain inline script');
    assert.doesNotThrow(() => new Function(scriptMatch[1]), 'Dashboard inline JS must parse cleanly');
  });

  it('--demo mode seeds synthetic fleet (violations, asleep laptop, stale remote skills) and all 6 synthetic projects', async () => {
    clearGitHubScanCache();
    const demoHub = createHubServer({
      demo: true,
      port: 0,
    });
    try {
      const { url } = await demoHub.start();

      const health = await (await fetch(`${url}/api/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(health.demo, true);
      assert.equal(health.activeHost, 'linux-srv');
      assert.equal(health.tailnetSuffix, 'example.ts.net');
      assert.equal(health.instanceCount, 6);

      const fleet = await (await fetch(`${url}/api/fleet`)).json();
      assert.equal(fleet.hub.demo, true);
      assert.deepEqual(
        fleet.instances.map((i) => i.instanceId).sort(),
        [
          'laptop/default',
          'linux-srv/dev',
          'linux-srv/ops',
          'linux-srv/sandbox',
          'remote-agents/cloud',
          'workstation/default',
        ]
      );

      // linux-srv/sandbox shows turbo vs proceed-in-sandbox, forbidden gmail, and 2 commits behind
      const sandbox = fleet.instances.find((i) => i.instanceId === 'linux-srv/sandbox');
      assert.equal(sandbox.status, 'err');
      assert.equal(sandbox.config.behindCount, 2);
      assert.ok(sandbox.violations.some((v) => v.layer === 'local' && v.field === 'config.permissionPreset' && v.actual === 'turbo'));
      assert.ok(sandbox.violations.some((v) => v.layer === 'local' && v.field === 'config.plugins' && v.actual === 'gmail'));
      assert.ok(sandbox.violations.some((v) => v.layer === 'base' && v.field === 'config.behindCount' && v.actual === 2));

      // laptop/default is asleep & 1 behind
      const laptop = fleet.instances.find((i) => i.instanceId === 'laptop/default');
      assert.equal(laptop.online, false);
      assert.equal(laptop.config.behindCount, 1);
      assert.equal(laptop.status, 'warn');

      // remote-agents/cloud has 2 skills stale
      const remote = fleet.instances.find((i) => i.instanceId === 'remote-agents/cloud');
      assert.equal(remote.status, 'warn');
      const staleSkills = remote.violations.filter((v) => v.field === 'remoteSync.syncedSkills');
      assert.equal(staleSkills.length, 2);

      // Projects: all 6 synthetic projects across all 5 source filter buckets
      const projData = await (await fetch(`${url}/api/projects`)).json();
      assert.equal(projData.ok, true);
      assert.equal(projData.github.ok, true);
      assert.deepEqual(
        projData.projects.map((p) => p.name).sort(),
        [
          'acme/api-service',
          'acme/cli-tool',
          'acme/handbook',
          'acme/legacy-service',
          'acme/web-app',
          'external/eval-pr',
        ]
      );
      assert.deepEqual(projData.countsBySource, {
        antigravity: 5,
        local: 4,
        remoteCloud: 1,
        githubUnregistered: 1,
      });

      const webApp = projData.projects.find((p) => p.name === 'acme/web-app');
      assert.equal(webApp.status, 'ok');
      assert.deepEqual(webApp.instances.sort(), ['linux-srv/dev', 'workstation/default']);
    } finally {
      await demoHub.stop();
    }
  });

  it('handles malformed JSON, unknown routes, and live Tailscale peer sleep status on refresh', async () => {
    const malformedRes = await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(malformedRes.status, 400);

    const notFoundRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(notFoundRes.status, 404);

    await fetch(`${baseUrl}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeSnapshot()),
    });

    mockTailscaleOnline = false;
    const refreshRes = await fetch(`${baseUrl}/api/refresh`, { method: 'POST' });
    assert.equal(refreshRes.status, 200);

    const fleetRes = await fetch(`${baseUrl}/api/fleet`);
    const fleet = await fleetRes.json();
    const ws = fleet.instances.find((i) => i.instanceId === 'workstation/default');
    assert.ok(ws);
    assert.equal(ws.online, false);
    const wsHost = fleet.hosts.find((h) => h.name === 'Workstation');
    assert.ok(wsHost);
    assert.equal(wsHost.online, false);
  });

  it('starts directly via `node hub/server.mjs --demo --port 0` CLI', async () => {
    const cliDataDir = makeTempDir('agy-hub-cli-');
    const serverPath = path.join(ENGINE_ROOT, 'hub', 'server.mjs');
    const child = spawn(
      process.execPath,
      [serverPath, '--demo', '--port', '0', '--data-dir', cliDataDir],
      {
        cwd: ENGINE_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    try {
      const startedUrl = await new Promise((resolve, reject) => {
        let stderrBuf = '';
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for hub CLI startup: ${stderrBuf}`)),
          6000
        );

        child.stderr.on('data', (chunk) => {
          stderrBuf += chunk.toString('utf8');
          for (const line of stderrBuf.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
              const evt = JSON.parse(line);
              if (evt.event === 'hub_started' && evt.url) {
                clearTimeout(timer);
                resolve(evt.url);
                return;
              }
            } catch {
              // ignore non-JSON lines
            }
          }
        });

        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Hub CLI exited early with code ${code}: ${stderrBuf}`));
        });
      });

      const healthRes = await fetch(`${startedUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.demo, true);
      assert.equal(health.service, 'agy-hub');
    } finally {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
      fs.rmSync(cliDataDir, { recursive: true, force: true });
    }
  });
});
