import { createHmac, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as inboundEmail } from "@/app/api/integrations/inbound-email/route";
import { POST as messageReply } from "@/app/api/integrations/message-reply/route";
import { PATCH as setMessageEmail } from "@/app/api/me/message-email/route";
import { GET as meRoute } from "@/app/api/me/route";
import { POST as postMessageRoute } from "@/app/api/messages/route";
import type { PortalContext } from "@/lib/db";
import {
  extractReplyText,
  htmlToText,
  isAutomaticReply,
  looksLikeReplyAddress,
  messageEmailText,
  REPLY_END,
  REPLY_START,
  tokenFromAddress,
  wantsMessageEmail,
  type MessageEmailUser,
} from "@/lib/message-email";
import type { Session } from "@/lib/types";
import { seededPortal, sessionCookie } from "@/tests/helpers";

const SECRET_RAW = Buffer.from("message-reply-test-secret!!!");
const SECRET = `whsec_${SECRET_RAW.toString("base64")}`;
const BOL_SECRET_RAW = Buffer.from("bol-route-reply-test-secret!");
const BOL_SECRET = `whsec_${BOL_SECRET_RAW.toString("base64")}`;
const FROM = "EMIT Portal <messages@reply.emit-shipping.app>";
const API_KEY = "re_test_message_email_key_012345";
const DOMAIN = "reply.emit-shipping.app";
const TAIL = "UNIQUE-TAIL-NOT-IN-A-SHORT-PREVIEW";

let ctx: PortalContext;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["RESEND_API_KEY", "RESEND_WEBHOOK_SECRET", "MESSAGE_EMAIL_FROM", "MESSAGE_REPLY_DOMAIN", "INBOUND_EMAIL_WEBHOOK_SECRET"];

beforeAll(async () => {
  ctx = await seededPortal();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  await ctx.db
    .prepare(
      `INSERT INTO users (id, email, name, role, permission, active, password_epoch, chat_enabled, created_at)
       VALUES ('ada-1', 'ada@emit.example', 'Ada Emit', 'customer', 'add', 1, 0, 1, '2026-10-14T18:00:00.000Z')`,
    )
    .run();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.RESEND_API_KEY;
  delete process.env.RESEND_WEBHOOK_SECRET;
  delete process.env.MESSAGE_EMAIL_FROM;
  delete process.env.MESSAGE_REPLY_DOMAIN;
  delete process.env.INBOUND_EMAIL_WEBHOOK_SECRET;
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await ctx.db.prepare(`UPDATE users SET message_email_enabled = 1, chat_enabled = 0 WHERE id = 'ada-1'`).run();
});

