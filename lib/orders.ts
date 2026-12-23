import { bolPrintState } from "@/lib/bol-prints";
import { costHistoryText, parseCustomerCost } from "@/lib/cost";
import { normalizeCarrierMc, normalizeCarrierName, normalizeDriverName } from "@/lib/carrier";
import { recordCarrierAssignment } from "@/lib/carrier-notice";
import {
  joinSalesOrders,
  parseLegacySalesOrders,
  resolveSalesOrders,
  SALES_ORDER_MATCH_SQL,
  salesOrderLineErrors,
  salesOrderMatchArgs,
  storedSalesOrders,
  type SalesOrderLine,
} from "@/lib/sales-orders";
import { nextSuffix } from "@/lib/so-suffix";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SqlArg } from "@/lib/db";
import type { PortalContext } from "@/lib/db";
import { CUSTOMER_LOAD_COLUMNS, withTransaction } from "@/lib/db";
import { buildStatusLabel, parseAuditEvents, parseOrderNotices, parseStageEvents, stageHistoryText } from "@/lib/build-status";
import { parseTrackingEvents } from "@/lib/tracking-link";
import { serializeCustomerOrder, trackingUrlFor } from "@/lib/customer-view";
import { addDaysISO, denverDate, weekRange } from "@/lib/dates";
import { LOAD_TABS, type LoadTab, type LoadTabCounts } from "@/lib/load-list";
import { listCustomerDocuments } from "@/lib/documents";
import { PortalError } from "@/lib/http";
import type { AuditEvent, CustomerOrder, PortalStatus, Session, StageEvent, TimelineEvent, TrackingStage } from "@/lib/types";
import {
  STAGE_LABEL,
  TRACKING_STAGES,
  canAddLoads,
  canEditLoad,
  canMarkDelivered,
  canSeePricing,
  isShippedStatus,
  normalizePortalStatus,
  type Stop,
} from "@/lib/types";
import { syncStopLocations } from "@/lib/locations";
import { assignLoadOwner, type LoadOwner } from "@/lib/load-owner";
import { loadBuilderNotice, notifyNewLoad, notifyReadyToShip } from "@/lib/slack-new-load";
import { formatEnteredBy } from "@/lib/entered-by";
import { legacyStops, resolvedRoute } from "@/lib/stops";
import type { OrderInput, OrderPatch } from "@/lib/validate";

export interface OrderFilter {
  q?: string;
  status?: PortalStatus | null;
  shipFrom?: string | null;
  shipTo?: string | null;
  page?: number;
  pageSize?: number;
  receiverCompany?: string | null;
  /** Pickup yard company, matched to the origin. */
  pickup?: string | null;
  tab?: LoadTab | "legacy_shipped" | null;
  /**
   * Unused. Status tabs are the same for every viewer. Needs Attention stays a
   * marker on the card, not its own list.
   */
  includeAttention?: boolean;
  /**
   * Loads list and CSV. Soonest ship date first, with shipped and later loads at the bottom.
   * Other callers keep created time.
   */
  grouped?: boolean;
  /** Internal. The CSV export asks for every matching row. */
  exportAll?: boolean;
  /** Limit the list to these load ids. An empty list matches nothing. */
  ids?: string[] | null;
  /** Skip the tab filter so a carrier-update list can include every list. */
  acrossTabs?: boolean;
}

export interface OrderPage {
  orders: CustomerOrder[];
  total: number;
  page: number;
  pageSize: number;
}

export interface OrderStats {
  total: number;
  being_prepared: number;
  ready_to_ship: number;
  in_transit: number;
  delivered: number;
  cancelled: number;
  /** In Transit plus Delivered. Older callers that counted Shipped still see both. */
  shipped: number;
}

interface LoadRow {
  id: string;
  sales_order_number: string;
  load_number: string | null;
  portal_status: string;
  tracking_stage: string;
  timeline_json: string;
  origin_json: string;
  destination_json: string;
  stops_json: string | null;
  sales_orders_json?: string | null;
  truck_type: string | null;
  transit: string | null;
  ship_date: string | null;
  ship_time: string | null;
  must_deliver_date: string | null;
  truck_eta: string | null;
  latest_eta: string | null;
  tracking_token: string;
  tracking_link: string | null;
  customer_cost_cents: number | null;
  rate_reason: string | null;
  comments: string;
  created_by: string;
  entered_by_name: string | null;
  entered_by_email: string | null;
  owner: string | null;
  owner_needs_check: number | null;
  created_at: string;
  updated_at: string;
  pending_review_count: number;
  attachment_count: number;
  bol_count: number;
  sam_build_status: string | null;
  sam_build_error: string | null;
  sam_build_at: string | null;
  carrier_name: string | null;
  carrier_mc: string | null;
  driver_name: string | null;
  slack_notified_at: string | null;
  carrier_notice_log: string | null;
  stage_log: string | null;
  tracking_event_log: string | null;
  audit_log: string | null;
}

/** A load still shown in the portal. Soft-deleted rows stay in the table. */
export const OPEN_LOAD_SQL = `(deleted_at IS NULL OR trim(deleted_at) = '')`;

const LIST_SQL_HEAD = `
SELECT ${CUSTOMER_LOAD_COLUMNS},
  (SELECT COUNT(*) FROM customer_documents d WHERE d.load_id = loads.id AND d.kind = 'attachment') AS attachment_count,
  (SELECT COUNT(*) FROM customer_documents d WHERE d.load_id = loads.id AND d.kind = 'bol') AS bol_count
FROM loads
`;

