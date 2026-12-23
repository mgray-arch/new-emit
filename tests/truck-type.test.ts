import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { PATCH as patchOrderRoute } from "@/app/api/orders/[id]/route";
import { POST as createOrderRoute } from "@/app/api/orders/route";
import { emptyDraft, payloadFromDraft } from "@/components/load-form";
import type { PortalContext } from "@/lib/db";
import type { CustomerOrder } from "@/lib/types";
import { orderInputSchema, orderPatchSchema } from "@/lib/validate";
import { customerSession, seededPortal, sessionCookie } from "./helpers";

let ctx: PortalContext;

beforeAll(async () => {
  ctx = await seededPortal();
});

function headers(cookie: string): HeadersInit {
  return { "content-type": "application/json", cookie, host: "portal.test", origin: "http://portal.test" };
}

const lane = {
  origin: { company: "EMIT ALLEN", address1: "2437 Allen Avenue", city: "Sheridan", state: "WY", postalCode: "82801", country: "US" },
  destination: { company: "Receiver", address1: "100 Market", city: "Houston", state: "TX", postalCode: "77002", country: "US" },
};

describe("truck type is required on portal save", () => {
  it("rejects a create or a form save with no truck type, and still allows a stage-only patch", async () => {
    expect(orderInputSchema.safeParse({ salesOrderNumber: "SO-TRUCK", ...lane }).success).toBe(false);
    expect(orderInputSchema.safeParse({ salesOrderNumber: "SO-TRUCK", ...lane, truckType: null }).success).toBe(false);
    expect(orderInputSchema.safeParse({ salesOrderNumber: "SO-TRUCK", ...lane, truckType: "   " }).success).toBe(false);
    expect(orderInputSchema.parse({ salesOrderNumber: "SO-TRUCK", ...lane, truckType: "53' Flatbed" }).truckType).toBe("53' Flatbed");
    expect(orderPatchSchema.safeParse({ portalStatus: "ready_to_ship" }).success).toBe(true);
    expect(orderPatchSchema.safeParse({ truckType: null }).success).toBe(false);
    expect(orderPatchSchema.safeParse({ truckType: "" }).success).toBe(false);
    expect(orderPatchSchema.parse({ truckType: "Hot Shot" }).truckType).toBe("Hot Shot");

    const cookie = await sessionCookie(customerSession());
    const missing = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({ salesOrderNumber: "SO-TRUCK-MISSING", ...lane }),
      }),
    );
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toBe("Truck type is required.");

    const created = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({ salesOrderNumber: "SO-TRUCK-OK", ...lane, truckType: "53' Flatbed" }),
      }),
    );
    expect(created.status).toBe(201);
    const order = (await created.json()).order as CustomerOrder;
    expect(order.truckType).toBe("53' Flatbed");

    const cleared = await patchOrderRoute(
      new Request(`http://portal.test/api/orders/${order.id}`, {
        method: "PATCH",
        headers: headers(cookie),
        body: JSON.stringify({ truckType: null, comments: "Keep the type" }),
      }),
      { params: Promise.resolve({ id: order.id }) },
    );
    expect(cleared.status).toBe(400);
    expect((await cleared.json()).error).toBe("Truck type is required.");

    await ctx.db.prepare(`UPDATE loads SET truck_type = NULL WHERE id = ?`).run(order.id);
    const stageOnly = await patchOrderRoute(
      new Request(`http://portal.test/api/orders/${order.id}`, {
        method: "PATCH",
        headers: headers(cookie),
        body: JSON.stringify({ portalStatus: "ready_to_ship" }),
      }),
      { params: Promise.resolve({ id: order.id }) },
    );
    expect(stageOnly.status).toBe(200);
    expect((await stageOnly.json()).order.truckType).toBeNull();

    const formSave = await patchOrderRoute(
      new Request(`http://portal.test/api/orders/${order.id}`, {
        method: "PATCH",
        headers: headers(cookie),
        body: JSON.stringify({ truckType: payloadFromDraft({ ...emptyDraft(), truckType: "" }).truckType }),
      }),
      { params: Promise.resolve({ id: order.id }) },
    );
    expect(formSave.status).toBe(400);
    expect((await formSave.json()).error).toBe("Truck type is required.");

    const filled = await patchOrderRoute(
      new Request(`http://portal.test/api/orders/${order.id}`, {
        method: "PATCH",
        headers: headers(cookie),
        body: JSON.stringify({ truckType: "Hot Shot" }),
      }),
      { params: Promise.resolve({ id: order.id }) },
    );
    expect(filled.status).toBe(200);
    expect((await filled.json()).order.truckType).toBe("Hot Shot");
  });

  it("asks for a truck type on the form and stops save before the API", () => {
    const form = readFileSync("components/load-form.tsx", "utf8");
    const dashboard = readFileSync("components/dashboard.tsx", "utf8");
    expect(form).toContain('aria-label="Truck Type"');
    expect(form).toContain("Truck Type");
    expect(form).not.toContain("Truck Type (optional)");
    expect(dashboard).toContain('setFormError("Truck type is required.")');
    expect(dashboard).toContain('setTruckTypeError("Truck type is required.")');
    expect(form).toContain("truckTypeError");
    expect(payloadFromDraft({ ...emptyDraft(), truckType: "" }).truckType).toBeNull();
  });
});
