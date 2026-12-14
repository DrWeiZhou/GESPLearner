import { errorResponse, requireAdmin } from "@/lib/auth";
import { clearJudgeSettings, getJudgeSettingsView, saveJudgeSettings } from "@/lib/judge/settings";
import { judgeSettingsSchema } from "@/lib/judge/settings-schema";

/** Admin only: where code runs, and which compiler the local runner found. */
export async function GET() {
  try {
    await requireAdmin();
    return Response.json(await getJudgeSettingsView());
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: Request) {
  try {
    const admin = await requireAdmin();
    await saveJudgeSettings(judgeSettingsSchema.parse(await req.json()), admin.id);
    return Response.json(await getJudgeSettingsView());
  } catch (err) {
    return errorResponse(err);
  }
}

/** Back to automatic detection (or env vars). */
export async function DELETE() {
  try {
    await requireAdmin();
    await clearJudgeSettings();
    return Response.json(await getJudgeSettingsView());
  } catch (err) {
    return errorResponse(err);
  }
}
