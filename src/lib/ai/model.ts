import "server-only";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { BaseLanguageModelInput } from "@langchain/core/language_models/base";
import type { AIMessageChunk } from "@langchain/core/messages";
import type { Runnable } from "@langchain/core/runnables";
import { ChatOpenAI, OpenAIEmbeddings } from "@langchain/openai";
import { getDb, isDatabaseConfigured } from "@/db";
import { AI_SETTINGS_KEY, appSettings } from "@/db/schema";
import { open, type SealedSecret } from "@/lib/secret-box";

/**
 * LLM access through LangChain's OpenAI-compatible client.
 *
 * Configuration, first match wins:
 *   1. /admin → 大模型设置, stored in `app_settings` (API key sealed with SETTINGS_SECRET)
 *   2. env: ZAI_BASE_URL + ZAI_API_KEY, AI_MODEL (default glm-4.6),
 *      AI_FALLBACK_MODEL (optional, see `chatFallback`) with AI_FALLBACK_BASE_URL +
 *      AI_FALLBACK_API_KEY when it lives on another platform,
 *      AI_VISION_MODEL (glm-4.5v, used by scripts/parse.ts),
 *      AI_EMBEDDING_MODEL (embedding-3, 1024 dims, see EMBEDDING_DIMENSIONS)
 *   3. development only: a `.z-ai-config` file ({ baseUrl, apiKey, chatId?, userId?, token? })
 *      in cwd or $HOME, matching the ZAI SDK preset.
 */

export type AIConfigSource = "database" | "env" | "file";

/** Where a model is called: OpenAI-compatible base URL, key, and ZAI gateway headers. */
export type ModelEndpoint = {
  baseUrl: string;
  apiKey: string;
  chatId?: string;
  userId?: string;
  token?: string;
};

/** The 讲解备用模型: takes over text calls when `chatModel` fails twice in a row. */
export type FallbackModel = ModelEndpoint & {
  model: string;
  /** Has its own 接口地址 and key (another platform) rather than sharing the main ones. */
  separate: boolean;
};

export type AIConfig = ModelEndpoint & {
  source: AIConfigSource;
  chatModel: string;
  chatFallback: FallbackModel | null;
  visionModel: string;
  embeddingModel: string;
};

/** Shape of the `ai_settings` row. */
export type StoredAISettings = {
  baseUrl: string;
  apiKey: SealedSecret;
  /** Last 4 characters, so the admin page can show which key is saved without decrypting it. */
  apiKeyHint: string;
  chatModel: string;
  /** The fields below are missing in rows saved before the fallback existed. "" = none. */
  chatFallbackModel?: string;
  /** "" = same 接口地址 and key as the main model. */
  chatFallbackBaseUrl?: string;
  /** Only with a `chatFallbackBaseUrl`. */
  chatFallbackApiKey?: SealedSecret;
  chatFallbackApiKeyHint?: string;
  visionModel: string;
  embeddingModel: string;
};

export const envModels = () => ({
  chatModel: process.env.AI_MODEL ?? "glm-4.6",
  visionModel: process.env.AI_VISION_MODEL ?? "glm-4.5v",
  embeddingModel: process.env.AI_EMBEDDING_MODEL ?? "embedding-3",
});

export async function readStoredAISettings(): Promise<{ value: StoredAISettings; updatedAt: Date } | null> {
  if (!isDatabaseConfigured) return null;
  const [row] = await getDb().select().from(appSettings).where(eq(appSettings.key, AI_SETTINGS_KEY));
  return row ? { value: row.value as StoredAISettings, updatedAt: row.updatedAt } : null;
}

/**
 * The fallback as configured: no model → none; no own base URL → the main endpoint.
 * A fallback on another platform without a key is treated as not configured.
 */
export function resolveFallback(
  main: ModelEndpoint,
  model: string | undefined,
  own: { baseUrl?: string; apiKey?: string },
): FallbackModel | null {
  const name = model?.trim();
  if (!name) return null;
  const baseUrl = own.baseUrl?.trim().replace(/\/$/, "");
  if (!baseUrl) {
    const { apiKey, chatId, userId, token } = main;
    return { baseUrl: main.baseUrl, apiKey, chatId, userId, token, model: name, separate: false };
  }
  if (!own.apiKey) return null;
  return { baseUrl, apiKey: own.apiKey, model: name, separate: true };
}

