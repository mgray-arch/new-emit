import { errorResponse, json } from "@/lib/http";
import { isSession, requireSession } from "@/lib/guard";
import { readyPortal } from "@/lib/portal";
import { messageEmailEnabledFor } from "@/lib/message-email";
import { chatEnabledFor } from "@/lib/users";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const session = await requireSession(req);
    if (!isSession(session)) return session;
    const ctx = await readyPortal();
    const chatEnabled = await chatEnabledFor(ctx, session);
    const messageEmailEnabled = await messageEmailEnabledFor(ctx, session.userId);
    return json({
      name: session.name,
      email: session.email,
      role: session.role,
      permission: session.permission ?? null,
      profile: session.profile ?? null,
      actorRole: session.actorRole ?? session.role,
      viewAs: session.viewAs ?? null,
      readOnly: Boolean(session.viewAs),
      chatEnabled,
      messageEmailEnabled,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
