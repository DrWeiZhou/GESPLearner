import { z } from "zod";

/** 代码评测设置 as the admin form posts it — also the `judge` section of a settings export. */
export const judgeSettingsSchema = z.object({
  provider: z.enum(["local", "judge0"]),
  compilerPath: z.string().max(500).optional(),
  judge0Url: z.union([z.httpUrl().max(300), z.literal("")]).optional(),
  judge0Key: z.string().max(500).optional(),
});
