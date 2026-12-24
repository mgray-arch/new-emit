import { randomBytes, randomUUID } from "node:crypto";
import type { PortalContext } from "@/lib/db";
import { PortalError } from "@/lib/http";
import { messageLoadLine, messagePreview, messageThreadUrl, notifySelectOfEmitMessage, type MessageNotice } from "@/lib/message-notify";
import type { MessageView } from "@/lib/message-types";
import { OPEN_LOAD_SQL } from "@/lib/orders";
import { findUserById } from "@/lib/passwords";
import type { Session } from "@/lib/types";
import { chatEnabledFor } from "@/lib/users";

/** Resend send API. The key stays in the Authorization header and is never logged. */
const SEND_API = "https://api.resend.com/emails";
const RECEIVING_API = "https://api.resend.com/emails/receiving";

const REPLY_LIMIT = 60;
const REPLY_WINDOW_MS = 60 * 1000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TOKEN = /^[a-f0-9]{48}$/;
const PROVIDER_ID = /^[A-Za-z0-9_-]{8,80}$/;

/** Plain-text markers. A reply above the first line, or below the last line, is the new note. */
export const REPLY_START = "Reply above this line to add your note to the portal.";
export const REPLY_END = "End of EMIT portal message.";

const FOOTER = "You are receiving this because you use Messages. Turn these emails off on your Account page.";

type Env = Record<string, string | undefined>;

export interface MessageMailConfig {
  apiKey: string;
  replyDomain: string;
  fromName: string;
}

interface RecipientRow {
  id: string;
  email: string;
  role: string;
  active: number | null;
  chat_enabled: number | null;
  message_email_enabled: number | null;
}

export interface MessageEmailUser {
  id: string;
  email: string;
  role: string;
  active: number | null;
  chatEnabled: number | null;
  messageEmailEnabled: number | null;
}

export interface OutboundMessage {
  authorId: string;
  authorName: string;
  authorEmail: string;
  body: string;
  loadId: string | null;
  loadNumber: string | null;
  salesOrderNumber: string | null;
}

interface SentMail {
  to: string;
  from: string;
  replyTo: string;
  subject: string;
  text: string;
}

type PostMessage = (
  ctx: PortalContext,
  session: Session,
  input: { body: string; loadId?: string | null; notify?: boolean },
) => Promise<MessageView>;

export interface ReplyHandleResult {
  status: number;
  body: Record<string, unknown>;
}

let unconfiguredWarned = false;
let receiveUnconfiguredWarned = false;

function warnUnconfigured(): void {
  if (unconfiguredWarned) return;
  unconfiguredWarned = true;
  console.warn("Message email is not configured. Set RESEND_API_KEY and MESSAGE_EMAIL_FROM.");
}

function warnReceiveUnconfigured(): void {
  if (receiveUnconfiguredWarned) return;
  receiveUnconfiguredWarned = true;
  console.warn("A message reply arrived, but MESSAGE_EMAIL_FROM or RESEND_API_KEY is not set.");
}

/** Mailbox only, lowercased. Display names are dropped. */
export function mailboxAddress(from: string): string {
  const trimmed = from.trim();
  const angle = trimmed.match(/<([^<>\s]+@[^<>\s]+)>/);
  const raw = (angle?.[1] ?? trimmed).trim().toLowerCase();
  if (!EMAIL.test(raw)) return "";
  return raw.slice(0, 200);
}

function isDomain(value: string): boolean {
  return DOMAIN.test(value);
}

function domainOf(from: string): string | null {
  const domain = mailboxAddress(from).split("@")[1] ?? "";
  return isDomain(domain) ? domain : null;
}

