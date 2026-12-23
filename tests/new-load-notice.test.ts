import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PATCH as setOwnerRoute } from "@/app/api/admin/orders/[id]/owner/route";
import { GET as getBuilderLoad } from "@/app/api/integrations/sam-load/route";
import { GET as listOrdersRoute } from "@/app/api/orders/route";
import { GET as getOrderRoute, PATCH as patchOrderRoute } from "@/app/api/orders/[id]/route";
import { POST as createOrderRoute } from "@/app/api/orders/route";
import { presentCustomerOrder } from "@/lib/customer-view";
import { formatEnteredBy } from "@/lib/entered-by";
import { assignLoadOwner } from "@/lib/load-owner";
import { loadBuilderPayload } from "@/lib/load-builder";
import { loadBuilderNotice, newLoadSlackText, readyToShipSlackText, slackUserIdForOwner, type SlackStop } from "@/lib/slack-new-load";
import type { PortalContext } from "@/lib/db";
import type { CustomerOrder, Session, Stop } from "@/lib/types";
import { adminSession, customerSession, seededPortal, sessionCookie } from "./helpers";

let ctx: PortalContext;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  ctx = await seededPortal();
  for (const key of ["SLACK_NEW_LOADS_WEBHOOK_URL", "SLACK_USER_ID_DREW", "SLACK_USER_ID_AINSLEY", "LOAD_BUILDER_SECRET"]) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.SLACK_NEW_LOADS_WEBHOOK_URL;
  delete process.env.SLACK_USER_ID_DREW;
  delete process.env.SLACK_USER_ID_AINSLEY;
  delete process.env.LOAD_BUILDER_SECRET;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function headers(cookie: string): HeadersInit {
  return { "content-type": "application/json", cookie, host: "portal.test", origin: "http://portal.test" };
}

const emit = {
  company: "EMIT ALLEN",
  address1: "2437 Allen Avenue",
  city: "Sheridan",
  state: "WY",
  postalCode: "82801",
};

function destination(state: string) {
  return { company: "Receiver", address1: "100 Market", city: "Houston", state, postalCode: "77002" };
}

describe("load owner", () => {
  it("gives Drew flatbed and hot shot into Texas, and Ainsley everything else", () => {
    expect(assignLoadOwner({ destinationState: "TX", equipment: "53' Flatbed" })).toEqual({ owner: "Drew", needsCheck: false });
    expect(assignLoadOwner({ destinationState: "Texas", equipment: "Flatbed" })).toEqual({ owner: "Drew", needsCheck: false });
    expect(assignLoadOwner({ destinationState: "tx", equipment: "Hot Shot" })).toEqual({ owner: "Drew", needsCheck: false });
    expect(assignLoadOwner({ destinationState: "TX", equipment: "hot-shot" })).toEqual({ owner: "Drew", needsCheck: false });
    expect(assignLoadOwner({ destinationState: "CO", equipment: "48' Flatbed" })).toEqual({ owner: "Ainsley", needsCheck: false });
    expect(assignLoadOwner({ destinationState: "OK", equipment: "Hot Shot" })).toEqual({ owner: "Ainsley", needsCheck: false });
    expect(assignLoadOwner({ destinationState: "TX", equipment: "24' Box Truck" })).toEqual({ owner: "Ainsley", needsCheck: false });
    expect(assignLoadOwner({ destinationState: "TX", equipment: "Multi Stop Box Truck" })).toEqual({ owner: "Ainsley", needsCheck: false });
    expect(assignLoadOwner({ destinationState: "TX", equipment: "Sprinter Van" })).toEqual({ owner: "Ainsley", needsCheck: false });
    expect(assignLoadOwner({ destinationState: "TX", equipment: "Conestoga" })).toEqual({ owner: "Ainsley", needsCheck: false });
    expect(assignLoadOwner({ destinationState: "TX", equipment: "LTL" })).toEqual({ owner: "Ainsley", needsCheck: false });
    expect(assignLoadOwner({ destinationState: null, equipment: "Multi Stop Box Truck" })).toEqual({ owner: "Ainsley", needsCheck: true });
    expect(assignLoadOwner({ destinationState: "OK", equipment: null })).toEqual({ owner: "Ainsley", needsCheck: true });
    expect(assignLoadOwner({ destinationState: "TX", equipment: null })).toEqual({ owner: "Ainsley", needsCheck: true });
    expect(assignLoadOwner({ destinationState: "TX", equipment: "   " })).toEqual({ owner: "Ainsley", needsCheck: true });
    expect(assignLoadOwner({ destinationState: null, equipment: "53' Flatbed" })).toEqual({ owner: "Ainsley", needsCheck: true });
    expect(assignLoadOwner({ destinationState: null, equipment: null })).toEqual({ owner: "Ainsley", needsCheck: true });
    expect(assignLoadOwner({ destinationCity: "Price", destinationState: "UT", equipment: "24' Box Truck" })).toEqual({
      owner: "Drew",
      needsCheck: false,
    });
    expect(assignLoadOwner({ destinationCity: " price ", destinationState: "utah", equipment: "LTL" })).toEqual({
      owner: "Drew",
      needsCheck: false,
    });
    expect(assignLoadOwner({ destinationCity: "Price", destinationState: "UT", equipment: null })).toEqual({
      owner: "Drew",
      needsCheck: false,
    });
    expect(assignLoadOwner({ destinationCity: "Price", destinationState: "CO", equipment: "24' Box Truck" })).toEqual({
      owner: "Ainsley",
      needsCheck: false,
    });
    expect(assignLoadOwner({ destinationCity: "Price", destinationState: "TX", equipment: "24' Box Truck" })).toEqual({
      owner: "Ainsley",
      needsCheck: false,
    });
  });

  it("stores Drew for a box truck delivered to Price, UT", async () => {
    const cookie = await sessionCookie(customerSession());
    const created = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({
          salesOrderNumber: "SO-PRICE",
          origin: emit,
          destination: { company: "Mine", address1: "1 Main", city: "Price", state: "UT", postalCode: "84501" },
          truckType: "24' Box Truck",
        }),
      }),
    );
    expect(created.status).toBe(201);
    const row = (await ctx.db.prepare(`SELECT owner, owner_needs_check FROM loads WHERE sales_order_number = ?`).get("SO-PRICE")) as {
      owner: string;
      owner_needs_check: number;
    };
    expect(row).toEqual({ owner: "Drew", owner_needs_check: 0 });
  });
});

