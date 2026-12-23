import { z } from "zod";
import { parseCustomerCost } from "@/lib/cost";
import { salesOrderLineErrors, SALES_ORDERS_MAX } from "@/lib/sales-orders";
import { HH_MM } from "@/lib/ship-time";
import { PORTAL_STATUSES, RATE_REASONS, TRANSIT_OPTIONS, type PortalStatus } from "@/lib/types";

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a YYYY-MM-DD date").nullable().optional();

export const placeSchema = z.object({
  company: z.string().trim().min(1, "Company is required").max(120),
  address1: z.string().trim().min(1, "Address is required").max(200),
  address2: z.string().trim().max(120).optional(),
  city: z.string().trim().min(1, "City is required").max(80),
  state: z
    .string()
    .trim()
    .min(2)
    .max(2)
    .transform((value) => value.toUpperCase()),
  postalCode: z.string().trim().max(12).optional().default(""),
  country: z.string().trim().max(2).optional().default("US"),
});

export const stopSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  kind: z.enum(["pickup", "drop"]),
  place: placeSchema,
  locationId: z.string().trim().max(80).nullable().optional(),
  saveAsNew: z.boolean().optional(),
  contact: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(40).optional(),
  notes: z.string().trim().max(500).optional(),
});

export const salesOrderLineSchema = z.object({
  number: z.string().trim().max(80).transform((value) => value.toUpperCase()),
  stopId: z.string().trim().max(80).nullable().optional(),
});

const orderFields = {
  /** Older single-string form. Comma or space separated values are split into SOs. */
  salesOrderNumber: z.string().trim().max(400).optional(),
  /** One SO per line, each tied to a drop. Takes precedence over salesOrderNumber. */
  salesOrders: z.array(salesOrderLineSchema).max(SALES_ORDERS_MAX).optional(),
  origin: placeSchema.optional(),
  destination: placeSchema.optional(),
  stops: z.array(stopSchema).max(25).optional(),
  /**
   * `shipped` is the old Shipped action. It stores In Transit and keeps that action's side effects.
   */
  portalStatus: z
    .union([z.enum(PORTAL_STATUSES), z.literal("shipped")])
    .optional()
    .transform((value): PortalStatus | undefined => (value === "shipped" ? "in_transit" : value)),
  truckType: z.string().trim().min(1, "Truck type is required.").max(80).nullable().optional(),
  transit: z.enum(TRANSIT_OPTIONS).nullable().optional(),
  shipDate: dateField,
  shipTime: z.string().regex(HH_MM, "Use HH:MM").nullable().optional(),
  mustDeliverDate: dateField,
  truckEta: dateField,
  customerCost: z
    .number()
    .superRefine((value, ctx) => {
      const parsed = parseCustomerCost(value);
      if ("error" in parsed) ctx.addIssue({ code: z.ZodIssueCode.custom, message: parsed.error });
    })
    .nullable()
    .optional(),
  rateReason: z.enum(RATE_REASONS).nullable().optional(),
  comments: z.string().max(2000).optional(),
  /** Set by the copy form. Stored for audit. Ignored when it does not match a load. */
  copiedFromId: z.string().trim().max(80).nullable().optional(),
};

function requireRoute(value: { origin?: unknown; destination?: unknown; stops?: Array<{ kind: string }> }, ctx: z.RefinementCtx, mode: "create" | "patch") {
  if (value.stops && value.stops.length > 0) {
    if (!value.stops.some((stop) => stop.kind === "pickup")) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Add at least one pickup.", path: ["stops"] });
    }
    if (!value.stops.some((stop) => stop.kind === "drop")) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Add at least one drop.", path: ["stops"] });
    }
    return;
  }
  if (mode === "patch") return;
  if (!value.origin) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Origin is required.", path: ["origin"] });
  if (!value.destination) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Destination is required.", path: ["destination"] });
}

function checkSalesOrders(
  value: { salesOrderNumber?: string; salesOrders?: Array<{ number: string; stopId?: string | null }>; stops?: Array<{ id?: string; kind: string }> },
  ctx: z.RefinementCtx,
  mode: "create" | "patch",
) {
  if (value.salesOrders) {
    // Drop checks need the stops; a patch without stops is checked against the saved stops later.
    const stops = (value.stops ?? []).map((stop, index) => ({ id: stop.id ?? `new-${index}`, kind: stop.kind }));
    const errors = salesOrderLineErrors(value.salesOrders, value.stops ? stops : [], { required: true });
    for (const message of errors) ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["salesOrders"] });
    return;
  }
  if (mode === "create" && !value.salesOrderNumber) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Sales order number is required", path: ["salesOrderNumber"] });
  }
}

function requireTruckType(
  value: { truckType?: string | null },
  ctx: z.RefinementCtx,
  mode: "create" | "patch",
) {
  if (mode === "create" && !value.truckType) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Truck type is required.", path: ["truckType"] });
    return;
  }
  // A patch that omits truck type keeps the stored value. Sending null clears it, which is rejected.
  if (mode === "patch" && value.truckType === null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Truck type is required.", path: ["truckType"] });
  }
}

export const orderInputSchema = z.object(orderFields).superRefine((value, ctx) => {
  requireRoute(value, ctx, "create");
  checkSalesOrders(value, ctx, "create");
  requireTruckType(value, ctx, "create");
});

export const orderPatchSchema = z
  .object(orderFields)
  .partial()
  .superRefine((value, ctx) => {
    requireRoute(value, ctx, "patch");
    checkSalesOrders(value, ctx, "patch");
    requireTruckType(value, ctx, "patch");
  });

export const siteSchema = z.object({
  id: z.string().min(1).max(80).optional(),
  company: z.string().trim().min(1).max(120),
  address1: z.string().trim().min(1).max(200),
  city: z.string().trim().min(1).max(80),
  state: z
    .string()
    .trim()
    .length(2)
    .transform((value) => value.toUpperCase()),
  postalCode: z.string().trim().max(12).optional().default(""),
  country: z.string().trim().max(2).optional().default("US"),
  active: z.boolean().optional().default(true),
});

export const sitesSchema = z.object({
  sites: z.array(siteSchema).min(1),
});

const contactEmail = z.string().trim().email("Enter a contact email").max(200).transform((value) => value.toLowerCase());

export const receiverCreateSchema = z.object({
  company: z.string().trim().min(2).max(160),
  contactEmails: z.array(contactEmail).max(30).default([]),
});

export const receiverPatchSchema = z.object({
  company: z.string().trim().min(2).max(160).optional(),
  contactEmails: z.array(contactEmail).max(30).optional(),
  enabled: z.boolean().optional(),
});

export const locationPatchSchema = z.object({
  company: z.string().trim().min(1).max(120),
  address1: z.string().trim().min(1).max(200),
  address2: z.string().trim().max(120).optional().default(""),
  city: z.string().trim().min(1).max(80),
  state: z
    .string()
    .trim()
    .length(2)
    .transform((value) => value.toUpperCase()),
  postalCode: z.string().trim().max(12).optional().default(""),
  country: z.string().trim().max(2).optional().default("US"),
  contact: z.string().trim().max(120).optional().default(""),
  phone: z.string().trim().max(40).optional().default(""),
  notes: z.string().trim().max(500).optional().default(""),
  receiverId: z.string().trim().max(80).nullable().optional(),
  active: z.boolean().optional(),
});

export type OrderInput = z.infer<typeof orderInputSchema>;
export type OrderPatch = z.infer<typeof orderPatchSchema>;