export function likeContains(query: string): string {
  return `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function parseJsonColumn(value: unknown): unknown {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function placeFromColumn(value: unknown): { company: string; address1: string; city: string; state: string; postalCode: string; country: string } {
  const parsed = parseJsonColumn(value);
  const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  const text = (key: string) => (typeof record[key] === "string" ? record[key] : "");
  return {
    company: text("company"),
    address1: text("address1"),
    city: text("city"),
    state: text("state"),
    postalCode: text("postalCode"),
    country: text("country") || "US",
  };
}

async function rowToOrder(ctx: PortalContext, row: LoadRow, withDocuments: boolean): Promise<CustomerOrder> {
  const stops = parseStops(row);
  const salesOrders = storedSalesOrders(row.sales_orders_json, row.sales_order_number, stops);
  const order = serializeCustomerOrder({
    id: row.id,
    salesOrderNumber: salesOrders.length ? joinSalesOrders(salesOrders) : row.sales_order_number,
    salesOrders,
    loadNumber: row.load_number,
    portalStatus: row.portal_status,
    trackingStage: row.tracking_stage,
    timeline: parseJsonColumn(row.timeline_json) ?? [],
    origin: placeFromColumn(row.origin_json),
    destination: placeFromColumn(row.destination_json),
    stops,
    truckType: row.truck_type,
    transit: row.transit,
    shipDate: row.ship_date,
    shipTime: row.ship_time,
    mustDeliverDate: row.must_deliver_date,
    truckEta: row.truck_eta,
    latestEta: row.latest_eta,
    trackingUrl: trackingUrlFor(row.tracking_token),
    trackingLink: row.tracking_link,
    customerCost: row.customer_cost_cents == null ? null : row.customer_cost_cents / 100,
    rateReason: row.rate_reason,
    comments: row.comments,
    createdBy: row.created_by,
    enteredByName: row.entered_by_name,
    enteredByEmail: row.entered_by_email,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    attachmentCount: row.attachment_count ?? 0,
    bolCount: row.bol_count ?? 0,
    pendingReviewCount: row.pending_review_count ?? 0,
    documents: withDocuments ? await listCustomerDocuments(ctx, row.id) : [],
    carrierName: row.carrier_name ?? null,
    carrierMc: row.carrier_mc ?? null,
    driverName: row.driver_name ?? null,
  }, { includeEnteredBy: true, includeCarrier: true });
  const status = row.sam_build_status === "building" || row.sam_build_status === "failed" ? row.sam_build_status : null;
  const owner = row.owner === "Drew" || row.owner === "Ainsley" ? row.owner : null;
  const prints = await bolPrintState(
    ctx,
    row.id,
    { carrierName: row.carrier_name ?? null, carrierMc: row.carrier_mc ?? null, driverName: row.driver_name ?? null },
    { history: withDocuments },
  );
  const slackNotifiedAt = row.slack_notified_at || null;
  return {
    ...order,
    owner,
    ownerNeedsCheck: Number(row.owner_needs_check) === 1,
    samBuildStatus: status,
    samBuildError: row.sam_build_error || null,
    samBuildAt: row.sam_build_at || null,
    bolPrint: prints.summary,
    ...(withDocuments ? { bolPrints: prints.history } : {}),
    slackNotifiedAt,
    notices: parseOrderNotices(row.carrier_notice_log),
    stageEvents: parseStageEvents(row.stage_log),
    trackingEvents: parseTrackingEvents(row.tracking_event_log),
    auditEvents: parseAuditEvents(row.audit_log),
    buildStatus: buildStatusLabel(order.loadNumber, slackNotifiedAt),
  };
}

function parseStops(row: LoadRow): Stop[] {
  if (row.stops_json) {
    try {
      const parsed = JSON.parse(row.stops_json) as Stop[];
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch {
      /* fall through to the two-stop route */
    }
  }
  return resolvedRoute({
    stops: legacyStops(placeFromColumn(row.origin_json), placeFromColumn(row.destination_json)),
  }).stops;
}

function deliversTo(row: { destination_json: string; stops_json: string | null }, company: string): boolean {
  const target = company.trim().toLowerCase();
  try {
    const destination = JSON.parse(row.destination_json) as { company?: string };
    if ((destination.company || "").trim().toLowerCase() === target) return true;
  } catch {
    /* ignore */
  }
  if (!row.stops_json) return false;
  try {
    const stops = JSON.parse(row.stops_json) as Stop[];
    return stops.some(
      (stop) => stop.kind === "drop" && (stop.place?.company || "").trim().toLowerCase() === target,
    );
  } catch {
    return false;
  }
}

/**
 * Tabs follow the portal status. A tracking update does not move a load
 * between tabs. Cancelled loads stay in the database and are left off every tab.
 * `legacy_shipped` is the old Shipped/History export: In Transit and Delivered.
 */
const IN_TRANSIT_TAB_SQL = `(portal_status IN ('in_transit', 'shipped'))`;
const DELIVERED_TAB_SQL = `(portal_status = 'delivered')`;
const LEGACY_SHIPPED_TAB_SQL = `(portal_status IN ('in_transit', 'delivered', 'shipped'))`;

function tabClause(tab: LoadTab | "legacy_shipped"): { sql: string; params: SqlArg[] } {
  if (tab === "legacy_shipped") return { sql: LEGACY_SHIPPED_TAB_SQL, params: [] };
  if (tab === "in_transit") return { sql: IN_TRANSIT_TAB_SQL, params: [] };
  if (tab === "delivered") return { sql: DELIVERED_TAB_SQL, params: [] };
  if (tab === "ready_to_ship") return { sql: `(portal_status = 'ready_to_ship')`, params: [] };
  return { sql: `(portal_status = 'being_prepared')`, params: [] };
}

function buildWhere(filter: OrderFilter): { sql: string; params: SqlArg[] } {
  const clauses: string[] = [OPEN_LOAD_SQL, `portal_status != 'cancelled'`];
  const params: SqlArg[] = [];
  if (filter.status) {
    clauses.push("portal_status = ?");
    params.push(filter.status);
  }
  if (filter.shipFrom) {
    clauses.push("ship_date >= ?");
    params.push(filter.shipFrom);
  }
  if (filter.shipTo) {
    clauses.push("ship_date <= ?");
    params.push(filter.shipTo);
  }
  if (filter.pickup && filter.pickup.trim()) {
    clauses.push(`LOWER(json_extract(origin_json, '$.company')) = LOWER(?)`);
    params.push(filter.pickup.trim());
  }
  if (filter.tab) {
    const tab = tabClause(filter.tab);
    clauses.push(tab.sql);
    params.push(...tab.params);
  }
  if (filter.receiverCompany) {
    clauses.push(`(
      LOWER(json_extract(destination_json, '$.company')) = LOWER(?)
      OR EXISTS (
        SELECT 1 FROM json_each(stops_json) AS stop
        WHERE LOWER(json_extract(stop.value, '$.kind')) = 'drop'
          AND LOWER(json_extract(stop.value, '$.place.company')) = LOWER(?)
      )
    )`);
    params.push(filter.receiverCompany, filter.receiverCompany);
  }
  if (filter.q && filter.q.trim()) {
    const like = likeContains(filter.q.trim());
    clauses.push(
      `(sales_order_number LIKE ? ESCAPE '\\' OR load_number LIKE ? ESCAPE '\\' OR origin_json LIKE ? ESCAPE '\\' OR destination_json LIKE ? ESCAPE '\\' OR IFNULL(stops_json, '') LIKE ? ESCAPE '\\' OR IFNULL(carrier_name, '') LIKE ? ESCAPE '\\' OR IFNULL(carrier_mc, '') LIKE ? ESCAPE '\\' OR IFNULL(driver_name, '') LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like, like, like, like, like, like);
  }
  if (filter.ids) {
    if (filter.ids.length === 0) {
      clauses.push("1 = 0");
    } else {
      clauses.push(`id IN (${filter.ids.map(() => "?").join(", ")})`);
      params.push(...filter.ids);
    }
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

const FINISHED_LIST_SQL = `(portal_status IN ('in_transit', 'delivered', 'shipped', 'cancelled') OR tracking_stage = 'delivered')`;

/**
 * Loads list order.
 * Open loads with a ship date: soonest date, then soonest time. A missing time
 * sorts after timed loads on that day.
 * Open loads with no ship date come next, by sales order.
 * Shipped, Delivered, and Cancelled come last. Among those, the latest ship
 * date and time come first. A missing time sorts as the start of that day, and
 * a missing date sorts last.
 */
function listOrderSql(byShipDate: boolean): string {
  if (!byShipDate) return `ORDER BY loads.created_at DESC, loads.sales_order_number ASC`;
  return `ORDER BY
    CASE WHEN ${FINISHED_LIST_SQL} THEN 2 WHEN NULLIF(trim(ship_date), '') IS NULL THEN 1 ELSE 0 END ASC,
    CASE WHEN NOT ${FINISHED_LIST_SQL} THEN NULLIF(trim(ship_date), '') END ASC,
    CASE
      WHEN NOT ${FINISHED_LIST_SQL} AND NULLIF(trim(ship_date), '') IS NOT NULL
      THEN COALESCE(NULLIF(trim(ship_time), ''), '24:00')
    END ASC,
    CASE WHEN ${FINISHED_LIST_SQL} THEN NULLIF(trim(ship_date), '') END DESC,
    CASE WHEN ${FINISHED_LIST_SQL} THEN COALESCE(NULLIF(trim(ship_time), ''), '00:00') END DESC,
    loads.sales_order_number ASC,
    loads.id ASC`;
}

export async function listOrders(ctx: PortalContext, filter: OrderFilter = {}): Promise<OrderPage> {
  const cap = filter.exportAll ? 5000 : 50;
  const pageSize = Math.min(cap, Math.max(1, filter.pageSize ?? 8));
  const page = Math.max(1, filter.page ?? 1);
  const where = buildWhere(filter);
  const totalRow = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM loads ${where.sql}`).get(...where.params);
  const rows = (await ctx.db
    .prepare(`${LIST_SQL_HEAD} ${where.sql} ${listOrderSql(filter.grouped === true)} LIMIT ? OFFSET ?`)
    .all(...where.params, pageSize, (page - 1) * pageSize)) as unknown as LoadRow[];
  return {
    orders: await Promise.all(rows.map((row) => rowToOrder(ctx, row, false))),
    total: Number(totalRow?.n ?? 0),
    page,
    pageSize,
  };
}

export interface LoadBoard {
  orders: CustomerOrder[];
  total: number;
  page: number;
  pageSize: number;
  counts: LoadTabCounts;
  today: string;
  tomorrow: string;
  weekEnd: string;
  scope: "tab" | "all";
  tab: LoadTab;
  receivers: string[];
}

async function countTabs(ctx: PortalContext, filter: OrderFilter): Promise<LoadTabCounts> {
  const pieces = LOAD_TABS.map((tab) => {
    const clause = tabClause(tab);
    return { sql: `SUM(CASE WHEN ${clause.sql} THEN 1 ELSE 0 END) AS ${tab}`, params: clause.params };
  });
  const where = buildWhere({ ...filter, tab: null });
  const row = await ctx.db
    .prepare(`SELECT ${pieces.map((piece) => piece.sql).join(", ")} FROM loads ${where.sql}`)
    .get(...pieces.flatMap((piece) => piece.params), ...where.params);
  const counts = {} as LoadTabCounts;
  for (const tab of LOAD_TABS) counts[tab] = Number(row?.[tab] ?? 0);
  return counts;
}

/** Dashboard list. A search ignores the selected tab so one box finds any load. */
export async function listBoard(ctx: PortalContext, filter: OrderFilter & { tab?: LoadTab | null }): Promise<LoadBoard> {
  const today = denverDate(ctx.now());
  const tomorrow = addDaysISO(today, 1);
  const { end: weekEnd } = weekRange(ctx.now());
  const tab: LoadTab = filter.tab ?? "being_prepared";
  const searching = Boolean(filter.q && filter.q.trim());
  const across = searching || filter.acrossTabs === true;
  const page = await listOrders(ctx, {
    ...filter,
    tab: across ? null : tab,
    grouped: true,
  });
  const names = await ctx.db
    .prepare(
      `SELECT DISTINCT json_extract(destination_json, '$.company') AS company
       FROM loads
       WHERE json_extract(destination_json, '$.company') IS NOT NULL
       ORDER BY company`,
    )
    .all();
  return {
    ...page,
    counts: await countTabs(ctx, { ...filter, ids: undefined, acrossTabs: undefined }),
    today,
    tomorrow,
    weekEnd,
    scope: across ? "all" : "tab",
    tab,
    receivers: names.map((row) => String(row.company)).filter(Boolean),
  };
}

export async function listAllOrders(ctx: PortalContext, receiverCompany?: string | null): Promise<CustomerOrder[]> {
  const where = receiverCompany
    ? `WHERE ${OPEN_LOAD_SQL} AND (
        LOWER(json_extract(destination_json, '$.company')) = LOWER(?)
        OR EXISTS (
          SELECT 1 FROM json_each(stops_json) AS stop
          WHERE LOWER(json_extract(stop.value, '$.kind')) = 'drop'
            AND LOWER(json_extract(stop.value, '$.place.company')) = LOWER(?)
        )
      )`
    : `WHERE ${OPEN_LOAD_SQL}`;
  const rows = (await ctx.db
    .prepare(`${LIST_SQL_HEAD} ${where} ORDER BY ship_date IS NULL, ship_date ASC`)
    .all(...(receiverCompany ? [receiverCompany, receiverCompany] : []))) as unknown as LoadRow[];
  return Promise.all(rows.map((row) => rowToOrder(ctx, row, false)));
}

export async function getOrder(ctx: PortalContext, id: string, receiverCompany?: string | null): Promise<CustomerOrder | null> {
  const row = (await ctx.db.prepare(`${LIST_SQL_HEAD} WHERE id = ? AND ${OPEN_LOAD_SQL}`).get(id)) as LoadRow | undefined;
  if (!row) return null;
  if (receiverCompany && !deliversTo(row, receiverCompany)) return null;
  return rowToOrder(ctx, row, true);
}

export async function getOrderByToken(ctx: PortalContext, token: string): Promise<CustomerOrder | null> {
  const row = (await ctx.db.prepare(`${LIST_SQL_HEAD} WHERE tracking_token = ? AND ${OPEN_LOAD_SQL}`).get(token)) as LoadRow | undefined;
  if (!row) return null;
  return rowToOrder(ctx, row, false);
}

export async function orderStats(ctx: PortalContext, receiverCompany?: string | null): Promise<OrderStats> {
  const where = receiverCompany
    ? `WHERE ${OPEN_LOAD_SQL} AND (
        LOWER(json_extract(destination_json, '$.company')) = LOWER(?)
        OR EXISTS (
          SELECT 1 FROM json_each(stops_json) AS stop
          WHERE LOWER(json_extract(stop.value, '$.kind')) = 'drop'
            AND LOWER(json_extract(stop.value, '$.place.company')) = LOWER(?)
        )
      )`
    : `WHERE ${OPEN_LOAD_SQL}`;
  const rows = await ctx.db
    .prepare(`SELECT portal_status, COUNT(*) AS n FROM loads ${where} GROUP BY portal_status`)
    .all(...(receiverCompany ? [receiverCompany, receiverCompany] : []));
  const stats: OrderStats = {
    total: 0,
    being_prepared: 0,
    ready_to_ship: 0,
    in_transit: 0,
    delivered: 0,
    cancelled: 0,
    shipped: 0,
  };
  for (const row of rows) {
    const count = Number(row.n);
    stats.total += count;
    const status = String(row.portal_status);
    if (status === "shipped" || status === "in_transit") stats.in_transit += count;
    else if (status === "being_prepared" || status === "ready_to_ship" || status === "delivered" || status === "cancelled") {
      stats[status] += count;
    }
  }
  stats.shipped = stats.in_transit + stats.delivered;
  return stats;
}

export function timelineThrough(stage: TrackingStage, at: string): TimelineEvent[] {
  const index = TRACKING_STAGES.indexOf(stage);
  return TRACKING_STAGES.slice(0, index + 1).map((item, itemIndex) => ({
    stage: item,
    at: new Date(new Date(at).getTime() - (index - itemIndex) * 12 * 3600 * 1000).toISOString(),
    label: STAGE_LABEL[item],
  }));
}

/**
 * Portal stage is not a truck booking. Ready to Ship stays Confirmed until a carrier
 * is recorded. In Transit (the old Shipped action) means the load is on the road.
 * Delivered moves the tracking stage to Delivered. Neither change comes from a tracking ping.
 */
function advanceStage(current: TrackingStage, portalStatus: PortalStatus): TrackingStage {
  if (portalStatus === "cancelled") return current;
  const order = TRACKING_STAGES;
  const minimum: TrackingStage = portalStatus === "delivered" ? "delivered" : isShippedStatus(portalStatus) ? "in_transit" : "submitted";
  return order.indexOf(minimum) > order.indexOf(current) ? minimum : current;
}

function routeFrom(input: { origin?: OrderInput["origin"]; destination?: OrderInput["destination"]; stops?: OrderInput["stops"] }) {
  const stops =
    input.stops && input.stops.length > 0
      ? input.stops
      : input.origin && input.destination
        ? legacyStops(input.origin, input.destination)
        : [];
  try {
    return resolvedRoute({ stops });
  } catch (error) {
    throw new PortalError(error instanceof Error ? error.message : "Add at least one pickup and one drop.");
  }
}

function collectStoredNumbers(salesOrderNumber: string | null, salesOrdersJson: string | null): string[] {
  const numbers: string[] = [];
  if (salesOrdersJson) {
    try {
      const parsed = JSON.parse(salesOrdersJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.number === "string") numbers.push(item.number);
        }
      }
    } catch {
      /* the string column still counts */
    }
  }
  numbers.push(...parseLegacySalesOrders(salesOrderNumber));
  return numbers;
}

/** Every SO already on a load that shares this base, including cancelled loads. */
export async function salesOrdersSharingBase(ctx: PortalContext, raw: string): Promise<string[]> {
  const base = nextSuffix(raw, []).base;
  if (!base) return [];
  const escaped = base.replace(/[\\%_]/g, (char) => `\\${char}`);
  const like = `%${escaped}%`;
  const rows = await ctx.db
    .prepare(
      `SELECT sales_order_number, sales_orders_json FROM loads
       WHERE ${OPEN_LOAD_SQL}
         AND (UPPER(sales_order_number) LIKE ? ESCAPE '\\'
          OR UPPER(IFNULL(sales_orders_json, '')) LIKE ? ESCAPE '\\')`,
    )
    .all(like, like);
  const numbers: string[] = [];
  for (const row of rows) {
    numbers.push(...collectStoredNumbers(String(row.sales_order_number ?? ""), row.sales_orders_json == null ? null : String(row.sales_orders_json)));
  }
  return numbers;
}

export async function nextSalesOrderSuffix(ctx: PortalContext, raw: string) {
  return nextSuffix(raw, await salesOrdersSharingBase(ctx, raw));
}

export interface SalesOrderWarning {
  number: string;
  message: string;
}

/**
 * Other loads, including cancelled ones, may already use an SO. That does not block the save.
 * The caller can show the warning and still keep the new row.
 */
export async function salesOrderDuplicateWarnings(
  ctx: PortalContext,
  lines: SalesOrderLine[],
  exceptLoadId?: string,
): Promise<SalesOrderWarning[]> {
  const warnings: SalesOrderWarning[] = [];
  for (const line of lines) {
    const params = salesOrderMatchArgs(line.number);
    const row = await ctx.db
      .prepare(`SELECT id FROM loads WHERE ${OPEN_LOAD_SQL} AND ${SALES_ORDER_MATCH_SQL}${exceptLoadId ? " AND id <> ?" : ""} LIMIT 1`)
      .get(...params, ...(exceptLoadId ? [exceptLoadId] : []));
    if (!row) continue;
    warnings.push({ number: line.number, message: `${line.number} is already on another load.` });
  }
  return warnings;
}

export interface CopyDraftLine {
  number: string;
  stopId: string | null;
  suggestion: string | null;
  highestInUse: string | null;
  tooLong: boolean;
}

export interface CopyDraft {
  copiedFromId: string;
  portalStatus: "being_prepared";
  stops: Stop[];
  truckType: string | null;
  transit: string | null;
  shipDate: string | null;
  shipTime: string | null;
  mustDeliverDate: string | null;
  truckEta: string | null;
  comments: string;
  salesOrders: CopyDraftLine[];
}

/** Prefill for a new load. New stop ids, suggested SOs, no documents, cost, load number, or tracking link. */
export async function copyDraft(ctx: PortalContext, id: string): Promise<CopyDraft> {
  const order = await getOrder(ctx, id);
  if (!order) throw new PortalError("Order not found", 404);
  const idMap = new Map<string, string>();
  const stops = order.stops.map((stop) => {
    const nextId = randomUUID();
    idMap.set(stop.id, nextId);
    return { ...stop, id: nextId };
  });
  const salesOrders: CopyDraftLine[] = [];
  for (const line of order.salesOrders) {
    const next = await nextSalesOrderSuffix(ctx, line.number);
    const stopId = line.stopId ? (idMap.get(line.stopId) ?? null) : null;
    salesOrders.push({
      number: next.suggestion ?? "",
      stopId,
      suggestion: next.suggestion,
      highestInUse: next.highestInUse,
      tooLong: next.tooLong,
    });
  }
  return {
    copiedFromId: order.id,
    portalStatus: "being_prepared",
    stops,
    truckType: order.truckType,
    transit: order.transit,
    shipDate: order.shipDate,
    shipTime: order.shipTime,
    mustDeliverDate: order.mustDeliverDate,
    truckEta: order.truckEta,
    comments: order.comments,
    salesOrders,
  };
}

/** SO lines from the new list, or from the older single string, tied to the saved drops. */
function salesOrdersFor(
  input: { salesOrders?: Array<{ number: string; stopId?: string | null }>; salesOrderNumber?: string },
  stops: Stop[],
): SalesOrderLine[] {
  const legacy = input.salesOrderNumber?.trim() ?? "";
  const lines = input.salesOrders
    ? input.salesOrders
    : legacy && !/[,;]/.test(legacy) && /\s/.test(legacy)
      ? [{ number: legacy.replace(/\s+/g, " "), stopId: null }]
      : parseLegacySalesOrders(legacy).map((number) => ({ number, stopId: null }));
  const resolved = resolveSalesOrders(lines, stops);
  if (resolved.length === 0) throw new PortalError("Sales order number is required.");
  return resolved;
}

function statusOnlyPatch(patch: OrderPatch): boolean {
  return Object.entries(patch).every(([key, value]) => value === undefined || key === "portalStatus");
}

/** A manual move off Delivered sticks until someone marks it delivered again, or a newer delivery event arrives. */
async function rememberDeliveryHold(ctx: PortalContext, id: string, from: PortalStatus, to: PortalStatus, at: string): Promise<void> {
  if (to === "delivered") {
    await ctx.db.prepare(`UPDATE loads SET delivery_held_at = NULL WHERE id = ?`).run(id);
    return;
  }
  if (from === "delivered") {
    await ctx.db.prepare(`UPDATE loads SET delivery_held_at = ? WHERE id = ?`).run(at, id);
  }
}

async function writeStage(ctx: PortalContext, id: string, from: PortalStatus | null, to: PortalStatus, at: string): Promise<void> {
  const row = await ctx.db.prepare(`SELECT stage_log FROM loads WHERE id = ?`).get(id);
  const events: StageEvent[] = parseStageEvents(typeof row?.stage_log === "string" ? row.stage_log : null);
  events.push({ at, from, to, text: stageHistoryText(from, to) });
  await ctx.db.prepare(`UPDATE loads SET stage_log = ? WHERE id = ?`).run(JSON.stringify(events), id);
}

async function markSlack(ctx: PortalContext, id: string, ready: boolean): Promise<void> {
  const now = ctx.now().toISOString();
  if (ready) {
    await ctx.db
      .prepare(
        `UPDATE loads SET slack_ready_at = COALESCE(slack_ready_at, ?), slack_notified_at = COALESCE(slack_notified_at, ?) WHERE id = ?`,
      )
      .run(now, now, id);
    return;
  }
  await ctx.db.prepare(`UPDATE loads SET slack_notified_at = COALESCE(slack_notified_at, ?) WHERE id = ?`).run(now, id);
}

/** Post Ready to Ship once. A later edit does not post it again. */
async function postReadyToShip(ctx: PortalContext, id: string): Promise<void> {
  const row = await ctx.db.prepare(`SELECT slack_ready_at FROM loads WHERE id = ?`).get(id);
  if (row?.slack_ready_at) return;
  const order = await getOrder(ctx, id);
  if (!order) return;
  const posted = await notifyReadyToShip(order);
  if (posted) await markSlack(ctx, id, true);
}

export async function submitOrder(ctx: PortalContext, input: OrderInput, actor: Session): Promise<{
  order: CustomerOrder;
  warnings: SalesOrderWarning[];
}> {
  if (actor.viewAs) throw new PortalError("View-as is read-only. Switch back to Select view to change anything.", 403);
  if (!canAddLoads(actor)) throw new PortalError("This account can view loads but cannot add them.", 403);
  if (!input.truckType?.trim()) throw new PortalError("Truck type is required.");
  const now = ctx.now().toISOString();
  const id = randomUUID();
  const token = randomBytes(24).toString("base64url");
  const portalStatus = normalizePortalStatus(input.portalStatus ?? "being_prepared") ?? "being_prepared";
  if (portalStatus === "delivered" && !canMarkDelivered(actor)) {
    throw new PortalError("Only Select and an EMIT admin can mark a load delivered.", 403);
  }
  const trackingStage = advanceStage("submitted", portalStatus);
  const timeline = timelineThrough(trackingStage, now);
  const drafted = routeFrom(input);
  const seePricing = canSeePricing(actor);
  const customerCost = seePricing ? input.customerCost : undefined;
  const rateReason = seePricing ? input.rateReason : undefined;
  let copiedFromId: string | null = null;
  if (input.copiedFromId) {
    const source = await ctx.db.prepare(`SELECT id FROM loads WHERE id = ?`).get(input.copiedFromId);
    copiedFromId = source ? input.copiedFromId : null;
  }
  let route = drafted;
  let salesOrders: SalesOrderLine[] = [];
  let warnings: SalesOrderWarning[] = [];
  await withTransaction(ctx.db, async () => {
    const syncedStops = await syncStopLocations(ctx, drafted.stops, actor.name, input.stops ?? []);
    route = resolvedRoute({ stops: syncedStops });
    salesOrders = salesOrdersFor(input, route.stops);
    warnings = await salesOrderDuplicateWarnings(ctx, salesOrders);
    const assignment = assignLoadOwner({
      destinationCity: route.destination.city,
      destinationState: route.destination.state,
      equipment: input.truckType,
    });
    await ctx.db
      .prepare(
        `INSERT INTO loads (
           id, sales_order_number, load_number, portal_status, tracking_stage, timeline_json,
           origin_json, destination_json, stops_json, sales_orders_json, truck_type, transit, ship_date, ship_time,
           must_deliver_date, truck_eta, latest_eta, tracking_token, customer_cost_cents,
           rate_reason, comments, created_by, entered_by_name, entered_by_email, owner, owner_needs_check, created_at, updated_at, copied_from_id, pending_review_count
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0
         )`,
      )
      .run(
        id,
        joinSalesOrders(salesOrders),
        null,
        portalStatus,
        trackingStage,
        JSON.stringify(timeline),
        JSON.stringify(route.origin),
        JSON.stringify(route.destination),
        JSON.stringify(route.stops),
        JSON.stringify(salesOrders),
        input.truckType ?? null,
        input.transit ?? null,
        input.shipDate ?? null,
        input.shipTime ?? null,
        input.mustDeliverDate ?? null,
        input.truckEta ?? null,
        token,
        customerCost == null ? null : Math.round(customerCost * 100),
        rateReason ?? null,
        input.comments ?? "",
        actor.name,
        actor.name.trim() || null,
        actor.email.trim() || null,
        assignment.owner,
        assignment.needsCheck ? 1 : 0,
        now,
        now,
        copiedFromId,
      );
  });
  await writeStage(ctx, id, null, portalStatus, now);
  const order = await getOrder(ctx, id);
  if (!order) throw new PortalError("The order could not be saved", 500);
  const createdNotice = loadBuilderNotice(portalStatus);
  if (createdNotice === "ready_to_ship") {
    await postReadyToShip(ctx, id);
  } else if (createdNotice === "being_prepared") {
    const posted = await notifyNewLoad(order, { name: actor.name, email: actor.email });
    if (posted) await markSlack(ctx, id, false);
  }
  const saved = await getOrder(ctx, id);
  if (!saved) throw new PortalError("The order could not be saved", 500);
  return { order: saved, warnings };
}

export async function updateOrder(
  ctx: PortalContext,
  id: string,
  patch: OrderPatch,
  actor: Session,
): Promise<{ order: CustomerOrder; warnings: SalesOrderWarning[] }> {
  if (actor.viewAs) throw new PortalError("View-as is read-only. Switch back to Select view to change anything.", 403);
  const existing = (await ctx.db.prepare(`${LIST_SQL_HEAD} WHERE id = ? AND ${OPEN_LOAD_SQL}`).get(id)) as LoadRow | undefined;
  if (!existing) throw new PortalError("Order not found", 404);
  const current = await rowToOrder(ctx, existing, false);
  const portalStatus = normalizePortalStatus(patch.portalStatus ?? current.portalStatus) ?? current.portalStatus;
  // No paperwork check. A proof of delivery is not required to mark Delivered or to move back.
  const deliveryChange = portalStatus !== current.portalStatus && (portalStatus === "delivered" || current.portalStatus === "delivered");
  if (deliveryChange) {
    if (!canMarkDelivered(actor)) {
      throw new PortalError("Only Select and an EMIT admin can mark a load delivered or move it back to In Transit.", 403);
    }
    if (!canEditLoad(actor) && !statusOnlyPatch(patch)) {
      throw new PortalError("This account can view loads but cannot change them.", 403);
    }
  } else if (!canEditLoad(actor)) {
    throw new PortalError("This account can view loads but cannot change them.", 403);
  }
  if (patch.truckType !== undefined && !patch.truckType?.trim()) {
    throw new PortalError("Truck type is required.");
  }
  const trackingStage = advanceStage(current.trackingStage, portalStatus);
  const timeline =
    trackingStage === current.trackingStage ? current.timeline : timelineThrough(trackingStage, ctx.now().toISOString());
  const drafted = patch.stops
    ? routeFrom({ stops: patch.stops })
    : routeFrom({
        stops: current.stops.map((stop, index) => {
          const firstPickup = current.stops.findIndex((item) => item.kind === "pickup");
          let lastDrop = -1;
          current.stops.forEach((item, itemIndex) => {
            if (item.kind === "drop") lastDrop = itemIndex;
          });
          if (patch.origin && index === firstPickup) return { ...stop, place: patch.origin };
          if (patch.destination && index === lastDrop) return { ...stop, place: patch.destination };
          return stop;
        }),
      });
  const now = ctx.now().toISOString();
  const seePricing = canSeePricing(actor);
  const previousCents = existing.customer_cost_cents == null ? null : Number(existing.customer_cost_cents);
  let nextCents = previousCents;
  if (seePricing && patch.customerCost !== undefined) {
    const parsed = parseCustomerCost(patch.customerCost);
    if ("error" in parsed) throw new PortalError(parsed.error);
    nextCents = parsed.cents;
  }
  let route = drafted;
  let warnings: SalesOrderWarning[] = [];
  await withTransaction(ctx.db, async () => {
    const syncedStops = await syncStopLocations(ctx, drafted.stops, actor.name, patch.stops ?? drafted.stops, current.stops);
    route = resolvedRoute({ stops: syncedStops });
    const touched = patch.salesOrders !== undefined || patch.salesOrderNumber !== undefined;
    const salesOrders = touched ? salesOrdersFor(patch, route.stops) : resolveSalesOrders(current.salesOrders, route.stops);
    if (salesOrders.length === 0) throw new PortalError("Sales order number is required.");
    if (patch.salesOrders) {
      const problems = salesOrderLineErrors(patch.salesOrders, route.stops, { required: true });
      if (problems.length) throw new PortalError(problems[0]);
    }
    if (touched) warnings = await salesOrderDuplicateWarnings(ctx, salesOrders, id);
    await ctx.db
    .prepare(
      `UPDATE loads SET
         sales_order_number = ?, sales_orders_json = ?, portal_status = ?, tracking_stage = ?, timeline_json = ?,
         origin_json = ?, destination_json = ?, stops_json = ?, truck_type = ?, transit = ?, ship_date = ?,
         ship_time = ?, must_deliver_date = ?, truck_eta = ?, customer_cost_cents = ?,
         rate_reason = ?, comments = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      joinSalesOrders(salesOrders),
      JSON.stringify(salesOrders),
      portalStatus,
      trackingStage,
      JSON.stringify(timeline),
      JSON.stringify(route.origin),
      JSON.stringify(route.destination),
      JSON.stringify(route.stops),
      patch.truckType === undefined ? current.truckType : patch.truckType,
      patch.transit === undefined ? current.transit : patch.transit,
      patch.shipDate === undefined ? current.shipDate : patch.shipDate,
      patch.shipTime === undefined ? current.shipTime : patch.shipTime,
      patch.mustDeliverDate === undefined ? current.mustDeliverDate : patch.mustDeliverDate,
      patch.truckEta === undefined ? current.truckEta : patch.truckEta,
      nextCents,
      (!seePricing || patch.rateReason === undefined ? current.rateReason : patch.rateReason) ?? null,
      patch.comments === undefined ? current.comments : patch.comments,
      now,
      id,
    );
    if (nextCents !== previousCents) {
      await recordCostChange(ctx, id, previousCents, nextCents, actor, now);
    }
  });
  if (portalStatus !== current.portalStatus) {
    await writeStage(ctx, id, current.portalStatus, portalStatus, now);
    await rememberDeliveryHold(ctx, id, current.portalStatus, portalStatus, now);
  }
  if (loadBuilderNotice(portalStatus) === "ready_to_ship") await postReadyToShip(ctx, id);
  void actor;
  const updated = await getOrder(ctx, id);
  if (!updated) throw new PortalError("Order not found", 404);
  return { order: updated, warnings };
}

