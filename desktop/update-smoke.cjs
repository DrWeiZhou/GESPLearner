/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS script run by plain Node */
/**
 * End-to-end test of the Windows auto-update (desktop/updater.ts), on an installed app:
 *
 *   node desktop/update-smoke.cjs <install dir> <setup.exe>            # fake 99.0.0 → full update
 *   node desktop/update-smoke.cjs <install dir> --github <version>     # real GitHub feed: up to date?
 *
 * Fake update: serves a latest.yml that offers version 99.0.0 — the same installer,
 * with its real SHA-512 — from a local HTTP server, starts the app with
 * GESP_UPDATE_URL + GESP_UPDATE_UNATTENDED=1, and checks the whole chain: check →
 * download → checksum → quit → silent install over the old files (a deleted file comes
 * back) → relaunch. The data folder is told it was last run by v1.1.0, so the server
 * must also leave a pre-upgrade backup.
 *
 * Runs with the system Node, not the app's Electron: the installer kills every running
 * GESPLearner.exe and overwrites it. Used by .github/workflows/desktop-smoke.yml.
 */
const { execFileSync, spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const installDir = path.resolve(process.argv[2] ?? "");
const githubMode = process.argv[3] === "--github";
const exe = path.join(installDir, "GESPLearner.exe");
const dataDir = path.join(process.env.APPDATA ?? "", "GESPLearner");
const updaterLog = path.join(dataDir, "logs", "updater.log");
const FEED_PORT = 47_950;
const APP_HEALTH = "http://127.0.0.1:47831/api/health";

const results = [];
let failed = false;
function check(name, ok, detail = "") {
  results.push(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  console.log(results.at(-1));
  if (!ok) failed = true;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readLog = () => (fs.existsSync(updaterLog) ? fs.readFileSync(updaterLog, "utf8") : "");

async function until(ms, fn) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(1000);
  }
  return null;
}

async function health() {
  try {
    const res = await fetch(APP_HEALTH, { signal: AbortSignal.timeout(5000) });
    return (await res.json()).ok === true;
  } catch {
    return false;
  }
}

function killApp() {
  try {
    execFileSync("taskkill", ["/IM", "GESPLearner.exe", "/T", "/F"], { stdio: "ignore" });
  } catch {
    // not running
  }
}

function launch(env) {
  const child = spawn(exe, [], { env: { ...process.env, ...env }, stdio: "ignore", detached: true });
  child.unref();
}

async function fakeUpdate(setup) {
  const bytes = fs.readFileSync(setup);
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  const name = "GESPLearner-99.0.0-win-x64-setup.exe";
  const latest = [
    "version: 99.0.0",
    "files:",
    `  - url: ${name}`,
    `    sha512: ${sha512}`,
    `    size: ${bytes.length}`,
    `path: ${name}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    "releaseNotes: 端到端升级测试",
    "",
  ].join("\n");

  const served = [];
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url ?? "/").split("?")[0]);
    served.push(url);
    if (url === "/latest.yml") {
      res.writeHead(200, { "content-type": "text/yaml" });
      res.end(latest);
    } else if (url === `/${name}`) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length });
      res.end(bytes);
    } else {
      // No .blockmap: electron-updater falls back to a full download.
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(FEED_PORT, "127.0.0.1", r));

  // A file the installer must put back, proving it really ran over this install.
  const sentinel = path.join(installDir, "LICENSES.chromium.html");
  check("sentinel file present before update", fs.existsSync(sentinel), sentinel);
  fs.rmSync(sentinel, { force: true });

  // Pretend the previous run was v1.1.0, so this start counts as an upgrade.
  check("data folder from an earlier run", fs.existsSync(path.join(dataDir, "gesp.db")), dataDir);
  fs.writeFileSync(path.join(dataDir, "last-version"), "1.1.0");
  const backupsBefore = new Set(fs.existsSync(path.join(dataDir, "backups")) ? fs.readdirSync(path.join(dataDir, "backups")) : []);
  fs.rmSync(updaterLog, { force: true });

  killApp();
  launch({ GESP_UPDATE_URL: `http://127.0.0.1:${FEED_PORT}/`, GESP_UPDATE_UNATTENDED: "1" });
  try {
    check("app starts", Boolean(await until(180_000, health)));

    const upgradeBackup = fs
      .readdirSync(path.join(dataDir, "backups"))
      .find((f) => f.endsWith("-upgrade.db") && !backupsBefore.has(f));
    check("pre-upgrade backup (1.1.0 → current)", Boolean(upgradeBackup), upgradeBackup);

    check("update offered", Boolean(await until(60_000, () => readLog().includes("update available 99.0.0"))));
    check("installer downloaded and verified", Boolean(await until(300_000, () => readLog().includes("update-downloaded 99.0.0"))));
    check("installer re-ran silently over the install", Boolean(await until(300_000, () => fs.existsSync(sentinel))), sentinel);

    // --force-run: the installer starts the app again once it is done.
    await sleep(3000);
    check("app relaunched after the update", Boolean(await until(180_000, health)));
    check("feed requests", served.includes("/latest.yml") && served.includes(`/${name}`), served.join(" "));
  } finally {
    server.close();
  }
}

async function githubCheck(version) {
  fs.rmSync(updaterLog, { force: true });
  killApp();
  launch({ GESP_UPDATE_UNATTENDED: "1" });
  check("app starts", Boolean(await until(180_000, health)));
  const line = await until(120_000, () => readLog().match(/up to date \(latest ([^)]+)\)|update available \S+|check failed.*/)?.[0]);
  check(`GitHub feed reports v${version} as the latest`, line === `up to date (latest ${version})`, line ?? "no result");
}

(githubMode ? githubCheck(process.argv[4]) : fakeUpdate(path.resolve(process.argv[3] ?? "")))
  .catch((err) => check("update smoke test crashed", false, err?.stack ?? String(err)))
  .finally(() => {
    killApp();
    if (failed) console.log(`\n── updater.log ──\n${readLog().slice(-6000)}`);
    console.log(`\n${failed ? "FAILED" : "PASSED"} · ${results.filter((r) => r.startsWith("✓")).length}/${results.length}`);
    process.exit(failed ? 1 : 0);
  });
