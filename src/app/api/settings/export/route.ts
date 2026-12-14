import { errorResponse, requireAdmin } from "@/lib/auth";
import { exportSettings } from "@/lib/settings-transfer";

/** Admin only: download the settings as JSON. `?keys=1` includes API keys in plain text. */
export async function GET(req: Request) {
  try {
    await requireAdmin();
    const includeKeys = new URL(req.url).searchParams.get("keys") === "1";
    const file = await exportSettings(includeKeys);
    const day = file.exportedAt.slice(0, 10).replaceAll("-", "");
    return new Response(JSON.stringify(file, null, 2) + "\n", {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="gesp-settings-${day}${includeKeys ? "-with-keys" : ""}.json"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