export interface DeletedLoad {
  id: string;
  salesOrderNumber: string;
  loadNumber: string | null;
  deletedAt: string;
  deletedBy: string;
}

async function recordCostChange(
  ctx: PortalContext,
  id: string,
  fromCents: number | null,
  toCents: number | null,
  actor: { name: string; email: string },
  at: string,
): Promise<void> {
  if (fromCents === toCents) return;
  const who = formatEnteredBy(actor.name, actor.email);
  await appendAudit(ctx, id, { at, kind: "cost", text: costHistoryText(fromCents, toCents, who) });
}

/**
 * Set EMIT's cost without changing the rest of the load.
 * The same people who can see the cost can change it. Sales, Loader, a regular
 * EMIT user, and a view-as preview cannot. Carrier pay is not a field.
 */
export async function updateCustomerCost(ctx: PortalContext, id: string, rawCost: unknown, actor: Session): Promise<CustomerOrder> {
  if (actor.viewAs) throw new PortalError("View-as is read-only. Switch back to Select view to change anything.", 403);
  if (!canSeePricing(actor)) throw new PortalError("This account cannot change the cost.", 403);
  const parsed = parseCustomerCost(rawCost);
  if ("error" in parsed) throw new PortalError(parsed.error);
  const existing = await ctx.db.prepare(`SELECT id, customer_cost_cents FROM loads WHERE id = ? AND ${OPEN_LOAD_SQL}`).get(id);
  if (!existing) throw new PortalError("Order not found", 404);
  const previousCents = existing.customer_cost_cents == null ? null : Number(existing.customer_cost_cents);
  const nextCents = parsed.cents;
  const now = ctx.now().toISOString();
  await withTransaction(ctx.db, async () => {
    await ctx.db.prepare(`UPDATE loads SET customer_cost_cents = ?, updated_at = ? WHERE id = ? AND ${OPEN_LOAD_SQL}`).run(nextCents, now, id);
    await recordCostChange(ctx, id, previousCents, nextCents, actor, now);
  });
  const updated = await getOrder(ctx, id);
  if (!updated) throw new PortalError("Order not found", 404);
  return updated;
}

