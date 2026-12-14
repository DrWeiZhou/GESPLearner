import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { Sandbox } from "@vercel/sandbox";
import { HttpError } from "@/lib/auth";
import type { RunResult } from "@/lib/types";
import type { CodeRunner, RunLimits } from "./types";

/**
 * Vercel Sandbox (Firecracker microVM) — the judge for the Vercel deployment.
 *   VERCEL_SANDBOX_SNAPSHOT_ID  snapshot with g++ installed (scripts/judge-snapshot.mts)
 *   VERCEL_SANDBOX_REGION       must match the snapshot's region, default hnd1
 *   VERCEL_SANDBOX_POOL         number of VMs to spread load over, default 1
 *   VERCEL_SANDBOX_IDLE_MS      how long a VM stays up after its last job, default 5 min
 *
 * VMs are reused, not created per run. Each is a named, persistent sandbox: while a
 * session is up, jobs go straight to it; after IDLE_MS without work it stops, and the
 * next job resumes it from its auto-snapshot (faster than creating one, and it keeps
 * the compiled supervisor). Billing follows: memory is charged while a session runs,
 * so the idle window trades a little cost for no start-up delay during a lesson.
 *
 * Jobs share a VM, so each gets its own 0711 directory and a throwaway user: the
 * student's program can't list or read other jobs' code or inputs, and the VM has no
 * network and holds no secrets. Expected outputs never enter the VM — comparison
 * happens in judge().
 */

const ROOT = "/tmp/judge";
const OUTPUT_CAP = 1 << 20; // bytes of stdout kept per case, like the local runner
const STDERR_CAP = 64 << 10;
const REGION = process.env.VERCEL_SANDBOX_REGION ?? "hnd1";
const POOL = Math.max(1, Number(process.env.VERCEL_SANDBOX_POOL ?? 1));
const IDLE_MS = Number(process.env.VERCEL_SANDBOX_IDLE_MS ?? 5 * 60_000);

/**
 * Supervisor, run via sudo: fork, apply limits, drop to the job's user, exec ./main.
 * Writes "exit signal cpu_ms maxrss_kb wall_ms timed_out" to argv[3]. CPU time is cut
 * at limit + 50 ms by ITIMER_PROF (RLIMIT_CPU, whole seconds only, is the backstop);
 * wall-clock at 2× the limit + 1 s, so a program that sleeps can't hold the VM.
 */
