/**
 * Updates from GitHub Releases (see DESKTOP.md「自动升级」).
 *
 * Windows: electron-updater's NsisUpdater downloads the new installer (SHA-512 from
 * latest.yml) and runs it silently over the current install, then relaunches.
 * macOS: without an Apple Developer ID, Squirrel.Mac refuses ad-hoc signed updates,
 * so there we only check the GitHub API and open the right .dmg in the browser.
 *
 * Test hooks (desktop/update-smoke.cjs): GESP_UPDATE_URL points Windows at a plain
 * HTTP folder instead of GitHub; GESP_UPDATE_UNATTENDED=1 skips every dialog.
 */
import { createWriteStream, mkdirSync, readFileSync, writeFileSync, type WriteStream } from "node:fs";
import path from "node:path";
import { app, dialog, net, shell, type BrowserWindow } from "electron";
import { NsisUpdater, type UpdateInfo } from "electron-updater";

export const REPO = "DrWeiZhou/GESPLearner";
const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
const FIRST_CHECK_DELAY = 10_000;
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;

type Settings = { autoCheck: boolean; skippedVersion?: string };

type Options = {
  appTitle: string;
  logDir: () => string;
  dataDir: () => string;
  window: () => BrowserWindow | null;
  /** Called when the "auto check" preference changes, to refresh the menu checkbox. */
  onSettingsChanged: () => void;
};

const isWin = process.platform === "win32";
const unattended = process.env.GESP_UPDATE_UNATTENDED === "1";

let opts: Options;
let log: WriteStream | null = null;
let nsis: NsisUpdater | null = null;
let busy = false;
let downloaded: UpdateInfo | null = null;
let timer: NodeJS.Timeout | null = null;

// ───────────────────────── helpers ─────────────────────────

