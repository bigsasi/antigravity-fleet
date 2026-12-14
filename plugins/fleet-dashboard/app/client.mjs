import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Fleet Dashboard', version: '1.0.0' }, {});

const state = {
  data: null,
  hasLoaded: false,
  loading: true,
  syncText: 'Connecting...',
  syncTone: 'warn',
  error: null,
  canSendMessage: false,
  canCallTools: true,
  compact: typeof window !== 'undefined' ? window.innerWidth < 640 : false,
  tab: 'fleet', // 'fleet' | 'projects' | 'onboard'
  projectSourceFilter: 'antigravity', // 'antigravity' | 'local' | 'remote-cloud' | 'github' | 'all'
  selectedType: 'instance', // 'instance' | 'project'
  selectedId: null,
  activeNode: 'runtime', // 'base' | 'profile' | 'memory' | 'local' | 'runtime' | 'project:<name>' | 'repo-layer'
  paneDetailOpen: false,
  onboardMode: 'container', // 'windows' | 'linux' | 'container' | 'move-hub'
  showIgnoredProjects: false,
  pendingInitialView: null,
};

let toastTimer = null;

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2400);
}

function copyText(text, label) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  } else {
    fallbackCopy(text);
  }
  showToast(label || 'Copied to clipboard');
}

function fallbackCopy(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  } catch {
    // Clipboard unavailable in restricted context
  }
}

function allInstances() {
  if (!state.data?.hosts) return [];
  return state.data.hosts.flatMap((h) =>
    (h.instances || []).map((i) => ({ ...i, hostObj: h }))
  );
}

function getInstance(id) {
  return allInstances().find((i) => i.id === id) || null;
}

function getProject(name) {
  return (state.data?.projects || []).find((p) => p.name === name) || null;
}

function getProjectSource(p) {
  if (p && typeof p.source === 'string' && p.source) return p.source;
  return p && Array.isArray(p.instances) && p.instances.length > 0
    ? 'antigravity-local'
    : 'github-unregistered';
}

function isAntigravityProject(p) {
  const s = getProjectSource(p);
  return s === 'antigravity-local' || s === 'antigravity-host' || s === 'remote-cloud';
}

function isLocalHostProject(p) {
  const s = getProjectSource(p);
  return s === 'antigravity-local' || s === 'antigravity-host';
}

function isRemoteCloudProject(p) {
  return getProjectSource(p) === 'remote-cloud';
}

function isGitHubScannedProject(p) {
  if (!p) return false;
  const s = getProjectSource(p);
  return (
    s === 'github-unregistered' ||
    (Array.isArray(p.sources) && p.sources.includes('github')) ||
    Boolean(p.githubUrl)
  );
}

function getVisibleBaseProjects() {
  const all = state.data?.projects || [];
  return state.showIgnoredProjects ? all : all.filter((p) => p.profile !== 'ignore');
}

function getFilteredProjects(filter) {
  const activeFilter = filter || state.projectSourceFilter || 'antigravity';
  const base = getVisibleBaseProjects();
  if (activeFilter === 'antigravity') return base.filter(isAntigravityProject);
  if (activeFilter === 'local') return base.filter(isLocalHostProject);
  if (activeFilter === 'remote-cloud') return base.filter(isRemoteCloudProject);
  if (activeFilter === 'github') return base.filter(isGitHubScannedProject);
  return base;
}

function getRemoteProjectsSnippet() {
  const owner = state.data?.githubScanner?.owner || '<owner>';
  return [
    '"remoteProjects": [',
    '  {',
    '    "name": "My Cloud Project",',
    `    "repos": ["${owner}/<repo>"],`,
    '    "driveResources": [],',
    '    "profile": "code-repo",',
    '    "notes": "Google Remote Agents cloud workspace"',
    '  }',
    ']',
  ].join('\n');
}

function projectSourceBadge(source) {
  if (source === 'antigravity-local') return `<span class="pill pill-info">Local</span>`;
  if (source === 'antigravity-host') return `<span class="pill pill-accent">Host/SSH</span>`;
  if (source === 'remote-cloud') return `<span class="pill pill-mem">Remote Cloud</span>`;
  if (source === 'disk-unregistered') return `<span class="pill pill-warn">Disk</span>`;
  return `<span class="pill pill-muted">GitHub</span>`;
}

function formatSettingValue(val) {
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  return String(val ?? '');
}

function getProfile(name) {
  const profiles = state.data?.profiles || {};
  return (
    profiles[name] || {
      name: name || 'personal',
      memoryScope: 'shared',
      expectedPermission: 'turbo',
      forbiddenPlugins: [],
      extraRules: [],
      extraSkills: [],
      excludedSkills: [],
    }
  );
}

function getBaseInventory() {
  return state.data?.baseInventory || { rules: [], skills: [], hooks: [] };
}

function defaultActiveNodeForInstance(inst) {
  if (!inst || !Array.isArray(inst.violations) || !inst.violations.length) {
    return 'runtime';
  }
  const top = inst.violations.find((v) => v.severity === 'err') || inst.violations[0];
  return top.layer || 'runtime';
}

function chooseDefaultSelection(data) {
  const instances = (data?.hosts || []).flatMap((h) => h.instances || []);
  const allNonIgnored = (data?.projects || []).filter((p) => p.profile !== 'ignore');
  const iv = { ...(state.pendingInitialView || {}), ...(data?.initialView || {}) };
  state.pendingInitialView = null;

  if (iv.selectedProject && allNonIgnored.some((p) => p.name === iv.selectedProject)) {
    const targetProj = allNonIgnored.find((p) => p.name === iv.selectedProject);
    if (targetProj && !getFilteredProjects().some((p) => p.name === targetProj.name)) {
      state.projectSourceFilter = 'all';
    }
    state.tab = 'projects';
    state.selectedType = 'project';
    state.selectedId = iv.selectedProject;
    state.activeNode = 'repo-layer';
    return;
  }

  if (iv.selectedInstanceId && instances.some((i) => i.id === iv.selectedInstanceId)) {
    const target = instances.find((i) => i.id === iv.selectedInstanceId);
    state.tab = 'fleet';
    state.selectedType = 'instance';
    state.selectedId = target.id;
    state.activeNode = defaultActiveNodeForInstance(target);
    return;
  }

  if (iv.tab && ['fleet', 'projects', 'onboard'].includes(iv.tab)) {
    state.tab = iv.tab;
  }

  const filteredProjects = getFilteredProjects();

  // Keep existing selection if still present after refresh.
  if (state.selectedType === 'instance' && state.selectedId && instances.some((i) => i.id === state.selectedId)) {
    return;
  }
  if (state.selectedType === 'project' && state.selectedId && filteredProjects.some((p) => p.name === state.selectedId)) {
    return;
  }

  // Otherwise focus the first err/warn/item in the active view.
  if (state.tab === 'projects') {
    const first =
      filteredProjects.find((p) => p.status === 'err') ||
      filteredProjects.find((p) => p.status === 'warn') ||
      filteredProjects[0] ||
      null;
    state.selectedType = 'project';
    state.selectedId = first ? first.name : null;
    state.activeNode = 'repo-layer';
    return;
  }

  if (instances.length > 0) {
    const first =
      instances.find((i) => i.status === 'err') ||
      instances.find((i) => i.status === 'warn') ||
      instances[0];
    state.selectedType = 'instance';
    state.selectedId = first.id;
    state.activeNode = defaultActiveNodeForInstance(first);
  }
}

function applyPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  state.data = payload;
  state.hasLoaded = true;
  state.loading = false;
  state.error = null;
  state.syncText = payload.mode === 'hub' ? 'Hub Live' : 'Local Audit';
  state.syncTone = payload.mode === 'hub' ? 'ok' : 'warn';
  chooseDefaultSelection(payload);
  render();
}

async function refreshFleetState(forceHubRefresh = false) {
  if (!state.canCallTools) return;
  state.loading = true;
  state.syncText = 'Refreshing...';
  state.syncTone = 'warn';
  render();

  try {
    const res = await app.callServerTool({
      name: 'refresh_fleet_state',
      arguments: { forceHubRefresh },
    });
    if (res?.isError) {
      throw new Error('Server tool returned an error');
    }
    if (res?.structuredContent) {
      applyPayload(res.structuredContent);
      showToast(
        res.structuredContent.mode === 'hub'
          ? 'Refreshed fleet snapshots from Hub'
          : 'Refreshed live local audit'
      );
    } else {
      state.loading = false;
      state.syncText = 'No Data';
      state.syncTone = 'err';
      render();
    }
  } catch (err) {
    state.loading = false;
    state.syncText = 'Refresh Failed';
    state.syncTone = 'err';
    state.error = err?.message || 'Unable to refresh fleet state';
    render();
    showToast('Refresh failed');
  }
}

function buildInstanceRemediationPrompt(inst) {
  const lines = [
    `Inspect and help fix configuration drift on Antigravity instance \`${inst.id}\` (profile: \`${inst.profile}\`, isolation: \`${inst.isolation}\`).`,
  ];
  if (inst.violations?.length) {
    lines.push('Current policy / drift findings:');
    for (const v of inst.violations) {
      lines.push(`- [${v.layer}] ${v.field}: expected \`${v.expected}\`, actual \`${v.actual}\` (${v.severity})`);
    }
  } else {
    lines.push(`Current status is nominal (config@${inst.configSha || 'unknown'}, ${inst.plugins.length} plugins). Please verify its runtime config stack.`);
  }
  if (inst.fixCmd) {
    lines.push(`Suggested remediation command: \`${inst.fixCmd}\``);
  }
  lines.push('Explain the safest minimal fix and ask before applying any destructive or remote changes.');
  return lines.join('\n');
}