const SUPERVISOR = String.raw`
#define _GNU_SOURCE
#include <errno.h>
#include <grp.h>
#include <pwd.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static pid_t child;
static volatile sig_atomic_t timed_out = 0;
static void on_alarm(int s) { (void)s; timed_out = 1; kill(-child, SIGKILL); }
static void lim(int r, rlim_t v) { struct rlimit l = { v, v }; setrlimit(r, &l); }

int main(int argc, char **argv) {
  if (argc < 5) return 2;
  long tl = atol(argv[1]), mem = atol(argv[2]);
  FILE *out = fopen(argv[3], "w");
  if (!out) return 2;
  struct passwd *pw = getpwnam(argv[4]);
  if (!pw || pw->pw_uid == 0) { fprintf(out, "-1 0 0 0 0 0\n"); return 0; }

  struct timespec t0, t1;
  clock_gettime(CLOCK_MONOTONIC, &t0);
  child = fork();
  if (child == 0) {
    setpgid(0, 0);
    struct rlimit cpu = { (tl + 999) / 1000 + 1, (tl + 999) / 1000 + 2 };
    setrlimit(RLIMIT_CPU, &cpu);
    lim(RLIMIT_AS, (rlim_t)(mem + 65536) * 1024);
    lim(RLIMIT_STACK, (rlim_t)mem * 1024);
    lim(RLIMIT_FSIZE, (rlim_t)64 << 20);
    lim(RLIMIT_NPROC, 64);
    lim(RLIMIT_CORE, 0);
    if (setgroups(0, NULL) || setgid(pw->pw_gid) || setuid(pw->pw_uid)) _exit(126);
    struct itimerval prof = { { 0, 0 }, { (tl + 50) / 1000, ((tl + 50) % 1000) * 1000 } };
    setitimer(ITIMER_PROF, &prof, NULL); /* survives execve */
    char *env[] = { "PATH=/usr/bin:/bin", "LANG=C.UTF-8", NULL };
    execle("./main", "./main", (char *)NULL, env);
    fprintf(stderr, "exec: %s\n", strerror(errno));
    _exit(errno == ENOMEM ? 125 : 127);
  }
  setpgid(child, child);
  signal(SIGALRM, on_alarm);
  long wall = tl * 2 + 1000;
  struct itimerval it = { { 0, 0 }, { wall / 1000, (wall % 1000) * 1000 } };
  setitimer(ITIMER_REAL, &it, NULL);

  int st;
  struct rusage ru;
  while (wait4(child, &st, 0, &ru) < 0 && errno == EINTR) {}
  clock_gettime(CLOCK_MONOTONIC, &t1);
  kill(-child, SIGKILL);

  long cpu_ms = ru.ru_utime.tv_sec * 1000 + ru.ru_utime.tv_usec / 1000 +
                ru.ru_stime.tv_sec * 1000 + ru.ru_stime.tv_usec / 1000;
  long wall_ms = (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000;
  fprintf(out, "%d %d %ld %ld %ld %d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1,
          WIFSIGNALED(st) ? WTERMSIG(st) : 0, cpu_ms, ru.ru_maxrss, wall_ms, (int)timed_out);
  return 0;
}
`;
const SUPERVISOR_HASH = createHash("sha256").update(SUPERVISOR).digest("hex").slice(0, 12);

/**
 * One job: compile, run every case as a throwaway user, print a header line then one
 * line per case, clean up. Args: job, time ms, memory KB, cases, user, supervisor hash.
 */
const SCRIPT = String.raw`#!/bin/bash
set -u
umask 077
JOB=$1; TL_MS=$2; MEM_KB=$3; N=$4; RUSER=$5; SUP="$HOME/.judge/run-$6"
DIR="${ROOT}/$JOB"
cleanup() {
  sudo pkill -KILL -u "$RUSER" 2>/dev/null
  sudo find /tmp /var/tmp /dev/shm -xdev -user "$RUSER" -delete 2>/dev/null
  sudo userdel "$RUSER" 2>/dev/null
  cd / && rm -rf "$DIR"
}
trap cleanup EXIT
cd "$DIR" || { echo "SE|"; exit 0; }
chmod 711 "${ROOT}" "$DIR"
chmod -R go-rwx in main.cpp run.c
# Jobs orphaned when a VM stopped mid-run.
find "${ROOT}" -mindepth 1 -maxdepth 1 -mmin +15 -exec sudo rm -rf {} + 2>/dev/null
sudo useradd -M -s /usr/sbin/nologin "$RUSER" || { echo "SE|$(echo useradd failed | base64 -w0)"; exit 0; }

SUP_PID=
if [ ! -x "$SUP" ]; then
  mkdir -p "$HOME/.judge"
  (gcc -O2 -o "$SUP.$JOB" run.c && mv -f "$SUP.$JOB" "$SUP") 2>run.err &
  SUP_PID=$!
fi
timeout -s KILL 30 g++ -O2 -std=c++14 -o main main.cpp 2>compile.txt
CC=$?
if [ -n "$SUP_PID" ]; then wait $SUP_PID || { echo "SE|$(head -c 4096 run.err | base64 -w0)"; exit 0; }; fi
if [ $CC -ne 0 ]; then
  [ $CC -eq 137 ] && echo "编译超时（30 秒）" >>compile.txt
  echo "CE|$(head -c 65536 compile.txt | base64 -w0)"; exit 0
fi
STATIC=$(size main 2>/dev/null | awk 'NR == 2 { print $4 }')
[ -z "$STATIC" ] && STATIC=0
echo "OK|$(head -c 65536 compile.txt | base64 -w0)|$STATIC"
# Static data alone over the limit: the kernel can't even load it. Report MLE, skip runs.
[ "$STATIC" -gt $((MEM_KB * 1024)) ] && exit 0
chmod 711 main
mkdir -p out err res
for ((i = 0; i < N; i++)); do
  : >"res/$i"
  sudo "$SUP" "$TL_MS" "$MEM_KB" "res/$i" "$RUSER" <"in/$i" >"out/$i" 2>"err/$i"
  sudo pkill -KILL -u "$RUSER" 2>/dev/null
  echo "$i|$(cat "res/$i")|$(head -c ${OUTPUT_CAP} "out/$i" | base64 -w0)|$(head -c ${STDERR_CAP} "err/$i" | base64 -w0)"
done
`;