describe("new load slack text", () => {
  it("tells Load Builder only about Being Prepared and Ready to Ship", () => {
    expect(loadBuilderNotice("being_prepared")).toBe("being_prepared");
    expect(loadBuilderNotice("ready_to_ship")).toBe("ready_to_ship");
    expect(loadBuilderNotice("in_transit")).toBeNull();
    expect(loadBuilderNotice("delivered")).toBeNull();
    expect(loadBuilderNotice("shipped")).toBeNull();
    expect(loadBuilderNotice("cancelled")).toBeNull();
  });

  const notice = {
    salesOrderNumber: "SO-1",
    origin: { city: "Sheridan", state: "WY" },
    destination: { city: "Houston", state: "TX" },
    equipment: "53' Flatbed",
    owner: "Drew" as const,
    enteredByName: "Jane Doe",
    enteredByEmail: "jane@emit.example",
  };

  it("names the owner and who entered the load, and never includes a price", () => {
    const text = newLoadSlackText(notice, {});
    expect(text.startsWith("Order received - Being Prepared\n")).toBe(true);
    expect(text).toContain("SO: SO-1");
    expect(text).toContain("Origin: Sheridan, WY");
    expect(text).toContain("Destination: Houston, TX");
    expect(text).not.toContain("—");
    expect(text).not.toContain("USA");
    expect(text).not.toMatch(/New load request/i);
    expect(text).not.toContain("Ready to Ship");
    expect(text).toContain("Owner: Drew");
    expect(text).not.toContain("Needs a human check");
    expect(text).toContain("Entered by: Jane Doe (jane@emit.example)");
    expect(text).not.toMatch(/carrier|8765|customerCost|\$/i);
    const unclear = newLoadSlackText({ ...notice, owner: "Ainsley", equipment: null, needsCheck: true }, {});
    expect(unclear).toContain("Owner: Ainsley");
    expect(unclear).toContain("Needs a human check. Equipment or destination was missing.");
    expect(unclear).toContain("Equipment: not set");
    expect(unclear).not.toContain("<@");
  });

  it("mentions a Slack user id and falls back to the plain name", () => {
    expect(slackUserIdForOwner("Drew", {})).toBeNull();
    expect(slackUserIdForOwner("Drew", { SLACK_USER_ID_DREW: "not an id" })).toBeNull();
    const ready = readyToShipSlackText(
      {
        salesOrderNumber: "so-44",
        origin: {
          company: "EMIT TECHNOLOGIES",
          address1: "2437 Allen Avenue",
          address2: "Dock 2",
          city: "Sheridan",
          state: "WY",
          country: "US",
        },
        destination: {
          company: "SPITZER INDUSTRIES, INC.",
          address1: "10543 Fisher Road",
          city: "Houston",
          state: "TX",
          country: "US",
        },
        equipment: "48' Flatbed",
        shipDate: "2026-11-05",
        shipTime: "14:00",
        deliveryDate: "2026-11-07",
        owner: "Drew",
        enteredByName: null,
        enteredByEmail: null,
      },
      { SLACK_USER_ID_DREW: "UDREW123" },
    );
    expect(ready).toBe(
      [
        "Ready to Ship",
        "SO: SO-44",
        "Origin: EMIT TECHNOLOGIES — 2437 Allen Avenue, Dock 2, Sheridan, WY, USA",
        "Destination: SPITZER INDUSTRIES, INC. — 10543 Fisher Road, Houston, TX, USA",
        "Equipment: 48' Flatbed",
        "Ship date: 2026-11-05 at 14:00",
        "Delivery date: 2026-11-07",
        "Owner: <@UDREW123>",
      ].join("\n"),
    );
    expect(ready).not.toMatch(/pay|rate|\$|New load request|Being Prepared/i);
    const datedOnly = readyToShipSlackText({ ...notice, shipDate: "2026-11-10", salesOrderNumber: "so-44" }, {});
    expect(datedOnly).toContain("Ship date: 2026-11-10");
    expect(datedOnly).not.toContain(" at ");
    expect(datedOnly).not.toContain("Delivery date");
    const timeOnly = readyToShipSlackText({ ...notice, shipTime: "09:30" }, {});
    expect(timeOnly).toContain("Ship date: not set");
    expect(timeOnly).toContain("Ship time: 09:30");
    expect(newLoadSlackText(notice, { SLACK_USER_ID_DREW: "UDREW123" })).toContain("Owner: <@UDREW123>");
    expect(newLoadSlackText({ ...notice, owner: "Ainsley" }, { SLACK_USER_ID_AINSLEY: "WAINSLEY1" })).toContain(
      "Owner: <@WAINSLEY1>",
    );
    expect(formatEnteredBy(null, null)).toBe("Unknown");
    expect(formatEnteredBy("M. Gray", null)).toBe("M. Gray");
    expect(formatEnteredBy(null, "jane@emit.example")).toBe("jane@emit.example");
    expect(formatEnteredBy("  ", "jane@emit.example")).toBe("jane@emit.example");
  });

  it("adds the zip on a single-drop load and leaves the other lines unchanged", () => {
    const origin = {
      company: "EMIT TECHNOLOGIES",
      address1: "2437 Allen Avenue",
      address2: "Dock 2",
      city: "Sheridan",
      state: "WY",
      postalCode: "82801",
      country: "US",
    };
    const destination = {
      company: "SPITZER INDUSTRIES, INC.",
      address1: "10543 Fisher Road",
      city: "Houston",
      state: "TX",
      postalCode: "77002",
      country: "US",
    };
    const notice = {
      salesOrderNumber: "so-44",
      origin,
      destination,
      equipment: "48' Flatbed",
      shipDate: "2026-11-05",
      shipTime: "14:00",
      deliveryDate: "2026-11-07",
      owner: "Drew" as const,
      enteredByName: null,
      enteredByEmail: null,
    };
    const text = readyToShipSlackText(notice, { SLACK_USER_ID_DREW: "UDREW123" });
    expect(text).toBe(
      [
        "Ready to Ship",
        "SO: SO-44",
        "Origin: EMIT TECHNOLOGIES — 2437 Allen Avenue, Dock 2, Sheridan, WY 82801, USA",
        "Destination: SPITZER INDUSTRIES, INC. — 10543 Fisher Road, Houston, TX 77002, USA",
        "Equipment: 48' Flatbed",
        "Ship date: 2026-11-05 at 14:00",
        "Delivery date: 2026-11-07",
        "Owner: <@UDREW123>",
      ].join("\n"),
    );

    const stops: SlackStop[] = [
      { id: "p", kind: "pickup", place: origin },
      { id: "d", kind: "drop", place: destination },
    ];
    expect(readyToShipSlackText({ ...notice, stops }, { SLACK_USER_ID_DREW: "UDREW123" })).toBe(
      [
        "Ready to Ship",
        "SO: SO-44",
        "Origin: EMIT TECHNOLOGIES — 2437 Allen Avenue, Dock 2, Sheridan, WY 82801, USA",
        "Destination: SPITZER INDUSTRIES, INC. — 10543 Fisher Road, Houston, TX 77002, USA",
        "Stops: 2 (1 pickup, 1 drop)",
        "Pickup 1 of 1: EMIT TECHNOLOGIES — 2437 Allen Avenue, Dock 2, Sheridan, WY 82801, USA",
        "Drop 1 of 1: SPITZER INDUSTRIES, INC. — 10543 Fisher Road, Houston, TX 77002, USA | SO: SO-44",
        "Equipment: 48' Flatbed",
        "Ship date: 2026-11-05 at 14:00",
        "Delivery date: 2026-11-07",
        "Owner: <@UDREW123>",
      ].join("\n"),
    );
  });

  it("lists every stop, the short zip, and a cleaned note on a five-stop load", () => {
    const place = (
      company: string,
      address1: string,
      city: string,
      state: string,
      postalCode: string,
    ): SlackStop["place"] => ({ company, address1, city, state, postalCode, country: "US" });
    const stops: SlackStop[] = [
      {
        id: "p1",
        kind: "pickup",
        place: place("EMIT NORTH", "2571 North Main Street", "Sheridan", "WY", "82801"),
        schedule: {
          date: "2026-11-18",
          appointmentStart: "08:00",
          appointmentEnd: "10:00",
          appointmentText: null,
          arrivedAt: null,
          departedAt: null,
        },
      },
      { id: "d1", kind: "drop", place: place("KODIAK FAS SERVICES", "1324 W Derrick Road", "Carlsbad", "NM", "8133") },
      { id: "d2", kind: "drop", place: place("KODIAK GAS SERVICES", "827 Allison Crane Drive", "Pecos", "TX", "79772") },
      {
        id: "d3",
        kind: "drop",
        place: place("EMIT TECHNOLOGIES MIDLAND DCO1", "5308 South County Road 1180", "Midland", "TX", "79706"),
      },
      { id: "d4", kind: "drop", place: place("KODIAK GAS SERVICES", "11503 US Highway 59 N", "Victoria", "TX", "77905") },
    ];
    const salesOrders = [
      { number: "SO-3705", stopId: "d1" },
      { number: "SO-3402", stopId: "d2" },
      { number: "SO-3561", stopId: "d2" },
      { number: "TO-MID", stopId: "d3" },
      { number: "SO-3433", stopId: "d4" },
    ];
    const notice = {
      salesOrderNumber: "SO-3705, SO-3402, SO-3561, TO-MID, SO-3433",
      origin: stops[0].place,
      destination: stops[4].place,
      equipment: "53' Flatbed",
      shipDate: "2026-11-18",
      owner: "Drew" as const,
      enteredByName: "M. Gray",
      enteredByEmail: "m.gray@emit.example",
      stops,
      salesOrders,
      comments: "Call Kodiak before the Pecos drop. Carrier pay is 8765.43. EMIT cost is 2400. This was built in SAM.",
    };
    const ready = readyToShipSlackText(notice, {});
    expect(ready).toBe(
      [
        "Ready to Ship",
        "SO: SO-3705, SO-3402, SO-3561, TO-MID, SO-3433",
        "Origin: EMIT NORTH — 2571 North Main Street, Sheridan, WY 82801, USA",
        "Destination: KODIAK GAS SERVICES — 11503 US Highway 59 N, Victoria, TX 77905, USA",
        "Stops: 5 (1 pickup, 4 drops)",
        "Pickup 1 of 1: EMIT NORTH — 2571 North Main Street, Sheridan, WY 82801, USA | Schedule: Nov 18 · 08:00–10:00",
        "Drop 1 of 4: KODIAK FAS SERVICES — 1324 W Derrick Road, Carlsbad, NM 8133, USA | SO: SO-3705",
        "Drop 2 of 4: KODIAK GAS SERVICES — 827 Allison Crane Drive, Pecos, TX 79772, USA | SO: SO-3402, SO-3561",
        "Drop 3 of 4: EMIT TECHNOLOGIES MIDLAND DCO1 — 5308 South County Road 1180, Midland, TX 79706, USA | SO: TO-MID",
        "Drop 4 of 4: KODIAK GAS SERVICES — 11503 US Highway 59 N, Victoria, TX 77905, USA | SO: SO-3433",
        "Equipment: 53' Flatbed",
        "Ship date: 2026-11-18",
        "Owner: Drew",
        "Notes: Call Kodiak before the Pecos drop.",
      ].join("\n"),
    );
    expect(ready).not.toMatch(/8765|\$|carrier pay|customerCost|\bSAM\b|EMIT cost|price/i);
    const prepared = newLoadSlackText(notice, {});
    expect(prepared.startsWith("Order received - Being Prepared\n")).toBe(true);
    expect(prepared).toContain("Drop 2 of 4: KODIAK GAS SERVICES — 827 Allison Crane Drive, Pecos, TX 79772, USA | SO: SO-3402, SO-3561");
    expect(prepared).toContain("Notes: Call Kodiak before the Pecos drop.");
    expect(prepared).toContain("Entered by: M. Gray (m.gray@emit.example)");
    expect(prepared).not.toMatch(/New load request|Ready to Ship|8765|\$|carrier pay|\bSAM\b|EMIT cost/i);

    const route: Stop[] = stops.map((stop) => ({
      id: stop.id,
      kind: stop.kind,
      place: {
        company: stop.place.company ?? "",
        address1: stop.place.address1 ?? "",
        address2: "",
        city: stop.place.city ?? "",
        state: stop.place.state ?? "",
        postalCode: stop.place.postalCode ?? "",
        country: stop.place.country ?? "",
      },
      ...(stop.schedule ? { schedule: stop.schedule } : {}),
    }));
    const payload = loadBuilderPayload({
      id: "order-five",
      salesOrderNumber: notice.salesOrderNumber,
      salesOrders,
      stops: route,
      portalStatus: "ready_to_ship",
      truckType: "53' Flatbed",
      comments: "",
      createdBy: "M. Gray",
      owner: "Drew",
    } as CustomerOrder);
    expect((payload.stops as Array<{ salesOrders: string[]; postalCode: string }>).map((stop) => stop.salesOrders)).toEqual([
      [],
      ["SO-3705"],
      ["SO-3402", "SO-3561"],
      ["TO-MID"],
      ["SO-3433"],
    ]);
    expect((payload.stops as Array<{ postalCode: string }>)[1].postalCode).toBe("8133");
    for (const stop of payload.stops as Array<{ salesOrders: string[] }>) {
      if (stop.salesOrders.length) expect(ready).toContain(`SO: ${stop.salesOrders.join(", ")}`);
    }

    const secondPickup: SlackStop = {
      id: "p2",
      kind: "pickup",
      place: place("EMIT ALLEN", "2437 Allen Avenue", "Sheridan", "WY", "82801"),
    };
    const extra = readyToShipSlackText(
      {
        ...notice,
        comments: null,
        stops: [stops[0], secondPickup, stops[4]],
        salesOrders: [{ number: "SO-3433", stopId: "d4" }],
        salesOrderNumber: "SO-3433",
        destination: stops[4].place,
      },
      {},
    );
    expect(extra).toContain("Stops: 3 (2 pickups, 1 drop)");
    expect(extra).toContain("Pickup 1 of 2: EMIT NORTH — 2571 North Main Street, Sheridan, WY 82801, USA | Schedule: Nov 18 · 08:00–10:00");
    expect(extra).toContain("Pickup 2 of 2: EMIT ALLEN — 2437 Allen Avenue, Sheridan, WY 82801, USA");
    expect(extra).toContain("Drop 1 of 1: KODIAK GAS SERVICES — 11503 US Highway 59 N, Victoria, TX 77905, USA | SO: SO-3433");
    expect(extra).not.toContain("Notes:");
  });
});

