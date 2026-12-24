import { verifyInboundWebhook } from "@/lib/inbound-email";
import { consumeMessageReply, receiveMessageReply } from "@/lib/message-email";
import { postMessage } from "@/lib/messages";
import { errorResponse, json } from "@/lib/http";
import { clientIp } from "@/lib/passwords";
import { readyPortal } from "@/lib/portal";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Resend email.received for a reply to a portal message. BOL mail is ignored here. */
export async function POST(req: Request) {
  try {
    const ctx = await readyPortal();
    const budget = await consumeMessageReply(ctx, clientIp(req));
    if (!budget.allowed) {
      return json({ error: "Too many requests. Try again shortly." }, 429, {
        "retry-after": String(budget.retryAfterSeconds),
      });
    }
    const payload = await req.text();
    const verified = verifyInboundWebhook({
      payload,
      headers: {
        id: req.headers.get("svix-id") ?? req.headers.get("webhook-id"),
        timestamp: req.headers.get("svix-timestamp") ?? req.headers.get("webhook-timestamp"),
        signature: req.headers.get("svix-signature") ?? req.headers.get("webhook-signature"),
      },
      secret: process.env.RESEND_WEBHOOK_SECRET ?? "",
    });
    if (!verified) return json({ error: "Unauthorized" }, 401);
    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return json({ error: "Invalid payload" }, 400);
    }
    const result = await receiveMessageReply(ctx, { event }, postMessage);
    return json(result.body, result.status);
  } catch (error) {
    return errorResponse(error);
  }
}