function displayName(from: string): string {
  const named = from.match(/^\s*([^<]+?)\s*</);
  const name = named?.[1]?.replace(/^"|"$/g, "").replace(/[<>"\r\n]/g, "").trim() ?? "";
  return name.slice(0, 80) || "EMIT Portal";
}

/**
 * Domain that receives replies. MESSAGE_REPLY_DOMAIN wins.
 * Otherwise the domain of MESSAGE_EMAIL_FROM is used, so one address is enough.
 */
export function messageReplyDomain(env: Env = process.env): string | null {
  const explicit = env.MESSAGE_REPLY_DOMAIN?.trim().toLowerCase().replace(/\.$/, "") ?? "";
  if (isDomain(explicit)) return explicit;
  const from = env.MESSAGE_EMAIL_FROM?.trim() ?? "";
  if (/[\r\n]/.test(from)) return null;
  return domainOf(from);
}

export function resendApiKey(env: Env = process.env): string | null {
  const key = env.RESEND_API_KEY?.trim() ?? "";
  if (key.length < 16 || /[\r\n]/.test(key)) return null;
  return key;
}

/** Present only when a message email can actually be sent. */
export function messageMailConfig(env: Env = process.env): MessageMailConfig | null {
  const apiKey = resendApiKey(env);
  const replyDomain = messageReplyDomain(env);
  const from = env.MESSAGE_EMAIL_FROM?.trim() ?? "";
  if (!apiKey || !replyDomain || !from || /[\r\n]/.test(from) || !domainOf(from)) return null;
  return { apiKey, replyDomain, fromName: displayName(from) };
}

export function replyAddress(token: string, domain: string): string {
  return `m.${token}@${domain}`;
}

/** Token local-part on any domain. Used to keep reply mail out of the BOL filer. */
export function looksLikeReplyAddress(address: string): boolean {
  const local = mailboxAddress(address).split("@")[0] ?? "";
  return /^m\.[a-f0-9]{48}$/.test(local);
}

export function tokenFromAddress(address: string, domain: string): string | null {
  const email = mailboxAddress(address);
  const suffix = `@${domain.toLowerCase()}`;
  if (!email.endsWith(suffix)) return null;
  const local = email.slice(0, -suffix.length);
  const match = /^m\.([a-f0-9]{48})$/.exec(local);
  const token = match?.[1] ?? "";
  return TOKEN.test(token) ? token : null;
}

function asAddresses(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function receivedData(event: unknown): Record<string, unknown> | null {
  if (!event || typeof event !== "object") return null;
  const record = event as { type?: unknown; data?: unknown };
  if (record.type !== "email.received") return null;
  if (!record.data || typeof record.data !== "object") return null;
  return record.data as Record<string, unknown>;
}

export function addressesFromEvent(event: unknown): string[] {
  const data = receivedData(event);
  if (!data) return [];
  return [
    ...asAddresses(data.to),
    ...asAddresses(data.cc),
    ...asAddresses(data.bcc),
    ...asAddresses(data.received_for),
  ];
}

/** True when this webhook is a portal reply, including before the reply domain is configured. */
export function eventHasReplyAddress(event: unknown, env: Env = process.env): boolean {
  const addresses = addressesFromEvent(event);
  if (!addresses.some(looksLikeReplyAddress)) return false;
  const domain = messageReplyDomain(env);
  if (!domain) return true;
  return addresses.some((address) => tokenFromAddress(address, domain) !== null);
}

function tokensIn(addresses: string[], domain: string): string[] {
  const found: string[] = [];
  for (const address of addresses) {
    const token = tokenFromAddress(address, domain);
    if (token && !found.includes(token)) found.push(token);
  }
  return found;
}

/**
 * Who should get a copy. On by default. The author is skipped.
 * Select staff can read Messages even when the EMIT chat flag is off.
 * An EMIT user only gets mail when Select has turned chat on for them.
 */
export function wantsMessageEmail(user: MessageEmailUser, author: { id: string; email: string }): boolean {
  if (Number(user.active ?? 1) === 0) return false;
  if (Number(user.messageEmailEnabled ?? 1) === 0) return false;
  const email = mailboxAddress(user.email);
  if (!email) return false;
  if (user.id === author.id) return false;
  if (email === mailboxAddress(author.email)) return false;
  if (user.role === "admin") return true;
  return Number(user.chatEnabled ?? 0) === 1;
}

export function messageEmailSubject(authorName: string, loadNumber: string | null): string {
  const who = authorName.replace(/[\r\n]/g, " ").trim().slice(0, 80) || "Someone";
  const subject = loadNumber ? `Portal message from ${who} · Load ${loadNumber}` : `Portal message from ${who}`;
  return subject.replace(/[\r\n]/g, " ").slice(0, 180);
}

export function messageEmailText(input: {
  authorName: string;
  authorEmail: string;
  body: string;
  loadLine: string;
  threadUrl: string;
}): string {
  return [
    REPLY_START,
    "",
    `${input.authorName} (${input.authorEmail}) posted in the EMIT portal.`,
    input.loadLine,
    input.threadUrl,
    "",
    input.body,
    "",
    REPLY_END,
    FOOTER,
  ].join("\n");
}

function threadLink(loadId: string | null, env: Env): string {
  const base = messageThreadUrl(env);
  if (!loadId) return base;
  const join = base.includes("?") ? "&" : "?";
  return `${base}${join}load=${encodeURIComponent(loadId)}`;
}

function formatFrom(name: string, mailbox: string): string {
  const clean = name.replace(/[<>"\r\n]/g, "").trim().slice(0, 80) || "EMIT Portal";
  return `${clean} <${mailbox}>`;
}

function isUniqueError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE|constraint failed/i.test(message);
}

async function insertToken(ctx: PortalContext, userId: string, loadId: string | null): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = randomBytes(24).toString("hex");
    try {
      await ctx.db
        .prepare(`INSERT INTO message_reply_tokens (token, user_id, load_id, created_at) VALUES (?, ?, ?, ?)`)
        .run(token, userId, loadId, ctx.now().toISOString());
      return token;
    } catch (error) {
      if (!isUniqueError(error) || attempt === 1) throw error;
    }
  }
  throw new Error("Could not save a reply address");
}

async function postToResend(config: MessageMailConfig, mail: SentMail, fetchImpl: typeof fetch): Promise<boolean> {
  const payload = JSON.stringify({
    from: mail.from,
    to: [mail.to],
    subject: mail.subject,
    text: mail.text,
    reply_to: mail.replyTo,
    headers: {
      "Auto-Submitted": "auto-generated",
      "X-Auto-Response-Suppress": "All",
      Precedence: "auto",
    },
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetchImpl(SEND_API, {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": mail.replyTo,
        },
        body: payload,
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return true;
      if (response.status !== 429 && response.status < 500) {
        console.error(`Message email was not sent (${response.status}).`);
        return false;
      }
      if (attempt === 1) console.error(`Message email was not sent (${response.status}).`);
    } catch (error) {
      if (attempt === 1) console.error("Message email was not sent.", error instanceof Error ? error.message : "error");
    }
  }
  return false;
}

async function deliver(ctx: PortalContext, message: OutboundMessage, fetchImpl: typeof fetch, env: Env): Promise<void> {
  const config = messageMailConfig(env);
  if (!config) {
    warnUnconfigured();
    return;
  }
  const rows = (await ctx.db
    .prepare(
      `SELECT id, email, role, active, chat_enabled, message_email_enabled
       FROM users`,
    )
    .all()) as unknown as RecipientRow[];
  const author = { id: message.authorId, email: message.authorEmail };
  const seen = new Set<string>();
  const recipients: RecipientRow[] = [];
  for (const row of rows) {
    const user: MessageEmailUser = {
      id: row.id,
      email: row.email,
      role: row.role,
      active: row.active,
      chatEnabled: row.chat_enabled,
      messageEmailEnabled: row.message_email_enabled,
    };
    if (!wantsMessageEmail(user, author)) continue;
    const email = mailboxAddress(row.email);
    if (email.endsWith(`@${config.replyDomain}`)) continue;
    if (seen.has(email)) continue;
    seen.add(email);
    recipients.push(row);
  }
  if (!recipients.length) return;

  const loadLine = messageLoadLine({
    loadNumber: message.loadNumber,
    salesOrderNumber: message.salesOrderNumber,
  } satisfies Pick<MessageNotice, "loadNumber" | "salesOrderNumber">);
  const text = messageEmailText({
    authorName: message.authorName,
    authorEmail: message.authorEmail,
    body: message.body,
    loadLine,
    threadUrl: threadLink(message.loadId, env),
  });
  const subject = messageEmailSubject(message.authorName, message.loadNumber);

  for (const recipient of recipients) {
    try {
      const token = await insertToken(ctx, recipient.id, message.loadId);
      const mailbox = replyAddress(token, config.replyDomain);
      await postToResend(
        config,
        {
          to: mailboxAddress(recipient.email),
          from: formatFrom(config.fromName, mailbox),
          replyTo: mailbox,
          subject,
          text,
        },
        fetchImpl,
      );
    } catch (error) {
      console.error("Message email was not sent.", error instanceof Error ? error.message : "error");
    }
  }
}

/**
 * One email per other person who can read Messages and has not opted out.
 * A missing key or from-address logs once and does not fail the portal message.
 */
export async function deliverMessageEmails(
  ctx: PortalContext,
  message: OutboundMessage,
  fetchImpl: typeof fetch = fetch,
  env: Env = process.env,
): Promise<void> {
  try {
    await deliver(ctx, message, fetchImpl, env);
  } catch (error) {
    console.error("Message email failed.", error instanceof Error ? error.message : "error");
  }
}

export async function messageEmailEnabledFor(ctx: PortalContext, userId: string): Promise<boolean> {
  const row = await ctx.db.prepare(`SELECT message_email_enabled FROM users WHERE id = ?`).get(userId);
  if (!row) return true;
  return Number(row.message_email_enabled ?? 1) !== 0;
}

export async function setMessageEmailEnabled(ctx: PortalContext, userId: string, enabled: boolean): Promise<boolean> {
  const result = await ctx.db.prepare(`UPDATE users SET message_email_enabled = ? WHERE id = ?`).run(enabled ? 1 : 0, userId);
  if (!result.changes) throw new PortalError("Account not found", 404);
  return enabled;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, digits: string) => {
      const code = Number(digits);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    });
}

/** Enough for a reply. Quoted blocks and Gmail's quote wrapper are dropped before the tags. */
export function htmlToText(html: string): string {
  const cut = html.slice(0, 100_000);
  const withoutQuotes = cut
    .replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/gi, "\n")
    .replace(/<div\b[^>]*gmail_quote[^>]*>[\s\S]*$/i, "\n")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  const text = withoutQuotes
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h\d|li|table)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeHtml(text);
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function isOnWroteLine(line: string): boolean {
  const trimmed = line.trim();
  if (!/^on .+wrote:\s*$/i.test(trimmed)) return false;
  return /@/.test(trimmed) || /\d/.test(trimmed);
}

