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
  type ModelEndpoint,
  type StoredAISettings,
} from "./model";

/** What the admin page may see: never the key itself, only its last 4 characters. */
export type AISettingsView = {
  source: AIConfigSource | "none";
  baseUrl: string;
  apiKeyHint: string | null;
  chatModel: string;
  /** 讲解备用模型; "" = none. */
  chatFallbackModel: string;
  /** "" = same 接口地址 and key as the main model. */
  chatFallbackBaseUrl: string;
  chatFallbackApiKeyHint: string | null;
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
  chatFallbackBaseUrl: string;
  /** Blank keeps the saved fallback key. Only used with a `chatFallbackBaseUrl`. */
  chatFallbackApiKey?: string;
  visionModel: string;
  embeddingModel: string;
};

const trimUrl = (url: string | undefined) => url?.trim().replace(/\/$/, "") ?? "";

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
    const v = stored.value;
    let error: string | null = null;
    try {
      await loadAIConfig();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    return {
      ...base,
      source: "database",
      baseUrl: v.baseUrl,
      apiKeyHint: v.apiKeyHint,
      chatModel: v.chatModel,
      chatFallbackModel: v.chatFallbackModel ?? "",
      chatFallbackBaseUrl: v.chatFallbackBaseUrl ?? "",
      chatFallbackApiKeyHint: v.chatFallbackApiKeyHint ?? null,
      visionModel: v.visionModel,
      embeddingModel: v.embeddingModel,
      updatedAt: stored.updatedAt.toISOString(),
      error,
    };
  }
  const c = await loadAIConfig();
  if (c) {
    const f = c.chatFallback;
    return {
      ...base,
      source: c.source,
      baseUrl: c.baseUrl,
      apiKeyHint: hint(c.apiKey),
      chatModel: c.chatModel,
      chatFallbackModel: f?.model ?? "",
      chatFallbackBaseUrl: f?.separate ? f.baseUrl : "",
      chatFallbackApiKeyHint: f?.separate ? hint(f.apiKey) : null,
      visionModel: c.visionModel,
      embeddingModel: c.embeddingModel,
    };
  }
  return {
    ...base,
    source: "none",
    baseUrl: "",
    apiKeyHint: null,
    ...envModels(),
    chatFallbackModel: "",
    chatFallbackBaseUrl: "",
    chatFallbackApiKeyHint: null,
  };
}

export async function saveAISettings(input: AISettingsInput, adminId: string) {
  const blocked = saveBlockedReason();
  if (blocked) throw new HttpError(400, blocked);

  const stored = (await readStoredAISettings())?.value;
  const apiKey = input.apiKey?.trim();
  let sealed: Pick<StoredAISettings, "apiKey" | "apiKeyHint">;
  if (apiKey) {
    sealed = { apiKey: seal(apiKey), apiKeyHint: hint(apiKey) };
  } else {
    if (!stored) throw new HttpError(400, "请填写 API key");
    sealed = { apiKey: stored.apiKey, apiKeyHint: stored.apiKeyHint };
  }

  // The fallback only keeps its own 接口地址/key when it has a model and lives elsewhere.
  const fallbackModel = input.chatFallbackModel.trim();
  const fallbackBaseUrl = fallbackModel ? trimUrl(input.chatFallbackBaseUrl) : "";
  let fallbackKey: Pick<StoredAISettings, "chatFallbackApiKey" | "chatFallbackApiKeyHint"> = {};
  if (fallbackBaseUrl) {
    const key = input.chatFallbackApiKey?.trim();
    if (key) fallbackKey = { chatFallbackApiKey: seal(key), chatFallbackApiKeyHint: hint(key) };
    else if (stored?.chatFallbackApiKey)
      fallbackKey = { chatFallbackApiKey: stored.chatFallbackApiKey, chatFallbackApiKeyHint: stored.chatFallbackApiKeyHint };
    else throw new HttpError(400, "备用模型用了不同的接口地址，请填写它的 API key");
  }

  const value: StoredAISettings = {
    baseUrl: trimUrl(input.baseUrl),
    chatModel: input.chatModel.trim(),
    chatFallbackModel: fallbackModel,
    chatFallbackBaseUrl: fallbackBaseUrl,
    visionModel: input.visionModel.trim(),
    embeddingModel: input.embeddingModel.trim(),
    ...sealed,
    ...fallbackKey,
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

export type AITestResult = { role: "main" | "fallback"; model: string; ok: boolean; latencyMs: number; reply: string };

export type AITestInput = Pick<AISettingsInput, "baseUrl" | "apiKey" | "chatModel"> &
  Partial<Pick<AISettingsInput, "chatFallbackModel" | "chatFallbackBaseUrl" | "chatFallbackApiKey">>;

/**
 * One tiny chat completion per text model (讲解模型, and 讲解备用模型 if filled in)
 * with the form's values. A blank key means "the key in effect right now", so the
 * admin can test a model change without re-typing it. Provider errors come back
 * per model in the results rather than as a failed request.
 */
export async function testAISettings(input: AITestInput): Promise<AITestResult[]> {
  let current: Awaited<ReturnType<typeof loadAIConfig>> | undefined;
  const loadCurrent = async () =>
    (current ??= await loadAIConfig().catch((err) => {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }));

  let main: ModelEndpoint;
  const apiKey = input.apiKey?.trim();
  if (apiKey) {
    main = { baseUrl: trimUrl(input.baseUrl), apiKey };
  } else {
    const c = await loadCurrent();
    if (!c) throw new HttpError(400, "请填写 API key");
    main = { baseUrl: trimUrl(input.baseUrl), apiKey: c.apiKey, chatId: c.chatId, userId: c.userId, token: c.token };
  }

  const ping = async (role: AITestResult["role"], endpoint: ModelEndpoint | null, name: string): Promise<AITestResult> => {
    if (!endpoint) return { role, model: name, ok: false, latencyMs: 0, reply: "接口地址不同时需要填写备用模型的 API key" };
    const model = buildChatModel(endpoint, name, { temperature: 0, maxTokens: 16, timeout: 12_000, maxRetries: 0 });
    const started = Date.now();
    try {
      const res = await model.invoke([new HumanMessage("请只回复两个字母：OK")]);
      return { role, model: name, ok: true, latencyMs: Date.now() - started, reply: res.text.trim().slice(0, 60) };
    } catch (err) {
      // Provider errors are about the request (bad key, unknown model, wrong URL) — show them to the admin.
      // LangChain appends a "Troubleshooting URL" paragraph; the first line is the provider's message.
      const message = (err instanceof Error ? err.message : String(err)).split("\n")[0];
      return { role, model: name, ok: false, latencyMs: Date.now() - started, reply: `连接失败：${message.slice(0, 300)}` };
    }
  };

  const pings = [ping("main", main, input.chatModel.trim())];
  const fallbackModel = input.chatFallbackModel?.trim();
  if (fallbackModel) {
    const fallbackBaseUrl = trimUrl(input.chatFallbackBaseUrl);
    let endpoint: ModelEndpoint | null = main;
    if (fallbackBaseUrl) {
      const typed = input.chatFallbackApiKey?.trim();
      const saved = (await loadCurrent())?.chatFallback;
      const key = typed || (saved?.separate ? saved.apiKey : undefined);
      endpoint = key ? { baseUrl: fallbackBaseUrl, apiKey: key } : null;
    }
    pings.push(ping("fallback", endpoint, fallbackModel));
  }
  return Promise.all(pings);
}
