import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const STORE_VERSION = 1;
const DEFAULT_MAX_HISTORY = 25;
const SNAPSHOTS_FILENAME = 'snapshots.json';

/**
 * Atomically writes UTF-8 content to targetPath via a sibling temp file + rename.
 * Retries rename briefly on Windows EPERM/EBUSY transient locks.
 */
function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmpPath = `${targetPath}.${suffix}`;

  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
          const deadline = Date.now() + 15 * (attempt + 1);
          while (Date.now() < deadline) {
            // brief spin for transient Windows lock collisions
          }
          continue;
        }
        throw err;
      }
    }
    if (lastErr) {
      fs.copyFileSync(tmpPath, targetPath);
      fs.unlinkSync(tmpPath);
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function loadInitialRecords(filePath, onWarning) {
  const records = new Map();
  if (!fs.existsSync(filePath)) {
    return records;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) {
      return records;
    }
    const parsed = JSON.parse(raw);
    const instancesObj = parsed && typeof parsed === 'object' && parsed.instances && typeof parsed.instances === 'object'
      ? parsed.instances
      : null;

    if (!instancesObj) {
      throw new Error('Missing instances object in snapshots store');
    }

    for (const [key, rec] of Object.entries(instancesObj)) {
      if (!rec || typeof rec !== 'object' || !rec.snapshot || typeof rec.snapshot !== 'object') {
        continue;
      }
      const instanceId = typeof rec.instanceId === 'string' && rec.instanceId ? rec.instanceId : key;
      const lastReceivedAt = typeof rec.lastReceivedAt === 'string' ? rec.lastReceivedAt : new Date(0).toISOString();
      const firstSeenAt = typeof rec.firstSeenAt === 'string' ? rec.firstSeenAt : lastReceivedAt;
      const recentReports = Array.isArray(rec.recentReports)
        ? rec.recentReports.filter((t) => typeof t === 'string')
        : [lastReceivedAt];
      const reportCount = Number.isInteger(rec.reportCount) && rec.reportCount > 0
        ? rec.reportCount
        : recentReports.length;

      records.set(instanceId, {
        instanceId,
        firstSeenAt,
        lastReceivedAt,
        reportCount,
        recentReports,
        snapshot: structuredClone(rec.snapshot),
      });
    }
  } catch (err) {
    const backupPath = `${filePath}.corrupt.${Date.now()}`;
    try {
      fs.renameSync(filePath, backupPath);
    } catch {
      // ignore rename failure
    }
    if (typeof onWarning === 'function') {
      onWarning({
        event: 'store_corrupt_reset',
        filePath,
        backupPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return records;
}

/**
 * Creates a persistent Hub snapshot store backed by an atomic JSON file at <dataDir>/snapshots.json.
 * Stores the latest snapshot per instanceId along with bounded recent report timestamps.
 */
export function createStore({
  dataDir,
  maxHistory = DEFAULT_MAX_HISTORY,
  now = () => new Date(),
  onWarning = null,
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('createStore requires a non-empty dataDir string');
  }
  const resolvedDir = path.resolve(dataDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const filePath = path.join(resolvedDir, SNAPSHOTS_FILENAME);
  const historyLimit = Number.isInteger(maxHistory) && maxHistory > 0 ? maxHistory : DEFAULT_MAX_HISTORY;
  const records = loadInitialRecords(filePath, onWarning);
  let closed = false;

  function assertOpen() {
    if (closed) {
      throw new Error('Snapshot store is closed');
    }
  }

  function persist() {
    const instances = {};
    const sortedKeys = [...records.keys()].sort();
    for (const key of sortedKeys) {
      instances[key] = records.get(key);
    }
    const payload = {
      storeVersion: STORE_VERSION,
      updatedAt: now().toISOString(),
      instances,
    };
    atomicWriteFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  function upsertSnapshot(snapshot) {
    assertOpen();
    if (!snapshot || typeof snapshot !== 'object') {
      throw new TypeError('upsertSnapshot requires a snapshot object');
    }
    const instanceId = snapshot?.identity?.instanceId;
    if (typeof instanceId !== 'string' || !instanceId.trim()) {
      throw new TypeError('Snapshot must include a non-empty identity.instanceId');
    }

    const receivedAt = now().toISOString();
    const existing = records.get(instanceId);
    const clonedSnapshot = structuredClone(snapshot);

    const recentReports = existing ? [...existing.recentReports, receivedAt] : [receivedAt];
    if (recentReports.length > historyLimit) {
      recentReports.splice(0, recentReports.length - historyLimit);
    }

    const record = {
      instanceId,
      firstSeenAt: existing ? existing.firstSeenAt : receivedAt,
      lastReceivedAt: receivedAt,
      reportCount: existing ? existing.reportCount + 1 : 1,
      recentReports,
      snapshot: clonedSnapshot,
    };

    records.set(instanceId, record);
    persist();
    return structuredClone(record);
  }

  function getSnapshot(instanceId) {
    assertOpen();
    if (typeof instanceId !== 'string' || !instanceId) {
      return null;
    }
    const rec = records.get(instanceId);
    return rec ? structuredClone(rec) : null;
  }

  function listSnapshots() {
    assertOpen();
    return [...records.keys()]
      .sort()
      .map((key) => structuredClone(records.get(key)));
  }

  function deleteSnapshot(instanceId) {
    assertOpen();
    if (typeof instanceId !== 'string' || !instanceId) {
      return false;
    }
    const existed = records.delete(instanceId);
    if (existed) {
      persist();
    }
    return existed;
  }

  function close() {
    closed = true;
  }

  return {
    filePath,
    upsertSnapshot,
    listSnapshots,
    getSnapshot,
    deleteSnapshot,
    close,
  };
}