function quoteStarts(lines: string[], index: number): boolean {
  const trimmed = lines[index]?.trim() ?? "";
  if (!trimmed) return false;
  if (isOnWroteLine(trimmed)) return true;
  if (/^on .+/i.test(trimmed) && (/@/.test(trimmed) || /\d/.test(trimmed))) {
    const next = lines[index + 1]?.trim() ?? "";
    if (/wrote:\s*$/i.test(next)) return true;
  }
  if (/^[-_=]{2,}\s*original message\s*[-_=]{2,}$/i.test(trimmed)) return true;
  if (/^[-_=]{2,}\s*forwarded message\s*[-_=]{2,}$/i.test(trimmed)) return true;
  if (/^begin forwarded message:?$/i.test(trimmed)) return true;
  if (/^_{8,}$/.test(trimmed)) return true;
  if (/^from:\s+\S+/i.test(trimmed)) {
    const window = lines.slice(index, index + 6).map((line) => line.trim());
    if (window.some((line) => /^sent:\s+\S/i.test(line) || /^date:\s+\S/i.test(line))) return true;
  }
  return false;
}

const MOBILE_SIGNATURE =
  /^(sent from my (iphone|ipad|android|galaxy|mobile|pixel)\b.*|get outlook for (ios|android)\b.*|sent from outlook\b.*|sent from mail for \w+.*)$/i;

