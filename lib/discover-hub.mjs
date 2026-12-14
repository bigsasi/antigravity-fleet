import { execFileSync } from "node:child_process";

const EMPTY_TAILSCALE_STATUS = Object.freeze({
  selfHost: null,
  selfDns: null,
  tailnetSuffix: null,
  peers: []
});

function normalizeDns(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim().replace(/\.+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

function deriveTailnetSuffix(data, selfDns) {
  const candidates = [
    data?.MagicDNSSuffix,
    data?.CurrentTailnet?.MagicDNSSuffix
  ];
  for (const candidate of candidates) {
    const normalized = normalizeDns(candidate);
    if (normalized) {
      return normalized.replace(/^\.+/, "");
    }
  }
  if (selfDns) {
    const dotIndex = selfDns.indexOf(".");
    if (dotIndex > 0 && dotIndex < selfDns.length - 1) {
      return selfDns.slice(dotIndex + 1);
    }
  }
  return null;
}

function defaultExecTailscale() {
  return execFileSync("tailscale", ["status", "--json"], {
    timeout: 2000,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

/**
 * Read local Tailscale status and normalize self + peers metadata.
 * Never throws; returns empty status if Tailscale is unavailable.
 * @param {(() => string | Buffer | object) | null} [execTailscale]
 * @returns {{ selfHost: string|null, selfDns: string|null, tailnetSuffix: string|null, peers: Array<{host: string, dns: string|null, os: string|null, online: boolean, tags: string[]}> }}
 */
export function readTailscaleStatus(execTailscale = null) {
  try {
    const runner = typeof execTailscale === "function" ? execTailscale : defaultExecTailscale;
    const raw = runner();
    if (raw === null || raw === undefined) {
      return { ...EMPTY_TAILSCALE_STATUS, peers: [] };
    }

    const data =
      typeof raw === "string"
        ? JSON.parse(raw)
        : Buffer.isBuffer(raw)
          ? JSON.parse(raw.toString("utf8"))
          : raw;

    if (!data || typeof data !== "object") {
      return { ...EMPTY_TAILSCALE_STATUS, peers: [] };
    }

    const self = data.Self && typeof data.Self === "object" ? data.Self : null;
    const selfDns = normalizeDns(self?.DNSName);
    const selfHost =
      typeof self?.HostName === "string" && self.HostName.trim().length > 0
        ? self.HostName.trim()
        : selfDns
          ? selfDns.split(".")[0]
          : null;

    const tailnetSuffix = deriveTailnetSuffix(data, selfDns);

    const peerSource = Array.isArray(data.Peer)
      ? data.Peer
      : data.Peer && typeof data.Peer === "object"
        ? Object.values(data.Peer)
        : [];

    const peers = [];
    for (const peer of peerSource) {
      if (!peer || typeof peer !== "object") {
        continue;
      }
      const dns = normalizeDns(peer.DNSName);
      const host =
        typeof peer.HostName === "string" && peer.HostName.trim().length > 0
          ? peer.HostName.trim()
          : dns
            ? dns.split(".")[0]
            : "";
      if (!host && !dns) {
        continue;
      }
      peers.push({
        host,
        dns,
        os: typeof peer.OS === "string" && peer.OS.length > 0 ? peer.OS : null,
        online: Boolean(peer.Online),
        tags: Array.isArray(peer.Tags)
          ? peer.Tags.filter((tag) => typeof tag === "string")
          : []
      });
    }

    return { selfHost, selfDns, tailnetSuffix, peers };
  } catch {
    return { ...EMPTY_TAILSCALE_STATUS, peers: [] };
  }
}

async function probeHubHealth(baseUrl, fetchImpl, timeoutMs) {
  const healthUrl = `${baseUrl}/api/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(healthUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal
    });

    if (!response || !response.ok) {
      const statusText = response?.status ? `HTTP ${response.status}` : "non-OK response";
      return { ok: false, activeHost: null, error: statusText };
    }

    let body = null;
    try {
      body = await response.json();
    } catch {
      return { ok: false, activeHost: null, error: "invalid JSON health response" };
    }

    if (!body || body.ok !== true) {
      return { ok: false, activeHost: null, error: "health payload did not report ok: true" };
    }

    const activeHost =
      typeof body.activeHost === "string" && body.activeHost.trim().length > 0
        ? body.activeHost.trim()
        : null;

    return { ok: true, activeHost };
  } catch (err) {
    const message =
      err?.name === "AbortError"
        ? `timeout after ${timeoutMs}ms`
        : err?.message || String(err);
    return { ok: false, activeHost: null, error: message };
  } finally {
    clearTimeout(timer);
  }
}

function isHubPeer(peer, serviceName) {
  if (!peer || !peer.online) {
    return false;
  }
  const normalizedService = serviceName.toLowerCase();
  const hasHubTag = peer.tags.some((tag) => {
    const lower = tag.toLowerCase();
    return lower === "tag:agy-hub" || lower === `tag:${normalizedService}`;
  });
  if (hasHubTag) {
    return true;
  }
  if (/^agy-hub/i.test(peer.host)) {
    return true;
  }
  return normalizedService !== "agy-hub" && peer.host.toLowerCase().startsWith(normalizedService);
}

/**
 * Dynamically discover the active Antigravity Fleet Hub without hardcoded hostnames.
 * Resolution order:
 * 1. env.AGY_HUB_URL
 * 2. https://<serviceName>.<tailnetSuffix>/api/health
 * 3. Online Tailscale peers tagged tag:agy-hub or hostname matching /^agy-hub/i
 * 4. fleetConfig.hub.fallbackUrls
 *
 * @param {{ env?: Record<string, string|undefined>, fleetConfig?: object|null, fetchImpl?: typeof fetch, execTailscale?: (() => string|Buffer|object)|null, timeoutMs?: number }} [options]
 * @returns {Promise<{ url: string|null, method: "env"|"magicdns"|"tailscale-peer"|"fallback"|"none", tailnetSuffix: string|null, activeHost: string|null, checked: Array<{url: string, ok: boolean, error?: string}> }>}
 */
export async function discoverHub({
  env = process.env,
  fleetConfig = null,
  fetchImpl = fetch,
  execTailscale = null,
  timeoutMs = 1500
} = {}) {
  const checked = [];
  const seen = new Set();
  const serviceName =
    typeof fleetConfig?.hub?.serviceName === "string" && fleetConfig.hub.serviceName.trim().length > 0
      ? fleetConfig.hub.serviceName.trim()
      : "agy-hub";
  const hubPort =
    Number.isInteger(fleetConfig?.hub?.port) && fleetConfig.hub.port > 0
      ? fleetConfig.hub.port
      : 8787;

  async function tryCandidate(rawUrl) {
    const baseUrl = normalizeBaseUrl(rawUrl);
    if (!baseUrl || seen.has(baseUrl)) {
      return null;
    }
    seen.add(baseUrl);

    const probe = await probeHubHealth(baseUrl, fetchImpl, timeoutMs);
    if (probe.ok) {
      checked.push({ url: baseUrl, ok: true });
      return { url: baseUrl, activeHost: probe.activeHost };
    }
    checked.push({ url: baseUrl, ok: false, error: probe.error });
    return null;
  }

  // 1. Explicit environment override
  const envUrl = normalizeBaseUrl(env?.AGY_HUB_URL);
  if (envUrl) {
    const hit = await tryCandidate(envUrl);
    if (hit) {
      const tsStatus = typeof execTailscale === "function" ? readTailscaleStatus(execTailscale) : null;
      return {
        url: hit.url,
        method: "env",
        tailnetSuffix: tsStatus?.tailnetSuffix ?? null,
        activeHost: hit.activeHost,
        checked
      };
    }
  }

  // Read Tailscale status for MagicDNS and peer discovery
  const tsStatus = readTailscaleStatus(execTailscale);

  // 2. Tailscale Service / MagicDNS resolution
  if (tsStatus.tailnetSuffix) {
    const magicUrl = `https://${serviceName}.${tsStatus.tailnetSuffix}`;
    const hit = await tryCandidate(magicUrl);
    if (hit) {
      return {
        url: hit.url,
        method: "magicdns",
        tailnetSuffix: tsStatus.tailnetSuffix,
        activeHost: hit.activeHost ?? serviceName,
        checked
      };
    }
  }

  // 3. Online Tailscale peers tagged tag:agy-hub or named agy-hub*
  for (const peer of tsStatus.peers) {
    if (!isHubPeer(peer, serviceName)) {
      continue;
    }
    const target = peer.dns || peer.host;
    if (!target) {
      continue;
    }
    const peerCandidates = [`https://${target}`, `http://${target}:${hubPort}`];
    for (const candidate of peerCandidates) {
      const hit = await tryCandidate(candidate);
      if (hit) {
        return {
          url: hit.url,
          method: "tailscale-peer",
          tailnetSuffix: tsStatus.tailnetSuffix,
          activeHost: hit.activeHost ?? peer.host,
          checked
        };
      }
    }
  }

  // 4. Configured fallback URLs
  const fallbacks = Array.isArray(fleetConfig?.hub?.fallbackUrls)
    ? fleetConfig.hub.fallbackUrls
    : [];
  for (const fallback of fallbacks) {
    const hit = await tryCandidate(fallback);
    if (hit) {
      return {
        url: hit.url,
        method: "fallback",
        tailnetSuffix: tsStatus.tailnetSuffix,
        activeHost: hit.activeHost,
        checked
      };
    }
  }

  return {
    url: null,
    method: "none",
    tailnetSuffix: tsStatus.tailnetSuffix,
    activeHost: null,
    checked
  };
}
