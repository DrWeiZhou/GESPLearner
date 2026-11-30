"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Loader2Icon, PlugZapIcon, SaveIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { postJSON } from "@/lib/api";
import type { AISettingsView, AITestResult } from "@/lib/ai/settings";

const SOURCE_LABEL: Record<AISettingsView["source"], string> = {
  database: "后台配置",
  env: "环境变量",
  file: "本地配置文件",
  none: "未配置",
};

type Busy = "save" | "test" | "clear" | null;

export function AISettingsForm({ settings }: { settings: AISettingsView }) {
  const router = useRouter();
  const [form, setForm] = useState({
    baseUrl: settings.baseUrl,
    apiKey: "",
    chatModel: settings.chatModel,
    chatFallbackModel: settings.chatFallbackModel,
    chatFallbackBaseUrl: settings.chatFallbackBaseUrl,
    chatFallbackApiKey: "",
    visionModel: settings.visionModel,
    embeddingModel: settings.embeddingModel,
  });
  const [busy, setBusy] = useState<Busy>(null);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const run = async (kind: Exclude<Busy, null>, fn: () => Promise<void>) => {
    setBusy(kind);
    try {
      await fn();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusy(null);
    }
  };

  const valid = () => {
    if (!/^https?:\/\/\S+$/.test(form.baseUrl.trim())) return toast.error("请填写以 http(s):// 开头的接口地址"), false;
    if (![form.chatModel, form.visionModel, form.embeddingModel].every((m) => /^\S+$/.test(m.trim())))
      return toast.error("模型名不能为空或包含空格"), false;
    const fallbackModel = form.chatFallbackModel.trim();
    const fallbackBaseUrl = form.chatFallbackBaseUrl.trim();
    if (/\s/.test(fallbackModel)) return toast.error("模型名不能包含空格"), false;
    if (fallbackBaseUrl && !fallbackModel) return toast.error("填写了备用接口地址，请同时填写备用模型名"), false;
    if (fallbackBaseUrl && !/^https?:\/\/\S+$/.test(fallbackBaseUrl))
      return toast.error("备用接口地址需以 http(s):// 开头"), false;
    return true;
  };

  const test = () =>
    valid() &&
    run("test", async () => {
      const results = await postJSON<AITestResult[]>("/api/settings/ai/test", {
        baseUrl: form.baseUrl,
        apiKey: form.apiKey || undefined,
        chatModel: form.chatModel,
        chatFallbackModel: form.chatFallbackModel || undefined,
        chatFallbackBaseUrl: form.chatFallbackBaseUrl || undefined,
        chatFallbackApiKey: form.chatFallbackApiKey || undefined,
      });
      const [main, fallback] = results;
      const line = (label: string, r: AITestResult) =>
        r.ok ? `${label}正常（${r.latencyMs} ms）：回复「${r.reply || "（空）"}」` : `${label}：${r.reply}`;
      const description = fallback ? line("备用模型", fallback) : undefined;
      if (!main.ok) toast.error(line("讲解模型", main), { description });
      else if (fallback && !fallback.ok) toast.warning(line("讲解模型", main), { description });
      else toast.success(line("讲解模型", main), { description });
    });

  const save = () =>
    valid() &&
    run("save", async () => {
      await postJSON("/api/settings/ai", {
        ...form,
        apiKey: form.apiKey || undefined,
        chatFallbackApiKey: form.chatFallbackApiKey || undefined,
      });
      setForm((f) => ({ ...f, apiKey: "", chatFallbackApiKey: "" }));
      toast.success("已保存，立即生效");
      router.refresh();
    });

  const clear = () =>
    run("clear", async () => {
      const res = await fetch("/api/settings/ai", { method: "DELETE" });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? `请求失败（${res.status}）`);
      toast.success("已清除后台配置，改用环境变量");
      router.refresh();
    });

  const keyPlaceholder = settings.apiKeyHint
    ? `当前 ••••${settings.apiKeyHint}，留空则不修改`
    : "sk-… / 智谱 API key";
  const fallbackElsewhere = form.chatFallbackBaseUrl.trim() !== "";
  const fallbackKeyPlaceholder = !fallbackElsewhere
    ? "接口地址留空时沿用上面的 API key"
    : settings.chatFallbackApiKeyHint
      ? `当前 ••••${settings.chatFallbackApiKeyHint}，留空则不修改`
      : "备用平台的 API key";

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          大模型设置
          <Badge variant={settings.source === "none" ? "destructive" : "secondary"}>
            当前：{SOURCE_LABEL[settings.source]}
          </Badge>
        </CardTitle>
        <CardDescription>
          任意 OpenAI 兼容接口，用于 AI 讲解、试卷解析与相似题向量。后台保存的配置优先于环境变量；API key
          加密存储，保存后只显示末 4 位。
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {settings.error && (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertDescription>{settings.error}</AlertDescription>
          </Alert>
        )}
        {settings.saveBlockedReason && (
          <Alert>
            <TriangleAlertIcon />
            <AlertDescription>
              {settings.saveBlockedReason}。可以先「测试连接」，配置好后再保存。
            </AlertDescription>
          </Alert>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="ai-base-url">接口地址</Label>
            <Input
              id="ai-base-url"
              value={form.baseUrl}
              onChange={set("baseUrl")}
              placeholder="https://open.bigmodel.cn/api/paas/v4"
              spellCheck={false}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="ai-key">API key</Label>
            <Input
              id="ai-key"
              type="password"
              value={form.apiKey}
              onChange={set("apiKey")}
              placeholder={keyPlaceholder}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ai-chat">讲解模型</Label>
            <Input id="ai-chat" value={form.chatModel} onChange={set("chatModel")} spellCheck={false} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ai-vision">视觉模型（解析试卷）</Label>
            <Input id="ai-vision" value={form.visionModel} onChange={set("visionModel")} spellCheck={false} />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="ai-embedding">向量模型</Label>
            <Input id="ai-embedding" value={form.embeddingModel} onChange={set("embeddingModel")} spellCheck={false} />
            <p className="text-xs text-muted-foreground">
              需支持 1024 维输出；更换后请运行 <code>bun run embed --force</code> 重新生成题目向量。
            </p>
          </div>
        </div>

        <fieldset className="space-y-3 rounded-lg border p-4">
          <legend className="px-1 text-sm font-medium">讲解备用模型（可选）</legend>
          <p className="text-xs text-muted-foreground">
            讲解模型连续 2 次没回复时自动改用备用模型。可以是另一个平台的模型：填它的接口地址和 API
            key；接口地址留空则与上面的平台相同。模型名留空则不启用。
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="ai-fallback-model">模型名</Label>
              <Input
                id="ai-fallback-model"
                value={form.chatFallbackModel}
                onChange={set("chatFallbackModel")}
                placeholder="留空则不启用"
                spellCheck={false}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ai-fallback-base-url">接口地址</Label>
              <Input
                id="ai-fallback-base-url"
                value={form.chatFallbackBaseUrl}
                onChange={set("chatFallbackBaseUrl")}
                placeholder="留空则与上面相同"
                spellCheck={false}
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="ai-fallback-key">API key</Label>
              <Input
                id="ai-fallback-key"
                type="password"
                value={form.chatFallbackApiKey}
                onChange={set("chatFallbackApiKey")}
                placeholder={fallbackKeyPlaceholder}
                disabled={!fallbackElsewhere}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          </div>
        </fieldset>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={test} disabled={busy !== null}>
            {busy === "test" ? <Loader2Icon className="animate-spin" /> : <PlugZapIcon />}
            测试连接
          </Button>
          <Button onClick={save} disabled={busy !== null || settings.saveBlockedReason !== null}>
            {busy === "save" ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}
            保存
          </Button>
          {settings.source === "database" && (
            <Button variant="ghost" onClick={clear} disabled={busy !== null} className="ml-auto text-muted-foreground">
              {busy === "clear" ? <Loader2Icon className="animate-spin" /> : <Trash2Icon />}
              清除后台配置
            </Button>
          )}
        </div>
        {settings.updatedAt && (
          <p className="text-xs text-muted-foreground">
            上次保存：{new Date(settings.updatedAt).toLocaleString("zh-CN")}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