function stripQuotesAndSignature(input: string): string {
  const lines = normalizeNewlines(input).split("\n");
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (quoteStarts(lines, index)) break;
    if (trimmed.startsWith(">")) continue;
    if (trimmed === "--" || trimmed === "-- ") break;
    kept.push(line);
  }
  while (kept.length) {
    const last = kept[kept.length - 1]?.trim() ?? "";
    if (!last || MOBILE_SIGNATURE.test(last)) kept.pop();
    else break;
  }
  return kept.join("\n");
}

function dropBoilerplate(input: string): string {
  return input
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      if (trimmed === REPLY_START || trimmed === REPLY_END) return false;
      if (/turn these emails off on your account page/i.test(trimmed)) return false;
      if (/you are receiving this because you use messages/i.test(trimmed)) return false;
      if (/\([^)\n]+@[^)\n]+\) posted in the emit portal\.?$/i.test(trimmed)) return false;
      return true;
    })
    .join("\n");
}

/** The new reply only. Quoted history, the portal footer, and a trailing signature are removed. */
export function extractReplyText(raw: string): string {
  const text = normalizeNewlines(raw).slice(0, 100_000);
  const lower = text.toLowerCase();
  const start = lower.indexOf(REPLY_START.toLowerCase());
  const end = lower.indexOf(REPLY_END.toLowerCase());
  let chunk = text;
  if (start >= 0 && end > start) {
    const above = text.slice(0, start);
    const below = text.slice(end + REPLY_END.length);
    chunk = `${above}\n${below}`;
  } else if (start >= 0 && text.slice(0, start).trim()) {
    chunk = text.slice(0, start);
  }
  return dropBoilerplate(stripQuotesAndSignature(chunk))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function lowerHeaders(headers: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [key, value] of Object.entries(headers)) {
    const text = typeof value === "string" ? value.trim() : Array.isArray(value) ? value.filter((item) => typeof item === "string").join(", ").trim() : "";
    if (text) out[key.toLowerCase()] = text;
  }
  return out;
}

