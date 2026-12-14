import "server-only";
import { z } from "zod";
import { HttpError } from "@/lib/auth";
import { loadAIConfig } from "@/lib/ai/model";
import { getAISettingsView, saveAISettings } from "@/lib/ai/settings";
import { aiSettingsSchema } from "@/lib/ai/settings-schema";
import { getCoinRate, setCoinRate } from "@/lib/coins";
import { findCompiler } from "@/lib/judge/compiler";
import { getJudgeSettingsView, loadJudgeConfig, saveJudgeSettings } from "@/lib/judge/settings";
import { judgeSettingsSchema } from "@/lib/judge/settings-schema";

/**
 * 「配置导出 / 导入」: the admin settings as one JSON file, to copy them to another
 * deployment or the desktop app, or keep a copy before changing them.
 *
 * API keys are sealed with this install's SETTINGS_SECRET, which another install
 * can't open, so they only travel in plain text — and only when the admin asks.
 * Sections are applied one by one; a section that can't be applied (say, a file
 * without keys on an install that has none saved) is reported, not fatal.
 *
 * Same file format on the web (main) and desktop branches; only the desktop app has
 * a `judge` section, so each side can import the other's files. The compiler path is
 * per machine: one that doesn't exist here falls back to automatic detection.
 */

export const SETTINGS_FILE_KIND = "gesp-learner-settings";
const VERSION = 1;

const fileSchema = z.looseObject({
  kind: z.literal(SETTINGS_FILE_KIND, { error: "不是 GESPLearner 的配置文件" }),
  version: z.number().int().max(VERSION, { error: "配置文件来自更新的版本，请先升级" }),
  settings: z.looseObject({
    coinRate: z.number().min(0, "兑换比例需在 0 ~ 100 之间").max(100, "兑换比例需在 0 ~ 100 之间").optional(),
    ai: aiSettingsSchema.optional(),
    judge: judgeSettingsSchema.optional(),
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

  const judge = await getJudgeSettingsView();
  const judgeSection: z.input<typeof judgeSettingsSchema> = {
    provider: judge.provider,
    compilerPath: judge.compilerPath,
    judge0Url: judge.judge0Url,
  };
  if (includeKeys && judge.provider === "judge0") {
    const config = await loadJudgeConfig().catch((err) => {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    });
    const key = config.provider === "judge0" ? (config.rapidApiKey ?? config.authToken) : undefined;
    if (key) judgeSection.judge0Key = key;
  }
  settings.judge = judgeSection;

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

  if (settings.judge) {
    try {
      const judge = { ...settings.judge };
      let note = "";
      if (judge.compilerPath && !(await findCompiler(judge.compilerPath))) {
        note = `（编译器「${judge.compilerPath}」在本机不存在，改为自动检测）`;
        judge.compilerPath = "";
      }
      await saveJudgeSettings(judge, adminId);
      const where = judge.provider === "judge0" ? `Judge0 ${judge.judge0Url}` : judge.compilerPath ? `本机编译器 ${judge.compilerPath}` : "本机编译器（自动检测）";
      report.applied.push(`代码评测设置：${where}${note}`);
    } catch (err) {
      report.skipped.push(`代码评测设置：${reason(err)}`);
    }
  }

  return report;
}