function buildProjectRemediationPrompt(proj) {
  const lines = [
    `Review and fix Antigravity project configuration compliance for \`${proj.name}\` (${proj.repo}, profile: \`${proj.profile}\`).`,
  ];
  if (proj.issues?.length) {
    lines.push('Open compliance gaps:');
    for (const issue of proj.issues) {
      lines.push(`- ${issue}`);
    }
  }
  lines.push(
    `Current state: AGENTS.md=${proj.agentsMd ? 'present' : 'missing'}, .agents/rules=${proj.rulesFiles.length}, .agents/environment.json=${proj.envJson ? 'present' : 'missing'}.`
  );
  lines.push('Suggest or apply the minimal non-destructive config files needed.');
  return lines.join('\n');
}

async function askAgentToFix(targetType, targetId) {
  if (!state.canSendMessage) return;
  let prompt = '';
  if (targetType === 'instance') {
    const inst = getInstance(targetId);
    if (!inst) return;
    prompt = buildInstanceRemediationPrompt(inst);
  } else {
    const proj = getProject(targetId);
    if (!proj) return;
    prompt = buildProjectRemediationPrompt(proj);
  }

  try {
    const result = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    });
    if (result?.isError) {
      showToast('Host declined message');
    } else {
      showToast('Sent remediation request to agent');
    }
  } catch {
    showToast('Could not send message in this view');
  }
}

async function askAgentToRegisterRemoteProjects() {
  if (!state.canSendMessage) return;
  const snippet = getRemoteProjectsSnippet();
  const prompt = [
    'Help me register my Google Remote Agents cloud projects in `fleet.json` under `remoteProjects` so they appear in the Fleet Dashboard alongside my local Antigravity projects with live GitHub `.agents/` enrichment.',
    'Google Remote Agents cloud projects do not have a local API yet, so ask me for their project names, attached GitHub repositories (`owner/repo`), optional Google Drive resources, and profile (`code-repo` or `docs-only`), then update `fleet.json` cleanly using this schema:',
    '```json',
    snippet,
    '```',
  ].join('\n');

  try {
    const result = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    });
    if (result?.isError) {
      showToast('Host declined message');
    } else {
      showToast('Asked agent to help register Remote Cloud projects');
    }
  } catch {
    showToast('Could not send message in this view');
  }
}

function statusBadge(status, label) {
  if (status === 'ok') {
    return `<span class="pill pill-ok"><span class="dot dot-ok"></span>${esc(label || 'Nominal')}</span>`;
  }
  if (status === 'warn') {
    return `<span class="pill pill-warn"><span class="dot dot-warn"></span>${esc(label || 'Drift')}</span>`;
  }
  if (status === 'na') {
    return `<span class="pill pill-muted">${esc(label || 'N/A')}</span>`;
  }
  return `<span class="pill pill-err"><span class="dot dot-err"></span>${esc(label || 'Violation')}</span>`;
}

function isolationBadge(type) {
  if (type === 'container') return `<span class="pill pill-accent mono">container</span>`;
  if (type === 'cloud') return `<span class="pill pill-info mono">cloud</span>`;
  return `<span class="pill pill-muted mono">native</span>`;
}

function checkIcon(val) {
  return val
    ? `<span class="txt-ok bold">&#10003;</span>`
    : `<span class="txt-muted">&mdash;</span>`;
}

function strokeForStatus(st) {
  if (st === 'err') return 'var(--c-err)';
  if (st === 'warn') return 'var(--c-warn)';
  if (st === 'na') return 'var(--c-border)';
  return 'var(--c-ok)';
}

function getHubBaseUrlForSnippets() {
  const hub = state.data?.hub;
  if (hub?.url) return hub.url.replace(/\/+$/, '');
  const svc = hub?.serviceName || 'agy-hub';
  if (hub?.tailnetSuffix) return `https://${svc}.${hub.tailnetSuffix}`;
  return `https://${svc}.<your-tailnet>.ts.net`;
}

function getOnboardSnippet(mode) {
  const baseUrl = getHubBaseUrlForSnippets();
  const svc = state.data?.hub?.serviceName || 'agy-hub';
  if (mode === 'windows') {
    return {
      title: 'Windows PC',
      note: `Auto-discovers ${svc} over Tailscale MagicDNS and composes ~/.gemini/config/ safely without overwriting config.json or OAuth tokens.`,
      cmd: `irm ${baseUrl}/onboard.ps1 | iex`,
    };
  }
  if (mode === 'linux') {
    return {
      title: 'Linux / macOS',
      note: 'Idempotent bootstrap preserving local config.json, mcp_config.json, and OAuth tokens.',
      cmd: `curl -fsSL ${baseUrl}/onboard.sh | sh`,
    };
  }
  if (mode === 'container') {
    return {
      title: 'New Container Agent',
      note: 'Spawns a Debian glibc container with isolated .gemini volume, read-only preferences.md, agy remote-control, and sshd.',
      cmd: `node ~/.antigravity-src/antigravity-fleet/scripts/spawn-agent.mjs \\\n  --config-root ~/.antigravity-src/antigravity-config \\\n  --name dev-api --profile dev --workspace ~/code/my-api`,
    };
  }
  return {
    title: 'Move Hub Host',
    note: `Drain svc:${svc} on the old host and bind it on the new host — zero client config edits needed.`,
    cmd: `tailscale serve drain svc:${svc}\n# On the new Hub host:\n${state.data?.hub?.tailscaleServeHint || `tailscale serve --service=svc:${svc} --https=443 http://127.0.0.1:8787`}`,
  };
}

function renderTopChrome() {
  const data = state.data;
  const s = data.summary;
  const hub = data.hub;
  const visibleProjects = (data.projects || []).filter((p) => p.profile !== 'ignore');
  const antigravityCount =
    typeof data.countsBySource?.antigravity === 'number'
      ? data.countsBySource.antigravity
      : visibleProjects.filter(isAntigravityProject).length;

  const dotClass = hub.connected ? 'dot-ok' : 'dot-warn';
  const hubTitle = hub.connected ? hub.serviceName : 'Local Offline Audit';
  const hubBadge = hub.connected
    ? `${hub.method}${hub.activeHost ? ` · ${hub.activeHost}` : ''}`
    : 'local-offline';

  return `
    <header class="top-bar">
      <div class="top-left">
        <span class="dot ${dotClass}"></span>
        <div class="minw0">
          <div class="top-title-row">
            <span class="title-strong">${esc(hubTitle)}</span>
            ${hub.url ? `<span class="mono txt-muted trunc">${esc(hub.url)}</span>` : ''}
            <span class="pill pill-info">${esc(hubBadge)}</span>
            <span class="pill ${state.syncTone === 'ok' ? 'pill-ok' : state.syncTone === 'err' ? 'pill-err' : 'pill-warn'}">${esc(state.syncText)}</span>
          </div>
          <div class="top-sub">
            Target <span class="mono txt-primary">config@${esc(data.targets?.configSha || 'local')}</span>
            &middot; <span class="mono txt-primary">memory@${esc(data.targets?.memorySha || 'local')}</span>
            &middot; <span>${s.nominalInstances}/${s.totalInstances} nominal</span>
            ${s.errInstances ? ` &middot; <span class="txt-err bold">${s.errInstances} policy ${s.errInstances === 1 ? 'alert' : 'alerts'}</span>` : ''}
            ${s.warnInstances ? ` &middot; <span class="txt-warn bold">${s.warnInstances} drift/stale</span>` : ''}
          </div>
        </div>
      </div>
      <div class="top-actions">
        <button type="button" class="btn" data-action="refresh" ${state.loading ? 'disabled' : ''}>${state.loading ? 'Refreshing...' : 'Refresh'}</button>
        <button type="button" class="btn btn-primary" data-action="switch-tab" data-tab="onboard">+ Onboard / Move Hub</button>
      </div>
    </header>

    ${
      data.mode === 'local-offline'
        ? `
      <div class="offline-strip">
        <div class="offline-head">
          <span class="pill pill-warn">Offline Fallback</span>
          <span>${esc(hub.error || 'No reachable agy-hub found; displaying live local read-only audit.')}</span>
        </div>
        <div class="offline-cmds">
          <div class="cmd-chip">
            <span class="txt-muted">Start Hub:</span>
            <code class="mono">${esc(hub.startHint)}</code>
            <button type="button" class="btn-mini" data-action="copy-text" data-text="${esc(hub.startHint)}" data-label="Copied Hub start command">Copy</button>
          </div>
          <div class="cmd-chip">
            <span class="txt-muted">Expose on Tailscale:</span>
            <code class="mono">${esc(hub.tailscaleServeHint)}</code>
            <button type="button" class="btn-mini" data-action="copy-text" data-text="${esc(hub.tailscaleServeHint)}" data-label="Copied Tailscale serve command">Copy</button>
          </div>
        </div>
      </div>
    `
        : ''
    }

    <nav class="tab-bar" role="tablist">
      <div class="tabs-left">
        <button type="button" role="tab" aria-selected="${state.tab === 'fleet'}" class="tab-btn ${state.tab === 'fleet' ? 'active' : ''}" data-action="switch-tab" data-tab="fleet">
          Fleet Matrix (${s.totalInstances})
        </button>
        <button type="button" role="tab" aria-selected="${state.tab === 'projects'}" class="tab-btn ${state.tab === 'projects' ? 'active' : ''}" data-action="switch-tab" data-tab="projects">
          Projects Matrix (${antigravityCount})
        </button>
        <button type="button" role="tab" aria-selected="${state.tab === 'onboard'}" class="tab-btn ${state.tab === 'onboard' ? 'active' : ''}" data-action="switch-tab" data-tab="onboard">
          Onboard &amp; Move Hub
        </button>
      </div>
      ${state.compact ? '' : `<span class="tab-hint">Click any row &rarr; inspect its live Config Topology below</span>`}
    </nav>
  `;
}

