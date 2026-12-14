import { errorResponse, HttpError, requireAdmin } from "@/lib/auth";
import { importSettings } from "@/lib/settings-transfer";

const MAX_BYTES = 64 * 1024;

/** Admin only: apply an exported settings file; reports what was applied and skipped. */
export async function POST(req: Request) {
  try {
    const admin = await requireAdmin();
    const text = await req.text();
    if (text.length > MAX_BYTES) throw new HttpError(400, "配置文件过大");
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new HttpError(400, "不是有效的 JSON 文件");
    }
    return Response.json(await importSettings(raw, admin.id));
  } catch (err) {
    return errorResponse(err);
  }
}
