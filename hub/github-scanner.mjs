import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_CACHE_TTL_MS = 300_000;
const DEFAULT_LIMIT = 50;
const DEFAULT_TIMEOUT_MS = 8_000;
const TREE_CONCURRENCY = 5;

const scanCache = new Map();

/**
 * Default gh CLI runner (non-blocking, bounded timeout & buffer).
 */
async function defaultExecGh(args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const { stdout } = await execFileAsync('gh', args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

async function runGh(execGh, args, timeoutMs) {
  const raw = await execGh(args, { timeoutMs });
  if (typeof raw === 'string') {
    return raw;
  }
  if (raw && typeof raw === 'object') {
    if (typeof raw.status === 'number' && raw.status !== 0) {
      const msg = typeof raw.stderr === 'string' && raw.stderr.trim()
        ? raw.stderr.trim()
        : `gh exited with status ${raw.status}`;
      throw new Error(msg);
    }
    return typeof raw.stdout === 'string' ? raw.stdout : '';
  }
  return '';
}

function formatError(err) {
  if (!err) return 'Unknown GitHub scan error';
  if (err.code === 'ENOENT') {
    return 'GitHub CLI (gh) is not installed or not on PATH';
  }
  const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
  if (stderr) {
    const firstLine = stderr.split(/\r?\n/).find((l) => l.trim());
    return firstLine || stderr;
  }
  return err instanceof Error ? err.message : String(err);
}

function inspectTreePaths(treeEntries, primaryLanguage) {
  const paths = new Set();
  const rulesSet = new Set();
  const skillsSet = new Set();

  for (const entry of treeEntries) {
    if (!entry || typeof entry.path !== 'string') continue;
    const p = entry.path;
    if (entry.type && entry.type !== 'blob') continue;
    paths.add(p);

    const ruleMatch = /^\.agents\/rules\/([^/]+\.md)$/.exec(p);
    if (ruleMatch) {
      rulesSet.add(ruleMatch[1]);
    }
    const skillDirMatch = /^\.agents\/skills\/([^/]+)\/SKILL\.md$/i.exec(p);
    if (skillDirMatch) {
      skillsSet.add(skillDirMatch[1]);
    }
  }

  const detectedLinters = [];
  if (paths.has('biome.json') || paths.has('biome.jsonc')) detectedLinters.push('biome');
  if (
    paths.has('eslint.config.js') ||
    paths.has('eslint.config.mjs') ||
    paths.has('eslint.config.cjs') ||
    paths.has('.eslintrc.json') ||
    paths.has('.eslintrc.js') ||
    paths.has('.eslintrc.cjs')
  ) {
    detectedLinters.push('eslint');
  }
  if (paths.has('ruff.toml') || paths.has('.ruff.toml')) detectedLinters.push('ruff');
  if (paths.has('.golangci.yml') || paths.has('.golangci.yaml')) detectedLinters.push('golangci-lint');

  let stack = primaryLanguage || 'Unknown';
  if (paths.has('tsconfig.json')) {
    stack = paths.has('next.config.js') || paths.has('next.config.mjs') || paths.has('next.config.ts')
      ? 'Next.js / TypeScript'
      : 'TypeScript';
  } else if (paths.has('package.json')) {
    stack = 'Node.js';
  } else if (paths.has('go.mod')) {
    stack = 'Go';
  } else if (paths.has('pyproject.toml') || paths.has('requirements.txt')) {
    stack = 'Python';
  } else if (paths.has('Cargo.toml')) {
    stack = 'Rust';
  }

  return {
    hasAgentsMd: paths.has('AGENTS.md'),
    rulesFiles: [...rulesSet].sort(),
    skillsFiles: [...skillsSet].sort(),
    hasEnvJson: paths.has('.agents/environment.json'),
    hasSkipVerify: paths.has('.skip_auto_verify'),
    detectedLinters,
    stack,
  };
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx], idx);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  const workers = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

export function clearGitHubScanCache() {
  scanCache.clear();
}

/**
 * Discovers GitHub repositories via `gh repo list` and inspects each repo's git tree
 * for AGENTS.md, .agents/rules/*.md, .agents/skills/<name>/SKILL.md, and .agents/environment.json.
 * Never throws; returns `{ ok: false, repos: [], scannedAt, error }` on failure.
 */
export async function scanGitHubRepos({
  owner = '',
  execGh = defaultExecGh,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  force = false,
  limit = DEFAULT_LIMIT,
  includeArchived = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const normalizedOwner = typeof owner === 'string' ? owner.trim() : '';
  const cacheKey = normalizedOwner || '__self__';
  const currentTs = now();

  if (!force && cacheTtlMs > 0) {
    const cached = scanCache.get(cacheKey);
    if (cached && cached.execGh === execGh && currentTs - cached.cachedAtMs < cacheTtlMs) {
      return structuredClone(cached.result);
    }
  }

  const scannedAt = new Date(currentTs).toISOString();

  try {
    const listArgs = ['repo', 'list'];
    if (normalizedOwner) {
      listArgs.push(normalizedOwner);
    }
    listArgs.push(
      '--limit',
      String(limit),
      '--json',
      'name,nameWithOwner,defaultBranchRef,isPrivate,isArchived,primaryLanguage,updatedAt,url'
    );

    const listStdout = await runGh(execGh, listArgs, timeoutMs);
    const parsedRepos = JSON.parse(listStdout || '[]');
    if (!Array.isArray(parsedRepos)) {
      throw new Error('Unexpected response from gh repo list (expected JSON array)');
    }

    const activeRepos = includeArchived
      ? parsedRepos
      : parsedRepos.filter((r) => r && !r.isArchived);

    const treeWarnings = [];

    const repos = await mapWithConcurrency(activeRepos, TREE_CONCURRENCY, async (repo) => {
      const name = String(repo.name || '');
      const nameWithOwner = String(repo.nameWithOwner || (normalizedOwner ? `${normalizedOwner}/${name}` : name));
      const defaultBranch = repo?.defaultBranchRef?.name || 'main';
      const primaryLanguage = repo?.primaryLanguage?.name || null;

      let treeEntries = [];
      try {
        const treeStdout = await runGh(
          execGh,
          ['api', `repos/${nameWithOwner}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`],
          timeoutMs
        );
        const treeJson = JSON.parse(treeStdout || '{}');
        if (Array.isArray(treeJson.tree)) {
          treeEntries = treeJson.tree;
        }
      } catch (treeErr) {
        const msg = formatError(treeErr);
        if (!/409|404|empty/i.test(msg)) {
          treeWarnings.push(`${nameWithOwner}: ${msg}`);
        }
      }

      const inspected = inspectTreePaths(treeEntries, primaryLanguage);
      return {
        name,
        repo: nameWithOwner,
        defaultBranch,
        isPrivate: Boolean(repo.isPrivate),
        isArchived: Boolean(repo.isArchived),
        url: repo.url || `https://github.com/${nameWithOwner}`,
        updatedAt: repo.updatedAt || null,
        stack: inspected.stack,
        hasAgentsMd: inspected.hasAgentsMd,
        rulesFiles: inspected.rulesFiles,
        skillsFiles: inspected.skillsFiles,
        hasEnvJson: inspected.hasEnvJson,
        hasSkipVerify: inspected.hasSkipVerify,
        detectedLinters: inspected.detectedLinters,
        source: 'github',
      };
    });

    repos.sort((a, b) => a.name.localeCompare(b.name));

    const result = {
      ok: true,
      repos,
      scannedAt,
      ...(treeWarnings.length ? { warnings: treeWarnings } : {}),
    };

    if (cacheTtlMs > 0) {
      scanCache.set(cacheKey, {
        execGh,
        cachedAtMs: currentTs,
        result: structuredClone(result),
      });
    }

    return result;
  } catch (err) {
    return {
      ok: false,
      repos: [],
      scannedAt,
      error: formatError(err),
    };
  }
}