describe("entered by on a new load", () => {
  it("stores the signed-in person and shows that name and email to EMIT and Select", async () => {
    const cookie = await sessionCookie(customerSession());
    const admin = await sessionCookie(adminSession());
    let posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      posts.push(`${url}\n${String(init?.body)}`);
      return new Response("ok", { status: 200 });
    });

    const quiet = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({
          salesOrderNumber: "SO-QUIET",
          origin: emit,
          destination: destination("TX"),
          truckType: "53' Flatbed",
          customerCost: 1750,
          comments: "carrier pay 8765.43 must stay out of slack",
        }),
      }),
    );
    expect(quiet.status).toBe(201);
    expect(posts).toHaveLength(0);
    const created = (await quiet.json()).order as CustomerOrder;
    expect(created.enteredByName).toBe("M. Gray");
    expect(created.enteredByEmail).toBe("m.gray@emit.example");
    expect(created).not.toHaveProperty("owner");
    expect(created).not.toHaveProperty("ownerNeedsCheck");
    const quietRow = (await ctx.db.prepare(`SELECT owner, owner_needs_check FROM loads WHERE sales_order_number = ?`).get("SO-QUIET")) as {
      owner: string;
      owner_needs_check: number;
    };
    expect(quietRow).toEqual({ owner: "Drew", owner_needs_check: 0 });
    expect(formatEnteredBy(created.enteredByName, created.enteredByEmail)).toBe("M. Gray (m.gray@emit.example)");
    expect(created.customerCost).toBeUndefined();
    expect(created.pendingReviewCount).toBeUndefined();
    expect(created.buildStatus).toBeNull();
    expect(JSON.stringify(created)).not.toMatch(/carrierPay|carrier_pay|pendingReviewCount|samBuild/);

    process.env.SLACK_NEW_LOADS_WEBHOOK_URL = "https://hooks.slack.test/new-loads";
    process.env.SLACK_USER_ID_DREW = "UDREW123";
    const sent = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({
          salesOrderNumber: "SO-SLACK",
          origin: emit,
          destination: destination("TX"),
          truckType: "Hot Shot",
          customerCost: 1800,
        }),
      }),
    );
    expect(sent.status).toBe(201);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("https://hooks.slack.test/new-loads");
    expect(posts[0]).toContain("Order received - Being Prepared");
    expect(posts[0]).not.toMatch(/New load request/i);
    expect(posts[0]).not.toContain("Ready to Ship");
    expect(posts[0]).toContain("Owner: <@UDREW123>");
    expect(posts[0]).toContain("Entered by: M. Gray (m.gray@emit.example)");
    expect(posts[0]).not.toMatch(/1800|1750|carrier|8765|\$/);

    const sentOrder = (await sent.json()).order as CustomerOrder;
    expect(sentOrder.buildStatus).toBe("Sent to Slack");
    const id = sentOrder.id;
    const selectView = await getOrderRoute(new Request("http://portal.test/api/orders/" + id, { headers: headers(admin) }), {
      params: Promise.resolve({ id }),
    });
    const selectOrder = (await selectView.json()).order as CustomerOrder;
    expect(selectOrder.enteredByName).toBe("M. Gray");
    expect(selectOrder.enteredByEmail).toBe("m.gray@emit.example");
    expect(selectOrder.owner).toBe("Drew");
    expect(selectOrder.ownerNeedsCheck).toBe(false);
    expect(formatEnteredBy(selectOrder.enteredByName, selectOrder.enteredByEmail)).toBe("M. Gray (m.gray@emit.example)");

    const emitView = await getOrderRoute(new Request("http://portal.test/api/orders/" + id, { headers: headers(cookie) }), {
      params: Promise.resolve({ id }),
    });
    const emitOrder = (await emitView.json()).order as CustomerOrder;
    expect(emitOrder.enteredByName).toBe("M. Gray");
    expect(emitOrder.enteredByEmail).toBe("m.gray@emit.example");
    expect(emitOrder).not.toHaveProperty("owner");
    expect(emitOrder).not.toHaveProperty("ownerNeedsCheck");
    expect(emitOrder.customerCost).toBeUndefined();
    expect(emitOrder.pendingReviewCount).toBeUndefined();
    expect(JSON.stringify(emitOrder)).not.toMatch(/carrierPay|carrier_pay|8765|pendingReviewCount|samBuild/);

    const viewer = await sessionCookie({
      userId: "emit-viewer-1",
      email: "viewer@emit.example",
      name: "View Only",
      role: "emit_viewer",
    });
    const viewerDetail = await getOrderRoute(new Request("http://portal.test/api/orders/" + id, { headers: headers(viewer) }), {
      params: Promise.resolve({ id }),
    });
    const viewerOrder = (await viewerDetail.json()).order as CustomerOrder;
    expect(formatEnteredBy(viewerOrder.enteredByName, viewerOrder.enteredByEmail)).toBe("M. Gray (m.gray@emit.example)");
    expect(viewerOrder.customerCost).toBeUndefined();

    const lead = await sessionCookie({
      userId: "emit-admin-1",
      email: "lead@emit.example",
      name: "EMIT Lead",
      role: "emit_admin",
    });
    const leadDetail = await getOrderRoute(new Request("http://portal.test/api/orders/" + id, { headers: headers(lead) }), {
      params: Promise.resolve({ id }),
    });
    const leadOrder = (await leadDetail.json()).order as CustomerOrder;
    expect(leadOrder.enteredByEmail).toBe("m.gray@emit.example");
    expect(leadOrder.customerCost).toBeNull();
    expect(leadOrder.pendingReviewCount).toBeUndefined();

    const preview = presentCustomerOrder(selectOrder, { role: "admin", viewAs: { access: "regular", permission: "add" } });
    expect(preview.enteredByName).toBe("M. Gray");
    expect(preview.enteredByEmail).toBe("m.gray@emit.example");
    expect(preview).not.toHaveProperty("owner");
    expect(preview).not.toHaveProperty("ownerNeedsCheck");
    expect(preview.customerCost).toBeUndefined();
    expect(preview.pendingReviewCount).toBeUndefined();
    expect(JSON.stringify(preview)).not.toMatch(/carrierPay|carrier_pay|8765|pendingReviewCount|samBuild/);

    const viewAs = await getOrderRoute(
      new Request("http://portal.test/api/orders/" + id, { headers: headers(`${admin}; portal_view_as=regular:view`) }),
      { params: Promise.resolve({ id }) },
    );
    const viewAsOrder = (await viewAs.json()).order as CustomerOrder;
    expect(viewAsOrder.enteredByEmail).toBe("m.gray@emit.example");
    expect(viewAsOrder).not.toHaveProperty("owner");
    expect(viewAsOrder.customerCost).toBeUndefined();
    expect(viewAsOrder.pendingReviewCount).toBeUndefined();
    expect(JSON.stringify(viewAsOrder)).not.toMatch(/carrierPay|carrier_pay|samBuild/);
    expect(viewAsOrder.buildStatus).toBe("Sent to Slack");

    const older = await ctx.db.prepare(`SELECT id FROM loads WHERE entered_by_email IS NULL LIMIT 1`).get();
    const oldId = String(older?.id);
    const oldSelect = await getOrderRoute(new Request("http://portal.test/api/orders/" + oldId, { headers: headers(admin) }), {
      params: Promise.resolve({ id: oldId }),
    });
    const oldOrder = (await oldSelect.json()).order as CustomerOrder;
    expect(oldOrder.enteredByName).toBeNull();
    expect(oldOrder.enteredByEmail).toBeNull();
    expect(formatEnteredBy(oldOrder.enteredByName, oldOrder.enteredByEmail)).toBe("Unknown");
  });

  it("rejects a portal create with no truck type, and still lets Select reassign the owner", async () => {
    process.env.SLACK_NEW_LOADS_WEBHOOK_URL = "https://hooks.slack.test/new-loads";
    process.env.SLACK_USER_ID_AINSLEY = "UAINSLEY1";
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      posts.push(`${url}\n${String(init?.body)}`);
      return new Response("ok", { status: 200 });
    });
    const cookie = await sessionCookie(customerSession());
    const admin = await sessionCookie(adminSession());
    const missing = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({
          salesOrderNumber: "SO-CHECK-MISSING",
          origin: emit,
          destination: destination("TX"),
          customerCost: 2200,
        }),
      }),
    );
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toBe("Truck type is required.");
    expect(posts).toHaveLength(0);

    const created = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({
          salesOrderNumber: "SO-CHECK",
          origin: emit,
          destination: destination("TX"),
          truckType: "24' Box Truck",
          customerCost: 2200,
        }),
      }),
    );
    expect(created.status).toBe(201);
    const emitOrder = (await created.json()).order as CustomerOrder;
    expect(emitOrder).not.toHaveProperty("owner");
    expect(JSON.stringify(emitOrder)).not.toMatch(/"owner"|Ainsley|2200/);
    const id = emitOrder.id;
    const row = (await ctx.db.prepare(`SELECT owner, owner_needs_check FROM loads WHERE id = ?`).get(id)) as {
      owner: string;
      owner_needs_check: number;
    };
    expect(row).toEqual({ owner: "Ainsley", owner_needs_check: 0 });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("Owner: <@UAINSLEY1>");
    expect(posts[0]).not.toContain("Needs a human check. Equipment or destination was missing.");
    expect(posts[0]).not.toMatch(/2200|carrier|8765/);

    const listed = await listOrdersRoute(new Request("http://portal.test/api/orders?q=SO-CHECK", { headers: headers(cookie) }));
    expect(JSON.stringify(await listed.json())).not.toMatch(/"owner"|ownerNeedsCheck|Ainsley/);
    const selectList = await listOrdersRoute(new Request("http://portal.test/api/orders?q=SO-CHECK", { headers: headers(admin) }));
    const selectRow = (await selectList.json()).orders.find((order: CustomerOrder) => order.id === id);
    expect(selectRow.owner).toBe("Ainsley");
    expect(selectRow.ownerNeedsCheck).toBe(false);

    const moved = await setOwnerRoute(
      new Request(`http://portal.test/api/admin/orders/${id}/owner`, {
        method: "PATCH",
        headers: headers(admin),
        body: JSON.stringify({ owner: "Drew" }),
      }),
      { params: Promise.resolve({ id }) },
    );
    expect(moved.status).toBe(200);
    expect((await moved.json()).order).toMatchObject({ owner: "Drew", ownerNeedsCheck: false });
    expect(posts).toHaveLength(1);

    const denied = await setOwnerRoute(
      new Request(`http://portal.test/api/admin/orders/${id}/owner`, {
        method: "PATCH",
        headers: headers(cookie),
        body: JSON.stringify({ owner: "Ainsley" }),
      }),
      { params: Promise.resolve({ id }) },
    );
    expect(denied.status).toBe(403);
    const after = (await ctx.db.prepare(`SELECT owner FROM loads WHERE id = ?`).get(id)) as { owner: string };
    expect(after.owner).toBe("Drew");
    expect(posts).toHaveLength(1);

    const preview = await getOrderRoute(
      new Request("http://portal.test/api/orders/" + id, { headers: headers(`${admin}; portal_view_as=regular:add`) }),
      { params: Promise.resolve({ id }) },
    );
    expect((await preview.json()).order).not.toHaveProperty("owner");
  });

  it("still saves the load when Slack does not answer", async () => {
    process.env.SLACK_NEW_LOADS_WEBHOOK_URL = "https://hooks.slack.test/down";
    vi.stubGlobal("fetch", async () => {
      throw new Error("slack down");
    });
    const response = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(await sessionCookie({ ...customerSession(), name: "Jane Doe", email: "jane@emit.example" } satisfies Session)),
        body: JSON.stringify({
          salesOrderNumber: "SO-SLACK-DOWN",
          origin: emit,
          destination: destination("CO"),
          truckType: "20' Box Truck",
        }),
      }),
    );
    expect(response.status).toBe(201);
    expect((await response.json()).order.buildStatus).toBeNull();
  });

  it("does not mark Sent to Slack when Slack rejects the note", async () => {
    process.env.SLACK_NEW_LOADS_WEBHOOK_URL = "https://hooks.slack.test/reject";
    vi.stubGlobal("fetch", async () => new Response("no", { status: 500 }));
    const response = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(await sessionCookie(customerSession())),
        body: JSON.stringify({
          salesOrderNumber: "SO-SLACK-500",
          origin: emit,
          destination: destination("CO"),
          truckType: "Flatbed",
        }),
      }),
    );
    expect(response.status).toBe(201);
    expect((await response.json()).order.buildStatus).toBeNull();
  });
});