/** Auto-replies and out-of-office notes are not posted. A normal reply has no Auto-Submitted header. */
export function isAutomaticReply(input: { subject?: string | null; headers?: Record<string, unknown> | null }): boolean {
  const headers = lowerHeaders(input.headers);
  const auto = (headers["auto-submitted"] ?? "").toLowerCase();
  if (auto && auto !== "no") return true;
  const precedence = (headers.precedence ?? "").toLowerCase();
  if (precedence === "auto" || precedence === "bulk" || precedence === "list" || precedence === "junk") return true;
  if (headers["x-autoreply"] || headers["x-autorespond"]) return true;
  const subject = (input.subject ?? "").trim();
  return /^(auto:|automatic reply\b|out of office\b|out-of-office\b|undeliverable\b|delivery status notification\b|mail delivery (failed|subsystem)\b)/i.test(
    subject,
  );
}

function providerIdOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return PROVIDER_ID.test(trimmed) ? trimmed : null;
}

function textField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface ReceivedMail {
  from: string;
  subject: string;
  text: string;
  headers: Record<string, unknown> | null;
}

async function fetchReceived(emailId: string, apiKey: string, fetchImpl: typeof fetch): Promise<ReceivedMail | null> {
  const response = await fetchImpl(`${RECEIVING_API}/${emailId}`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) return null;
  const payload = (await response.json()) as Record<string, unknown>;
  const text = typeof payload.text === "string" ? payload.text : "";
  const html = typeof payload.html === "string" ? payload.html : "";
  const headers = payload.headers && typeof payload.headers === "object" ? (payload.headers as Record<string, unknown>) : null;
  const headerFrom = headers ? textField(headers.from ?? headers.From) : "";
  return {
    from: textField(payload.from) || headerFrom,
    subject: textField(payload.subject),
    text: text.trim() ? text : htmlToText(html),
    headers,
  };
}

async function claimReceipt(ctx: PortalContext, providerId: string): Promise<boolean> {
  try {
    await ctx.db
      .prepare(
        `INSERT INTO message_reply_receipts (provider_id, token, user_id, outcome, created_at)
         VALUES (?, '', '', 'processing', ?)`,
      )
      .run(providerId, ctx.now().toISOString());
    return true;
  } catch (error) {
    if (isUniqueError(error)) return false;
    throw error;
  }
}