function headers(cookie: string, json = false): HeadersInit {
  return {
    cookie,
    host: "portal.test",
    origin: "http://portal.test",
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

function sign(payload: string, secret = SECRET_RAW, timestamp = String(Math.floor(Date.now() / 1000)), id = `msg_${randomUUID().slice(0, 8)}`): {
  id: string;
  timestamp: string;
  signature: string;
} {
  const mac = createHmac("sha256", secret).update(`${id}.${timestamp}.${payload}`).digest("base64");
  return { id, timestamp, signature: `v1,${mac}` };
}

function enableMail() {
  process.env.RESEND_API_KEY = API_KEY;
  process.env.RESEND_WEBHOOK_SECRET = SECRET;
  process.env.MESSAGE_EMAIL_FROM = FROM;
}

async function userId(email: string): Promise<string> {
  const row = (await ctx.db.prepare(`SELECT id FROM users WHERE email = ?`).get(email)) as { id: string };
  return row.id;
}

function adaSession(): Session {
  return { userId: "ada-1", email: "ada@emit.example", name: "Ada Emit", role: "customer", permission: "add", passwordEpoch: 0 };
}

async function mikeSession(): Promise<Session> {
  return {
    userId: await userId("mgray@goselect.com"),
    email: "mgray@goselect.com",
    name: "Mike Gray",
    role: "admin",
    passwordEpoch: 0,
  };
}

function emitUser(overrides: Partial<MessageEmailUser> = {}): MessageEmailUser {
  return {
    id: "ada-1",
    email: "ada@emit.example",
    role: "customer",
    active: 1,
    chatEnabled: 1,
    messageEmailEnabled: 1,
    ...overrides,
  };
}

interface SentCall {
  url: string;
  body: string;
  authorization: string;
}

function sentMails(calls: SentCall[]) {
  return calls
    .filter((call) => call.url === "https://api.resend.com/emails")
    .map((call) => JSON.parse(call.body) as { to: string[]; from: string; reply_to: string; subject: string; text: string; headers: Record<string, string> });
}

describe("reply parsing", () => {
  it("keeps a plain reply and drops quoted history, signatures, and the portal markers", () => {
    expect(extractReplyText("Dock 4 is open until 3.")).toBe("Dock 4 is open until 3.");
    expect(extractReplyText("On Tuesday we ship the coils tomorrow.")).toBe("On Tuesday we ship the coils tomorrow.");

    const top = [
      "Dock 4 is open until 3.",
      "",
      REPLY_START,
      "",
      "Ada Emit (ada@emit.example) posted in the EMIT portal.",
      "Load 900196-1 · SO2196",
      "http://portal.test/messages?load=abc",
      "",
      `Please confirm the dock. ${TAIL}`,
      "",
      REPLY_END,
      "You are receiving this because you use Messages. Turn these emails off on your Account page.",
    ].join("\n");
    expect(extractReplyText(top)).toBe("Dock 4 is open until 3.");
    expect(extractReplyText(top)).not.toContain(TAIL);

    const bottom = [
      REPLY_START,
      "Ada Emit (ada@emit.example) posted in the EMIT portal.",
      TAIL,
      REPLY_END,
      "You are receiving this because you use Messages. Turn these emails off on your Account page.",
      "",
      "Use the side door.",
    ].join("\n");
    expect(extractReplyText(bottom)).toBe("Use the side door.");

    const gmail = [
      "Yes, confirmed.",
      "",
      "On Tue, Dec 8, 2026 at 1:04 PM EMIT Portal <m.abc@reply.emit-shipping.app> wrote:",
      `> Please confirm the dock. ${TAIL}`,
    ].join("\n");
    expect(extractReplyText(gmail)).toBe("Yes, confirmed.");

    const wrapped = ["Thanks.", "", "On Tue, Dec 8, 2026 at 1:04 PM EMIT Portal <", "portal@reply.emit-shipping.app> wrote:", `> ${TAIL}`].join("\n");
    expect(extractReplyText(wrapped)).toBe("Thanks.");

    const quoted = ["Yes", "", "> can you confirm the dock?", "", "I added a second line."].join("\n");
    expect(extractReplyText(quoted)).toBe("Yes\n\nI added a second line.");

    const signed = ["Sounds good.", "", "-- ", "Ada Emit", "EMIT shipping"].join("\n");
    expect(extractReplyText(signed)).toBe("Sounds good.");
    expect(extractReplyText("Sounds good.\n\nSent from my iPhone")).toBe("Sounds good.");

    const outlook = ["Sounds good.", "", "-----Original Message-----", "From: EMIT Portal <messages@reply.emit-shipping.app>", "Sent: Tuesday, December 8, 2026 1:04 PM", `Body ${TAIL}`].join("\n");
    expect(extractReplyText(outlook)).toBe("Sounds good.");
    expect(extractReplyText(outlook)).not.toContain(TAIL);

    const fromBlock = ["Sounds good.", "", "From: Ada Emit <ada@emit.example>", "Sent: Tuesday, December 8, 2026 1:04 PM", "To: Mike", "Subject: Portal message", TAIL].join("\n");
    expect(extractReplyText(fromBlock)).toBe("Sounds good.");

    expect(extractReplyText("From: the warehouse, the truck already left.")).toBe("From: the warehouse, the truck already left.");
  });

  it("reads an HTML reply and ignores automatic mail", () => {
    const html = `<p>Use dock 4.</p><div class="gmail_quote">On Tue, Dec 8, 2026 at 1:00 PM EMIT Portal wrote:<blockquote>${TAIL}</blockquote></div>`;
    expect(extractReplyText(htmlToText(html))).toBe("Use dock 4.");
    expect(htmlToText(html)).not.toContain(TAIL);

    expect(isAutomaticReply({ subject: "Re: Portal message from Ada", headers: {} })).toBe(false);
    expect(isAutomaticReply({ subject: "Re: Portal message from Ada", headers: { "auto-submitted": "no" } })).toBe(false);
    expect(isAutomaticReply({ subject: "Re: Portal message", headers: { "Auto-Submitted": "auto-replied" } })).toBe(true);
    expect(isAutomaticReply({ subject: "Hello", headers: { precedence: "bulk" } })).toBe(true);
    expect(isAutomaticReply({ subject: "Hello", headers: { "x-autoreply": "yes" } })).toBe(true);
    expect(isAutomaticReply({ subject: "Automatic reply: out of office", headers: {} })).toBe(true);
    expect(isAutomaticReply({ subject: "Out of Office", headers: {} })).toBe(true);
    expect(isAutomaticReply({ subject: "Undeliverable: Portal message", headers: {} })).toBe(true);
  });
});

describe("token routing", () => {
  it("accepts only a 48-hex token on the reply domain", () => {
    const token = "a".repeat(48);
    const address = `EMIT Portal <m.${token.toUpperCase()}@${DOMAIN}>`;
    expect(tokenFromAddress(address, DOMAIN)).toBe(token);
    expect(looksLikeReplyAddress(address)).toBe(true);
    expect(tokenFromAddress(address, "bol.emit-shipping.app")).toBeNull();
    expect(tokenFromAddress(`m.${"a".repeat(47)}@${DOMAIN}`, DOMAIN)).toBeNull();
    expect(tokenFromAddress("bol@bol.emit-shipping.app", DOMAIN)).toBeNull();
    expect(looksLikeReplyAddress("bol@bol.emit-shipping.app")).toBe(false);
    expect(messageEmailText({
      authorName: "Ada",
      authorEmail: "ada@emit.example",
      body: "Full note",
      loadLine: "Load 1",
      threadUrl: "http://portal.test/messages",
    })).toContain(REPLY_START);
  });
});

describe("opt-out", () => {
  const author = { id: "mike", email: "mgray@goselect.com" };

  it("is on by default and skips the author, chat-off EMIT users, and anyone who turned it off", () => {
    expect(wantsMessageEmail(emitUser({ messageEmailEnabled: null }), author)).toBe(true);
    expect(wantsMessageEmail(emitUser({ messageEmailEnabled: 1 }), author)).toBe(true);
    expect(wantsMessageEmail(emitUser({ messageEmailEnabled: 0 }), author)).toBe(false);
    expect(wantsMessageEmail(emitUser({ id: author.id, email: "other@emit.example" }), author)).toBe(false);
    expect(wantsMessageEmail(emitUser({ id: "other", email: "mgray@goselect.com" }), author)).toBe(false);
    expect(wantsMessageEmail(emitUser({ chatEnabled: 0 }), author)).toBe(false);
    expect(wantsMessageEmail(emitUser({ role: "admin", chatEnabled: 0 }), author)).toBe(true);
    expect(wantsMessageEmail(emitUser({ role: "admin", chatEnabled: 0, messageEmailEnabled: 0 }), author)).toBe(false);
    expect(wantsMessageEmail(emitUser({ active: 0 }), author)).toBe(false);
    expect(wantsMessageEmail(emitUser({ email: "not-an-email" }), author)).toBe(false);
  });
});

describe("message email delivery", () => {
  it("stores the message when mail is not configured, even if sending would throw", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(String(url));
      throw new Error("network down");
    });
    const ada = await sessionCookie(adaSession());
    const created = await postMessageRoute(
      new Request("http://portal.test/api/messages", {
        method: "POST",
        headers: headers(ada, true),
        body: JSON.stringify({ body: "No mail configured yet" }),
      }),
    );
    expect(created.status).toBe(201);
    expect(calls).toHaveLength(0);
    const stored = await ctx.db.prepare(`SELECT body FROM messages WHERE body = ?`).get("No mail configured yet");
    expect(stored?.body).toBe("No mail configured yet");
  });

  it("sends one full-text email to each other Messages user, and not to the author", async () => {
    enableMail();
    await ctx.db.prepare(`UPDATE users SET message_email_enabled = 1`).run();
    const calls: SentCall[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: String(init?.body ?? ""),
        authorization: String(new Headers(init?.headers).get("authorization") ?? ""),
      });
      return new Response(JSON.stringify({ id: "email_sent" }), { status: 200 });
    });
    const load = (await ctx.db.prepare(`SELECT id FROM loads WHERE load_number = ?`).get("900196-1")) as { id: string };
    const body = `Please confirm the dock. ${TAIL}`;
    const ada = await sessionCookie(adaSession());
    const created = await postMessageRoute(
      new Request("http://portal.test/api/messages", {
        method: "POST",
        headers: headers(ada, true),
        body: JSON.stringify({ body, loadId: load.id }),
      }),
    );
    expect(created.status).toBe(201);
    const mails = sentMails(calls);
    const recipients = mails.map((mail) => mail.to[0]).sort();
    expect(recipients).toEqual(["dmartin@goselect.com", "mgray@goselect.com"]);
    expect(mails).toHaveLength(2);
    for (const mail of mails) {
      expect(mail.to).toHaveLength(1);
      expect(mail.text).toContain(TAIL);
      expect(mail.text).toContain("Ada Emit");
      expect(mail.text).toContain("ada@emit.example");
      expect(mail.text).toContain("Load 900196-1");
      expect(mail.text).toContain("SO2196");
      expect(mail.text).toContain(`http://portal.test/messages?load=${load.id}`);
      expect(mail.subject).toContain("Ada Emit");
      expect(mail.subject).toContain("900196-1");
      expect(mail.headers["Auto-Submitted"]).toBe("auto-generated");
      const token = tokenFromAddress(mail.reply_to, DOMAIN);
      expect(tokenFromAddress(mail.from, DOMAIN)).toBe(token);
      expect(token).toHaveLength(48);
      expect(calls.find((call) => call.body === JSON.stringify(mail))?.authorization).toBe(`Bearer ${API_KEY}`);
      expect(mail.text).not.toContain(API_KEY);
    }
    const mikeToken = tokenFromAddress(mails.find((mail) => mail.to[0] === "mgray@goselect.com")?.reply_to ?? "", DOMAIN);
    const row = await ctx.db.prepare(`SELECT user_id, load_id FROM message_reply_tokens WHERE token = ?`).get(mikeToken);
    expect(row?.user_id).toBe(await userId("mgray@goselect.com"));
    expect(row?.load_id).toBe(load.id);
  });

  it("still saves the portal message when Resend rejects the send", async () => {
    enableMail();
    await ctx.db.prepare(`UPDATE users SET message_email_enabled = 0 WHERE email = 'dmartin@goselect.com'`).run();
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      return new Response("no", { status: 500 });
    });
    const ada = await sessionCookie(adaSession());
    const created = await postMessageRoute(
      new Request("http://portal.test/api/messages", {
        method: "POST",
        headers: headers(ada, true),
        body: JSON.stringify({ body: "Resend is down" }),
      }),
    );
    expect(created.status).toBe(201);
    expect(calls).toBe(2);
    expect((await ctx.db.prepare(`SELECT body FROM messages WHERE body = ?`).get("Resend is down"))?.body).toBe("Resend is down");
    await ctx.db.prepare(`UPDATE users SET message_email_enabled = 1 WHERE email = 'dmartin@goselect.com'`).run();
  });

  it("lets each person turn the emails off, and view-as cannot change that", async () => {
    enableMail();
    await ctx.db.prepare(`UPDATE users SET message_email_enabled = 1`).run();
    const ada = await sessionCookie(adaSession());
    const mike = await sessionCookie(await mikeSession());
    const before = await meRoute(new Request("http://portal.test/api/me", { headers: headers(ada) }));
    expect((await before.json()).messageEmailEnabled).toBe(true);

    const calls: SentCall[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? ""), authorization: "" });
      return new Response(JSON.stringify({ id: "email_sent" }), { status: 200 });
    });

    const off = await setMessageEmail(
      new Request("http://portal.test/api/me/message-email", {
        method: "PATCH",
        headers: headers(ada, true),
        body: JSON.stringify({ enabled: false }),
      }),
    );
    expect(off.status).toBe(200);
    expect((await off.json()).messageEmailEnabled).toBe(false);

    const preview = await setMessageEmail(
      new Request("http://portal.test/api/me/message-email", {
        method: "PATCH",
        headers: headers(`${mike}; portal_view_as=regular:view`, true),
        body: JSON.stringify({ enabled: false }),
      }),
    );
    expect(preview.status).toBe(403);
    const mikeRow = await ctx.db.prepare(`SELECT message_email_enabled FROM users WHERE email = ?`).get("mgray@goselect.com");
    expect(Number(mikeRow?.message_email_enabled)).toBe(1);

    const mikePost = await postMessageRoute(
      new Request("http://portal.test/api/messages", {
        method: "POST",
        headers: headers(mike, true),
        body: JSON.stringify({ body: "Ada turned email off" }),
      }),
    );
    expect(mikePost.status).toBe(201);
    const recipients = sentMails(calls).map((mail) => mail.to[0]);
    expect(recipients).not.toContain("ada@emit.example");
    expect(recipients).not.toContain("mgray@goselect.com");
    expect(recipients).toContain("dmartin@goselect.com");
    expect(recipients).not.toContain("m.gray@emit.example");

    calls.length = 0;
    const on = await setMessageEmail(
      new Request("http://portal.test/api/me/message-email", {
        method: "PATCH",
        headers: headers(ada, true),
        body: JSON.stringify({ enabled: true }),
      }),
    );
    expect((await on.json()).messageEmailEnabled).toBe(true);
    const again = await postMessageRoute(
      new Request("http://portal.test/api/messages", {
        method: "POST",
        headers: headers(mike, true),
        body: JSON.stringify({ body: "Ada turned email back on" }),
      }),
    );
    expect(again.status).toBe(201);
    expect(sentMails(calls).map((mail) => mail.to[0])).toContain("ada@emit.example");
  });
});