function loadEnvOrFileConfig(): AIConfig | null {
  const withFallback = (c: Omit<AIConfig, "chatFallback">): AIConfig => ({
    ...c,
    chatFallback: resolveFallback(c, process.env.AI_FALLBACK_MODEL, {
      baseUrl: process.env.AI_FALLBACK_BASE_URL,
      apiKey: process.env.AI_FALLBACK_API_KEY,
    }),
  });

  if (process.env.ZAI_BASE_URL && process.env.ZAI_API_KEY) {
    return withFallback({
      source: "env",
      baseUrl: process.env.ZAI_BASE_URL,
      apiKey: process.env.ZAI_API_KEY,
      ...envModels(),
      chatId: process.env.ZAI_CHAT_ID,
      userId: process.env.ZAI_USER_ID,
      token: process.env.ZAI_TOKEN,
    });
  }
  // Local convenience only — in production everything comes from the admin page or env vars.
  if (process.env.NODE_ENV !== "production") {
    for (const file of [path.join(process.cwd(), ".z-ai-config"), path.join(homedir(), ".z-ai-config")]) {
      try {
        const c = JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8")) as ModelEndpoint &
          Partial<ReturnType<typeof envModels>>;
        if (c.baseUrl && c.apiKey) return withFallback({ ...envModels(), ...c, source: "file" });
      } catch {
        // missing or malformed file
      }
    }
  }
  return null;
}

/**
 * Throws when the admin-saved key can't be decrypted (SETTINGS_SECRET changed or
 * missing) rather than silently falling back to another key.
 */
export async function loadAIConfig(): Promise<AIConfig | null> {
  const stored = await readStoredAISettings();
  if (stored) {
    const v = stored.value;
    try {
      const main = { baseUrl: v.baseUrl, apiKey: open(v.apiKey) };
      return {
        source: "database",
        ...main,
        chatModel: v.chatModel,
        chatFallback: resolveFallback(main, v.chatFallbackModel, {
          baseUrl: v.chatFallbackBaseUrl,
          apiKey: v.chatFallbackApiKey && open(v.chatFallbackApiKey),
        }),
        visionModel: v.visionModel,
        embeddingModel: v.embeddingModel,
      };
    } catch {
      throw new Error("后台保存的 API key 无法解密：请检查 SETTINGS_SECRET 是否与保存时一致");
    }
  }
  return loadEnvOrFileConfig();
}

export const isAIConfigured = async () => (await loadAIConfig()) !== null;

async function requireConfig() {
  const c = await loadAIConfig();
  if (!c) throw new Error("大模型未配置：请在「系统设置 → 大模型设置」中填写，或设置 ZAI_BASE_URL 和 ZAI_API_KEY");
  return c;
}

/**
 * Reasoning models think by default. Tutoring wants fast, direct answers, and paper
 * parsing has to fit in one function call (thinking roughly doubles it). Other
 * OpenAI-compatible APIs may reject an unknown parameter, so only send it where it's known.
 */
function thinkingOff(baseUrl: string): Record<string, unknown> | undefined {
  // Zhipu / Z.ai gateways
  if (/bigmodel\.cn|z\.ai/i.test(baseUrl)) return { thinking: { type: "disabled" } };
  // SiliconFlow's hybrid models (GLM-4.5V, DeepSeek, Qwen3 …)
  if (/siliconflow/i.test(baseUrl)) return { enable_thinking: false };
  return undefined;
}

function clientOptions(c: ModelEndpoint) {
  // Same headers the ZAI SDK sends, so ZAI-hosted gateways keep working.
  const defaultHeaders: Record<string, string> = { "X-Z-AI-From": "Z" };
  if (c.chatId) defaultHeaders["X-Chat-Id"] = c.chatId;
  if (c.userId) defaultHeaders["X-User-Id"] = c.userId;
  if (c.token) defaultHeaders["X-Token"] = c.token;
  return { apiKey: c.apiKey, configuration: { baseURL: c.baseUrl.replace(/\/$/, ""), defaultHeaders } };
}

export function buildChatModel(
  c: ModelEndpoint,
  model: string,
  opts: { temperature?: number; maxTokens?: number; timeout?: number; maxRetries?: number } = {},
) {
  return new ChatOpenAI({
    ...clientOptions(c),
    model,
    temperature: opts.temperature ?? 0.4,
    maxTokens: opts.maxTokens,
    timeout: opts.timeout,
    maxRetries: opts.maxRetries,
    modelKwargs: thinkingOff(c.baseUrl),
  });
}

type ModelOpts = { temperature?: number; maxTokens?: number };

/** Model used to read paper scans (no fallback: few providers have a comparable vision model). */
export async function getVisionModel(opts: ModelOpts = {}) {
  const c = await requireConfig();
  return buildChatModel(c, c.visionModel, opts);
}

