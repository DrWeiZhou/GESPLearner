import type { Metadata } from "next";
import { Suspense } from "react";
import { AISettingsForm } from "@/components/admin/ai-settings-form";
import { BackupCard } from "@/components/admin/backup-card";
import { CoinRateForm } from "@/components/admin/coin-rate-form";
import { EmbeddingsCard } from "@/components/admin/embeddings-card";
import { JudgeSettingsForm } from "@/components/admin/judge-settings-form";
import { PaperUpdateCard } from "@/components/admin/paper-update-card";
import { SettingsTransferCard } from "@/components/admin/settings-transfer-card";
import { SyllabusUpdateCard } from "@/components/admin/syllabus-card";
import { UserTable } from "@/components/admin/user-table";
import { RequireLogin } from "@/components/common/require-login";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { getCurrentUser } from "@/lib/auth";
import { getAISettingsView } from "@/lib/ai/settings";
import { backupDir, listBackups } from "@/lib/backup";
import { getJudgeSettingsView } from "@/lib/judge/settings";
import { count, isNotNull } from "drizzle-orm";
import { getDb } from "@/db";
import { questions } from "@/db/schema";
import { getCoinRate } from "@/lib/coins";
import { listUsers } from "@/lib/admin";
import { importedSyllabusLevels } from "@/lib/syllabus/content";
import { connection } from "next/server";

export const metadata: Metadata = { title: "系统设置" };

export default function AdminPage() {
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-10">
      <h1 className="mb-6 text-2xl font-bold">系统设置</h1>
      <Suspense fallback={<Skeleton className="h-48 w-full" />}>
        <Settings />
      </Suspense>
    </div>
  );
}

async function Settings() {
  // These reads are per-request and hit the database. Without this the prerender
  // pass tries to run them and trips on the driver's internal clock reads, leaving
  // the Suspense boundary unresolved until the function times out.
  await connection();
  const user = await getCurrentUser();

  if (!user) return <RequireLogin next="/admin" />;
  if (user.role !== "admin") {
    return (
      <Card>
        <CardContent className="py-10 text-center text-sm text-muted-foreground">
          需要管理员权限。系统中注册的第一个账号即为管理员。
        </CardContent>
      </Card>
    );
  }
  // Sequential — see the note in app/coins/page.tsx.
  const rate = await getCoinRate();
  const ai = await getAISettingsView();
  const judge = await getJudgeSettingsView();
  const syllabi = await importedSyllabusLevels();
  const users = await listUsers();
  const [all] = await getDb().select({ n: count() }).from(questions);
  const [embedded] = await getDb().select({ n: count() }).from(questions).where(isNotNull(questions.embedding));
  // The forms copy their props into state once; keying them on what they show
  // remounts them when it changes (e.g. after 导入配置), instead of leaving stale
  // values that a later 保存 would write back.
  return (
    <div className="space-y-6">
      <PaperUpdateCard />
      <SyllabusUpdateCard imported={syllabi.map((s) => ({ level: s.level, points: s.points }))} />
      <CoinRateForm key={rate} rate={rate} />
      <AISettingsForm key={ai.updatedAt ?? ai.source} settings={ai} />
      <JudgeSettingsForm key={judge.updatedAt ?? judge.source} settings={judge} />
      <SettingsTransferCard desktop />
      <EmbeddingsCard initial={{ total: all.n, embedded: embedded.n, remaining: all.n - embedded.n }} />
      <BackupCard initial={listBackups()} folder={backupDir()} />
      <UserTable users={users} currentUserId={user.id} />
    </div>
  );
}