const unb64 = (s: string | undefined) => (s ? Buffer.from(s, "base64").toString("utf8") : "");

const SIGNAL_NAMES: Record<number, string> = { 6: "SIGABRT", 8: "SIGFPE", 9: "SIGKILL", 11: "SIGSEGV", 25: "SIGXFSZ" };

function classify(line: string, limits: RunLimits, compileOutput: string): RunResult {
  const [, res = "", out, err] = line.split("|");
  const [exit, sig, cpuMs, rssKb, , timedOut] = res.trim().split(/\s+/).map(Number);
  const stdout = unb64(out);
  const stderr = unb64(err);
  if (!res.trim() || Number.isNaN(cpuMs) || (exit === -1 && sig === 0)) {
    return { status: "SE", stdout, stderr, compileOutput, timeMs: null, memoryKb: null, message: "评测进程异常退出" };
  }
  const base = { stdout, compileOutput, timeMs: cpuMs, memoryKb: rssKb };
  const memKb = limits.memoryLimitMb * 1024;

  if (timedOut || sig === 24 || sig === 27 || cpuMs > limits.timeLimitMs) return { status: "TLE", stderr, ...base };
  // A SIGKILL that isn't ours (wall clock) or RLIMIT_CPU's comes from the kernel failing
  // to map the program — a static array beyond the memory limit.
  const outOfMemory =
    rssKb > memKb || exit === 125 || sig === 9 || /bad_alloc/.test(stderr) || (sig !== 0 && rssKb >= memKb * 0.95);
  if (outOfMemory) return { status: "MLE", stderr, ...base };
  if (sig) return { status: "RE", stderr: stderr || `进程被信号 ${SIGNAL_NAMES[sig] ?? sig} 终止`, ...base };
  if (exit !== 0) return { status: "RE", stderr: stderr || `退出码 ${exit}`, ...base };
  return { status: "OK", stderr, ...base };
}

// ───────────────────────── VM pool ─────────────────────────

/** Handles survive between requests on a warm function instance. */
const handles = new Map<string, Promise<Sandbox>>();

async function open(name: string, snapshotId: string): Promise<Sandbox> {
  try {
    return await Sandbox.get({ name });
  } catch {
    // Not created yet (or gone) — fall through.
  }
  try {
    return await Sandbox.create({
      name,
      source: { type: "snapshot", snapshotId },
      region: REGION,
      resources: { vcpus: Number(process.env.VERCEL_SANDBOX_VCPUS ?? 2) },
      timeout: IDLE_MS + 5 * 60_000,
      networkPolicy: "deny-all",
      persistent: true,
      snapshotExpiration: 0,
      keepLastSnapshots: { count: 1, expiration: 0, deleteEvicted: true },
    });
  } catch (err) {
    // Another function instance may have created it a moment ago.
    try {
      return await Sandbox.get({ name });
    } catch {
      throw err;
    }
  }
}

function acquire(name: string, snapshotId: string) {
  let p = handles.get(name);
  if (!p) {
    p = open(name, snapshotId);
    handles.set(name, p);
    p.catch(() => handles.delete(name));
  }
  return p;
}