/** How many times a text model is tried before moving on to the fallback. */
export const ATTEMPTS_PER_MODEL = 2;
/** Streaming: an attempt that hasn't produced its first chunk by then counts as failed. */
const FIRST_CHUNK_TIMEOUT_MS = 20_000;
const RETRY_DELAY_MS = 500;

type TextModel = { endpoint: ModelEndpoint; name: string; label: string };

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** The 讲解模型 followed by the 讲解备用模型, if one is set (and isn't the very same model). */
function textModels(c: AIConfig): TextModel[] {
  const main = { endpoint: c, name: c.chatModel, label: c.chatModel };
  const f = c.chatFallback;
  if (!f || (f.model === c.chatModel && f.baseUrl === c.baseUrl)) return [main];
  return [main, { endpoint: f, name: f.model, label: f.separate ? `${f.model}（${host(f.baseUrl)}）` : f.model }];
}

/**
 * Text model for one-shot calls (`invoke`). With a 讲解备用模型 configured, the main
 * model gets {@link ATTEMPTS_PER_MODEL} tries, then the call moves on to the fallback.
 */
export async function getTextModel(opts: ModelOpts = {}): Promise<Runnable<BaseLanguageModelInput, AIMessageChunk>> {
  const c = await requireConfig();
  const [main, fallback] = textModels(c);
  if (!fallback) return buildChatModel(c, main.name, opts);
  const build = (m: TextModel) => buildChatModel(m.endpoint, m.name, { ...opts, maxRetries: ATTEMPTS_PER_MODEL - 1 });
  return build(main).withFallbacks([build(fallback)]);
}

/** Every text model (main, then fallback) failed all its attempts. */
export class ModelUnavailableError extends Error {
  constructor(
    readonly tried: string[],
    readonly lastError: string,
  ) {
    super(`大模型暂时不可用（已尝试 ${tried.join("、")}，各 ${ATTEMPTS_PER_MODEL} 次）：${lastError}`);
    this.name = "ModelUnavailableError";
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 200);

async function* prepend<T>(first: IteratorResult<T>, rest: AsyncIterator<T>) {
  if (first.done) return;
  yield first.value;
  for (let r = await rest.next(); !r.done; r = await rest.next()) yield r.value;
}

/**
 * Streams a reply from the 讲解模型. Each model gets {@link ATTEMPTS_PER_MODEL} tries;
 * after that the 讲解备用模型 (if set) takes over. An attempt fails when the request
 * errors or no chunk arrives within {@link FIRST_CHUNK_TIMEOUT_MS} — once text is
 * flowing to the student there is no switching anymore.
 *
 * Retries are done here rather than by LangChain: its default (6 retries with growing
 * back-off) can outlast the serverless function and end in a bare platform timeout.
 */
export async function streamTextModel(
  messages: BaseLanguageModelInput,
  opts: ModelOpts & { signal?: AbortSignal } = {},
): Promise<{ model: string; usedFallback: boolean; stream: AsyncIterable<AIMessageChunk> }> {
  const c = await requireConfig();
  const models = textModels(c);
  let lastError: unknown;
  for (const [i, { endpoint, name, label }] of models.entries()) {
    const model = buildChatModel(endpoint, name, {
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
      maxRetries: 0,
    });
    for (let attempt = 1; attempt <= ATTEMPTS_PER_MODEL; attempt++) {
      opts.signal?.throwIfAborted();
      const timeout = new AbortController();
      const timer = setTimeout(
        () => timeout.abort(new Error(`${FIRST_CHUNK_TIMEOUT_MS / 1000} 秒内没有回复`)),
        FIRST_CHUNK_TIMEOUT_MS,
      );
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout.signal]) : timeout.signal;
      try {
        const iterator = (await model.stream(messages, { signal }))[Symbol.asyncIterator]();
        const first = await iterator.next();
        clearTimeout(timer);
        if (i > 0) console.warn(`讲解模型 ${c.chatModel} 不可用，已改用备用模型 ${label}`);
        return { model: name, usedFallback: i > 0, stream: prepend(first, iterator) };
      } catch (err) {
        clearTimeout(timer);
        if (opts.signal?.aborted) throw err;
        lastError = timeout.signal.aborted ? timeout.signal.reason : err;
        console.warn(`模型 ${label} 第 ${attempt} 次调用失败：${errorText(lastError)}`);
        if (attempt < ATTEMPTS_PER_MODEL) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }
  }
  throw new ModelUnavailableError(
    models.map((m) => m.label),
    errorText(lastError),
  );
}

export async function getEmbeddings(dimensions: number) {
  const c = await requireConfig();
  return new OpenAIEmbeddings({ ...clientOptions(c), model: c.embeddingModel, dimensions });
}
