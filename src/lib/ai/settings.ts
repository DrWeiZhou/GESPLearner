import "server-only";
import { eq } from "drizzle-orm";
import { HumanMessage } from "@langchain/core/messages";
import { getDb, isDatabaseConfigured } from "@/db";
import { AI_SETTINGS_KEY, appSettings } from "@/db/schema";
import { HttpError } from "@/lib/auth";
import { isSecretBoxConfigured, seal } from "@/lib/secret-box";
import {
  buildChatModel,
  envModels,
  loadAIConfig,
  readStoredAISettings,
  type AIConfigSource,
  type StoredAISettings,
} from "./model";

/** What the admin page may see: never the key itself, only its last 4 characters. */
export type AISettingsView = {
  source: AIConfigSource | "none";
  baseUrl: string;
  apiKeyHint: string | null;
  chatModel: string;
  chatFallbackModel: string;
  visionModel: string;
  embeddingModel: string;
  updatedAt: string | null;
  /** Why the form can't save, e.g. SETTINGS_SECRET missing. */
  saveBlockedReason: string | null;
  /** The effective config failed to load (e.g. the saved key can't be decrypted). */
  error: string | null;
};

export type AISettingsInput = {
  baseUrl: string;
  /** Blank keeps the saved key. */
  apiKey?: string;
  chatModel: string;
  chatFallbackModel: string;
  visionModel: string;
  embeddingModel: string;
};

const hint = (key: string) => key.slice(-4);

function saveBlockedReason() {
  if (!isDatabaseConfigured) return "未配置数据库（DATABASE_URL），无法保存到后台";
  if (!isSecretBoxConfigured()) return "未配置 SETTINGS_SECRET（至少 16 位），API key 无法加密保存";
  return null;
}

export async function getAISettingsView(): Promise<AISettingsView> {
  const base = { saveBlockedReason: saveBlockedReason(), error: null, updatedAt: null };
  const stored = await readStoredAISettings();
  if (stored) {
    const { baseUrl, apiKeyHint, chatModel, chatFallbackModel = "", visionModel, embeddingModel } = stored.value;
    let error: string | null = null;
    try {
      await loadAIConfig();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    return {
      ...base,
      source: "database",
      baseUrl,
      apiKeyHint,
      chatModel,
      chatFallbackModel,
      visionModel,
      embeddingModel,
      updatedAt: stored.updatedAt.toISOString(),
      error,
    };
  }
  const c = await loadAIConfig();
  if (c) {
    const { baseUrl, apiKey, chatModel, chatFallbackModel, visionModel, embeddingModel, source } = c;
    return {
      ...base,
      source,
      baseUrl,
      apiKeyHint: hint(apiKey),
      chatModel,
      chatFallbackModel,
      visionModel,
      embeddingModel,
    };
  }
  return { ...base, source: "none", baseUrl: "", apiKeyHint: null, ...envModels() };
}

export async function saveAISettings(input: AISettingsInput, adminId: string) {
  const blocked = saveBlockedReason();
  if (blocked) throw new HttpError(400, blocked);

  const apiKey = input.apiKey?.trim();
  let sealed: Pick<StoredAISettings, "apiKey" | "apiKeyHint">;
  if (apiKey) {
    sealed = { apiKey: seal(apiKey), apiKeyHint: hint(apiKey) };
  } else {
    const stored = await readStoredAISettings();
    if (!stored) throw new HttpError(400, "请填写 API key");
    sealed = { apiKey: stored.value.apiKey, apiKeyHint: stored.value.apiKeyHint };
  }

  const value: StoredAISettings = {
    baseUrl: input.baseUrl.trim().replace(/\/$/, ""),
    chatModel: input.chatModel.trim(),
    chatFallbackModel: input.chatFallbackModel.trim(),
    visionModel: input.visionModel.trim(),
    embeddingModel: input.embeddingModel.trim(),
    ...sealed,
  };
  await getDb()
    .insert(appSettings)
    .values({ key: AI_SETTINGS_KEY, value, updatedBy: adminId })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedBy: adminId, updatedAt: new Date() } });
}

/** Back to env vars / `.z-ai-config`. */
export async function clearAISettings() {
  if (!isDatabaseConfigured) return;
  await getDb().delete(appSettings).where(eq(appSettings.key, AI_SETTINGS_KEY));
}

export type AITestResult = { model: string; ok: boolean; latencyMs: number; reply: string };

/**
 * One tiny chat completion per text model (讲解模型, and 讲解备用模型 if filled in)
 * with the form's values. A blank key means "the key in effect right now", so the
 * admin can test a model change without re-typing it. Fails only when the main
 * model fails; a broken fallback is reported in the results.
 */
export async function testAISettings(
  input: Pick<AISettingsInput, "baseUrl" | "apiKey" | "chatModel"> & { chatFallbackModel?: string },
): Promise<AITestResult[]> {
  let apiKey = input.apiKey?.trim();
  let extra = {};
  if (!apiKey) {
    const current = await loadAIConfig().catch((err) => {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    });
    if (!current) throw new HttpError(400, "请填写 API key");
    apiKey = current.apiKey;
    extra = { chatId: current.chatId, userId: current.userId, token: current.token };
  }

  const ping = async (name: string): Promise<AITestResult> => {
    const model = buildChatModel({ baseUrl: input.baseUrl.trim(), apiKey, ...extra }, name, {
      temperature: 0,
      maxTokens: 16,
      timeout: 12_000,
      maxRetries: 0,
    });
    const started = Date.now();
    try {
      const res = await model.invoke([new HumanMessage("请只回复两个字母：OK")]);
      return { model: name, ok: true, latencyMs: Date.now() - started, reply: res.text.trim().slice(0, 60) };
    } catch (err) {
      // Provider errors are about the request (bad key, unknown model, wrong URL) — show them to the admin.
      // LangChain appends a "Troubleshooting URL" paragraph; the first line is the provider's message.
      const message = (err instanceof Error ? err.message : String(err)).split("\n")[0];
      return { model: name, ok: false, latencyMs: Date.now() - started, reply: message.slice(0, 300) };
    }
  };

  const main = input.chatModel.trim();
  const fallback = input.chatFallbackModel?.trim();
  const results = await Promise.all([ping(main), ...(fallback && fallback !== main ? [ping(fallback)] : [])]);
  if (!results.some((r) => r.ok)) throw new HttpError(400, `连接失败：${results[0].reply}`);
  return results;
}
