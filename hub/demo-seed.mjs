import { SCHEMA_VERSION, validateSnapshot } from '../lib/schema.mjs';

export const DEMO_TARGET_CONFIG_SHA = 'a4f2c19';
export const DEMO_TARGET_MEMORY_SHA = '9e11b04';
export const DEMO_TAILNET_SUFFIX = 'example.ts.net';
export const DEMO_HUB_HOSTNAME = 'linux-srv';

/**
 * Synthetic base inventory showcasing rules, skills, and hooks in `--demo` mode.
 */
export function createDemoBaseInventory() {
  return {
    rules: [
      { name: 'core', trigger: 'always_on', source: 'base' },
      { name: 'security-baseline', trigger: 'always_on', source: 'base' },
    ],
    skills: [
      { name: 'code-review', source: 'base' },
      { name: 'release-checklist', source: 'base' },
      { name: 'pr-triage', source: 'base' },
    ],
    hooks: [
      { name: 'safety-guard', event: 'PreToolUse' },
      { name: 'format-check', event: 'PostToolUse' },
    ],
  };
}

/**
 * Synthetic fleet declaration for `--demo` mode (100% synthetic `acme` / `example.ts.net` data).
 */
export function createDemoFleetConfig() {
  return {
    schemaVersion: SCHEMA_VERSION,
    repos: {
      engine: 'bigsasi/antigravity-fleet',
      config: 'your-org/your-config',
      memory: 'your-org/your-memory',
    },
    hub: {
      serviceName: 'agy-hub',
      port: 8787,
      fallbackUrls: [],
    },
    projectRoots: [],
    projectProfiles: {
      'acme/handbook': 'docs-only',
    },
    remoteProjects: [
      {
        name: 'acme/handbook',
        repos: ['acme/handbook'],
        driveResources: ['Engineering Handbook Doc'],
        profile: 'docs-only',
        notes: 'Shared architecture handbook tracked in Cloud Remote Agents',
      },
    ],
    instances: {
      'workstation/default': {
        host: 'workstation',
        profile: 'personal',
        isolationType: 'native',
      },
      'linux-srv/dev': {
        host: 'linux-srv',
        profile: 'dev',
        isolationType: 'container',
      },
      'linux-srv/ops': {
        host: 'linux-srv',
        profile: 'ops',
        isolationType: 'container',
      },
      'linux-srv/sandbox': {
        host: 'linux-srv',
        profile: 'sandbox',
        isolationType: 'container',
      },
      'laptop/default': {
        host: 'laptop',
        profile: 'personal',
        isolationType: 'native',
      },
      'remote-agents/cloud': {
        host: 'remote-agents',
        profile: 'remote',
        isolationType: 'cloud',
      },
    },
  };
}

/**
 * Synthetic remote-sync state showing 2 base skills stale on `remote-agents/cloud`.
 */
export function createDemoRemoteSync(now = new Date()) {
  const twoDaysAgo = new Date(now.getTime() - 48 * 3600 * 1000).toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    syncedConfigSha: '8d1e402',
    syncedAt: twoDaysAgo,
    syncedSkills: ['code-review'],
    bundlePath: 'dist/remote-GEMINI.md',
  };
}

/**
 * Synthetic Tailscale status with `linux-srv` active Hub, `workstation` online, and `laptop` asleep.
 */
export function createDemoTailscaleExec() {
  return () =>
    JSON.stringify({
      MagicDNSSuffix: DEMO_TAILNET_SUFFIX,
      Self: {
        HostName: 'linux-srv',
        DNSName: `linux-srv.${DEMO_TAILNET_SUFFIX}.`,
        OS: 'linux',
        Online: true,
        Tags: ['tag:agy-hub'],
      },
      Peer: {
        p_workstation: {
          HostName: 'workstation',
          DNSName: `workstation.${DEMO_TAILNET_SUFFIX}.`,
          OS: 'windows',
          Online: true,
          Tags: [],
        },
        p_laptop: {
          HostName: 'laptop',
          DNSName: `laptop.${DEMO_TAILNET_SUFFIX}.`,
          OS: 'macos',
          Online: false,
          Tags: [],
        },
      },
    });
}

