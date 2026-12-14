"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { DownloadIcon, Loader2Icon, UploadIcon } from "lucide-react";
import { toast } from "sonner";
import { buttonVariants, Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

type ImportReport = { applied: string[]; skipped: string[] };

/** 「配置导出 / 导入」: the settings on this page as one JSON file. */
export function SettingsTransferCard({ desktop = false }: { desktop?: boolean }) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [includeKeys, setIncludeKeys] = useState(false);
  const [importing, setImporting] = useState(false);
  const [report, setReport] = useState<ImportReport | null>(null);

  const importFile = async (file: File) => {
    setImporting(true);
    setReport(null);
    try {
      const res = await fetch("/api/settings/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: await file.text(),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? `请求失败（${res.status}）`);
      const r = data as ImportReport;
      setReport(r);
      if (r.applied.length) toast.success(`已导入 ${r.applied.length} 项设置`);
      else toast.warning("没有导入任何设置");
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "导入失败");
    } finally {
      setImporting(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">配置导出 / 导入</CardTitle>
        <CardDescription>
          把本页的金币兑换比例、大模型设置{desktop ? "、代码评测设置" : ""}导出成一个 JSON 文件，
          可用于迁移到另一套部署或{desktop ? "网页版" : "桌面版"}，或在修改前留个备份。不包含账号、作答记录和题库。
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center gap-2">
          <Switch id="include-keys" checked={includeKeys} onCheckedChange={setIncludeKeys} />
          <Label htmlFor="include-keys">包含 API key</Label>
        </div>
        {includeKeys && (
          <p className="text-sm text-amber-600 dark:text-amber-500">
            API key 会以明文写入文件，请妥善保管，不要发给他人。不包含时，导入后会沿用目标环境已保存的 key。
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <a
            href={`/api/settings/export${includeKeys ? "?keys=1" : ""}`}
            download
            className={buttonVariants({ variant: "outline" })}
          >
            <DownloadIcon />
            导出配置
          </a>
          <Button variant="outline" onClick={() => fileRef.current?.click()} disabled={importing}>
            {importing ? <Loader2Icon className="animate-spin" /> : <UploadIcon />}
            导入配置
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file && confirm(`用「${file.name}」覆盖当前的设置？\n文件里没有的项目保持不变。`)) void importFile(file);
            }}
          />
        </div>
        {report && (
          <div className="space-y-1 rounded-md border p-3 text-sm">
            {report.applied.map((line) => (
              <p key={line}>✅ {line}</p>
            ))}
            {report.skipped.map((line) => (
              <p key={line} className="text-muted-foreground">
                ⚠️ {line}
              </p>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