async function appendAudit(ctx: PortalContext, id: string, event: AuditEvent): Promise<void> {
  const row = await ctx.db.prepare(`SELECT audit_log FROM loads WHERE id = ?`).get(id);
  const events = parseAuditEvents(typeof row?.audit_log === "string" ? row.audit_log : null);
  events.push(event);
  await ctx.db.prepare(`UPDATE loads SET audit_log = ? WHERE id = ?`).run(JSON.stringify(events), id);
}

/**
 * Hides one portal load. The row, documents, and photos stay so it can be restored.
 * Nothing outside the portal is called.
 */
export async function deleteOrder(ctx: PortalContext, id: string, actor: { name: string; email: string }): Promise<void> {
  const existing = await ctx.db.prepare(`SELECT id, deleted_at FROM loads WHERE id = ?`).get(id);
  if (!existing || String(existing.deleted_at ?? "").trim()) throw new PortalError("Order not found", 404);
  const now = ctx.now().toISOString();
  const who = formatEnteredBy(actor.name, actor.email);
  await withTransaction(ctx.db, async () => {
    await appendAudit(ctx, id, { at: now, kind: "deleted", text: `Deleted by ${who}.` });
    const removed = await ctx.db
      .prepare(`UPDATE loads SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ? AND ${OPEN_LOAD_SQL}`)
      .run(now, who, now, id);
    if (!removed.changes) throw new PortalError("Order not found", 404);
  });
}

