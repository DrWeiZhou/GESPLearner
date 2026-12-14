import "server-only";
import { z } from "zod";
import { HttpError } from "@/lib/auth";
import { loadAIConfig } from "@/lib/ai/model";
import { getAISettingsView, saveAISettings } from "@/lib/ai/settings";
import { aiSettingsSchema } from "@/lib/ai/settings-schema";
import { getCoinRate, setCoinRate } from "@/lib/coins";

/**
 * 「配置导出 / 导入」: the admin settings as one JSON file, to copy them to another
 * deployment or the desktop app, or keep a copy before changing them.
 *
 * API keys are sealed with this install's SETTINGS_SECRET, which another install
 * can't open, so they only travel in plain text — and only when the admin asks.
 * Sections are applied one by one; a section that can't be applied (say, a file
 * without keys on an install that has none saved) is reported, not fatal.
 *
 * The desktop branch adds a `judge` section with the same file format.
 */

export const SETTINGS_FILE_KIND = "gesp-learner-settings";
const VERSION = 1;

const fileSchema = z.looseObject({
  kind: z.literal(SETTINGS_FILE_KIND, { error: "不是 GESPLearner 的配置文件" }),
  version: z.number().int().max(VERSION, { error: "配置文件来自更新的版本，请先升级" }),
  settings: z.looseObject({
    coinRate: z.number().min(0, "兑换比例需在 0 ~ 100 之间").max(100, "兑换比例需在 0 ~ 100 之间").optional(),
    ai: aiSettingsSchema.optional(),
    judge: z.unknown().optional(),
  }),
});

export type SettingsFile = z.input<typeof fileSchema> & { exportedAt: string; includesKeys: boolean };

export type ImportReport = { applied: string[]; skipped: string[] };

export async function exportSettings(includeKeys: boolean): Promise<SettingsFile> {
  const settings: SettingsFile["settings"] = { coinRate: await getCoinRate() };

  const view = await getAISettingsView();
  if (view.source !== "none") {
    const ai: z.input<typeof aiSettingsSchema> = {
      baseUrl: view.baseUrl,
      chatModel: view.chatModel,
      chatFallbackModel: view.chatFallbackModel,
      chatFallbackBaseUrl: view.chatFallbackBaseUrl,
      visionModel: view.visionModel,
      embeddingModel: view.embeddingModel,
    };
    if (includeKeys) {
      const config = await loadAIConfig().catch((err) => {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      });
      if (config) {
        ai.apiKey = config.apiKey;
        if (config.chatFallback?.separate) ai.chatFallbackApiKey = config.chatFallback.apiKey;
      }
    }
    settings.ai = ai;
  }

  return {
    kind: SETTINGS_FILE_KIND,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    includesKeys: includeKeys,
    settings,
  };
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function importSettings(raw: unknown, adminId: string): Promise<ImportReport> {
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue.path.length ? `（${issue.path.join(".")}）` : "";
    throw new HttpError(400, `配置文件格式不正确${where}：${issue.message}`);
  }
  const { settings } = parsed.data;
  const report: ImportReport = { applied: [], skipped: [] };

  if (settings.coinRate !== undefined) {
    try {
      const rate = await setCoinRate(settings.coinRate, adminId);
      report.applied.push(`金币兑换比例：每 1 分 = ${rate} 枚`);
    } catch (err) {
      report.skipped.push(`金币兑换比例：${reason(err)}`);
    }
  }

  if (settings.ai) {
    try {
      // A file without keys keeps the keys already saved here.
      await saveAISettings(settings.ai, adminId);
      const keys = settings.ai.apiKey ? "，含 API key" : "，沿用本机已保存的 API key";
      report.applied.push(`大模型设置：${settings.ai.chatModel}${keys}`);
    } catch (err) {
      const msg = reason(err);
      report.skipped.push(
        msg === "请填写 API key" ? "大模型设置：文件不含 API key，本机也没有已保存的 key，请在下方手动填写" : `大模型设置：${msg}`,
      );
    }
  }

  if (settings.judge !== undefined) report.skipped.push("代码评测设置：网页版不支持，已忽略");

  return report;
}