function renderFleetMatrix(compact) {
  const hosts = state.data.hosts || [];
  if (hosts.length === 0) {
    return `<div class="empty-box">No Antigravity instances discovered yet. Run bootstrap or start agy-hub to report instances.</div>`;
  }

  if (compact) {
    return `<div class="compact-list">${hosts
      .map(
        (h) => `
      <div class="host-card">
        <div class="host-card-hdr">
          <div class="flex-row minw0">
            <span class="dot ${h.online ? 'dot-ok' : 'dot-muted'}"></span>
            <span class="bold trunc">${esc(h.name)}</span>
            ${h.isHubHost ? `<span class="pill pill-info">HUB</span>` : ''}
          </div>
          <span class="txt-muted trunc">${esc(h.os)}</span>
        </div>
        <div class="divide-y">
          ${(h.instances || [])
            .map((inst) => {
              const prof = getProfile(inst.profile);
              const ruleCount = inst.loadedRules?.length || (getBaseInventory().rules.length + (prof.extraRules?.length || 0));
              const stateLabel =
                inst.status === 'ok' ? 'OK' : inst.status === 'err' ? 'Policy' : 'Drift';
              return `
              <button type="button" class="compact-row" data-action="select-instance" data-id="${esc(inst.id)}">
                <div class="minw0 stack-xs">
                  <div class="flex-wrap-xs">
                    <span class="mono bold">${esc(inst.agent)}</span>
                    ${isolationBadge(inst.isolation)}
                    <span class="pill pill-muted">${esc(inst.profile)}</span>
                  </div>
                  <div class="txt-muted trunc">base + ${esc(inst.profile)} (${ruleCount} rules) &middot; mem: ${esc(inst.memoryScope)}</div>
                </div>
                ${statusBadge(inst.status, stateLabel)}
              </button>
            `;
            })
            .join('')}
        </div>
      </div>
    `
      )
      .join('')}</div>`;
  }

  return `
    <div class="table-wrap">
      <table class="matrix-table">
        <thead>
          <tr>
            <th>Host / Instance</th>
            <th>Loaded Config Stack</th>
            <th>Memory Mount</th>
            <th>Posture &amp; Plugins</th>
            <th>Mounted Projects</th>
            <th class="right">State</th>
          </tr>
        </thead>
        <tbody>
          ${hosts
            .map(
              (h) => `
            <tr class="host-group-row">
              <td colspan="6">
                <div class="host-group-flex">
                  <div class="flex-row">
                    <span class="dot ${h.online ? 'dot-ok' : 'dot-muted'}"></span>
                    <span class="bold">${esc(h.name)}</span>
                    <span class="txt-muted">${esc(h.os)}${h.dns ? ` &middot; ${esc(h.dns)}` : ''}</span>
                    ${h.isHubHost ? `<span class="pill pill-info">Active Hub</span>` : ''}
                    ${!h.online ? `<span class="pill pill-muted">Offline &middot; Cached</span>` : ''}
                  </div>
                  <span class="txt-muted">${h.instances.length} ${h.instances.length === 1 ? 'instance' : 'instances'}</span>
                </div>
              </td>
            </tr>
            ${(h.instances || [])
              .map((inst) => {
                const selected = state.selectedType === 'instance' && state.selectedId === inst.id;
                const prof = getProfile(inst.profile);
                const base = getBaseInventory();
                const totalRules = inst.loadedRules?.length || (base.rules.length + (prof.extraRules?.length || 0));
                const totalSkills = inst.loadedSkills?.length || (base.skills.length + (prof.extraSkills?.length || 0));
                const permMismatch = prof.expectedPermission && inst.permission !== 'unknown' && inst.permission !== prof.expectedPermission;
                const stateLabel =
                  inst.status === 'ok'
                    ? 'Nominal'
                    : inst.status === 'err'
                      ? `${inst.violations.length} ${inst.violations.length === 1 ? 'alert' : 'alerts'}`
                      : inst.seen === false
                        ? 'Offline'
                        : 'Drift';
                return `
                <tr class="data-row ${selected ? 'row-selected' : ''}" data-action="select-instance" data-id="${esc(inst.id)}">
                  <td class="indent-cell">
                    <div class="flex-row">
                      <span class="mono bold">${esc(inst.id)}</span>
                      ${isolationBadge(inst.isolation)}
                    </div>
                    <div class="txt-muted sub-line">${esc(inst.lastSeen)}</div>
                  </td>
                  <td>
                    <div class="flex-wrap-xs">
                      <span class="mono ${inst.behind > 0 || inst.dirty ? 'txt-warn bold' : ''}">base@${esc(inst.configSha || 'n/a')}</span>
                      <span class="txt-muted">+</span>
                      <span class="pill pill-muted mono">${esc(inst.profile)}</span>
                    </div>
                    <div class="txt-muted sub-line">${totalRules} rules &middot; ${totalSkills} skills &middot; ${esc(inst.hooksSummary)}</div>
                  </td>
                  <td>
                    <span class="pill pill-mem mono">${esc(inst.memoryScope)}</span>
                    <div class="txt-muted sub-line trunc-210">${esc(inst.memoryDetail)}</div>
                  </td>
                  <td>
                    <div class="${permMismatch ? 'txt-err bold' : ''}">${esc(inst.permission)}</div>
                    <div class="txt-muted sub-line">${inst.plugins.length} ${inst.plugins.length === 1 ? 'plugin' : 'plugins'}</div>
                  </td>
                  <td class="mono txt-muted">
                    ${
                      inst.projects.length
                        ? `${esc(inst.projects.slice(0, 2).join(', '))}${inst.projects.length > 2 ? ` +${inst.projects.length - 2}` : ''}`
                        : '&mdash;'
                    }
                  </td>
                  <td class="right">${statusBadge(inst.status, stateLabel)}</td>
                </tr>
              `;
              })
              .join('')}
          `
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderProjectsMatrix(compact) {
  const allProjects = state.data.projects || [];
  const ignoredCount = allProjects.filter((p) => p.profile === 'ignore').length;
  const baseVisible = getVisibleBaseProjects();
  const filtered = getFilteredProjects();
  const gh = state.data.githubScanner;
  const remoteSnippet = getRemoteProjectsSnippet();

  const nonIgnored = allProjects.filter((p) => p.profile !== 'ignore');
  const counts = state.data.countsBySource || {
    antigravity: nonIgnored.filter(isAntigravityProject).length,
    local: nonIgnored.filter(isLocalHostProject).length,
    remoteCloud: nonIgnored.filter(isRemoteCloudProject).length,
    githubUnregistered: nonIgnored.filter((p) => getProjectSource(p) === 'github-unregistered').length,
  };
  const githubCount = baseVisible.filter(isGitHubScannedProject).length;

  const ghBanner =
    gh && gh.ok === false
      ? `<div class="banner banner-warn mx-bar"><strong>GitHub scanner degraded:</strong> ${esc(gh.error || 'Unable to scan GitHub repos; showing locally reported projects only.')}</div>`
      : '';

  const filters = [
    { id: 'antigravity', label: 'Antigravity', count: counts.antigravity },
    { id: 'local', label: 'Local & Hosts', count: counts.local },
    { id: 'remote-cloud', label: 'Remote Cloud', count: counts.remoteCloud },
    { id: 'github', label: 'GitHub Repos', count: githubCount },
    { id: 'all', label: 'All', count: baseVisible.length },
  ];

  const filterToolbar = `
    <div class="sub-toolbar" style="flex-wrap:wrap">
      <div class="flex-wrap-xs" role="toolbar" aria-label="Filter projects by source">
        ${filters
          .map(
            (f) => `
          <button type="button" class="chip-btn ${state.projectSourceFilter === f.id ? 'active' : ''}" data-action="set-project-filter" data-filter="${esc(f.id)}">
            ${esc(f.label)} (${f.count})
          </button>
        `
          )
          .join('')}
      </div>
      <div class="flex-wrap-xs">
        <span class="txt-muted">Showing ${filtered.length} of ${baseVisible.length}</span>
        ${
          ignoredCount
            ? `<button type="button" class="btn-mini" data-action="toggle-ignored">${state.showIgnoredProjects ? 'Hide' : 'Show'} ignored (${ignoredCount})</button>`
            : ''
        }
      </div>
    </div>
  `;

  const askRemoteBtn = state.canSendMessage
    ? `<button type="button" class="btn btn-accent" data-action="ask-agent-remote-projects">Ask Agent to Register Remote Projects</button>`
    : '';
  const askRemoteMiniBtn = state.canSendMessage
    ? `<button type="button" class="btn-mini" data-action="ask-agent-remote-projects">Ask Agent to Register Remote Projects</button>`
    : '';

  if (state.projectSourceFilter === 'remote-cloud' && filtered.length === 0) {
    return `
      ${ghBanner}
      ${filterToolbar}
      <div class="onboard-wrap">
        <div class="inspector-card stack-md">
          <div class="inspector-hdr">
            <div>
              <div class="bold title-sm">No Remote Cloud projects registered yet</div>
              <div class="txt-muted sub-line">Google Remote Agents cloud projects live in Google&rsquo;s cloud backend and have no local API yet. Declare them under <span class="mono">remoteProjects</span> in <span class="mono">fleet.json</span> to track them here with live GitHub <span class="mono">.agents/</span> enrichment.</div>
            </div>
            <div class="flex-wrap-xs">
              <button type="button" class="btn btn-primary" data-action="copy-text" data-text="${esc(remoteSnippet)}" data-label="Copied fleet.json remoteProjects snippet">Copy fleet.json Snippet</button>
              ${askRemoteBtn}
            </div>
          </div>
          <div class="code-box">
            <pre class="mono code-pre">${esc(remoteSnippet)}</pre>
            <button type="button" class="btn-mini" data-action="copy-text" data-text="${esc(remoteSnippet)}" data-label="Copied fleet.json remoteProjects snippet">Copy</button>
          </div>
        </div>
      </div>
    `;
  }

  if (filtered.length === 0) {
    const emptyText =
      state.projectSourceFilter === 'github'
        ? 'No GitHub repositories scanned yet. Authenticate GitHub CLI (gh auth login) and click Refresh.'
        : 'No matching projects found in this filter view.';
    return `${ghBanner}${filterToolbar}<div class="empty-box">${esc(emptyText)}</div>`;
  }

  const remoteInlineNote =
    state.projectSourceFilter === 'antigravity' && counts.remoteCloud === 0
      ? `
        <div class="sub-toolbar" style="flex-wrap:wrap">
          <div class="flex-wrap-xs">
            <span class="pill pill-mem">Remote Cloud</span>
            <span class="txt-muted">Google Remote Agents cloud projects have no local API yet &mdash; register <span class="mono">remoteProjects</span> in <span class="mono">fleet.json</span> to track them here.</span>
          </div>
          <div class="flex-wrap-xs">
            <button type="button" class="btn-mini" data-action="copy-text" data-text="${esc(remoteSnippet)}" data-label="Copied fleet.json remoteProjects snippet">Copy fleet.json Snippet</button>
            ${askRemoteMiniBtn}
          </div>
        </div>
      `
      : '';

  return `
    ${ghBanner}
    ${filterToolbar}
    <div class="table-wrap">
      <table class="matrix-table">
        <thead>
          <tr>
            <th>Project</th>
            <th>Profile</th>
            <th class="center">AGENTS.md</th>
            <th class="center">Rules</th>
            <th class="center">env.json</th>
            ${compact ? '' : '<th>Mounted Instances</th>'}
            <th class="right">State</th>
          </tr>
        </thead>
        <tbody>
          ${filtered
            .map((p) => {
              const selected = state.selectedType === 'project' && state.selectedId === p.name;
              const src = getProjectSource(p);
              const folderCount = Array.isArray(p.folders) ? p.folders.length : 0;
              const settingsCount =
                p.projectSettings && typeof p.projectSettings === 'object'
                  ? Object.keys(p.projectSettings).length
                  : 0;
              const label =
                p.profile === 'ignore'
                  ? 'Ignored'
                  : p.status === 'ok'
                    ? 'Compliant'
                    : p.status === 'err'
                      ? 'Risk'
                      : 'Gaps';
              const mountedCell = p.instances.length
                ? esc(p.instances.join(', '))
                : src === 'remote-cloud'
                  ? 'remote-agents/cloud'
                  : 'GitHub only';
              return `
              <tr class="data-row ${selected ? 'row-selected' : ''}" data-action="select-project" data-id="${esc(p.name)}">
                <td>
                  <div class="flex-wrap-xs">
                    <span class="bold">${esc(p.name)}</span>
                    ${projectSourceBadge(src)}
                    ${folderCount > 1 ? `<span class="pill pill-muted">${folderCount} folders</span>` : ''}
                    ${settingsCount > 0 ? `<span class="pill pill-warn">${settingsCount} ${settingsCount === 1 ? 'override' : 'overrides'}</span>` : ''}
                  </div>
                  <div class="mono txt-muted sub-line">${esc(p.repo)}${p.stack ? ` &middot; ${esc(p.stack)}` : ''}</div>
                </td>
                <td><span class="pill pill-muted">${esc(p.profile)}</span></td>
                <td class="center">${checkIcon(p.agentsMd)}</td>
                <td class="center">${p.rulesFiles.length ? `<span class="mono txt-ok bold">${p.rulesFiles.length}</span>` : checkIcon(false)}</td>
                <td class="center">${checkIcon(p.envJson)}</td>
                ${compact ? '' : `<td class="mono txt-muted">${mountedCell}</td>`}
                <td class="right">${statusBadge(p.profile === 'ignore' ? 'na' : p.status, label)}</td>
              </tr>
            `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
    ${remoteInlineNote}
  `;
}

function renderInstanceTopology(inst, compact) {
  if (!inst) {
    return `<section class="topo-section"><div class="empty-box">Select an instance row above to inspect its Config Resolution Topology.</div></section>`;
  }

  const prof = getProfile(inst.profile);
  const base = getBaseInventory();
  const baseViol = inst.violations.filter((v) => v.layer === 'base');
  const profViol = inst.violations.filter((v) => v.layer === 'profile');
  const memViol = inst.violations.filter((v) => v.layer === 'memory');
  const localViol = inst.violations.filter((v) => v.layer === 'local');

  const baseSt = baseViol.some((v) => v.severity === 'err') ? 'err' : baseViol.length ? 'warn' : 'ok';
  const profSt = profViol.some((v) => v.severity === 'err') ? 'err' : profViol.length ? 'warn' : 'ok';
  const memSt = memViol.some((v) => v.severity === 'err') ? 'err' : memViol.length ? 'warn' : inst.memoryStatus || 'ok';
  const localSt = localViol.some((v) => v.severity === 'err') ? 'err' : localViol.length ? 'warn' : 'ok';
  const runtimeSt = inst.status;

  const baseRuleCount = base.rules.length;
  const baseSkillCount = base.skills.length;
  const extraRuleCount = (prof.extraRules || []).length;
  const totalRules = inst.loadedRules?.length || (baseRuleCount + extraRuleCount);
  const totalSkills = inst.loadedSkills?.length || (baseSkillCount + (prof.extraSkills || []).length);

  const localSubtitle =
    localSt === 'err' && localViol.length
      ? `ALERT: ${localViol.map((v) => v.field).join(' + ')}`
      : `${inst.permission} · ${inst.plugins.length} plugins`;

  const mountedProjects = inst.projects.slice(0, 3);
  const extraProjCount = Math.max(0, inst.projects.length - 3);

  const topoGraphic = compact
    ? `
      <div class="stack-sm">
        <div class="topo-label">Config Resolution Chain (tap a layer)</div>
        ${[
          {
            key: 'base',
            title: '1. Base Layer',
            sub: `base/ @${inst.configSha || 'n/a'} · ${baseRuleCount} rules · ${baseSkillCount} skills`,
            st: baseSt,
          },
          {
            key: 'profile',
            title: `2. Profile Overlay: ${prof.name}`,
            sub: `+${extraRuleCount} rules · expects ${prof.expectedPermission || 'any'}`,
            st: profSt,
          },
          {
            key: 'memory',
            title: `3. Memory Mount (${inst.memoryScope})`,
            sub: inst.memoryDetail,
            st: memSt,
          },
          {
            key: 'local',
            title: '4. Local State (Unmerged)',
            sub: `perm: ${inst.permission} · ${inst.plugins.length} plugins · ${inst.hooksSummary}`,
            st: localSt,
          },
          {
            key: 'runtime',
            title: `5. Effective Runtime: ${inst.id}`,
            sub: `${totalRules} active rules · ${totalSkills} skills · ${inst.projects.length} projects`,
            st: runtimeSt,
          },
        ]
          .map(
            (n) => `
          <button type="button" class="chain-btn ${state.activeNode === n.key ? 'active' : ''}" data-action="select-node" data-node="${esc(n.key)}">
            <div class="chain-top">
              <span class="bold">${esc(n.title)}</span>
              ${statusBadge(n.st, n.st === 'ok' ? 'OK' : n.st === 'err' ? 'Violation' : 'Drift')}
            </div>
            <div class="mono txt-muted trunc">${esc(n.sub)}</div>
          </button>
        `
          )
          .join('')}
        ${
          inst.projects.length
            ? `
          <div class="stack-xs">
            <div class="topo-label">Mounted Projects</div>
            <div class="flex-wrap-xs">
              ${inst.projects
                .map((prName) => {
                  const key = `project:${prName}`;
                  return `<button type="button" class="chip-btn ${state.activeNode === key ? 'active' : ''}" data-action="select-node" data-node="${esc(key)}">${esc(prName)}</button>`;
                })
                .join('')}
            </div>
          </div>
        `
            : ''
        }
      </div>
    `
    : `
      <div class="svg-scroll">
        <svg viewBox="0 0 920 264" class="topo-svg" role="img" aria-label="Config resolution topology for ${esc(inst.id)}">
          <defs>
            <marker id="arr-ok" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--c-ok)" />
            </marker>
            <marker id="arr-warn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--c-warn)" />
            </marker>
            <marker id="arr-err" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--c-err)" />
            </marker>
            <marker id="arr-na" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--c-muted)" />
            </marker>
          </defs>

          <text x="16" y="18" fill="var(--c-muted)" font-size="11" font-weight="600">1. SOURCES &amp; LOCAL STATE</text>
          <text x="315" y="18" fill="var(--c-muted)" font-size="11" font-weight="600">2. EFFECTIVE INSTANCE CONFIG</text>
          <text x="665" y="18" fill="var(--c-muted)" font-size="11" font-weight="600">3. MOUNTED PROJECTS (+ .agents/)</text>

          <path d="M 248 56 C 280 56, 280 112, 312 112" fill="none" stroke="${strokeForStatus(baseSt)}" stroke-width="2" marker-end="url(#arr-${baseSt})" />
          <path d="M 248 112 L 312 126" fill="none" stroke="${strokeForStatus(profSt)}" stroke-width="2" marker-end="url(#arr-${profSt})" />
          <path d="M 248 168 C 280 168, 280 144, 312 144" fill="none" stroke="${strokeForStatus(memSt)}" stroke-width="2" stroke-dasharray="4 3" marker-end="url(#arr-${memSt})" />
          <path d="M 248 224 C 282 224, 282 162, 312 162" fill="none" stroke="${strokeForStatus(localSt)}" stroke-width="2.2" marker-end="url(#arr-${localSt})" />

          ${mountedProjects
            .map((prName, idx) => {
              const py = 62 + idx * 66;
              const pr = getProject(prName);
              const pst = pr ? pr.status : 'ok';
              return `<path d="M 594 138 C 626 138, 626 ${py}, 662 ${py}" fill="none" stroke="${strokeForStatus(pst)}" stroke-width="1.8" marker-end="url(#arr-${pst})" />`;
            })
            .join('')}

          <g class="topo-node" data-action="select-node" data-node="base">
            <rect x="14" y="32" width="234" height="48" rx="9" fill="var(--c-card)" stroke="${state.activeNode === 'base' ? 'var(--c-accent)' : strokeForStatus(baseSt)}" stroke-width="${state.activeNode === 'base' ? '2.5' : '1.5'}" />
            <circle cx="28" cy="49" r="4" fill="${strokeForStatus(baseSt)}" />
            <text x="39" y="53" fill="var(--c-fg)" font-size="12" font-weight="600">base/ @${esc(inst.configSha || 'n/a')}</text>
            <text x="28" y="70" fill="var(--c-muted)" font-size="11">${baseRuleCount} rules &middot; ${baseSkillCount} skills &middot; ${inst.isolation === 'cloud' ? '0 hooks' : `${inst.loadedHooks?.length ?? base.hooks.length} hooks`}</text>
          </g>

          <g class="topo-node" data-action="select-node" data-node="profile">
            <rect x="14" y="88" width="234" height="48" rx="9" fill="var(--c-card)" stroke="${state.activeNode === 'profile' ? 'var(--c-accent)' : strokeForStatus(profSt)}" stroke-width="${state.activeNode === 'profile' ? '2.5' : '1.5'}" />
            <circle cx="28" cy="105" r="4" fill="${strokeForStatus(profSt)}" />
            <text x="39" y="109" fill="var(--c-fg)" font-size="12" font-weight="600">profiles/${esc(prof.name)}</text>
            <text x="28" y="126" fill="var(--c-muted)" font-size="11">+${extraRuleCount} rules &middot; policy: ${esc(prof.expectedPermission || 'any')}</text>
          </g>

          <g class="topo-node" data-action="select-node" data-node="memory">
            <rect x="14" y="144" width="234" height="48" rx="9" fill="var(--c-card)" stroke="${state.activeNode === 'memory' ? 'var(--c-accent)' : strokeForStatus(memSt)}" stroke-width="${state.activeNode === 'memory' ? '2.5' : '1.5'}" />
            <circle cx="28" cy="161" r="4" fill="${strokeForStatus(memSt)}" />
            <text x="39" y="165" fill="var(--c-fg)" font-size="12" font-weight="600">Memory &middot; ${esc(inst.memoryScope)}</text>
            <text x="28" y="182" fill="var(--c-muted)" font-size="11">${esc(String(inst.memoryDetail || inst.memoryScope || '').slice(0, 32))}</text>
          </g>

          <g class="topo-node" data-action="select-node" data-node="local">
            <rect x="14" y="200" width="234" height="48" rx="9" fill="var(--c-card)" stroke="${state.activeNode === 'local' ? 'var(--c-accent)' : strokeForStatus(localSt)}" stroke-width="${state.activeNode === 'local' ? '2.5' : '1.5'}" />
            <circle cx="28" cy="217" r="4" fill="${strokeForStatus(localSt)}" />
            <text x="39" y="221" fill="var(--c-fg)" font-size="12" font-weight="600">Local config.json &amp; Plugins</text>
            <text x="28" y="238" fill="${localSt === 'err' ? 'var(--c-err)' : 'var(--c-muted)'}" font-size="11">${esc(localSubtitle.slice(0, 34))}</text>
          </g>

          <g class="topo-node" data-action="select-node" data-node="runtime">
            <rect x="315" y="74" width="279" height="128" rx="12" fill="var(--c-card)" stroke="${state.activeNode === 'runtime' ? 'var(--c-accent)' : strokeForStatus(runtimeSt)}" stroke-width="${state.activeNode === 'runtime' ? '2.5' : '2'}" />
            <circle cx="333" cy="98" r="5" fill="${strokeForStatus(runtimeSt)}" />
            <text x="346" y="102" fill="var(--c-fg)" font-size="13" font-weight="700" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${esc(inst.id)}</text>
            <text x="331" y="124" fill="var(--c-muted)" font-size="11.5">Isolation: ${esc(inst.isolation)}${inst.image ? ` (${esc(inst.image.split(':').pop())})` : ''}</text>
            <text x="331" y="144" fill="var(--c-fg)" font-size="11.5">Loaded: ${totalRules} rules &middot; ${totalSkills} skills &middot; ${inst.plugins.length} plugins</text>
            <text x="331" y="164" fill="var(--c-muted)" font-size="11.5">Hooks: ${esc(inst.hooksSummary)}</text>
            <text x="331" y="186" fill="${runtimeSt === 'err' ? 'var(--c-err)' : runtimeSt === 'warn' ? 'var(--c-warn)' : 'var(--c-ok)'}" font-size="11.5" font-weight="600">${inst.violations.length ? `${inst.violations.length} policy / sync drift ${inst.violations.length === 1 ? 'item' : 'items'}` : 'Matches desired fleet state'}</text>
          </g>

          ${
            mountedProjects.length
              ? mountedProjects
                  .map((prName, idx) => {
                    const py = 36 + idx * 66;
                    const pr = getProject(prName);
                    const pst = pr ? pr.status : 'ok';
                    const key = `project:${prName}`;
                    return `
                    <g class="topo-node" data-action="select-node" data-node="${esc(key)}">
                      <rect x="664" y="${py}" width="242" height="52" rx="9" fill="var(--c-card)" stroke="${state.activeNode === key ? 'var(--c-accent)' : strokeForStatus(pst)}" stroke-width="${state.activeNode === key ? '2.5' : '1.5'}" />
                      <circle cx="678" cy="${py + 19}" r="4" fill="${strokeForStatus(pst)}" />
                      <text x="689" y="${py + 23}" fill="var(--c-fg)" font-size="12" font-weight="600">${esc(prName.slice(0, 26))}</text>
                      <text x="678" y="${py + 41}" fill="var(--c-muted)" font-size="11">${pr?.agentsMd ? 'AGENTS.md' : 'no AGENTS.md'} &middot; ${pr ? pr.rulesFiles.length : 0} repo rules</text>
                    </g>
                  `;
                  })
                  .join('')
              : `
                <rect x="664" y="102" width="242" height="58" rx="9" fill="var(--c-card)" stroke="var(--c-border)" stroke-dasharray="4 3" />
                <text x="680" y="128" fill="var(--c-muted)" font-size="12">No mounted projects reported</text>
                <text x="680" y="146" fill="var(--c-muted)" font-size="11">Configure projectRoots in fleet.json</text>
              `
          }
          ${extraProjCount ? `<text x="666" y="246" fill="var(--c-muted)" font-size="11">+${extraProjCount} more mounted ${extraProjCount === 1 ? 'project' : 'projects'} (see Projects Matrix)</text>` : ''}
        </svg>
      </div>
    `;

  const askBtn = state.canSendMessage
    ? `<button type="button" class="btn btn-accent" data-action="ask-agent" data-target-type="instance" data-id="${esc(inst.id)}">Ask Agent to Fix</button>`
    : '';

  const fixBtn = inst.fixCmd
    ? `<button type="button" class="btn btn-primary" data-action="copy-text" data-text="${esc(inst.fixCmd)}" data-label="Copied fix command for ${esc(inst.id)}">Copy Fix Command</button>`
    : '';

  return `
    <section class="topo-section">
      <div class="topo-header">
        <div class="flex-wrap-sm minw0">
          ${compact ? `<button type="button" class="btn" data-action="pane-back">&larr; Back</button>` : ''}
          <span class="topo-eyebrow">Config Topology</span>
          <span class="mono bold title-md">${esc(inst.id)}</span>
          ${statusBadge(inst.status, inst.status === 'ok' ? 'Nominal' : inst.status === 'err' ? `${inst.violations.length} Violations` : 'Drift')}
        </div>
        <div class="flex-wrap-xs">
          ${fixBtn}
          ${askBtn}
        </div>
      </div>

      <div class="topo-canvas">${topoGraphic}</div>

      <div class="inspector-card">${renderInstanceNodeDetail(inst, prof, state.activeNode)}</div>
    </section>
  `;
}

function renderInstanceNodeDetail(inst, prof, nodeKey) {
  const base = getBaseInventory();
  const targetSha = state.data?.targets?.configSha || 'latest';

  if (nodeKey === 'base') {
    const rules = inst.loadedRules?.length ? inst.loadedRules : base.rules;
    const skills = inst.loadedSkills?.length ? inst.loadedSkills : base.skills;
    const hooks = inst.loadedHooks?.length ? inst.loadedHooks : base.hooks;
    return `
      <div class="stack-md">
        <div class="inspector-hdr">
          <div class="bold title-sm">Layer 1 &middot; Shared Base (<span class="mono">base/</span>)</div>
          <span class="pill ${inst.behind > 0 || inst.dirty ? 'pill-warn' : 'pill-ok'} mono">@${esc(inst.configSha || 'n/a')}${inst.behind > 0 ? ` (-${inst.behind} behind @${esc(targetSha)})` : inst.dirty ? ' (dirty)' : ' (current)'}</span>
        </div>
        <div class="grid-3">
          <div class="sub-card">
            <div class="sub-card-title">Loaded Rules (${rules.length})</div>
            ${
              rules.length
                ? rules
                    .map(
                      (r) =>
                        `<div class="kv-row"><span class="mono trunc">${esc(r.name)}</span><span class="pill pill-muted">${esc(r.trigger || 'always_on')}</span></div>`
                    )
                    .join('')
                : `<div class="txt-muted">No rules loaded</div>`
            }
          </div>
          <div class="sub-card">
            <div class="sub-card-title">Loaded Skills (${skills.length})</div>
            ${
              skills.length
                ? skills.map((s) => `<div class="mono">${esc(s.name)}/SKILL.md</div>`).join('')
                : `<div class="txt-muted">No custom global skills yet</div>`
            }
          </div>
          <div class="sub-card">
            <div class="sub-card-title">Lifecycle Hooks (${inst.isolation === 'cloud' ? 0 : hooks.length})</div>
            ${
              inst.isolation === 'cloud'
                ? `<div class="txt-muted">Cloud Remote Agents do not execute local hooks.json; core rules ship via remote-GEMINI.md.</div>`
                : hooks.length
                  ? hooks
                      .map(
                        (h) =>
                          `<div class="kv-row"><span class="mono trunc">${esc(h.name)}</span><span class="pill pill-info">${esc(h.event)}</span></div>`
                      )
                      .join('')
                  : `<div class="txt-muted">No hooks configured (empty hooks.json)</div>`
            }
          </div>
        </div>
      </div>
    `;
  }

  if (nodeKey === 'profile') {
    const pv = inst.violations.filter((v) => v.layer === 'profile');
    const extraRules = prof.extraRules || [];
    const extraSkills = prof.extraSkills || [];
    const forbidden = prof.forbiddenPlugins || [];
    return `
      <div class="stack-md">
        <div class="inspector-hdr">
          <div class="bold title-sm">Layer 2 &middot; Profile Overlay (<span class="mono">profiles/${esc(prof.name)}/profile.json</span>)</div>
          ${statusBadge(pv.length ? 'warn' : 'ok', pv.length ? 'Needs Attention' : 'Policy Active')}
        </div>
        <div class="grid-2">
          <div class="sub-card">
            <div class="sub-card-title">Additive Rules &amp; Skills</div>
            ${
              extraRules.length
                ? extraRules
                    .map((r) => `<div class="mono">+ rule: ${esc(typeof r === 'string' ? r : r.name)}</div>`)
                    .join('')
                : `<div class="txt-muted">No extra profile rules</div>`
            }
            ${
              extraSkills.length
                ? extraSkills.map((s) => `<div class="mono">+ skill: ${esc(s)}</div>`).join('')
                : `<div class="txt-muted">No extra profile skills</div>`
            }
          </div>
          <div class="sub-card">
            <div class="sub-card-title">Declared Policy Guardrails</div>
            <div>Expected permission: <span class="mono bold">${esc(prof.expectedPermission || 'any')}</span></div>
            <div>Memory scope: <span class="mono bold">${esc(prof.memoryScope || 'shared')}</span></div>
            <div>Forbidden plugins: <span class="mono">${forbidden.length ? esc(forbidden.join(', ')) : 'none'}</span></div>
          </div>
        </div>
        ${
          pv.length
            ? `<div class="banner banner-warn">${pv.map((v) => `<div><span class="mono bold">${esc(v.field)}:</span> ${esc(v.actual)} (expected ${esc(v.expected)})</div>`).join('')}</div>`
            : ''
        }
      </div>
    `;
  }

  if (nodeKey === 'memory') {
    const mv = inst.violations.filter((v) => v.layer === 'memory');
    return `
      <div class="stack-md">
        <div class="inspector-hdr">
          <div class="bold title-sm">Layer 3 &middot; Memory Isolation &amp; Mount</div>
          <span class="pill pill-mem mono">${esc(inst.memoryScope)}</span>
        </div>
        ${
          mv.length
            ? `<div class="banner ${mv.some((v) => v.severity === 'err') ? 'banner-err' : 'banner-warn'}">${mv
                .map(
                  (v) =>
                    `<div><span class="mono bold">${esc(v.field)}:</span> expected <span class="mono txt-ok">${esc(v.expected)}</span>, actual <span class="mono ${v.severity === 'err' ? 'txt-err' : 'txt-warn'}">${esc(v.actual)}</span></div>`
                )
                .join('')}</div>`
            : ''
        }
        <div class="sub-card">
          <div><span class="txt-muted">Active Mount:</span> <span class="mono">${esc(inst.memoryDetail)}</span></div>
          <div><span class="txt-muted">Preferences Inlined:</span> <span class="mono">@[Preferences](~/memory/preferences.md)</span> (${inst.memoryScope === 'isolated' ? 'read-only bind mount' : 'shared/attached repo'})</div>
          <div><span class="txt-muted">FTS5 Index:</span> <span class="mono">~/.cache/antigravity/memory_index.db</span> (per-instance local cache, no cross-container locking)</div>
        </div>
      </div>
    `;
  }

  if (nodeKey === 'local') {
    const lv = inst.violations.filter((v) => v.layer === 'local');
    const forbidden = prof.forbiddenPlugins || [];
    return `
      <div class="stack-md">
        <div class="inspector-hdr">
          <div class="bold title-sm">Layer 4 &middot; Instance-Local State (<span class="mono">config.json</span> &amp; Plugins — Preserved by Bootstrap)</div>
          ${statusBadge(lv.length ? 'err' : 'ok', lv.length ? `${lv.length} Policy Violations` : 'Compliant')}
        </div>
        ${
          lv.length
            ? `<div class="banner banner-err">
                <div class="bold">Policy Drift vs. profiles/${esc(prof.name)}</div>
                ${lv
                  .map(
                    (v) =>
                      `<div><span class="mono bold">${esc(v.field)}:</span> expected <span class="mono txt-ok">${esc(v.expected)}</span>, actual <span class="mono txt-err">${esc(v.actual)}</span></div>`
                  )
                  .join('')}
              </div>`
            : `<div class="banner banner-ok">Local permission preset (<span class="mono">${esc(inst.permission)}</span>) and enabled plugins comply with <span class="mono">profiles/${esc(prof.name)}</span>.</div>`
        }
        <div class="grid-2">
          <div class="sub-card">
            <div class="sub-card-title">Enabled Plugins (${inst.plugins.length})</div>
            <div class="flex-wrap-xs">
              ${
                inst.plugins.length
                  ? inst.plugins
                      .map((pl) => {
                        const isForbidden = forbidden.includes(pl);
                        return `<span class="pill ${isForbidden ? 'pill-err bold' : 'pill-muted'} mono">${esc(pl)}${isForbidden ? ' (forbidden)' : ''}</span>`;
                      })
                      .join('')
                  : `<span class="txt-muted">None detected</span>`
              }
            </div>
          </div>
          <div class="sub-card">
            <div class="sub-card-title">Connected MCP Servers (${inst.mcps.length}) &amp; Access</div>
            <div class="flex-wrap-xs">
              ${
                inst.mcps.length
                  ? inst.mcps.map((m) => `<span class="pill pill-info mono">${esc(m)}</span>`).join('')
                  : `<span class="txt-muted">No standalone MCP servers in mcp_config.json</span>`
              }
            </div>
            ${inst.connectHint ? `<div class="txt-muted sub-line">${esc(inst.connectHint)}</div>` : ''}
          </div>
        </div>
      </div>
    `;
  }

  if (nodeKey && nodeKey.startsWith('project:')) {
    const prName = nodeKey.slice('project:'.length);
    const pr = getProject(prName);
    if (!pr) {
      return `<div class="txt-muted">Project ${esc(prName)} details not available in current snapshot.</div>`;
    }
    const globalRuleCount = inst.loadedRules?.length || (base.rules.length + (prof.extraRules || []).length);
    const folders = Array.isArray(pr.folders) ? pr.folders : [];
    const settingEntries =
      pr.projectSettings && typeof pr.projectSettings === 'object'
        ? Object.entries(pr.projectSettings)
        : [];
    return `
      <div class="stack-md">
        <div class="inspector-hdr">
          <div class="flex-wrap-xs">
            <span class="bold title-sm">Mounted Project Overlay &middot; <span class="mono">${esc(pr.name)}</span> (${esc(pr.repo)})</span>
            ${projectSourceBadge(getProjectSource(pr))}
          </div>
          <button type="button" class="link-btn" data-action="select-project" data-id="${esc(pr.name)}">Switch to Project Topology &rarr;</button>
        </div>
        <div class="sub-card">
          <div class="txt-muted">How Antigravity merges this project onto ${esc(inst.id)}:</div>
          <div>&bull; <strong>Rules (cumulative):</strong> ${globalRuleCount} global rules + ${pr.agentsMd ? 'AGENTS.md' : 'no AGENTS.md'} + ${pr.rulesFiles.length} repo rules (${pr.rulesFiles.length ? esc(pr.rulesFiles.join(', ')) : 'none'}).</div>
          <div>&bull; <strong>Skills (project overrides global):</strong> ${pr.skillsFiles.length ? esc(pr.skillsFiles.join(', ')) : 'none (inherits global)'}.</div>
          <div>&bull; <strong>Remote readiness (.agents/environment.json):</strong> ${pr.envJson ? 'Ready' : 'Missing'}.</div>
          ${folders.length > 1 ? `<div>&bull; <strong>Workspace folders (${folders.length}):</strong> <span class="mono">${esc(folders.join(', '))}</span></div>` : pr.localPath ? `<div>&bull; <strong>Local path:</strong> <span class="mono">${esc(pr.localPath)}</span></div>` : ''}
          ${settingEntries.length ? `<div class="flex-wrap-xs"><strong>Settings overrides:</strong> ${settingEntries.map(([k, v]) => `<span class="pill pill-warn mono">${esc(k)}=${esc(formatSettingValue(v))}</span>`).join('')}</div>` : ''}
        </div>
      </div>
    `;
  }

  // Default: Effective Runtime summary
  const activeRuleNames = inst.loadedRules?.length
    ? inst.loadedRules.map((r) => r.name)
    : base.rules.map((r) => r.name);

  return `
    <div class="stack-md">
      <div class="inspector-hdr">
        <div class="bold title-sm">Effective Merged Stack &middot; <span class="mono">${esc(inst.id)}</span></div>
        <span class="txt-muted">Click any node in the topology above to drill into exact files</span>
      </div>
      ${
        inst.violations.length
          ? `<div class="banner ${inst.status === 'err' ? 'banner-err' : 'banner-warn'}">
              <div class="bold">Active Violations &amp; Drift (${inst.violations.length})</div>
              ${inst.violations
                .map(
                  (v) =>
                    `<div><span class="mono bold">[${esc(v.layer)}] ${esc(v.field)}:</span> expected <span class="mono txt-ok">${esc(v.expected)}</span> &rarr; actual <span class="mono ${v.severity === 'err' ? 'txt-err' : 'txt-warn'}">${esc(v.actual)}</span></div>`
                )
                .join('')}
            </div>`
          : `<div class="banner banner-ok">All 4 input layers match <span class="mono">fleet.json</span> desired state with zero drift.</div>`
      }
      <div class="grid-3">
        <div class="sub-card">
          <div class="txt-muted">Active Rules (Cumulative)</div>
          <div class="bold sub-line">${activeRuleNames.length} files loaded</div>
          <div class="mono txt-muted sub-line">${activeRuleNames.length ? esc(activeRuleNames.join(', ')) : 'none'}</div>
        </div>
        <div class="sub-card">
          <div class="txt-muted">Memory &amp; Isolation</div>
          <div class="bold sub-line">${esc(inst.isolation)} &middot; ${esc(inst.memoryScope)}</div>
          <div class="mono txt-muted sub-line">${esc(inst.memoryDetail)}</div>
        </div>
        <div class="sub-card">
          <div class="txt-muted">Connectivity</div>
          <div class="bold sub-line">${esc(inst.hostObj?.name || inst.host)}</div>
          <div class="txt-muted sub-line">${esc(inst.connectHint || 'Native / Tailscale instance')}</div>
        </div>
      </div>
    </div>
  `;
}

function renderProjectTopology(p, compact) {
  if (!p) {
    if (state.projectSourceFilter === 'remote-cloud' && getFilteredProjects('remote-cloud').length === 0) {
      return '';
    }
    return `<section class="topo-section"><div class="empty-box">Select a project row above to inspect its Project Config Topology.</div></section>`;
  }

  const mountedInstances = (p.instances || []).map((id) => getInstance(id)).filter(Boolean);
  const initCmd = 'node ~/.antigravity-src/antigravity-fleet/scripts/bootstrap.mjs --config-root ~/.antigravity-src/antigravity-config --init-project .';
  const src = getProjectSource(p);
  const folders = Array.isArray(p.folders) ? p.folders : [];
  const settingEntries =
    p.projectSettings && typeof p.projectSettings === 'object'
      ? Object.entries(p.projectSettings)
      : [];
  const remoteRepos = Array.isArray(p.remoteRepos) ? p.remoteRepos : [];
  const driveResources = Array.isArray(p.driveResources) ? p.driveResources : [];
  const emptyInstTitle =
    src === 'remote-cloud'
      ? 'Google Remote Agents (remote-agents/cloud)'
      : src === 'github-unregistered'
        ? 'Unregistered GitHub repository (not in Antigravity)'
        : 'Not mounted on any currently reported instance';

  const topoGraphic = compact
    ? `
      <div class="stack-sm">
        <div class="topo-label">Project Config &amp; Where It Runs</div>
        <div class="chain-btn active">
          <div class="bold">Repo Layer: ${esc(p.name)}</div>
          <div class="txt-muted sub-line">${p.agentsMd ? 'AGENTS.md' : 'Missing AGENTS.md'} &middot; ${p.rulesFiles.length} rules &middot; ${p.envJson ? 'env.json OK' : 'no env.json'}${folders.length > 1 ? ` &middot; ${folders.length} folders` : ''}</div>
        </div>
        ${
          mountedInstances.length
            ? mountedInstances
                .map(
                  (inst) => `
                <button type="button" class="chain-btn" data-action="select-instance" data-id="${esc(inst.id)}">
                  <div class="chain-top">
                    <span class="mono bold">${esc(inst.id)}</span>
                    ${statusBadge(inst.status, inst.status === 'ok' ? 'OK' : 'Drift')}
                  </div>
                  <div class="txt-muted">profile: ${esc(inst.profile)} &middot; mem: ${esc(inst.memoryScope)}</div>
                </button>
              `
                )
                .join('')
            : `<div class="txt-muted">${esc(emptyInstTitle)}</div>`
        }
      </div>
    `
    : `
      <div class="svg-scroll">
        <svg viewBox="0 0 920 ${Math.max(226, 44 + mountedInstances.length * 60)}" class="topo-svg" role="img" aria-label="Project config topology for ${esc(p.name)}">
          <text x="16" y="18" fill="var(--c-muted)" font-size="11" font-weight="600">1. REPO CONFIG (.agents/ &amp; AGENTS.md)</text>
          <text x="335" y="18" fill="var(--c-muted)" font-size="11" font-weight="600">2. MERGE ENGINE</text>
          <text x="580" y="18" fill="var(--c-muted)" font-size="11" font-weight="600">3. RUNNING INSTANCES (CLICK TO JUMP)</text>

          <line x1="274" y1="112" x2="334" y2="112" stroke="${strokeForStatus(p.status)}" stroke-width="2" />
          ${mountedInstances
            .map((inst, idx) => {
              const iy = 56 + idx * 60;
              return `<path d="M 516 112 C 546 112, 546 ${iy}, 578 ${iy}" fill="none" stroke="${strokeForStatus(inst.status)}" stroke-width="2" />`;
            })
            .join('')}

          <g class="topo-node" data-action="select-node" data-node="repo-layer">
            <rect x="14" y="42" width="260" height="148" rx="11" fill="var(--c-card)" stroke="${strokeForStatus(p.status)}" stroke-width="2" />
            <text x="28" y="65" fill="var(--c-fg)" font-size="13" font-weight="700">${esc(p.name.slice(0, 28))}</text>
            <text x="28" y="83" fill="var(--c-muted)" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${esc(p.repo.slice(0, 32))}</text>
            <text x="28" y="105" fill="${p.agentsMd ? 'var(--c-ok)' : 'var(--c-warn)'}" font-size="11.5">${p.agentsMd ? '&#10003; AGENTS.md present' : '&#10007; Missing AGENTS.md'}</text>
            <text x="28" y="124" fill="var(--c-fg)" font-size="11.5">.agents/rules: ${esc((p.rulesFiles.length ? p.rulesFiles.join(', ') : 'none').slice(0, 26))}</text>
            <text x="28" y="143" fill="var(--c-fg)" font-size="11.5">.agents/skills: ${esc((p.skillsFiles.length ? p.skillsFiles.join(', ') : 'none').slice(0, 25))}</text>
            <text x="28" y="162" fill="${p.envJson ? 'var(--c-ok)' : 'var(--c-warn)'}" font-size="11.5">${p.envJson ? '&#10003; .agents/environment.json' : '&#10007; No .agents/environment.json'}</text>
            ${folders.length > 1 || settingEntries.length > 0 ? `<text x="28" y="180" fill="var(--c-muted)" font-size="10.5">${folders.length > 1 ? `${folders.length} folders` : ''}${folders.length > 1 && settingEntries.length > 0 ? ' · ' : ''}${settingEntries.length > 0 ? `${settingEntries.length} setting ${settingEntries.length === 1 ? 'override' : 'overrides'}` : ''}</text>` : ''}
          </g>

          <g>
            <rect x="336" y="62" width="180" height="100" rx="10" fill="var(--c-card)" stroke="var(--c-border)" stroke-width="1.5" />
            <text x="350" y="86" fill="var(--c-fg)" font-size="12" font-weight="600">Antigravity Merge</text>
            <text x="350" y="106" fill="var(--c-muted)" font-size="11.5">Rules: Cumulative</text>
            <text x="350" y="124" fill="var(--c-muted)" font-size="11.5">Skills: Repo wins</text>
            <text x="350" y="142" fill="var(--c-muted)" font-size="11.5">Hooks: Sequential</text>
          </g>

          ${
            mountedInstances.length
              ? mountedInstances
                  .map((inst, idx) => {
                    const iy = 32 + idx * 60;
                    return `
                    <g class="topo-node" data-action="select-instance" data-id="${esc(inst.id)}">
                      <rect x="580" y="${iy}" width="324" height="48" rx="9" fill="var(--c-card)" stroke="${strokeForStatus(inst.status)}" stroke-width="1.8" />
                      <circle cx="594" cy="${iy + 18}" r="4" fill="${strokeForStatus(inst.status)}" />
                      <text x="605" y="${iy + 22}" fill="var(--c-fg)" font-size="12" font-weight="600" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${esc(inst.id)} (${esc(inst.isolation)})</text>
                      <text x="594" y="${iy + 39}" fill="var(--c-muted)" font-size="11">base@${esc(inst.configSha || 'n/a')} + ${esc(inst.profile)} &middot; mem: ${esc(inst.memoryScope)}</text>
                    </g>
                  `;
                  })
                  .join('')
              : `
                <rect x="580" y="84" width="324" height="54" rx="9" fill="var(--c-card)" stroke="var(--c-border)" stroke-dasharray="4 3" />
                <text x="596" y="115" fill="var(--c-muted)" font-size="11.5">${esc(emptyInstTitle)}</text>
              `
          }
        </svg>
      </div>
    `;

  const askBtn = state.canSendMessage
    ? `<button type="button" class="btn btn-accent" data-action="ask-agent" data-target-type="project" data-id="${esc(p.name)}">Ask Agent to Fix</button>`
    : '';

  const extraCards = [];
  if (folders.length > 0) {
    extraCards.push(`
      <div class="sub-card">
        <div class="kv-row">
          <span class="sub-card-title">Workspace Folders (${folders.length})</span>
          ${folders.length > 1 ? `<span class="pill pill-info">Multi-folder</span>` : ''}
        </div>
        ${folders.map((f) => `<div class="mono" style="word-break:break-all">${esc(f)}</div>`).join('')}
      </div>
    `);
  }
  if (settingEntries.length > 0) {
    extraCards.push(`
      <div class="sub-card">
        <div class="kv-row">
          <span class="sub-card-title">Project Settings Overrides (${settingEntries.length})</span>
          <span class="pill pill-warn">Safe allowlist</span>
        </div>
        ${settingEntries
          .map(
            ([k, v]) =>
              `<div class="kv-row"><span class="mono txt-muted">${esc(k)}</span><span class="pill pill-muted mono">${esc(formatSettingValue(v))}</span></div>`
          )
          .join('')}
      </div>
    `);
  }
  if (src === 'remote-cloud' && (remoteRepos.length > 1 || driveResources.length > 0 || p.notes)) {
    extraCards.push(`
      <div class="sub-card">
        <div class="sub-card-title">Remote Cloud Context</div>
        ${remoteRepos.length > 0 ? `<div class="mono">repos: ${esc(remoteRepos.join(', '))}</div>` : ''}
        ${driveResources.length > 0 ? `<div>Drive: ${esc(driveResources.join(', '))}</div>` : ''}
        ${p.notes ? `<div class="txt-muted">${esc(p.notes)}</div>` : ''}
      </div>
    `);
  }

  return `
    <section class="topo-section">
      <div class="topo-header">
        <div class="flex-wrap-sm">
          ${compact ? `<button type="button" class="btn" data-action="pane-back">&larr; Back</button>` : ''}
          <span class="topo-eyebrow">Project Config Topology</span>
          <span class="bold title-md">${esc(p.name)}</span>
          ${projectSourceBadge(src)}
          ${statusBadge(p.profile === 'ignore' ? 'na' : p.status, p.status === 'ok' ? 'Compliant' : p.status === 'err' ? 'Host Policy Risk' : 'Missing Config')}
        </div>
        <div class="flex-wrap-xs">
          ${p.issues.length ? `<button type="button" class="btn btn-primary" data-action="copy-text" data-text="${esc(initCmd)}" data-label="Copied project init command">Copy Project Template Init</button>` : ''}
          ${askBtn}
        </div>
      </div>

      <div class="topo-canvas">${topoGraphic}</div>

      <div class="inspector-card stack-sm">
        ${
          p.issues.length
            ? `<div class="banner ${p.status === 'err' ? 'banner-err' : 'banner-warn'}"><div class="bold">Open Compliance Gaps</div>${p.issues.map((i) => `<div>&bull; ${esc(i)}</div>`).join('')}</div>`
            : `<div class="banner banner-ok">Project meets all requirements for <span class="mono">${esc(p.profile)}</span> across mounted instances.</div>`
        }
        <div class="flex-wrap-sm txt-muted">
          <span>Stack: <strong class="txt-primary">${esc(p.stack)}</strong></span>
          ${p.branch ? `<span>&middot; Branch: <span class="mono txt-primary">${esc(p.branch)}${p.dirty ? '*' : ''}</span></span>` : ''}
          ${p.detectedLinters?.length ? `<span>&middot; Linters: <span class="mono txt-primary">${esc(p.detectedLinters.join(', '))}</span></span>` : ''}
          <span>&middot; Sources: <span class="mono txt-primary">${esc((p.sources || [src]).join(' + '))}</span></span>
        </div>
        ${extraCards.length ? `<div class="${extraCards.length === 1 ? 'stack-sm' : 'grid-2'}">${extraCards.join('')}</div>` : ''}
      </div>
    </section>
  `;
}

function renderOnboardTab() {
  const s = getOnboardSnippet(state.onboardMode);
  const svc = state.data?.hub?.serviceName || 'agy-hub';
  const modes = [
    { id: 'windows', label: 'Windows PC' },
    { id: 'linux', label: 'Linux / macOS' },
    { id: 'container', label: 'New Container Agent' },
    { id: 'move-hub', label: 'Move Hub Host' },
  ];

  return `
    <div class="onboard-wrap">
      <div class="inspector-card stack-md">
        <div class="inspector-hdr">
          <div>
            <div class="bold title-sm">Provisioning &amp; Movable Hub Commands</div>
            <div class="txt-muted">All scripts auto-discover <span class="mono">${esc(svc)}</span> via Tailscale MagicDNS — zero hardcoded server IPs.</div>
          </div>
          <div class="flex-wrap-xs">
            ${modes
              .map(
                (m) =>
                  `<button type="button" class="chip-btn ${state.onboardMode === m.id ? 'active' : ''}" data-action="set-onboard" data-mode="${m.id}">${esc(m.label)}</button>`
              )
              .join('')}
          </div>
        </div>
        <div class="txt-muted">${esc(s.note)}</div>
        <div class="code-box">
          <pre class="mono code-pre">${esc(s.cmd)}</pre>
          <button type="button" class="btn" data-action="copy-text" data-text="${esc(s.cmd)}" data-label="Copied: ${esc(s.title)}">Copy</button>
        </div>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById('app-root');
  if (!root) return;

  if (!state.data) {
    root.innerHTML = `
      <div class="loading-shell">
        <div class="bold title-sm">Antigravity Fleet Dashboard</div>
        <div class="txt-muted">${state.error ? esc(state.error) : esc(state.syncText)}</div>
        ${state.error ? `<button type="button" class="btn btn-primary" data-action="refresh">Retry</button>` : ''}
      </div>
    `;
    return;
  }

  let body = '';
  if (state.tab === 'onboard') {
    body = renderOnboardTab();
  } else if (state.compact && state.paneDetailOpen) {
    body =
      state.selectedType === 'instance'
        ? renderInstanceTopology(getInstance(state.selectedId), true)
        : renderProjectTopology(getProject(state.selectedId), true);
  } else {
    const matrix =
      state.tab === 'fleet'
        ? renderFleetMatrix(state.compact)
        : renderProjectsMatrix(state.compact);
    const topo = state.compact
      ? ''
      : state.selectedType === 'instance'
        ? renderInstanceTopology(getInstance(state.selectedId), false)
        : renderProjectTopology(getProject(state.selectedId), false);
    body = matrix + topo;
  }

  root.innerHTML = renderTopChrome() + body;
}