/** Select staff put a soft-deleted load back on the lists. */
export async function restoreOrder(ctx: PortalContext, id: string, actor: { name: string; email: string }): Promise<void> {
  const existing = await ctx.db.prepare(`SELECT id, deleted_at FROM loads WHERE id = ?`).get(id);
  if (!existing || !String(existing.deleted_at ?? "").trim()) throw new PortalError("Order not found", 404);
  const now = ctx.now().toISOString();
  const who = formatEnteredBy(actor.name, actor.email);
  await withTransaction(ctx.db, async () => {
    await appendAudit(ctx, id, { at: now, kind: "restored", text: `Restored by ${who}.` });
    await ctx.db
      .prepare(`UPDATE loads SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ?`)
      .run(now, id);
  });
}

export async function listDeletedLoads(ctx: PortalContext): Promise<DeletedLoad[]> {
  const rows = await ctx.db
    .prepare(
      `SELECT id, sales_order_number, load_number, deleted_at, deleted_by
       FROM loads
       WHERE deleted_at IS NOT NULL AND trim(deleted_at) != ''
       ORDER BY deleted_at DESC, sales_order_number ASC`,
    )
    .all();
  return rows.map((row) => ({
    id: String(row.id),
    salesOrderNumber: String(row.sales_order_number ?? ""),
    loadNumber: row.load_number == null || String(row.load_number).trim() === "" ? null : String(row.load_number),
    deletedAt: String(row.deleted_at ?? ""),
    deletedBy: String(row.deleted_by ?? ""),
  }));
}