/**
 * Make the running session outlive this job by IDLE_MS. A stopped session needs
 * nothing: the next SDK call resumes a fresh one with the saved timeout. When the
 * plan's session cap refuses an extension that the job needs, restart the session.
 */
async function keepAlive(sandbox: Sandbox, jobMs: number) {
  const expires = sandbox.expiresAt?.getTime();
  const remaining = expires ? expires - Date.now() : 0;
  if (remaining < 5_000) return;
  const wanted = jobMs + IDLE_MS;
  if (remaining >= wanted) return;
  try {
    await sandbox.extendTimeout(wanted - remaining);
  } catch (err) {
    if (remaining > jobMs + 10_000) return;
    console.warn("Sandbox session can't be extended; restarting it:", err);
    await sandbox.stop();
  }
}

export const vercelSandboxRunner: CodeRunner = {
  async runMany(code, inputs, limits) {
    const snapshotId = process.env.VERCEL_SANDBOX_SNAPSHOT_ID;
    if (!snapshotId) throw new HttpError(503, "VERCEL_SANDBOX_SNAPSHOT_ID 未配置");

    // Compile ≤ 30 s, then each case ≤ 2× the limit + 1 s, plus some slack per case.
    const jobMs = 45_000 + inputs.length * (limits.timeLimitMs * 2 + 1_500);
    const name = `gesp-judge-${Math.floor(Math.random() * POOL)}`;

    let stdout = "";
    for (let attempt = 0; ; attempt++) {
      // Fresh job ID per attempt: a half-run first attempt may have left its user behind.
      const job = randomBytes(8).toString("hex");
      const dir = `${ROOT}/${job}`;
      const files = [
        { path: `${dir}/main.cpp`, content: Buffer.from(code) },
        { path: `${dir}/run.c`, content: Buffer.from(SUPERVISOR) },
        { path: `${dir}/judge.sh`, content: Buffer.from(SCRIPT) },
        ...inputs.map((input, i) => ({ path: `${dir}/in/${i}`, content: Buffer.from(input) })),
      ];
      const args = [`${dir}/judge.sh`, job, String(limits.timeLimitMs), String(limits.memoryLimitMb * 1024), String(inputs.length), `j${job}`, SUPERVISOR_HASH];
      try {
        const sandbox = await acquire(name, snapshotId);
        await keepAlive(sandbox, jobMs);
        await sandbox.writeFiles(files);
        const cmd = await sandbox.runCommand({ cmd: "bash", args, timeoutMs: jobMs });
        stdout = await cmd.stdout();
        if (!stdout) console.error("Sandbox judge script printed nothing:", cmd.exitCode, await cmd.stderr());
        break;
      } catch (err) {
        // A cached handle can go stale (sandbox deleted, session gone): reopen once.
        handles.delete(name);
        if (attempt === 0) continue;
        console.error("Sandbox judge failed:", err);
        throw new HttpError(503, "代码评测服务繁忙或额度已用完，请稍后再试");
      }
    }

    const lines = stdout.split("\n").filter(Boolean);
    const [kind, compileB64, staticBytes] = (lines[0] ?? "").split("|");
    const compileOutput = unb64(compileB64);
    if (kind === "CE") {
      return [{ status: "CE", stdout: "", stderr: "", compileOutput, timeMs: null, memoryKb: null }];
    }
    const staticKb = Math.ceil(Number(staticBytes) / 1024);
    if (kind === "OK" && staticKb > limits.memoryLimitMb * 1024) {
      const mle: RunResult = { status: "MLE", stdout: "", stderr: "静态数组等全局变量已超出内存限制", compileOutput, timeMs: 0, memoryKb: staticKb };
      return inputs.map(() => ({ ...mle }));
    }
    if (kind !== "OK" || lines.length - 1 < inputs.length) {
      console.error("Sandbox judge script failed:", kind, compileOutput);
      throw new HttpError(503, kind === "SE" ? "评测环境异常，请稍后再试" : "评测超时或中断，请稍后再试");
    }
    return lines.slice(1, inputs.length + 1).map((l) => classify(l, limits, compileOutput));
  },
};