describe("reply webhook", () => {
  async function mikeMailbox(): Promise<{ token: string; address: string; loadId: string }> {
    enableMail();
    await ctx.db.prepare(`UPDATE users SET message_email_enabled = 1, chat_enabled = 1 WHERE id = 'ada-1'`).run();
    const calls: SentCall[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const href = String(url);
      calls.push({ url: href, body: String(init?.body ?? ""), authorization: "" });
      if (href.includes("/emails/receiving/")) {
        const pending = received;
        return new Response(JSON.stringify(pending), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "email_sent" }), { status: 200 });
    });
    const load = (await ctx.db.prepare(`SELECT id FROM loads WHERE load_number = ?`).get("900196-1")) as { id: string };
    const ada = await sessionCookie(adaSession());
    const created = await postMessageRoute(
      new Request("http://portal.test/api/messages", {
        method: "POST",
        headers: headers(ada, true),
        body: JSON.stringify({ body: `Please confirm the dock. ${TAIL}`, loadId: load.id }),
      }),
    );
    expect(created.status).toBe(201);
    const mail = sentMails(calls).find((item) => item.to[0] === "mgray@goselect.com");
    const token = tokenFromAddress(mail?.reply_to ?? "", DOMAIN) ?? "";
    expect(token).toHaveLength(48);
    calls.length = 0;
    return { token, address: mail?.reply_to ?? "", loadId: load.id };
  }

  let received: { from: string; subject: string; text: string | null; html: string | null; headers: Record<string, string> } = {
    from: "mgray@goselect.com",
    subject: "Re: Portal message",
    text: "Dock 4 is open.",
    html: null,
    headers: {},
  };

  function webhook(address: string, from: string, emailId = `email-${randomUUID().slice(0, 12)}`) {
    received = { ...received, from };
    const payload = JSON.stringify({
      type: "email.received",
      data: {
        email_id: emailId,
        from,
        to: [address],
        subject: received.subject,
      },
    });
    const signed = sign(payload);
    return new Request("http://portal.test/api/integrations/message-reply", {
      method: "POST",
      headers: {
        "x-forwarded-for": `203.0.113.${Math.floor(Math.random() * 200) + 1}`,
        "svix-id": signed.id,
        "svix-timestamp": signed.timestamp,
        "svix-signature": signed.signature,
      },
      body: payload,
    });
  }

  it("posts the new reply as that user on the same load, and ignores a mismatched sender", async () => {
    const mailbox = await mikeMailbox();
    received = {
      from: "mgray@goselect.com",
      subject: "Re: Portal message from Ada",
      text: ["Dock 4 is open.", "", "On Tue, Dec 8, 2026 at 1:04 PM EMIT Portal <m.token@reply.emit-shipping.app> wrote:", `> Please confirm the dock. ${TAIL}`].join("\n"),
      html: null,
      headers: {},
    };
    const before = Number((await ctx.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get())?.n ?? 0);
    const posted = await messageReply(webhook(mailbox.address, "Mike Gray <mgray@goselect.com>"));
    expect(posted.status).toBe(200);
    expect((await posted.json()).outcome).toBe("posted");
    const row = await ctx.db.prepare(`SELECT body, author_email, author_side, load_id FROM messages ORDER BY seq DESC LIMIT 1`).get();
    expect(row?.body).toBe("Dock 4 is open.");
    expect(row?.author_email).toBe("mgray@goselect.com");
    expect(row?.author_side).toBe("select");
    expect(row?.load_id).toBe(mailbox.loadId);
    expect(String(row?.body)).not.toContain(TAIL);
    expect(Number((await ctx.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get())?.n ?? 0)).toBe(before + 1);

    const mismatch = await messageReply(webhook(mailbox.address, "ada@emit.example"));
    expect(mismatch.status).toBe(200);
    expect((await mismatch.json()).outcome).toBe("sender_mismatch");
    expect(Number((await ctx.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get())?.n ?? 0)).toBe(before + 1);
  });

  it("ignores auto-replies, empty quotes, carrier pay, duplicates, and a bad signature", async () => {
    const mailbox = await mikeMailbox();
    const before = Number((await ctx.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get())?.n ?? 0);

    received = {
      from: "mgray@goselect.com",
      subject: "Automatic reply: Out of Office",
      text: "I am away until Monday.",
      html: null,
      headers: { "auto-submitted": "auto-replied" },
    };
    const auto = await messageReply(webhook(mailbox.address, "mgray@goselect.com"));
    expect((await auto.json()).outcome).toBe("auto_reply");

    received = {
      from: "mgray@goselect.com",
      subject: "Re: Portal message",
      text: `On Tue, Dec 8, 2026 at 1:04 PM EMIT Portal <m.token@reply.emit-shipping.app> wrote:\n> ${TAIL}`,
      html: null,
      headers: {},
    };
    const empty = await messageReply(webhook(mailbox.address, "mgray@goselect.com"));
    expect((await empty.json()).outcome).toBe("empty");

    received = {
      from: "mgray@goselect.com",
      subject: "Re: Portal message",
      text: "The carrier pay is $500.",
      html: null,
      headers: {},
    };
    const blocked = await messageReply(webhook(mailbox.address, "mgray@goselect.com"));
    expect((await blocked.json()).outcome).toBe("rejected");
    const stored = JSON.stringify(await ctx.db.prepare(`SELECT body FROM messages`).all());
    expect(stored).not.toContain("carrier pay");

    received = {
      from: "mgray@goselect.com",
      subject: "Re: Portal message",
      text: null,
      html: `<p>Use dock 4.</p><blockquote>${TAIL}</blockquote>`,
      headers: {},
    };
    const htmlReply = await messageReply(webhook(mailbox.address, "mgray@goselect.com"));
    expect((await htmlReply.json()).outcome).toBe("posted");
    const htmlRow = await ctx.db.prepare(`SELECT body FROM messages ORDER BY seq DESC LIMIT 1`).get();
    expect(htmlRow?.body).toBe("Use dock 4.");

    const emailId = `email-${randomUUID().slice(0, 12)}`;
    received = { from: "mgray@goselect.com", subject: "Re: Portal message", text: "Second note from mail.", html: null, headers: {} };
    const first = await messageReply(webhook(mailbox.address, "mgray@goselect.com", emailId));
    expect((await first.json()).outcome).toBe("posted");
    const second = await messageReply(webhook(mailbox.address, "mgray@goselect.com", emailId));
    expect((await second.json()).outcome).toBe("duplicate");
    const copies = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE body = ?`).get("Second note from mail.");
    expect(Number(copies?.n)).toBe(1);

    const payload = JSON.stringify({
      type: "email.received",
      data: { email_id: `email-${randomUUID().slice(0, 12)}`, from: "mgray@goselect.com", to: [mailbox.address], subject: "Re:" },
    });
    const unsigned = await messageReply(
      new Request("http://portal.test/api/integrations/message-reply", {
        method: "POST",
        headers: { "x-forwarded-for": "198.51.100.8" },
        body: payload,
      }),
    );
    expect(unsigned.status).toBe(401);

    delete process.env.RESEND_WEBHOOK_SECRET;
    const missing = await messageReply(
      new Request("http://portal.test/api/integrations/message-reply", {
        method: "POST",
        headers: { "x-forwarded-for": "198.51.100.9", "svix-id": "msg_x", "svix-timestamp": "1", "svix-signature": "v1,aa" },
        body: payload,
      }),
    );
    expect(missing.status).toBe(401);
    expect(Number((await ctx.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get())?.n ?? 0)).toBeGreaterThan(before);
  });

  it("posts a reply that arrives on the BOL webhook and does not file it as a document", async () => {
    const mailbox = await mikeMailbox();
    process.env.INBOUND_EMAIL_WEBHOOK_SECRET = BOL_SECRET;
    const inboundBefore = Number((await ctx.db.prepare(`SELECT COUNT(*) AS n FROM inbound_emails`).get())?.n ?? 0);
    received = { from: "mgray@goselect.com", subject: "Re: Portal message", text: "Filed from the BOL webhook.", html: null, headers: {} };
    const emailId = `email-${randomUUID().slice(0, 12)}`;
    const payload = JSON.stringify({
      type: "email.received",
      data: { email_id: emailId, from: "mgray@goselect.com", to: [mailbox.address], subject: "Re: Portal message" },
    });
    const signed = sign(payload, BOL_SECRET_RAW);
    const response = await inboundEmail(
      new Request("http://portal.test/api/integrations/inbound-email", {
        method: "POST",
        headers: {
          "x-forwarded-for": "198.51.100.20",
          "svix-id": signed.id,
          "svix-timestamp": signed.timestamp,
          "svix-signature": signed.signature,
        },
        body: payload,
      }),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).outcome).toBe("posted");
    const row = await ctx.db.prepare(`SELECT body, author_email FROM messages WHERE body = ?`).get("Filed from the BOL webhook.");
    expect(row?.author_email).toBe("mgray@goselect.com");
    expect(Number((await ctx.db.prepare(`SELECT COUNT(*) AS n FROM inbound_emails`).get())?.n ?? 0)).toBe(inboundBefore);
  });

  it("does not post when chat is off, and still posts for someone who opted out of email", async () => {
    const mailbox = await mikeMailbox();
    await ctx.db.prepare(`UPDATE users SET chat_enabled = 0 WHERE id = 'ada-1'`).run();
    const adaAddress = (await ctx.db.prepare(`SELECT token FROM message_reply_tokens WHERE user_id = 'ada-1' ORDER BY created_at DESC LIMIT 1`).get()) as { token: string };
    const adaMailbox = `m.${adaAddress.token}@${DOMAIN}`;
    received = { from: "ada@emit.example", subject: "Re: Portal message", text: "Chat is off so this stays out.", html: null, headers: {} };
    const blocked = await messageReply(webhook(adaMailbox, "ada@emit.example"));
    expect((await blocked.json()).outcome).toBe("not_allowed");
    expect(await ctx.db.prepare(`SELECT id FROM messages WHERE body = ?`).get("Chat is off so this stays out.")).toBeUndefined();

    await ctx.db.prepare(`UPDATE users SET message_email_enabled = 0 WHERE email = 'mgray@goselect.com'`).run();
    received = { from: "mgray@goselect.com", subject: "Re: Portal message", text: "I turned email off but this reply should post.", html: null, headers: {} };
    const posted = await messageReply(webhook(mailbox.address, "mgray@goselect.com"));
    expect((await posted.json()).outcome).toBe("posted");
    const row = await ctx.db.prepare(`SELECT author_email FROM messages WHERE body = ?`).get("I turned email off but this reply should post.");
    expect(row?.author_email).toBe("mgray@goselect.com");
    await ctx.db.prepare(`UPDATE users SET chat_enabled = 1 WHERE id = 'ada-1'`).run();
    await ctx.db.prepare(`UPDATE users SET message_email_enabled = 1 WHERE email = 'mgray@goselect.com'`).run();
  });
});