/**
 * Select staff set who is hauling the load. Pay is not a field and nothing is emailed.
 * A company or MC writes the in-portal history line and moves Confirmed to Booked.
 */
export async function setLoadCarrier(
  ctx: PortalContext,
  id: string,
  input: { carrierName?: string | null; carrierMc?: string | null; driverName?: string | null },
): Promise<CustomerOrder> {
  const existing = await getOrder(ctx, id);
  if (!existing) throw new PortalError("Order not found", 404);
  const carrierName = input.carrierName === undefined ? (existing.carrierName ?? null) : normalizeCarrierName(input.carrierName);
  const carrierMc = input.carrierMc === undefined ? (existing.carrierMc ?? null) : normalizeCarrierMc(input.carrierMc);
  const driverName = input.driverName === undefined ? (existing.driverName ?? null) : normalizeDriverName(input.driverName);
  const changed =
    (existing.carrierName ?? null) !== carrierName ||
    (existing.carrierMc ?? null) !== carrierMc ||
    (existing.driverName ?? null) !== driverName;
  if (changed && (carrierName || carrierMc)) {
    await recordCarrierAssignment(ctx, existing, {
      name: carrierName ?? "",
      mc: carrierMc ?? "",
      nameProvided: input.carrierName !== undefined,
      mcProvided: input.carrierMc !== undefined,
    });
  }
  if (changed && !carrierName && !carrierMc) {
    await ctx.db
      .prepare(`UPDATE loads SET carrier_name = NULL, carrier_mc = NULL, updated_at = ? WHERE id = ?`)
      .run(ctx.now().toISOString(), id);
  }
  if (changed) {
    const now = ctx.now().toISOString();
    await ctx.db
      .prepare(`UPDATE loads SET driver_name = ?, carrier_updated_at = ?, bol_changed_at = ?, updated_at = ? WHERE id = ?`)
      .run(driverName, now, now, now, id);
  }
  const order = await getOrder(ctx, id);
  if (!order) throw new PortalError("Order not found", 404);
  return order;
}

/** Select staff change the owner. This does not post to Slack. */
export async function setLoadOwner(ctx: PortalContext, id: string, owner: LoadOwner): Promise<CustomerOrder> {
  const updated = await ctx.db
    .prepare(`UPDATE loads SET owner = ?, owner_needs_check = 0, updated_at = ? WHERE id = ?`)
    .run(owner, ctx.now().toISOString(), id);
  if (!updated.changes) throw new PortalError("Order not found", 404);
  const order = await getOrder(ctx, id);
  if (!order) throw new PortalError("Order not found", 404);
  return order;
}

export function demoTrackingToken(loadNumber: string): string {
  return createHash("sha256").update(`emit-demo:${loadNumber}`).digest("base64url");
}