async function finishReceipt(ctx: PortalContext, providerId: string, outcome: string, token: string, userId: string): Promise<void> {
  await ctx.db
    .prepare(`UPDATE message_reply_receipts SET outcome = ?, token = ?, user_id = ? WHERE provider_id = ?`)
    .run(outcome, token, userId, providerId);
}

async function releaseReceipt(ctx: PortalContext, providerId: string): Promise<void> {
  await ctx.db.prepare(`DELETE FROM message_reply_receipts WHERE provider_id = ? AND outcome = 'processing'`).run(providerId);
}

async function liveLoadId(ctx: PortalContext, loadId: string | null): Promise<string | null> {
  if (!loadId) return null;
  const row = await ctx.db.prepare(`SELECT id FROM loads WHERE id = ? AND ${OPEN_LOAD_SQL}`).get(loadId);
  return row ? String(row.id) : null;
}

function ignored(outcome: string, status = 200): ReplyHandleResult {
  return { status, body: { ok: true, outcome } };
}

/**
 * Turn a verified email.received event into a portal message.
 * The caller checks the webhook signature first.
 * The sender must be the user the reply address was minted for.
 */
export async function receiveMessageReply(
  ctx: PortalContext,
  input: { event: unknown; fetchImpl?: typeof fetch; env?: Env },
  post: PostMessage,
): Promise<ReplyHandleResult> {
  const env = input.env ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;
  if (!input.event || typeof input.event !== "object") return { status: 400, body: { error: "Invalid payload" } };
  const record = input.event as { type?: unknown };
  if (record.type !== "email.received") return { status: 200, body: { ok: true, ignored: true } };
  const data = receivedData(input.event);
  if (!data) return { status: 400, body: { error: "Invalid payload" } };
  const providerId = providerIdOf(data.email_id);
  if (!providerId) return { status: 400, body: { error: "Invalid payload" } };

  const domain = messageReplyDomain(env);
  const apiKey = resendApiKey(env);
  const addresses = addressesFromEvent(input.event);
  const tokens = domain ? tokensIn(addresses, domain) : [];
  if (!tokens.length) {
    if (addresses.some(looksLikeReplyAddress) && !domain) {
      warnReceiveUnconfigured();
      return { status: 503, body: { error: "Message email is not configured." } };
    }
    return { status: 200, body: { ok: true, ignored: true } };
  }
  if (!apiKey || !domain) {
    warnReceiveUnconfigured();
    return { status: 503, body: { error: "Message email is not configured." } };
  }

  const existing = await ctx.db.prepare(`SELECT outcome, created_at FROM message_reply_receipts WHERE provider_id = ?`).get(providerId);
  if (existing && String(existing.outcome) !== "processing") return ignored("duplicate");
  if (existing && String(existing.outcome) === "processing") {
    const created = Date.parse(String(existing.created_at ?? ""));
    const stillWorking = Number.isFinite(created) && ctx.now().getTime() - created < 60_000;
    if (stillWorking) return { status: 503, body: { error: "Message reply is still being saved." } };
    await ctx.db.prepare(`DELETE FROM message_reply_receipts WHERE provider_id = ? AND outcome = 'processing'`).run(providerId);
  }
  const claimed = await claimReceipt(ctx, providerId);
  if (!claimed) return ignored("duplicate");

  let mail: ReceivedMail | null = null;
  try {
    mail = await fetchReceived(providerId, apiKey, fetchImpl);
  } catch (error) {
    await releaseReceipt(ctx, providerId);
    console.error("Message reply could not be read.", error instanceof Error ? error.message : "error");
    return { status: 502, body: { error: "The mail provider did not return the message." } };
  }
  if (!mail) {
    await releaseReceipt(ctx, providerId);
    console.error("Message reply could not be read.");
    return { status: 502, body: { error: "The mail provider did not return the message." } };
  }

  const webhookFrom = mailboxAddress(textField(data.from));
  const fetchedFrom = mailboxAddress(mail.from);
  const subject = mail.subject || textField(data.subject);
  if (isAutomaticReply({ subject, headers: mail.headers })) {
    await finishReceipt(ctx, providerId, "auto_reply", tokens[0] ?? "", "");
    return ignored("auto_reply");
  }

  let matched: { token: string; userId: string; loadId: string | null } | null = null;
  let sawRow = false;
  let senderMismatch = false;
  for (const token of tokens) {
    const row = await ctx.db.prepare(`SELECT token, user_id, load_id FROM message_reply_tokens WHERE token = ?`).get(token);
    if (!row) continue;
    sawRow = true;
    const user = await findUserById(ctx, String(row.user_id));
    if (!user) continue;
    const userEmail = mailboxAddress(user.email);
    const senderOk = Boolean(userEmail) && fetchedFrom === userEmail && (!webhookFrom || webhookFrom === userEmail);
    if (!senderOk) {
      senderMismatch = true;
      continue;
    }
    const allowed = Number(user.active) !== 0 && (await chatEnabledFor(ctx, { userId: user.id, role: user.role }));
    if (!allowed) {
      await finishReceipt(ctx, providerId, "not_allowed", token, user.id);
      return ignored("not_allowed");
    }
    matched = { token, userId: user.id, loadId: row.load_id == null ? null : String(row.load_id) };
    break;
  }
  if (!matched) {
    const outcome = !sawRow ? "unknown_token" : senderMismatch ? "sender_mismatch" : "not_allowed";
    await finishReceipt(ctx, providerId, outcome, tokens[0] ?? "", "");
    return ignored(outcome);
  }

  const reply = extractReplyText(mail.text);
  if (!reply) {
    await finishReceipt(ctx, providerId, "empty", matched.token, matched.userId);
    return ignored("empty");
  }

  const user = await findUserById(ctx, matched.userId);
  if (!user) {
    await finishReceipt(ctx, providerId, "not_allowed", matched.token, matched.userId);
    return ignored("not_allowed");
  }
  const session: Session = {
    userId: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    permission: user.permission ?? null,
    profile: user.profile ?? null,
    passwordEpoch: Number(user.password_epoch ?? 0),
  };
  let saved: MessageView;
  try {
    saved = await post(ctx, session, { body: reply, loadId: await liveLoadId(ctx, matched.loadId), notify: false });
  } catch (error) {
    if (error instanceof PortalError) {
      const outcome = error.status === 403 ? "not_allowed" : "rejected";
      await finishReceipt(ctx, providerId, outcome, matched.token, matched.userId);
      return ignored(outcome);
    }
    await releaseReceipt(ctx, providerId);
    throw error;
  }
  await finishReceipt(ctx, providerId, "posted", matched.token, matched.userId);
  await deliverMessageEmails(ctx, {
    authorId: session.userId,
    authorName: saved.authorName,
    authorEmail: saved.authorEmail,
    body: saved.body,
    loadId: saved.load?.id ?? null,
    loadNumber: saved.load?.loadNumber ?? null,
    salesOrderNumber: saved.load?.salesOrderNumber ?? null,
  });
  if (saved.side === "emit") {
    await notifySelectOfEmitMessage({
      authorName: saved.authorName,
      authorEmail: saved.authorEmail,
      loadNumber: saved.load?.loadNumber ?? null,
      salesOrderNumber: saved.load?.salesOrderNumber ?? null,
      preview: messagePreview(saved.body),
      threadUrl: messageThreadUrl(),
    });
  }
  return ignored("posted");
}

export async function consumeMessageReply(
  ctx: PortalContext,
  ip: string,
): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
  const bucket = `message-reply:${ip.slice(0, 80) || "unknown"}`;
  const start = new Date(ctx.now().getTime() - REPLY_WINDOW_MS).toISOString();
  const row = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM login_attempts WHERE bucket = ? AND created_at >= ?`).get(bucket, start);
  if (Number(row?.n ?? 0) >= REPLY_LIMIT) {
    return { allowed: false, retryAfterSeconds: Math.ceil(REPLY_WINDOW_MS / 1000) };
  }
  await ctx.db.prepare(`INSERT INTO login_attempts (id, bucket, created_at) VALUES (?, ?, ?)`).run(randomUUID(), bucket, ctx.now().toISOString());
  await ctx.db.prepare(`DELETE FROM login_attempts WHERE bucket = ? AND created_at < ?`).run(bucket, start);
  return { allowed: true };
}
