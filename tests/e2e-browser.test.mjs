import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { getBrowserSkipReason, launchBrowser } from './helpers/cdp-browser.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENGINE_ROOT = path.resolve(__dirname, '..');
const HUB_SERVER_PATH = path.join(ENGINE_ROOT, 'hub', 'server.mjs');

const AGY_ENV_KEYS = [
  'AGY_ENGINE_ROOT',
  'AGY_CONFIG_ROOT',
  'AGY_HUB_URL',
  'AGY_HUB_HOST',
  'AGY_HUB_PORT',
  'AGY_HUB_DATA_DIR',
  'AGY_MEMORY_DIR',
  'AGY_PROFILE',
  'AGY_ISOLATION',
  'AGY_INSTANCE_ID',
  'AGY_REPORT_TOKEN',
  'AGY_REPORT_TOKENS',
  'AGY_GITHUB_OWNER',
];

function createCleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of AGY_ENV_KEYS) {
    delete env[key];
  }
  return { ...env, ...overrides };
}

async function startDemoHubProcess(dataDir) {
  const child = spawn(
    process.execPath,
    [HUB_SERVER_PATH, '--demo', '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
    {
      cwd: ENGINE_ROOT,
      env: createCleanEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );

  let stderrBuf = '';
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for hub/server.mjs --demo startup.\nstderr:\n${stderrBuf}`));
    }, 10_000);

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      for (const line of stderrBuf.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const evt = JSON.parse(line);
          if (evt.event === 'hub_started' && typeof evt.url === 'string') {
            clearTimeout(timer);
            resolve(evt.url);
            return;
          }
        } catch {
          // Ignore non-JSON log lines
        }
      }
    });

    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`hub/server.mjs exited early (code=${code}).\nstderr:\n${stderrBuf}`));
    });
  });

  async function stop() {
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const forceTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(forceTimer);
          resolve();
        });
      });
    }
  }

  return { url, child, stop };
}

function assertZeroBrowserErrors(browser, label) {
  const { consoleErrors, pageErrors, httpErrors } = browser.getErrors();
  assert.deepEqual(
    consoleErrors,
    [],
    `${label}: unexpected console errors: ${JSON.stringify(consoleErrors)}`
  );
  assert.deepEqual(
    pageErrors,
    [],
    `${label}: unexpected page errors: ${JSON.stringify(pageErrors)}`
  );
  assert.deepEqual(
    httpErrors,
    [],
    `${label}: unexpected HTTP >=400 / network errors: ${JSON.stringify(httpErrors)}`
  );
}

const skipReason = getBrowserSkipReason();

describe('real-browser UI E2E (hub/server.mjs --demo)', { skip: skipReason || false }, () => {
  let tmpDataDir = null;
  let hubProc = null;
  let browser = null;

  before(async () => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-browser-hub-'));
    hubProc = await startDemoHubProcess(tmpDataDir);
    browser = await launchBrowser({ width: 1280, height: 900 });
  });

  after(async () => {
    if (browser) {
      await browser.close();
      browser = null;
    }
    if (hubProc) {
      await hubProc.stop();
      hubProc = null;
    }
    if (tmpDataDir && fs.existsSync(tmpDataDir)) {
      fs.rmSync(tmpDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      tmpDataDir = null;
    }
  });

  it('loads demo dashboard cleanly with 0 console, page, and HTTP >=400 errors (including /favicon.ico)', async () => {
    await browser.navigate(`${hubProc.url}/`);
    await browser.waitFor(
      () =>
        document.querySelectorAll('table.matrix tr.data-row').length >= 6 &&
        !(document.getElementById('app-root')?.textContent || '').includes('Loading live fleet state')
    );

    // Explicitly verify /favicon.ico returns 204 from inside the browser session too.
    const faviconStatus = await browser.evaluate(async () => {
      const res = await fetch('/favicon.ico');
      return res.status;
    });
    assert.equal(faviconStatus, 204, 'GET /favicon.ico should return 204 No Content');

    const headerText = await browser.evaluate(() => document.querySelector('.hub-bar')?.textContent || '');
    assert.match(headerText, /agy-hub/);
    assert.match(headerText, /Demo Data/);
    assert.match(headerText, /config@a4f2c19/);
    assert.match(headerText, /memory@9e11b04/);

    assertZeroBrowserErrors(browser, 'initial dashboard load');
  });

  it('renders grouped hosts and highlights linux-srv/sandbox with SVG Config Resolution Topology showing policy drift', async () => {
    const hostNames = await browser.evaluate(() =>
      Array.from(document.querySelectorAll('tr.host-group-row .font-semibold')).map((el) =>
        el.textContent.trim()
      )
    );
    assert.deepEqual(
      [...hostNames].sort(),
      ['laptop', 'linux-srv', 'remote-agents', 'workstation'],
      'Fleet Matrix must group all 4 synthetic demo hosts'
    );

    // Switch away to workstation/default first so clicking linux-srv/sandbox proves live row selection.
    await browser.click('tr.data-row[data-action="select-instance"][data-id="workstation/default"]');
    await browser.waitFor(() =>
      document
        .querySelector('tr.data-row[data-id="workstation/default"]')
        ?.classList.contains('row-selected')
    );

    await browser.click('tr.data-row[data-action="select-instance"][data-id="linux-srv/sandbox"]');
    await browser.waitFor(() =>
      document
        .querySelector('tr.data-row[data-id="linux-srv/sandbox"]')
        ?.classList.contains('row-selected')
    );

    const topoInfo = await browser.evaluate(() => {
      const svg = document.querySelector('svg[role="img"]');
      return {
        ariaLabel: svg?.getAttribute('aria-label') || '',
        svgText: svg?.textContent || '',
        workstationSelected: Boolean(
          document
            .querySelector('tr.data-row[data-id="workstation/default"]')
            ?.classList.contains('row-selected')
        ),
      };
    });

    assert.equal(topoInfo.workstationSelected, false);
    assert.equal(topoInfo.ariaLabel, 'Config resolution topology for linux-srv/sandbox');
    assert.match(topoInfo.svgText, /base\/ @7c80e12/);
    assert.match(topoInfo.svgText, /profiles\/sandbox/);
    assert.match(topoInfo.svgText, /ALERT:/);
    assert.match(topoInfo.svgText, /policy \/ sync drift item/i);

    assertZeroBrowserErrors(browser, 'fleet matrix & sandbox topology');
  });

  it('updates detail inspector when clicking every SVG topology layer node (base, profile, memory, local, runtime, project:*)', async () => {
    const layers = [
      {
        node: 'base',
        assertDetail: (text) => {
          assert.match(text, /Layer 1.*Shared Base/);
          assert.match(text, /@7c80e12/);
          assert.match(text, /behind @a4f2c19/);
        },
      },
      {
        node: 'profile',
        assertDetail: (text) => {
          assert.match(text, /Layer 2.*Profile Overlay/);
          assert.match(text, /profiles\/sandbox\/profile\.json/);
          assert.match(text, /proceed-in-sandbox/);
        },
      },
      {
        node: 'memory',
        assertDetail: (text) => {
          assert.match(text, /Layer 3.*Memory Isolation/);
          assert.match(text, /isolated/);
          assert.match(text, /agy-sandbox-memory/);
        },
      },
      {
        node: 'local',
        assertDetail: (text) => {
          assert.match(text, /Layer 4.*Instance-Local State/);
          assert.match(text, /config\.permissionPreset/);
          assert.match(text, /proceed-in-sandbox/);
          assert.match(text, /turbo/);
          assert.match(text, /gmail \(forbidden\)/);
        },
      },
      {
        node: 'runtime',
        assertDetail: (text) => {
          assert.match(text, /Effective Merged Stack.*linux-srv\/sandbox/);
          assert.match(text, /Active Violations & Drift/);
        },
      },
      {
        node: 'project:external/eval-pr',
        assertDetail: (text) => {
          assert.match(text, /Mounted Project Overlay.*external\/eval-pr/);
          assert.match(text, /Switch to Project Topology/);
        },
      },
    ];

    for (const { node, assertDetail } of layers) {
      const selector = `svg[role="img"] g.topo-node[data-action="select-node"][data-node="${node}"]`;
      await browser.click(selector);
      await browser.waitFor(
        `() => {
          const rect = document.querySelector(${JSON.stringify(`${selector} rect`)});
          return rect && rect.getAttribute('stroke') === 'var(--primary)';
        }`
      );
      const detailText = await browser.evaluate(
        () => document.querySelector('.topo-detail-card')?.textContent || ''
      );
      assertDetail(detailText);
    }

    assertZeroBrowserErrors(browser, 'topology layer node inspection');
  });

  it('filters Projects Matrix across all 5 source pills, inspects acme/web-app SVG, and jumps back to Instance Topology', async () => {
    await browser.click('button.tab-btn[data-action="switch-tab"][data-tab="projects"]');
    await browser.waitFor(() => document.querySelectorAll('.filter-pill').length === 5);

    const pillLabels = await browser.evaluate(() =>
      Array.from(document.querySelectorAll('.filter-pill')).map((el) =>
        el.querySelector('span')?.textContent.trim()
      )
    );
    assert.deepEqual(pillLabels, [
      'Antigravity',
      'Local & Hosts',
      'Remote Cloud',
      'GitHub Repos',
      'All',
    ]);

    const expectedCounts = [
      { filter: 'antigravity', rows: 5 },
      { filter: 'local', rows: 4 },
      { filter: 'remote-cloud', rows: 1 },
      { filter: 'github', rows: 5 },
      { filter: 'all', rows: 6 },
    ];

    for (const { filter, rows } of expectedCounts) {
      await browser.click(`button.filter-pill[data-action="set-project-filter"][data-filter="${filter}"]`);
      await browser.waitFor(
        `() => document.querySelector('button.filter-pill[data-filter="${filter}"]')?.classList.contains('active')`
      );
      const result = await browser.evaluate(() => ({
        rowCount: document.querySelectorAll('table.matrix tbody tr.data-row').length,
        summaryText: document.querySelector('.filter-bar')?.textContent || '',
      }));
      assert.equal(result.rowCount, rows, `Filter "${filter}" should render ${rows} rows`);
      assert.match(result.summaryText, new RegExp(`Showing ${rows} of 6`));
    }

    // Select acme/web-app and inspect Project Config Topology SVG.
    await browser.click('tr.data-row[data-action="select-project"][data-project="acme/web-app"]');
    await browser.waitFor(
      () =>
        document.querySelector('svg[role="img"]')?.getAttribute('aria-label') ===
        'Project config topology for acme/web-app'
    );

    const projSvgText = await browser.evaluate(
      () => document.querySelector('svg[role="img"]')?.textContent || ''
    );
    assert.match(projSvgText, /AGENTS\.md present/);
    assert.match(projSvgText, /\.agents\/rules:.*api-contracts\.md/);
    assert.match(projSvgText, /\.agents\/environment\.json/);

    // Click a mounted instance node in the Project Topology SVG to jump back to Instance Topology.
    await browser.click(
      'svg[role="img"] g.topo-node[data-action="select-instance"][data-id="linux-srv/dev"]'
    );
    await browser.waitFor(
      () =>
        document.querySelector('button.tab-btn[data-tab="fleet"]')?.classList.contains('active') &&
        document.querySelector('svg[role="img"]')?.getAttribute('aria-label') ===
          'Config resolution topology for linux-srv/dev'
    );

    const jumpedRowSelected = await browser.evaluate(() =>
      Boolean(
        document
          .querySelector('tr.data-row[data-id="linux-srv/dev"]')
          ?.classList.contains('row-selected')
      )
    );
    assert.equal(jumpedRowSelected, true, 'Jumping from project SVG must select linux-srv/dev in Fleet Matrix');

    assertZeroBrowserErrors(browser, 'projects matrix & cross-navigation');
  });

  it('toggles all 4 Onboard & Move Hub snippets without personal hostnames', async () => {
    await browser.click('button.tab-btn[data-action="switch-tab"][data-tab="onboard"]');
    await browser.waitFor(() => document.querySelector('.onboard-wrap') !== null);

    const modes = [
      { mode: 'windows', label: 'Windows PC', expectedPattern: /irm https?:\/\/127\.0\.0\.1:\d+\/onboard\.ps1 \| iex/ },
      { mode: 'linux', label: 'Linux / macOS', expectedPattern: /curl -fsSL https?:\/\/127\.0\.0\.1:\d+\/onboard\.sh \| sh/ },
      { mode: 'container', label: 'New Container Agent', expectedPattern: /spawn-agent\.mjs/ },
      { mode: 'move-hub', label: 'Move Hub Host', expectedPattern: /tailscale serve drain svc:agy-hub/ },
    ];

    for (const { mode, label, expectedPattern } of modes) {
      const btnSelector = `button[data-action="onboard-mode"][data-mode="${mode}"]`;
      const btnText = await browser.evaluate(
        `() => document.querySelector(${JSON.stringify(btnSelector)})?.textContent?.trim() || ''`
      );
      assert.equal(btnText, label);

      await browser.click(btnSelector);
      await browser.waitFor(
        `() => document.querySelector(${JSON.stringify(btnSelector)})?.classList.contains('btn-primary')`
      );

      const snippet = await browser.evaluate(
        () => document.querySelector('.onboard-wrap .code-box pre')?.textContent || ''
      );
      assert.match(snippet, expectedPattern, `Onboard mode "${mode}" snippet mismatch`);
      assert.doesNotMatch(snippet, /\btail[0-9a-f]{4,}\.ts\.net\b/i);
      assert.doesNotMatch(snippet, /\b(?:LAPTOP|DESKTOP)-[A-Z0-9]{6,}\b/);
      assert.doesNotMatch(snippet, /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/);
    }

    assertZeroBrowserErrors(browser, 'onboard & move hub tab');
  });

  it('flips theme cleanly and switches to narrow 430x900 side-pane mode with vertical Config Resolution Chain and working Back button', async () => {
    // Cycle theme: system -> dark -> light -> system
    const readThemeState = () =>
      browser.evaluate(() => ({
        attr: document.documentElement.getAttribute('data-theme'),
        btnText: document.querySelector('button[data-action="cycle-theme"]')?.textContent?.trim() || '',
        bg: getComputedStyle(document.documentElement).backgroundColor,
      }));

    const initial = await readThemeState();
    assert.equal(initial.attr, null);
    assert.equal(initial.btnText, 'Theme: Auto');

    await browser.click('button[data-action="cycle-theme"]');
    await browser.waitFor(() => document.documentElement.getAttribute('data-theme') === 'dark');
    const dark = await readThemeState();
    assert.equal(dark.btnText, 'Theme: Dark');
    assert.equal(dark.bg, 'rgb(11, 17, 32)');

    await browser.click('button[data-action="cycle-theme"]');
    await browser.waitFor(() => document.documentElement.getAttribute('data-theme') === 'light');
    const light = await readThemeState();
    assert.equal(light.btnText, 'Theme: Light');
    assert.equal(light.bg, 'rgb(248, 250, 252)');

    await browser.click('button[data-action="cycle-theme"]');
    await browser.waitFor(() => document.documentElement.getAttribute('data-theme') === null);

    // Switch back to Fleet tab, then resize to 430x900 narrow side-pane mode
    await browser.click('button.tab-btn[data-action="switch-tab"][data-tab="fleet"]');
    await browser.waitFor(() => document.querySelector('table.matrix') !== null);

    await browser.setViewport(430, 900);
    await browser.waitFor(
      () =>
        document.querySelectorAll('.compact-list .host-card').length === 4 &&
        document.querySelector('table.matrix') === null
    );

    // Tap linux-srv/sandbox card -> opens vertical Config Resolution Chain
    await browser.click('button.host-card-item[data-action="select-instance"][data-id="linux-srv/sandbox"]');
    await browser.waitFor(
      () =>
        document.querySelector('button[data-action="pane-back"]') !== null &&
        document.querySelectorAll('.stack-node-btn').length === 5
    );

    const compactDetail = await browser.evaluate(() => ({
      hasChainTitle: (document.getElementById('app-root')?.textContent || '').includes(
        'Config Resolution Chain'
      ),
      hasDesktopSvg: document.querySelector('svg.topo-svg') !== null,
      backText: document.querySelector('button[data-action="pane-back"]')?.textContent?.trim() || '',
    }));
    assert.equal(compactDetail.hasChainTitle, true);
    assert.equal(compactDetail.hasDesktopSvg, false);
    assert.match(compactDetail.backText, /Back/);

    // Tap Local State vertical layer button and verify detail updates
    await browser.click('button.stack-node-btn[data-action="select-node"][data-node="local"]');
    await browser.waitFor(() =>
      document.querySelector('.topo-detail-card')?.textContent?.includes('Layer 4')
    );

    // Click ← Back to return to compact host cards
    await browser.click('button[data-action="pane-back"]');
    await browser.waitFor(
      () =>
        document.querySelector('button[data-action="pane-back"]') === null &&
        document.querySelectorAll('.compact-list .host-card').length === 4
    );

    assertZeroBrowserErrors(browser, 'theme toggle & compact 430x900 side-pane');
  });
});