describe("stage changes", () => {
  it("lets an add-loads user move Being Prepared to Ready to Ship once, and records History", async () => {
    process.env.SLACK_NEW_LOADS_WEBHOOK_URL = "https://hooks.slack.test/new-loads";
    process.env.SLACK_USER_ID_DREW = "UDREW123";
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      posts.push(String(init?.body));
      return new Response("ok", { status: 200 });
    });
    const cookie = await sessionCookie(customerSession());
    const created = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({
          salesOrderNumber: "so-stage",
          origin: emit,
          destination: destination("TX"),
          truckType: "53' Flatbed",
          shipDate: "2026-11-10",
          shipTime: "14:00",
          mustDeliverDate: "2026-11-12",
          comments: "carrier pay 8765.43",
        }),
      }),
    );
    expect(created.status).toBe(201);
    const order = (await created.json()).order as CustomerOrder;
    expect(order.stageEvents?.map((event) => event.text)).toEqual(["Stage set to Being Prepared."]);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("Order received - Being Prepared");
    expect(posts[0]).not.toMatch(/New load request/i);
    expect(posts[0]).toContain("SO: SO-STAGE");
    expect(posts[0]).toContain("Origin: EMIT ALLEN — 2437 Allen Avenue, Sheridan, WY 82801, USA");
    expect(posts[0]).toContain("Destination: Receiver — 100 Market, Houston, TX 77002, USA");
    expect(posts[0]).toContain("Stops: 2 (1 pickup, 1 drop)");
    expect(posts[0]).toContain("Pickup 1 of 1: EMIT ALLEN — 2437 Allen Avenue, Sheridan, WY 82801, USA");
    expect(posts[0]).toContain("Drop 1 of 1: Receiver — 100 Market, Houston, TX 77002, USA | SO: SO-STAGE");
    expect(posts[0]).toContain("Ship date: 2026-11-10 at 14:00");
    expect(posts[0]).toContain("Delivery date: 2026-11-12");
    expect(posts[0]).not.toContain("Ready to Ship");
    expect(posts[0]).not.toMatch(/8765|\$|carrier pay/i);

    const viewer = await sessionCookie({
      userId: "emit-viewer-1",
      email: "viewer@emit.example",
      name: "View Only",
      role: "emit_viewer",
      permission: "view",
    });
    const refused = await patchOrderRoute(
      new Request(`http://portal.test/api/orders/${order.id}`, {
        method: "PATCH",
        headers: headers(viewer),
        body: JSON.stringify({ portalStatus: "ready_to_ship" }),
      }),
      { params: Promise.resolve({ id: order.id }) },
    );
    expect(refused.status).toBe(403);

    const moved = await patchOrderRoute(
      new Request(`http://portal.test/api/orders/${order.id}`, {
        method: "PATCH",
        headers: headers(cookie),
        body: JSON.stringify({ portalStatus: "ready_to_ship" }),
      }),
      { params: Promise.resolve({ id: order.id }) },
    );
    expect(moved.status).toBe(200);
    const ready = (await moved.json()).order as CustomerOrder;
    expect(ready.portalStatus).toBe("ready_to_ship");
    expect(ready.stageEvents?.map((event) => event.text)).toEqual([
      "Stage set to Being Prepared.",
      "Stage changed from Being Prepared to Ready to Ship.",
    ]);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toContain("Ready to Ship");
    expect(posts[1]).toContain("SO: SO-STAGE");
    expect(posts[1]).toContain("Origin: EMIT ALLEN — 2437 Allen Avenue, Sheridan, WY 82801, USA");
    expect(posts[1]).toContain("Destination: Receiver — 100 Market, Houston, TX 77002, USA");
    expect(posts[1]).toContain("Stops: 2 (1 pickup, 1 drop)");
    expect(posts[1]).toContain("Drop 1 of 1: Receiver — 100 Market, Houston, TX 77002, USA | SO: SO-STAGE");
    expect(posts[1]).toContain("Equipment: 53' Flatbed");
    expect(posts[1]).toContain("Ship date: 2026-11-10 at 14:00");
    expect(posts[1]).toContain("Delivery date: 2026-11-12");
    expect(posts[1]).toContain("Owner: <@UDREW123>");
    expect(posts[1]).not.toMatch(/8765|\$|carrier pay|New load request/i);

    const again = await patchOrderRoute(
      new Request(`http://portal.test/api/orders/${order.id}`, {
        method: "PATCH",
        headers: headers(cookie),
        body: JSON.stringify({ portalStatus: "shipped" }),
      }),
      { params: Promise.resolve({ id: order.id }) },
    );
    expect(again.status).toBe(200);
    const shippedBody = await again.json();
    expect(shippedBody.order.portalStatus).toBe("in_transit");
    expect(shippedBody.order.stageEvents?.at(-1)?.text).toBe("Stage changed from Ready to Ship to In Transit.");
    expect(posts).toHaveLength(2);

    const back = await patchOrderRoute(
      new Request(`http://portal.test/api/orders/${order.id}`, {
        method: "PATCH",
        headers: headers(cookie),
        body: JSON.stringify({ portalStatus: "ready_to_ship" }),
      }),
      { params: Promise.resolve({ id: order.id }) },
    );
    expect(back.status).toBe(200);
    expect(posts).toHaveLength(2);
  });
});

