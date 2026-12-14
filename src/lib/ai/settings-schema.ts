import { z } from "zod";

const modelName = z.string().trim().min(1).max(100).regex(/^\S+$/, "模型名不能包含空格");

const optionalUrl = z
  .string()
  .trim()
  .max(300)
  .refine((v) => v === "" || /^https?:\/\/\S+$/.test(v), "接口地址需以 http(s):// 开头")
  .default("");

/** 大模型设置 as the admin form posts it — also the `ai` section of a settings export. */
export const aiSettingsSchema = z.object({
  baseUrl: z.httpUrl().max(300),
  apiKey: z.string().max(500).optional(),
  chatModel: modelName,
  /** Optional: blank = no fallback. */
  chatFallbackModel: z.string().trim().max(100).regex(/^\S*$/, "模型名不能包含空格").default(""),
  /** Blank = same 接口地址 and key as the main model. */
  chatFallbackBaseUrl: optionalUrl,
  chatFallbackApiKey: z.string().max(500).optional(),
  visionModel: modelName,
  embeddingModel: modelName,
});