function write(level: string, args: unknown[]) {
  if (!log) {
    mkdirSync(opts.logDir(), { recursive: true });
    log = createWriteStream(path.join(opts.logDir(), "updater.log"), { flags: "a" });
  }
  const text = args.map((a) => (a instanceof Error ? a.stack ?? a.message : typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  log.write(`${new Date().toISOString()} [${level}] ${text}\n`);
}
const logger = {
  info: (...a: unknown[]) => write("info", a),
  warn: (...a: unknown[]) => write("warn", a),
  error: (...a: unknown[]) => write("error", a),
  debug: (...a: unknown[]) => write("debug", a),
};

const settingsFile = () => path.join(opts.dataDir(), "update.json");

export function getSettings(): Settings {
  try {
    const s = JSON.parse(readFileSync(settingsFile(), "utf8")) as Partial<Settings>;
    return { autoCheck: s.autoCheck !== false, skippedVersion: s.skippedVersion };
  } catch {
    return { autoCheck: true };
  }
}

function saveSettings(patch: Partial<Settings>) {
  const next = { ...getSettings(), ...patch };
  mkdirSync(opts.dataDir(), { recursive: true });
  writeFileSync(settingsFile(), JSON.stringify(next, null, 2));
  return next;
}

/** Numeric x.y.z comparison; releases never carry pre-release tags. */
export function compareVersions(a: string, b: string) {
  const pa = a.replace(/^v/, "").split(/[.+-]/).map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, "").split(/[.+-]/).map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** GitHub hands release notes over as HTML (or markdown); the dialog wants a short plain text. */
export function plainNotes(notes: UpdateInfo["releaseNotes"] | string | null | undefined, max = 700) {
  const raw = Array.isArray(notes) ? notes.map((n) => n.note ?? "").join("\n") : (notes ?? "");
  const text = raw
    .replace(/<\/(p|li|h\d|tr)>|<br\s*\/?>/gi, "\n")
    .replace(/<li>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\*\*/g, "")
    .replace(/^#+\s*/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // Only the "what's new" part: the rest of the notes is the download table.
  const whatsNew = text.match(/本版更新\s*\n([\s\S]*?)(\n\s*下载\s*\n|$)/)?.[1]?.trim() || text;
  return whatsNew.length > max ? `${whatsNew.slice(0, max)}…` : whatsNew;
}

async function box(options: Electron.MessageBoxOptions) {
  const win = opts.window();
  return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}

const errorText = (err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_TIMED_OUT|net::/i.test(msg))
    return "连不上 GitHub，请检查网络后再试";
  if (/\b(403|429)\b/.test(msg)) return "GitHub 暂时拒绝了请求（访问太频繁），请稍后再试";
  return msg.split("\n")[0].slice(0, 300);
};

async function showCheckFailed(err: unknown) {
  const { response } = await box({
    type: "warning",
    title: opts.appTitle,
    message: "检查更新失败",
    detail: `${errorText(err)}\n\n也可以到 GitHub 发布页手动下载新版本，覆盖安装即可，数据不会丢失。`,
    buttons: ["打开下载页", "关闭"],
    defaultId: 1,
    cancelId: 1,
  });
  if (response === 0) void shell.openExternal(RELEASES_PAGE);
}

async function showUpToDate() {
  await box({ type: "info", title: opts.appTitle, message: "已是最新版本", detail: `当前版本 v${app.getVersion()}` });
}

/** "Download / later / skip this version"; null when the user said later. */
async function askToUpdate(version: string, notes: string, manual: boolean, action: string) {
  const { response } = await box({
    type: "info",
    title: opts.appTitle,
    message: `发现新版本 v${version}`,
    detail: `当前版本 v${app.getVersion()}${notes ? `\n\n${notes}` : ""}\n\n升级会保留所有账号、做题记录和金币，升级前还会自动备份一次数据。`,
    buttons: manual ? [action, "稍后"] : [action, "稍后", "跳过此版本"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 2) saveSettings({ skippedVersion: version });
  return response === 0;
}

// ───────────────────────── Windows ─────────────────────────

function windowsUpdater() {
  if (nsis) return nsis;
  const u = new NsisUpdater();
  // GitHub by default (resources/app-update.yml, written by electron-builder's `publish`).
  if (process.env.GESP_UPDATE_URL) u.setFeedURL({ provider: "generic", url: process.env.GESP_UPDATE_URL });
  u.logger = logger;
  u.autoDownload = false;
  // Downloaded but "later": installed silently when the app quits.
  u.autoInstallOnAppQuit = true;
  u.on("download-progress", (p) => opts.window()?.setProgressBar(Math.max(0, Math.min(1, p.percent / 100))));
  u.on("update-downloaded", (info) => {
    downloaded = info;
    opts.window()?.setProgressBar(-1);
    logger.info(`update-downloaded ${info.version}`);
    if (unattended) {
      logger.info("unattended: quitAndInstall");
      // Give the log a moment to reach the disk: the process is about to go.
      setTimeout(() => u.quitAndInstall(true, true), 500);
      return;
    }
    void promptRestart(info);
  });
  u.on("error", (err) => {
    opts.window()?.setProgressBar(-1);
    logger.error("updater error", err);
  });
  nsis = u;
  return u;
}

async function promptRestart(info: UpdateInfo) {
  const { response } = await box({
    type: "info",
    title: opts.appTitle,
    message: `新版本 v${info.version} 已下载完成`,
    detail: "重启程序即可完成升级（约半分钟）。选择「稍后」的话，下次退出程序时会自动安装。",
    buttons: ["立即重启并升级", "稍后"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) nsis?.quitAndInstall(true, true);
}

async function checkWindows(manual: boolean) {
  if (downloaded) {
    if (manual || unattended) await promptRestart(downloaded);
    return;
  }
  const u = windowsUpdater();
  const result = await u.checkForUpdates();
  const info = result?.updateInfo;
  if (!info || !result?.isUpdateAvailable || compareVersions(info.version, app.getVersion()) <= 0) {
    logger.info(`up to date (latest ${info?.version ?? "?"})`);
    if (manual) await showUpToDate();
    return;
  }
  logger.info(`update available ${info.version}`);
  if (!manual && !unattended && getSettings().skippedVersion === info.version) return;
  if (!unattended && !(await askToUpdate(info.version, plainNotes(info.releaseNotes), manual, "下载并安装"))) return;
  opts.window()?.setProgressBar(0);
  await u.downloadUpdate();
}

// ───────────────────────── macOS ─────────────────────────

type GitHubRelease = { tag_name: string; html_url: string; body?: string; assets: { name: string; browser_download_url: string }[] };

async function checkMac(manual: boolean) {
  const res = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": `GESPLearner/${app.getVersion()}` },
  });
  if (!res.ok) throw new Error(`GitHub 返回 ${res.status}`);
  const release = (await res.json()) as GitHubRelease;
  const version = release.tag_name.replace(/^v/, "");
  if (compareVersions(version, app.getVersion()) <= 0) {
    logger.info(`up to date (latest ${version})`);
    if (manual) await showUpToDate();
    return;
  }
  logger.info(`update available ${version}`);
  if (!manual && getSettings().skippedVersion === version) return;
  if (!(await askToUpdate(version, plainNotes(release.body), manual, "下载新版本"))) return;
  const dmg = release.assets.find((a) => a.name.endsWith(`-mac-${process.arch}.dmg`));
  void shell.openExternal(dmg?.browser_download_url ?? release.html_url);
  await box({
    type: "info",
    title: opts.appTitle,
    message: "正在用浏览器下载新版本",
    detail: "下载完成后打开 .dmg，把 GESPLearner 拖进「应用程序」替换旧版即可，数据不会丢失。",
  });
}

// ───────────────────────── public ─────────────────────────

/** Manual checks report every outcome; automatic ones stay quiet unless there is an update. */
export async function checkForUpdates(manual: boolean) {
  if (busy) {
    if (manual) await box({ type: "info", title: opts.appTitle, message: "正在检查或下载更新，请稍候" });
    return;
  }
  busy = true;
  try {
    logger.info(`check (${manual ? "manual" : "auto"}) from v${app.getVersion()}`);
    if (isWin) await checkWindows(manual);
    else if (process.platform === "darwin") await checkMac(manual);
  } catch (err) {
    logger.error("check failed", err);
    opts.window()?.setProgressBar(-1);
    if (manual) await showCheckFailed(err);
  } finally {
    busy = false;
  }
}

export function setAutoCheck(on: boolean) {
  saveSettings({ autoCheck: on });
  schedule();
  opts.onSettingsChanged();
}

function schedule() {
  if (timer) clearInterval(timer);
  timer = null;
  if (!app.isPackaged || (!getSettings().autoCheck && !unattended)) return;
  timer = setInterval(() => void checkForUpdates(false), CHECK_INTERVAL);
  timer.unref();
}

/** Call before building the menu (it reads the settings). */
export function initUpdater(options: Options) {
  opts = options;
}

/** Call once the main window is up. Unpackaged (`desktop:dev`) runs never update themselves. */
export function startAutoCheck() {
  if (!app.isPackaged) return;
  schedule();
  if (getSettings().autoCheck || unattended) setTimeout(() => void checkForUpdates(false), unattended ? 1_000 : FIRST_CHECK_DELAY).unref();
}

export const updatesSupported = () => app.isPackaged && (isWin || process.platform === "darwin");
