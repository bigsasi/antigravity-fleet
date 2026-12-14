import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientEntry = path.join(__dirname, 'app', 'client.mjs');
const outHtmlPath = path.join(__dirname, 'app', 'index.html');

const bundled = await esbuild.build({
  entryPoints: [clientEntry],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
});

const jsCode = bundled.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');

const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Antigravity Fleet Dashboard</title>
  <style>
    :root {
      --c-bg: var(--color-background-primary, #0f172a);
      --c-card: var(--color-background-secondary, #162033);
      --c-subtle: var(--color-background-tertiary, #1e293b);
      --c-fg: var(--color-text-primary, #f1f5f9);
      --c-muted: var(--color-text-secondary, #94a3b8);
      --c-border: var(--color-border-primary, #334155);
      --c-border-soft: var(--color-border-secondary, rgba(148, 163, 184, 0.22));
      --c-accent: var(--color-ring-primary, var(--color-text-info, #38bdf8));
      --c-inv-bg: var(--color-background-inverse, #38bdf8);
      --c-inv-fg: var(--color-text-inverse, #0f172a);
      --c-ok: var(--color-text-success, #22c55e);
      --c-warn: var(--color-text-warning, #f59e0b);
      --c-err: var(--color-text-danger, #ef4444);
      --c-info: var(--color-text-info, #38bdf8);
      --c-purple: #a78bfa;
      --c-teal: #2dd4bf;
    }

    :root[data-theme="light"] {
      --c-bg: var(--color-background-primary, #f8fafc);
      --c-card: var(--color-background-secondary, #ffffff);
      --c-subtle: var(--color-background-tertiary, #f1f5f9);
      --c-fg: var(--color-text-primary, #0f172a);
      --c-muted: var(--color-text-secondary, #475569);
      --c-border: var(--color-border-primary, #cbd5e1);
      --c-border-soft: var(--color-border-secondary, #e2e8f0);
      --c-accent: var(--color-ring-primary, var(--color-text-info, #0284c7));
      --c-inv-bg: var(--color-background-inverse, #0f172a);
      --c-inv-fg: var(--color-text-inverse, #f8fafc);
      --c-ok: var(--color-text-success, #16a34a);
      --c-warn: var(--color-text-warning, #d97706);
      --c-err: var(--color-text-danger, #dc2626);
      --c-info: var(--color-text-info, #0284c7);
      --c-purple: #7c3aed;
      --c-teal: #0d9488;
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--c-bg);
      color: var(--c-fg);
      font-family: var(--font-sans, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
      font-size: 12.5px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }

    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    .bold { font-weight: 600; }
    .minw0 { min-width: 0; }
    .trunc { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .trunc-210 { max-width: 210px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .right { text-align: right; }
    .center { text-align: center; }
    .txt-muted { color: var(--c-muted); }
    .txt-primary { color: var(--c-fg); }
    .txt-ok { color: var(--c-ok); }
    .txt-warn { color: var(--c-warn); }
    .txt-err { color: var(--c-err); }
    .title-strong { font-size: 14px; font-weight: 700; letter-spacing: -0.01em; }
    .title-md { font-size: 13.5px; }
    .title-sm { font-size: 13px; }
    .sub-line { margin-top: 2px; font-size: 11.5px; }

    .flex-row { display: flex; align-items: center; gap: 7px; }
    .flex-wrap-xs { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .flex-wrap-sm { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .stack-xs { display: flex; flex-direction: column; gap: 4px; }
    .stack-sm { display: flex; flex-direction: column; gap: 8px; }
    .stack-md { display: flex; flex-direction: column; gap: 12px; }
    .divide-y > * + * { border-top: 1px solid var(--c-border-soft); }

    /* Status dots & pills */
    .dot { width: 8px; height: 8px; border-radius: 999px; display: inline-block; flex-shrink: 0; }
    .dot-ok { background: var(--c-ok); }
    .dot-warn { background: var(--c-warn); }
    .dot-err { background: var(--c-err); }
    .dot-muted { background: var(--c-muted); opacity: 0.6; }

    .pill {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 2px 8px; border-radius: 999px;
      font-size: 11px; font-weight: 500; white-space: nowrap;
      border: 1px solid var(--c-border);
    }
    .pill-ok {
      color: var(--c-ok);
      background: color-mix(in srgb, var(--c-ok) 14%, transparent);
      border-color: color-mix(in srgb, var(--c-ok) 34%, transparent);
    }
    .pill-warn {
      color: var(--c-warn);
      background: color-mix(in srgb, var(--c-warn) 14%, transparent);
      border-color: color-mix(in srgb, var(--c-warn) 36%, transparent);
    }
    .pill-err {
      color: var(--c-err);
      background: color-mix(in srgb, var(--c-err) 14%, transparent);
      border-color: color-mix(in srgb, var(--c-err) 36%, transparent);
    }
    .pill-info {
      color: var(--c-info);
      background: color-mix(in srgb, var(--c-info) 13%, transparent);
      border-color: color-mix(in srgb, var(--c-info) 32%, transparent);
    }
    .pill-muted {
      color: var(--c-muted);
      background: color-mix(in srgb, var(--c-muted) 11%, transparent);
      border-color: var(--c-border-soft);
    }
    .pill-accent {
      color: var(--c-teal);
      background: color-mix(in srgb, var(--c-teal) 14%, transparent);
      border-color: color-mix(in srgb, var(--c-teal) 32%, transparent);
    }
    .pill-mem {
      color: var(--c-purple);
      background: color-mix(in srgb, var(--c-purple) 14%, transparent);
      border-color: color-mix(in srgb, var(--c-purple) 32%, transparent);
    }

    /* Buttons */
    button { font-family: inherit; color: inherit; }
    .btn {
      font-size: 12px; font-weight: 600; padding: 6px 11px; border-radius: 7px; cursor: pointer;
      background: var(--c-card); color: var(--c-fg);
      border: 1px solid var(--c-border); white-space: nowrap;
      transition: border-color 0.14s ease, filter 0.14s ease;
    }
    .btn:hover:not(:disabled) { border-color: var(--c-accent); }
    .btn:disabled { opacity: 0.55; cursor: default; }
    .btn-primary {
      background: var(--c-inv-bg); color: var(--c-inv-fg); border-color: transparent;
    }
    .btn-primary:hover:not(:disabled) { filter: brightness(1.06); }
    .btn-accent {
      color: var(--c-info);
      background: color-mix(in srgb, var(--c-info) 14%, var(--c-card));
      border-color: color-mix(in srgb, var(--c-info) 45%, transparent);
    }
    .btn-mini {
      font-size: 11px; font-weight: 600; padding: 3px 8px; border-radius: 5px; cursor: pointer;
      background: var(--c-card); color: var(--c-fg); border: 1px solid var(--c-border);
    }
    .btn-mini:hover { border-color: var(--c-accent); }
    .chip-btn {
      font-size: 11.5px; font-weight: 500; padding: 5px 10px; border-radius: 7px; cursor: pointer;
      background: var(--c-bg); color: var(--c-muted); border: 1px solid var(--c-border);
    }
    .chip-btn:hover { color: var(--c-fg); border-color: var(--c-accent); }
    .chip-btn.active {
      background: var(--c-inv-bg); color: var(--c-inv-fg); border-color: transparent; font-weight: 600;
    }
    .link-btn {
      background: none; border: none; padding: 0; cursor: pointer;
      color: var(--c-info); font-size: 12px; font-weight: 600;
    }
    .link-btn:hover { text-decoration: underline; }

    /* Top Hub Strip */
    .top-bar {
      padding: 11px 16px;
      background: var(--c-card);
      border-bottom: 1px solid var(--c-border);
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    }
    .top-left { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
    .top-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
    .top-sub { font-size: 11.5px; color: var(--c-muted); margin-top: 2px; }
    .top-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

    /* Offline Banner */
    .offline-strip {
      padding: 10px 16px;
      background: color-mix(in srgb, var(--c-warn) 10%, var(--c-card));
      border-bottom: 1px solid color-mix(in srgb, var(--c-warn) 35%, transparent);
      display: flex; flex-direction: column; gap: 8px;
    }
    .offline-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 12px; }
    .offline-cmds { display: flex; flex-wrap: wrap; gap: 8px; }
    .cmd-chip {
      display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px;
      padding: 4px 8px; border-radius: 7px;
      background: var(--c-bg); border: 1px solid var(--c-border);
      font-size: 11px; max-width: 100%;
    }
    .cmd-chip code { word-break: break-all; }

    /* Tabs */
    .tab-bar {
      padding: 0 16px;
      background: var(--c-card);
      border-bottom: 1px solid var(--c-border);
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      overflow-x: auto;
    }
    .tabs-left { display: flex; align-items: center; gap: 4px; }
    .tab-btn {
      background: none; border: none; border-bottom: 2px solid transparent;
      padding: 10px 11px; font-size: 12px; font-weight: 600; cursor: pointer;
      color: var(--c-muted); white-space: nowrap;
      transition: color 0.14s ease, border-color 0.14s ease;
    }
    .tab-btn:hover { color: var(--c-fg); }
    .tab-btn.active { color: var(--c-fg); border-bottom-color: var(--c-accent); }
    .tab-hint { font-size: 11.5px; color: var(--c-muted); white-space: nowrap; }

    .sub-toolbar {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 7px 16px; background: var(--c-bg); border-bottom: 1px solid var(--c-border-soft);
      font-size: 11.5px;
    }

    /* Matrix Table */
    .table-wrap { overflow-x: auto; border-bottom: 1px solid var(--c-border); }
    .matrix-table { width: 100%; border-collapse: collapse; text-align: left; font-size: 12px; }
    .matrix-table thead tr {
      background: color-mix(in srgb, var(--c-fg) 4%, var(--c-card));
      border-bottom: 1px solid var(--c-border);
      color: var(--c-muted);
    }
    .matrix-table th { padding: 8px 12px; font-weight: 600; white-space: nowrap; }
    .matrix-table th:first-child, .matrix-table td:first-child { padding-left: 16px; }
    .matrix-table th:last-child, .matrix-table td:last-child { padding-right: 16px; }
    .matrix-table td { padding: 9px 12px; border-top: 1px solid var(--c-border-soft); vertical-align: middle; }
    .host-group-row td {
      padding-top: 6px; padding-bottom: 6px;
      background: color-mix(in srgb, var(--c-fg) 4%, var(--c-card));
    }
    .host-group-flex { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .data-row { background: var(--c-card); cursor: pointer; }
    .data-row:hover { background: color-mix(in srgb, var(--c-fg) 5%, var(--c-card)); }
    .data-row.row-selected {
      background: color-mix(in srgb, var(--c-accent) 12%, var(--c-card));
      box-shadow: inset 3px 0 0 var(--c-accent);
    }
    .indent-cell { padding-left: 28px !important; }

    /* Compact Side-Pane Cards (< 640px) */
    .compact-list { padding: 12px; display: flex; flex-direction: column; gap: 10px; }
    .host-card {
      border-radius: 10px; border: 1px solid var(--c-border);
      background: var(--c-card); overflow: hidden;
    }
    .host-card-hdr {
      padding: 8px 12px;
      background: color-mix(in srgb, var(--c-fg) 4%, var(--c-card));
      border-bottom: 1px solid var(--c-border-soft);
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
    }
    .compact-row {
      width: 100%; text-align: left; background: transparent; border: none;
      padding: 10px 12px; cursor: pointer;
      display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
    }
    .compact-row:hover { background: color-mix(in srgb, var(--c-fg) 5%, transparent); }

    /* Selection Config Topology Section */
    .topo-section { padding: 14px 16px 24px; display: flex; flex-direction: column; gap: 12px; background: var(--c-bg); }
    .topo-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
    .topo-eyebrow { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--c-muted); }
    .topo-label { font-size: 11.5px; font-weight: 600; color: var(--c-muted); }
    .topo-canvas {
      border-radius: 12px; border: 1px solid var(--c-border);
      background: var(--c-bg); padding: 12px;
    }
    .svg-scroll { overflow-x: auto; }
    .topo-svg { width: 100%; min-width: 720px; height: auto; display: block; user-select: none; }
    .topo-node { cursor: pointer; }
    .topo-node:hover rect { filter: brightness(1.07); }

    .chain-btn {
      width: 100%; text-align: left; padding: 9px 11px; border-radius: 8px;
      border: 1px solid var(--c-border); background: var(--c-card); cursor: pointer;
      display: flex; flex-direction: column; gap: 3px;
    }
    .chain-btn:hover { border-color: var(--c-accent); }
    .chain-btn.active {
      border-color: var(--c-accent);
      background: color-mix(in srgb, var(--c-accent) 12%, var(--c-card));
      box-shadow: inset 3px 0 0 var(--c-accent);
    }
    .chain-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }

    /* Inspector Card */
    .inspector-card {
      border-radius: 12px; border: 1px solid var(--c-border);
      background: var(--c-card); padding: 14px; font-size: 12px;
    }
    .inspector-hdr { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 10px; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; }
    .sub-card {
      border-radius: 8px; border: 1px solid var(--c-border-soft);
      background: var(--c-bg); padding: 10px 12px;
      display: flex; flex-direction: column; gap: 5px;
    }
    .sub-card-title { font-weight: 600; color: var(--c-muted); margin-bottom: 2px; }
    .kv-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }

    /* Banners */
    .banner { border-radius: 8px; padding: 10px 12px; display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
    .mx-bar { margin: 10px 16px 0; }
    .banner-ok {
      background: color-mix(in srgb, var(--c-ok) 10%, var(--c-card));
      border: 1px solid color-mix(in srgb, var(--c-ok) 35%, transparent);
    }
    .banner-warn {
      background: color-mix(in srgb, var(--c-warn) 10%, var(--c-card));
      border: 1px solid color-mix(in srgb, var(--c-warn) 36%, transparent);
    }
    .banner-err {
      background: color-mix(in srgb, var(--c-err) 10%, var(--c-card));
      border: 1px solid color-mix(in srgb, var(--c-err) 36%, transparent);
    }

    /* Onboard Tab */
    .onboard-wrap { padding: 14px 16px; }
    .code-box {
      border-radius: 8px; border: 1px solid var(--c-border);
      background: var(--c-bg); padding: 11px 12px;
      display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
    }
    .code-pre { margin: 0; white-space: pre-wrap; word-break: break-all; font-size: 12px; flex: 1; }

    /* Empty / Loading / Toast */
    .empty-box, .loading-shell {
      padding: 28px 16px; text-align: center; color: var(--c-muted);
      display: flex; flex-direction: column; align-items: center; gap: 8px;
    }
    .toast {
      position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%);
      z-index: 50; padding: 7px 14px; border-radius: 8px;
      background: var(--c-inv-bg); color: var(--c-inv-fg);
      font-size: 12px; font-weight: 600; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
    }
  </style>
</head>
<body>
  <div id="app-root"></div>
  <div id="toast" class="toast" hidden></div>
  <script type="module">${jsCode}</script>
</body>
</html>
`;

await fs.writeFile(outHtmlPath, html, 'utf8');
const byteLen = Buffer.byteLength(html, 'utf8');
process.stdout.write(`Built ${outHtmlPath} (${byteLen} bytes)\n`);
