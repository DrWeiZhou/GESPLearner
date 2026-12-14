/**
 * Builds the Vercel Sandbox snapshot the judge's VMs are created from: Ubuntu + g++
 * with a precompiled <bits/stdc++.h>.
 * Prints the snapshot ID for VERCEL_SANDBOX_SNAPSHOT_ID. Uses Node, not Bun: Bun's
 * built-in undici lacks what the SDK needs.
 *
 *   vercel link && vercel env pull .env.vercel   # VERCEL_OIDC_TOKEN (not .env.local: pull overwrites it)
 *   node --env-file=.env.vercel scripts/judge-snapshot.mts   # region: VERCEL_SANDBOX_REGION, default hnd1
 *
 * Re-run to pick up a newer compiler or OS patches, update the env var, and delete the
 * old `gesp-judge-*` sandboxes (`vercel sandbox` CLI or dashboard) so they're recreated.
 */
import { Sandbox } from "@vercel/sandbox";

const region = process.env.VERCEL_SANDBOX_REGION ?? "hnd1";

async function sh(sandbox: Sandbox, script: string) {
  const cmd = await sandbox.runCommand({ cmd: "bash", args: ["-lc", script] });
  const out = await cmd.output("both");
  if (cmd.exitCode !== 0) throw new Error(`命令失败（${cmd.exitCode}）：${script}\n${out}`);
  return out.trim();
}

const sandbox = await Sandbox.create({
  image: "vercel/sandbox/ubuntu",
  region,
  resources: { vcpus: 2 },
  timeout: 15 * 60_000,
  persistent: false,
});
console.log(`sandbox ${sandbox.name} (${region}) — installing g++…`);
try {
  await sh(
    sandbox,
    "sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends g++ libc6-dev procps >/dev/null && sudo apt-get clean && sudo rm -rf /var/lib/apt/lists/*",
  );
  console.log(await sh(sandbox, "g++ --version | head -1"));
  // Precompiled <bits/stdc++.h> for the judge's exact flags: most GESP solutions
  // include it, and parsing it is ~1 s of a ~1.3 s compile. GCC picks up the .gch
  // sitting next to the header automatically when the flags match.
  await sh(
    sandbox,
    'h=$(echo "#include <bits/stdc++.h>" | g++ -std=c++14 -x c++ -H -fsyntax-only - 2>&1 | grep -m1 "bits/stdc++.h" | sed "s/^[. ]*//"); sudo g++ -O2 -std=c++14 -x c++-header "$h" -o "$h.gch" && ls -la "$h.gch"',
  );
  console.log(await sh(sandbox, "cd /tmp && printf '#include <bits/stdc++.h>\\nint main(){}' > p.cpp && TIMEFORMAT=%R && { time g++ -O2 -std=c++14 -o p p.cpp; } 2>&1 && g++ -O2 -std=c++14 -H -o p p.cpp 2>&1 | head -1; rm -f p p.cpp"));
  await sh(sandbox, "printf '#include <bits/stdc++.h>\\nint main(){std::cout<<42;}' > /tmp/t.cpp && g++ -O2 -std=c++14 -o /tmp/t /tmp/t.cpp && /tmp/t && rm /tmp/t /tmp/t.cpp");
  const snapshot = await sandbox.snapshot({ expiration: 0 });
  console.log(`\nVERCEL_SANDBOX_SNAPSHOT_ID=${snapshot.snapshotId}`);
} catch (err) {
  await sandbox.stop().catch(() => {});
  throw err;
}