/**
 * Synthetic GitHub CLI runner returning realistic `acme/*` repositories including unregistered `acme/legacy-service`.
 */
export function createDemoGitHubExec() {
  const repoList = [
    {
      name: 'web-app',
      nameWithOwner: 'acme/web-app',
      defaultBranchRef: { name: 'main' },
      isPrivate: true,
      isArchived: false,
      primaryLanguage: { name: 'TypeScript' },
      updatedAt: '2026-12-13T18:00:00Z',
      url: 'https://github.com/acme/web-app',
    },
    {
      name: 'api-service',
      nameWithOwner: 'acme/api-service',
      defaultBranchRef: { name: 'main' },
      isPrivate: true,
      isArchived: false,
      primaryLanguage: { name: 'Go' },
      updatedAt: '2026-12-13T16:30:00Z',
      url: 'https://github.com/acme/api-service',
    },
    {
      name: 'cli-tool',
      nameWithOwner: 'acme/cli-tool',
      defaultBranchRef: { name: 'main' },
      isPrivate: false,
      isArchived: false,
      primaryLanguage: { name: 'Rust' },
      updatedAt: '2026-12-12T11:15:00Z',
      url: 'https://github.com/acme/cli-tool',
    },
    {
      name: 'handbook',
      nameWithOwner: 'acme/handbook',
      defaultBranchRef: { name: 'main' },
      isPrivate: true,
      isArchived: false,
      primaryLanguage: { name: 'Markdown' },
      updatedAt: '2026-12-11T09:00:00Z',
      url: 'https://github.com/acme/handbook',
    },
    {
      name: 'legacy-service',
      nameWithOwner: 'acme/legacy-service',
      defaultBranchRef: { name: 'main' },
      isPrivate: true,
      isArchived: false,
      primaryLanguage: { name: 'Python' },
      updatedAt: '2026-10-05T14:20:00Z',
      url: 'https://github.com/acme/legacy-service',
    },
  ];

  const trees = {
    'acme/web-app': [
      { path: 'AGENTS.md', type: 'blob' },
      { path: '.agents/environment.json', type: 'blob' },
      { path: '.agents/rules/api-contracts.md', type: 'blob' },
      { path: '.agents/rules/ui-standards.md', type: 'blob' },
      { path: '.agents/skills/db-migrate/SKILL.md', type: 'blob' },
      { path: 'tsconfig.json', type: 'blob' },
      { path: 'next.config.ts', type: 'blob' },
      { path: 'biome.json', type: 'blob' },
    ],
    'acme/api-service': [
      { path: 'AGENTS.md', type: 'blob' },
      { path: '.agents/environment.json', type: 'blob' },
      { path: '.agents/rules/service-slos.md', type: 'blob' },
      { path: 'go.mod', type: 'blob' },
      { path: '.golangci.yml', type: 'blob' },
    ],
    'acme/cli-tool': [
      { path: 'AGENTS.md', type: 'blob' },
      { path: 'Cargo.toml', type: 'blob' },
    ],
    'acme/handbook': [
      { path: 'README.md', type: 'blob' },
    ],
    'acme/legacy-service': [
      { path: 'pyproject.toml', type: 'blob' },
      { path: 'ruff.toml', type: 'blob' },
    ],
  };

  return async (args) => {
    if (args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify(repoList);
    }
    if (args[0] === 'api' && typeof args[1] === 'string') {
      const match = /^repos\/([^/]+\/[^/]+)\/git\/trees\//.exec(args[1]);
      if (match && trees[match[1]]) {
        return JSON.stringify({ tree: trees[match[1]] });
      }
    }
    return JSON.stringify({ tree: [] });
  };
}

/**
 * Build realistic synthetic instance telemetry snapshots for `--demo` mode.
 */
