import { errorResponse, json, PortalError } from "@/lib/http";
import { isSession, rejectIfViewingAs, requireSession } from "@/lib/guard";
import { setMessageEmailEnabled } from "@/lib/message-email";
import { readyPortal } from "@/lib/portal";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  enabled: z.boolean(),
});

export async function PATCH(req: Request) {
  try {
    const session = await requireSession(req);
    if (!isSession(session)) return session;
    const readonly = rejectIfViewingAs(session);
    if (readonly) return readonly;
    let payload: unknown;
    try {
      payload = await req.json();
    } catch {
      throw new PortalError("Choose on or off.", 400);
    }
    const body = bodySchema.parse(payload);
    const enabled = await setMessageEmailEnabled(await readyPortal(), session.userId, body.enabled);
    return json({ messageEmailEnabled: enabled });
  } catch (error) {
    return errorResponse(error);
  }
}