describe("GET /api/integrations/sam-load", () => {
  it("returns the load-builder stops for one sales order and rejects a missing secret", async () => {
    process.env.LOAD_BUILDER_SECRET = "load-builder-secret-1";
    process.env.SLACK_NEW_LOADS_WEBHOOK_URL = "https://hooks.slack.test/new-loads";
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      posts.push(String(init?.body));
      return new Response("ok", { status: 200 });
    });
    const place = (company: string, address1: string, city: string, state: string, postalCode: string) => ({
      company,
      address1,
      city,
      state,
      postalCode,
      country: "US",
    });
    const cookie = await sessionCookie(customerSession());
    const created = await createOrderRoute(
      new Request("http://portal.test/api/orders", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({
          salesOrders: [
            { number: "SO-3705", stopId: "d1" },
            { number: "SO-3402", stopId: "d2" },
            { number: "SO-3561", stopId: "d2" },
            { number: "TO-MID", stopId: "d3" },
            { number: "SO-3433", stopId: "d4" },
          ],
          stops: [
            { id: "p1", kind: "pickup", place: place("EMIT NORTH", "2571 North Main Street", "Sheridan", "WY", "82801") },
            { id: "d1", kind: "drop", place: place("KODIAK FAS SERVICES", "1324 W Derrick Road", "Carlsbad", "NM", "8133") },
            { id: "d2", kind: "drop", place: place("KODIAK GAS SERVICES", "827 Allison Crane Drive", "Pecos", "TX", "79772") },
            { id: "d3", kind: "drop", place: place("EMIT TECHNOLOGIES MIDLAND DCO1", "5308 South County Road 1180", "Midland", "TX", "79706") },
            { id: "d4", kind: "drop", place: place("KODIAK GAS SERVICES", "11503 US Highway 59 N", "Victoria", "TX", "77905") },
          ],
          truckType: "53' Flatbed",
          shipDate: "2026-11-18",
          customerCost: 2400,
          comments: "Call Kodiak before the Pecos drop. Carrier pay is 8765.43. EMIT cost is 2400. This was built in SAM.",
        }),
      }),
    );
    expect(created.status).toBe(201);
    const order = (await created.json()).order as CustomerOrder;
    expect(posts).toHaveLength(1);
    const sent = JSON.parse(posts[0]) as { text: string };
    expect(sent.text).toContain("Stops: 5 (1 pickup, 4 drops)");
    expect(sent.text).toContain("Drop 1 of 4: KODIAK FAS SERVICES — 1324 W Derrick Road, Carlsbad, NM 8133, USA | SO: SO-3705");
    expect(sent.text).toContain("Drop 2 of 4: KODIAK GAS SERVICES — 827 Allison Crane Drive, Pecos, TX 79772, USA | SO: SO-3402, SO-3561");
    expect(sent.text).toContain("Notes: Call Kodiak before the Pecos drop.");
    expect(sent.text).not.toMatch(/2400|8765|\$|carrier pay|customerCost|\bSAM\b|EMIT cost/i);
    expect(sent.text).toContain("SO: SO-3705, SO-3402, SO-3561, TO-MID, SO-3433");
    expect(sent.text).toContain("Destination: KODIAK GAS SERVICES — 11503 US Highway 59 N, Victoria, TX 77905, USA");

    const bare = await getBuilderLoad(
      new Request("http://portal.test/api/integrations/sam-load", {
        headers: { authorization: "Bearer load-builder-secret-1", host: "portal.test" },
      }),
    );
    expect(bare.status).toBe(400);

    const cookieOnly = await getBuilderLoad(
      new Request("http://portal.test/api/integrations/sam-load?salesOrderNumber=SO-3402", {
        headers: { cookie, host: "portal.test" },
      }),
    );
    expect(cookieOnly.status).toBe(401);

    const wrong = await getBuilderLoad(
      new Request("http://portal.test/api/integrations/sam-load?salesOrderNumber=SO-3402", {
        headers: { authorization: "Bearer not-the-secret", host: "portal.test" },
      }),
    );
    expect(wrong.status).toBe(401);

    const missing = await getBuilderLoad(
      new Request("http://portal.test/api/integrations/sam-load?salesOrderNumber=SO-DOES-NOT-EXIST", {
        headers: { authorization: "Bearer load-builder-secret-1", host: "portal.test" },
      }),
    );
    expect(missing.status).toBe(404);

    const got = await getBuilderLoad(
      new Request("http://portal.test/api/integrations/sam-load?sales_order_number=so-3402", {
        headers: { authorization: "Bearer load-builder-secret-1", host: "portal.test" },
      }),
    );
    expect(got.status).toBe(200);
    const payload = (await got.json()) as { stops: Array<{ salesOrders: string[]; postalCode: string; sequence: number }> };
    expect(payload.stops.map((stop) => stop.salesOrders)).toEqual([[], ["SO-3705"], ["SO-3402", "SO-3561"], ["TO-MID"], ["SO-3433"]]);
    expect(payload.stops[1].postalCode).toBe("8133");
    expect(payload.stops[2].sequence).toBe(3);
    expect(JSON.stringify(payload)).not.toMatch(/carrierPay|carrier_pay|8765/);

    const byId = await getBuilderLoad(
      new Request(`http://portal.test/api/integrations/sam-load?orderId=${order.id}`, {
        headers: { authorization: "Bearer load-builder-secret-1", host: "portal.test" },
      }),
    );
    expect(byId.status).toBe(200);
    expect(((await byId.json()) as { orderId: string }).orderId).toBe(order.id);
  });
});