export function createDemoSnapshots(now = new Date()) {
  const freshTs = new Date(now.getTime() - 90 * 1000).toISOString();
  const sixHoursAgo = new Date(now.getTime() - 6 * 3600 * 1000).toISOString();

  const baseRules = [
    { name: 'core', trigger: 'always_on', source: 'base' },
    { name: 'security-baseline', trigger: 'always_on', source: 'base' },
  ];
  const baseSkills = [
    { name: 'code-review', source: 'base' },
    { name: 'release-checklist', source: 'base' },
    { name: 'pr-triage', source: 'base' },
  ];
  const baseHooks = [
    { name: 'safety-guard', event: 'PreToolUse' },
    { name: 'format-check', event: 'PostToolUse' },
  ];

  const webAppProject = {
    projectId: 'demo-proj-web-app',
    source: 'antigravity-local',
    name: 'acme/web-app',
    repo: 'acme/web-app',
    localPath: '/workspaces/acme/web-app',
    folders: ['/workspaces/acme/web-app', '/workspaces/acme/design-tokens'],
    projectSettings: {
      autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER',
      sandboxMode: false,
    },
    branch: 'main',
    dirty: false,
    profile: 'code-repo',
    stack: 'Next.js / TypeScript',
    hasAgentsMd: true,
    rulesFiles: ['api-contracts.md', 'ui-standards.md'],
    skillsFiles: ['db-migrate'],
    hasEnvJson: true,
    hasSkipVerify: false,
    detectedLinters: ['biome', 'tsc'],
  };

  const apiServiceProject = {
    projectId: 'demo-proj-api-service',
    source: 'antigravity-host',
    name: 'acme/api-service',
    repo: 'acme/api-service',
    localPath: '/workspace/api-service',
    folders: ['/workspace/api-service'],
    projectSettings: null,
    branch: 'main',
    dirty: false,
    profile: 'code-repo',
    stack: 'Go',
    hasAgentsMd: true,
    rulesFiles: ['service-slos.md'],
    skillsFiles: [],
    hasEnvJson: true,
    hasSkipVerify: false,
    detectedLinters: ['golangci-lint'],
  };

  const cliToolProject = {
    projectId: 'demo-proj-cli-tool',
    source: 'antigravity-local',
    name: 'acme/cli-tool',
    repo: 'acme/cli-tool',
    localPath: '/workspaces/acme/cli-tool',
    folders: ['/workspaces/acme/cli-tool'],
    projectSettings: null,
    branch: 'feat/metrics',
    dirty: true,
    profile: 'code-repo',
    stack: 'Rust',
    hasAgentsMd: true,
    rulesFiles: [],
    skillsFiles: [],
    hasEnvJson: false,
    hasSkipVerify: false,
    detectedLinters: ['clippy', 'rustfmt'],
  };

  const evalPrProject = {
    projectId: 'demo-proj-eval-pr',
    source: 'antigravity-host',
    name: 'external/eval-pr',
    repo: 'external/eval-pr',
    localPath: '/workspace/eval-pr',
    folders: ['/workspace/eval-pr'],
    projectSettings: null,
    branch: 'pr-412',
    dirty: false,
    profile: 'code-repo',
    stack: 'Python',
    hasAgentsMd: false,
    rulesFiles: [],
    skillsFiles: [],
    hasEnvJson: false,
    hasSkipVerify: false,
    detectedLinters: [],
  };

  const snapshots = [
    {
      schemaVersion: SCHEMA_VERSION,
      reportedAt: freshTs,
      identity: {
        instanceId: 'workstation/default',
        host: 'workstation',
        agentName: 'default',
        profile: 'personal',
        isolationType: 'native',
        containerImage: null,
        tailscaleDns: `workstation.${DEMO_TAILNET_SUFFIX}`,
        os: 'Windows 11',
        arch: 'x64',
        nodeVersion: 'v24.12.0',
        connectHint: `ssh workstation.${DEMO_TAILNET_SUFFIX}`,
      },
      config: {
        appliedSha: DEMO_TARGET_CONFIG_SHA,
        targetSha: DEMO_TARGET_CONFIG_SHA,
        behindCount: 0,
        dirty: false,
        hookTestsPassed: true,
        hooksSummary: '2 hook(s): PreToolUse, PostToolUse',
        permissionPreset: 'turbo',
        plugins: ['fleet-dashboard', 'context7', 'gdrive'],
        mcpServerNames: ['fleet', 'github'],
        loadedRules: baseRules,
        loadedSkills: baseSkills,
        loadedHooks: baseHooks,
      },
      memory: {
        scope: 'shared',
        detail: `~/memory (RW @${DEMO_TARGET_MEMORY_SHA})`,
        repoSha: DEMO_TARGET_MEMORY_SHA,
        behindCount: 0,
        dirty: false,
        fileCount: 18,
      },
      projects: [webAppProject, cliToolProject],
    },
    {
      schemaVersion: SCHEMA_VERSION,
      reportedAt: freshTs,
      identity: {
        instanceId: 'linux-srv/dev',
        host: 'linux-srv',
        agentName: 'dev',
        profile: 'dev',
        isolationType: 'container',
        containerImage: 'antigravity-agent:bookworm',
        tailscaleDns: `linux-srv.${DEMO_TAILNET_SUFFIX}`,
        os: 'Ubuntu 24.04',
        arch: 'arm64',
        nodeVersion: 'v24.12.0',
        connectHint: `agy remote-control attach dev | ssh -p 2222 agent@linux-srv.${DEMO_TAILNET_SUFFIX}`,
      },
      config: {
        appliedSha: DEMO_TARGET_CONFIG_SHA,
        targetSha: DEMO_TARGET_CONFIG_SHA,
        behindCount: 0,
        dirty: false,
        hookTestsPassed: true,
        hooksSummary: '2 hook(s): PreToolUse, PostToolUse',
        permissionPreset: 'auto',
        plugins: ['fleet-dashboard', 'context7'],
        mcpServerNames: ['fleet', 'github'],
        loadedRules: [...baseRules, { name: 'container-dev', trigger: 'always_on', source: 'profile' }],
        loadedSkills: baseSkills,
        loadedHooks: baseHooks,
      },
      memory: {
        scope: 'isolated',
        detail: 'preferences.md (:ro) + vol agy-dev-memory',
        repoSha: null,
        behindCount: 0,
        dirty: false,
        fileCount: 6,
      },
      projects: [
        { ...webAppProject, source: 'antigravity-host', localPath: '/workspace/web-app', folders: ['/workspace/web-app'] },
        apiServiceProject,
      ],
    },
    {
      schemaVersion: SCHEMA_VERSION,
      reportedAt: freshTs,
      identity: {
        instanceId: 'linux-srv/ops',
        host: 'linux-srv',
        agentName: 'ops',
        profile: 'ops',
        isolationType: 'container',
        containerImage: 'antigravity-agent:bookworm',
        tailscaleDns: `linux-srv.${DEMO_TAILNET_SUFFIX}`,
        os: 'Ubuntu 24.04',
        arch: 'arm64',
        nodeVersion: 'v24.12.0',
        connectHint: `agy remote-control attach ops | ssh -p 2223 agent@linux-srv.${DEMO_TAILNET_SUFFIX}`,
      },
      config: {
        appliedSha: DEMO_TARGET_CONFIG_SHA,
        targetSha: DEMO_TARGET_CONFIG_SHA,
        behindCount: 0,
        dirty: false,
        hookTestsPassed: true,
        hooksSummary: '2 hook(s): PreToolUse, PostToolUse',
        permissionPreset: 'proceed-in-sandbox',
        plugins: ['fleet-dashboard'],
        mcpServerNames: ['fleet'],
        loadedRules: [...baseRules, { name: 'ops-change-window', trigger: 'always_on', source: 'profile' }],
        loadedSkills: baseSkills,
        loadedHooks: baseHooks,
      },
      memory: {
        scope: 'isolated',
        detail: 'preferences.md (:ro) + vol agy-ops-memory',
        repoSha: null,
        behindCount: 0,
        dirty: false,
        fileCount: 3,
      },
      projects: [apiServiceProject],
    },
    {
      schemaVersion: SCHEMA_VERSION,
      reportedAt: freshTs,
      identity: {
        instanceId: 'linux-srv/sandbox',
        host: 'linux-srv',
        agentName: 'sandbox',
        profile: 'sandbox',
        isolationType: 'container',
        containerImage: 'antigravity-agent:bookworm',
        tailscaleDns: `linux-srv.${DEMO_TAILNET_SUFFIX}`,
        os: 'Ubuntu 24.04',
        arch: 'arm64',
        nodeVersion: 'v24.12.0',
        connectHint: `agy remote-control attach sandbox | ssh -p 2224 agent@linux-srv.${DEMO_TAILNET_SUFFIX}`,
      },
      config: {
        appliedSha: '7c80e12',
        targetSha: DEMO_TARGET_CONFIG_SHA,
        behindCount: 2,
        dirty: false,
        hookTestsPassed: true,
        hooksSummary: '2 hook(s): PreToolUse, PostToolUse',
        permissionPreset: 'turbo',
        plugins: ['fleet-dashboard', 'gmail'],
        mcpServerNames: ['fleet'],
        loadedRules: baseRules,
        loadedSkills: [{ name: 'code-review', source: 'base' }],
        loadedHooks: baseHooks,
      },
      memory: {
        scope: 'isolated',
        detail: 'preferences.md (:ro) + vol agy-sandbox-memory',
        repoSha: null,
        behindCount: 0,
        dirty: false,
        fileCount: 1,
      },
      projects: [evalPrProject],
    },
    {
      schemaVersion: SCHEMA_VERSION,
      reportedAt: sixHoursAgo,
      identity: {
        instanceId: 'laptop/default',
        host: 'laptop',
        agentName: 'default',
        profile: 'personal',
        isolationType: 'native',
        containerImage: null,
        tailscaleDns: `laptop.${DEMO_TAILNET_SUFFIX}`,
        os: 'macOS 15',
        arch: 'arm64',
        nodeVersion: 'v24.12.0',
        connectHint: `ssh laptop.${DEMO_TAILNET_SUFFIX}`,
      },
      config: {
        appliedSha: '9b4e210',
        targetSha: DEMO_TARGET_CONFIG_SHA,
        behindCount: 1,
        dirty: false,
        hookTestsPassed: true,
        hooksSummary: '2 hook(s): PreToolUse, PostToolUse',
        permissionPreset: 'turbo',
        plugins: ['fleet-dashboard', 'context7'],
        mcpServerNames: ['fleet'],
        loadedRules: baseRules,
        loadedSkills: baseSkills,
        loadedHooks: baseHooks,
      },
      memory: {
        scope: 'shared',
        detail: `~/memory (RW @${DEMO_TARGET_MEMORY_SHA})`,
        repoSha: DEMO_TARGET_MEMORY_SHA,
        behindCount: 0,
        dirty: false,
        fileCount: 18,
      },
      projects: [
        { ...cliToolProject, localPath: '/Users/demo/code/cli-tool', folders: ['/Users/demo/code/cli-tool'] },
      ],
    },
  ];

  for (const snap of snapshots) {
    const check = validateSnapshot(snap);
    if (!check.ok) {
      throw new Error(`Demo snapshot invalid (${snap.identity?.instanceId}): ${check.errors.join('; ')}`);
    }
  }

  return snapshots;
}

/**
 * Populate a Hub store with synthetic demo snapshots.
 */
export function seedDemoStore(store, now = new Date()) {
  const snapshots = createDemoSnapshots(now);
  for (const snap of snapshots) {
    store.upsertSnapshot(snap);
  }
  return snapshots.length;
}
