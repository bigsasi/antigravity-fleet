import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createDemoFleetConfig,
  createDemoSnapshots,
  createDemoTailscaleExec,
} from "../hub/demo-seed.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".zip",
  ".tar",
  ".gz",
  ".pdf",
  ".db",
]);

const SKIP_DIRS = new Set([".git", "node_modules", "tmp", "data"]);

/**
 * List every non-gitignored text file in the repository (tracked + untracked),
 * including built plugin HTML bundles and docs.
 */
function listNonIgnoredTextFiles(rootDir) {
  let relFiles = [];
  try {
    const out = execFileSync(
      "git",
      ["-C", rootDir, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true }
    );
    relFiles = out.split("\0").filter(Boolean);
  } catch {
    // Fallback recursive walk when git is unavailable
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          relFiles.push(path.relative(rootDir, full));
        }
      }
    };
    walk(rootDir);
  }

  return relFiles
    .filter((rel) => {
      const normalized = rel.replace(/\\/g, "/");
      const segments = normalized.split("/");
      if (segments.some((s) => SKIP_DIRS.has(s))) return false;
      const ext = path.extname(normalized).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) return false;
      return fs.existsSync(path.join(rootDir, rel));
    })
    .sort();
}

// Construct secret/provider regexes dynamically so this test file itself never
// embeds raw secret prefixes or consumer email provider strings.
const SECRET_RULES = [
  {
    name: "GitHub classic/OAuth token prefix",
    re: new RegExp(`(?:^|[^A-Za-z0-9])${["gh", "[pou]_"].join("")}`, "g"),
  },
  {
    name: "GitHub fine-grained PAT prefix",
    re: new RegExp(["github", "_pat_"].join(""), "gi"),
  },
  {
    name: "Google API key prefix",
    re: new RegExp(["AI", "za"].join(""), "g"),
  },
  {
    name: "OpenAI / secret API key prefix",
    re: new RegExp(`(?:^|[^A-Za-z0-9-])${["sk", "-"].join("")}[A-Za-z0-9]{12,}`, "g"),
  },
  {
    name: "Live Tailscale auth/API key",
    re: /\btskey-(?:auth|api)-[A-Za-z0-9]{10,}\b/g,
  },
  {
    name: "PEM private key block",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
];

const PERSONAL_PATTERN_RULES = [
  {
    name: "Windows local user profile path",
    re: /\b[A-Za-z]:(?:\\|\/)+Users(?:\\|\/)+(?!(?:demo|user|example|your-user|agent|<)[\\/"'`\s])[A-Za-z0-9._-]+/gi,
  },
  {
    name: "macOS local user profile path",
    re: /(?:^|[\s"'`(])\/Users\/(?!(?:demo|user|example|your-user|agent|<)[/"'`\s])[A-Za-z0-9._-]+/g,
  },
  {
    name: "Linux personal home path",
    re: /(?:^|[\s"'`(])\/home\/(?!(?:agent|demo|user|example|your-user|<)[/"'`\s])[A-Za-z0-9._-]+/g,
  },
  {
    name: "Auto-generated Windows machine hostname",
    re: /\b(?:LAPTOP|DESKTOP)-[A-Z0-9]{6,}\b/g,
  },
  {
    name: "Real hex Tailscale tailnet domain",
    re: /\btail[0-9a-f]{4,}\.ts\.net\b/gi,
  },
  {
    name: "Tailscale CGNAT IPv4 address (RFC 6598)",
    re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
  },
  {
    name: "Non-example email address",
    re: /\b[A-Za-z0-9._%+-]+@(?!([A-Za-z0-9-]+\.)*example\.(?:com|org|net)\b|github\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi,
  },
];

const OWNER_HANDLE = ["big", "sasi"].join("");
const OWNER_RE = new RegExp(OWNER_HANDLE, "i");
const ALLOWED_REPO_RE = new RegExp(`${OWNER_HANDLE}\\\\?\\/antigravity-fleet`, "gi");
const ALLOWED_COPYRIGHT_RE = new RegExp(`Copyright \\\\?\\(c\\\\?\\) 2026 ${OWNER_HANDLE}`, "gi");
const ALLOWED_OWNER_LINE_PATTERNS = [
  new RegExp(`${OWNER_HANDLE}\\\\?\\/antigravity-fleet`, "i"),
  new RegExp(`Copyright \\\\?\\(c\\\\?\\) 2026 ${OWNER_HANDLE}`, "i"),
];

describe("public repository privacy gate", () => {
  const files = listNonIgnoredTextFiles(REPO_ROOT);

  it("scans non-gitignored files including built MCP App HTML bundle", () => {
    assert.ok(files.length >= 20, `Expected >=20 text files to audit, got ${files.length}`);
    const normalized = files.map((f) => f.replace(/\\/g, "/"));
    assert.ok(
      normalized.includes("plugins/fleet-dashboard/app/index.html"),
      "Privacy gate must audit built plugins/fleet-dashboard/app/index.html"
    );
    assert.ok(
      normalized.includes("hub/public/index.html"),
      "Privacy gate must audit hub/public/index.html"
    );
  });

  it("forbids accidental private config files or personal templates at repo root", () => {
    for (const forbidden of [
      "fleet.json",
      "remote-sync.json",
      path.join("templates", "project", "typescript-constitution.md"),
    ]) {
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, forbidden)),
        false,
        `Private file must never exist in public antigravity-fleet repo: ${forbidden}`
      );
    }
  });

  it("contains ZERO secrets, personal paths, real tailnets, private IPs, personal emails, or non-fleet owner references", () => {
    const findings = [];
    const extraDeny = (process.env.AGY_PRIVACY_DENYLIST || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    for (const rel of files) {
      const fullPath = path.join(REPO_ROOT, rel);
      const content = fs.readFileSync(fullPath, "utf8");
      const relNorm = rel.replace(/\\/g, "/");
      const isLockfile = relNorm.endsWith("package-lock.json");

      for (const rule of SECRET_RULES) {
        rule.re.lastIndex = 0;
        const match = rule.re.exec(content);
        if (match) {
          findings.push(`${relNorm}: ${rule.name} ("${match[0].trim()}")`);
        }
      }

      for (const rule of PERSONAL_PATTERN_RULES) {
        // package-lock.json legitimately contains npm integrity metadata / registry URLs
        if (isLockfile && rule.name === "Non-example email address") continue;
        rule.re.lastIndex = 0;
        const match = rule.re.exec(content);
        if (match) {
          findings.push(`${relNorm}: ${rule.name} ("${match[0].trim()}")`);
        }
      }

      // Any occurrence of the public repo owner string outside allowed repo URL / LICENSE copyright is forbidden.
      if (OWNER_RE.test(content)) {
        const stripped = content
          .replace(ALLOWED_REPO_RE, "")
          .replace(ALLOWED_COPYRIGHT_RE, "");
        if (OWNER_RE.test(stripped)) {
          const lineNum =
            content
              .split(/\r?\n/)
              .findIndex(
                (line) =>
                  OWNER_RE.test(line) &&
                  !ALLOWED_OWNER_LINE_PATTERNS.some((p) => p.test(line))
              ) + 1;
          findings.push(
            `${relNorm}:${lineNum || 1}: Disallowed reference to owner outside public engine URL or LICENSE`
          );
        }
      }

      for (const term of extraDeny) {
        if (content.toLowerCase().includes(term.toLowerCase())) {
          findings.push(`${relNorm}: matched AGY_PRIVACY_DENYLIST entry`);
        }
      }
    }

    assert.deepEqual(findings, [], `Privacy gate violations found:\n${findings.join("\n")}`);
  });

  it("demo seed and examples strictly use synthetic hosts, acme/your-org repos, and example.ts.net", () => {
    const allowedHosts = new Set(["workstation", "linux-srv", "laptop", "remote-agents"]);
    const allowedRepoOwners = new Set(["acme", "external", "your-org", OWNER_HANDLE, "local-only"]);

    const demoFleet = createDemoFleetConfig();
    for (const [id, spec] of Object.entries(demoFleet.instances)) {
      const hostSlug = id.split("/")[0].toLowerCase();
      assert.ok(allowedHosts.has(hostSlug), `Unexpected demo host slug: ${hostSlug}`);
      assert.ok(allowedHosts.has(spec.host.toLowerCase()), `Unexpected demo host name: ${spec.host}`);
    }

    const demoSnaps = createDemoSnapshots();
    for (const snap of demoSnaps) {
      const hostSlug = snap.identity.host.toLowerCase();
      assert.ok(allowedHosts.has(hostSlug), `Unexpected snapshot host: ${snap.identity.host}`);
      if (snap.identity.tailscaleDns) {
        assert.ok(
          snap.identity.tailscaleDns.endsWith(".example.ts.net"),
          `Demo DNS must end with .example.ts.net: ${snap.identity.tailscaleDns}`
        );
      }
      for (const proj of snap.projects) {
        const owner = proj.repo.includes("/") ? proj.repo.split("/")[0] : proj.repo;
        assert.ok(allowedRepoOwners.has(owner), `Unexpected demo repo owner: ${proj.repo}`);
      }
    }

    const ts = JSON.parse(createDemoTailscaleExec()());
    assert.equal(ts.MagicDNSSuffix, "example.ts.net");
  });

  it("bundled HTML dashboards contain zero external CDN script/style/image links", () => {
    for (const rel of [
      path.join("hub", "public", "index.html"),
      path.join("plugins", "fleet-dashboard", "app", "index.html"),
    ]) {
      const html = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      assert.equal(
        /<(?:script|link|img)[^>]+(?:src|href)\s*=\s*['"]https?:/i.test(html),
        false,
        `${rel} must not load external CDN scripts, stylesheets, or images`
      );
    }
  });
});