function handleClick(event) {
  const el = event.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;

  if (action === 'refresh') {
    refreshFleetState(true);
    return;
  }
  if (action === 'switch-tab') {
    const tab = el.dataset.tab;
    state.tab = tab;
    state.paneDetailOpen = false;
    if (tab === 'fleet' && state.selectedType !== 'instance') {
      const first = allInstances().find((i) => i.status === 'err') || allInstances()[0];
      if (first) {
        state.selectedType = 'instance';
        state.selectedId = first.id;
        state.activeNode = defaultActiveNodeForInstance(first);
      }
    } else if (tab === 'projects' && state.selectedType !== 'project') {
      const visible = getFilteredProjects();
      const first = visible.find((p) => p.status !== 'ok') || visible[0] || null;
      state.selectedType = 'project';
      state.selectedId = first ? first.name : null;
      state.activeNode = 'repo-layer';
    }
    render();
    return;
  }
  if (action === 'select-instance') {
    const id = el.dataset.id;
    const inst = getInstance(id);
    if (!inst) return;
    state.selectedType = 'instance';
    state.selectedId = id;
    state.tab = 'fleet';
    state.activeNode = defaultActiveNodeForInstance(inst);
    state.paneDetailOpen = true;
    render();
    return;
  }
  if (action === 'select-project') {
    const id = el.dataset.id;
    const proj = getProject(id);
    if (!proj) return;
    if (!getFilteredProjects().some((p) => p.name === id)) {
      state.projectSourceFilter = 'all';
    }
    state.selectedType = 'project';
    state.selectedId = id;
    state.tab = 'projects';
    state.activeNode = 'repo-layer';
    state.paneDetailOpen = true;
    render();
    return;
  }
  if (action === 'set-project-filter') {
    const nextFilter = el.dataset.filter;
    if (nextFilter) {
      state.projectSourceFilter = nextFilter;
      const visible = getFilteredProjects();
      if (!visible.some((p) => p.name === state.selectedId)) {
        const first =
          visible.find((p) => p.status === 'err') ||
          visible.find((p) => p.status === 'warn') ||
          visible[0] ||
          null;
        state.selectedType = 'project';
        state.selectedId = first ? first.name : null;
        state.activeNode = 'repo-layer';
      }
      render();
    }
    return;
  }
  if (action === 'select-node') {
    state.activeNode = el.dataset.node;
    render();
    return;
  }
  if (action === 'pane-back') {
    state.paneDetailOpen = false;
    render();
    return;
  }
  if (action === 'set-onboard') {
    state.onboardMode = el.dataset.mode;
    render();
    return;
  }
  if (action === 'toggle-ignored') {
    state.showIgnoredProjects = !state.showIgnoredProjects;
    render();
    return;
  }
  if (action === 'copy-text') {
    copyText(el.dataset.text || '', el.dataset.label || 'Copied');
    return;
  }
  if (action === 'ask-agent') {
    askAgentToFix(el.dataset.targetType, el.dataset.id);
    return;
  }
  if (action === 'ask-agent-remote-projects') {
    askAgentToRegisterRemoteProjects();
  }
}

function applyThemeContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

function updateViewportMode() {
  const nextCompact = window.innerWidth < 640;
  if (nextCompact !== state.compact) {
    state.compact = nextCompact;
    if (!nextCompact) state.paneDetailOpen = false;
    render();
  }
}

// Register ALL MCP App handlers BEFORE app.connect() so zero notifications are missed.
app.ontoolinput = ({ arguments: args } = {}) => {
  if (args && typeof args === 'object') {
    state.pendingInitialView = {
      tab: args.tab,
      selectedInstanceId: args.selectedInstanceId,
      selectedProject: args.selectedProject,
    };
  }
  state.loading = true;
  state.syncText = 'Loading fleet...';
  state.syncTone = 'warn';
  render();
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applyPayload(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

document.getElementById('app-root')?.addEventListener('click', handleClick);
window.addEventListener('resize', updateViewportMode);
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(updateViewportMode).observe(document.documentElement);
}

render();

await app.connect();
applyThemeContext(app.getHostContext());

const hostCaps = app.getHostCapabilities();
state.canSendMessage = Boolean(hostCaps?.message);
state.canCallTools = hostCaps?.serverTools !== false;
render();

if (!state.hasLoaded) {
  await refreshFleetState(false);
}
