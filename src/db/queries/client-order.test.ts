/**
 * Real SQL (PGlite) for the client roster order (#111).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetDb,
  seedAddress,
  seedClient,
  seedOrg,
  sql,
} from "../../../tests/helpers/db";
import {
  getClientOrderDb,
  getClientsForInfoDb,
  getRouteOrderDb,
  insertAddressDb,
  insertClientDb,
  normalizeRouteOrderDb,
  setClientOrderKeysDb,
  setRouteOrdersDb,
} from "./clients";

vi.mock("@/db/client", () => import("../../../tests/helpers/db"));
vi.mock("next/cache", () => ({ cacheTag: vi.fn(), cacheLife: vi.fn() }));

beforeEach(async () => {
  await resetDb();
  await seedOrg("org_a");
  await seedOrg("org_b");
});

async function route(addressId: string, sortOrder: number, orgId = "org_a") {
  await sql`
    INSERT INTO route_orders (address_id, org_id, sort_order)
    VALUES (${addressId}, ${orgId}, ${sortOrder})
  `;
}

async function sortOrderOf(addressId: string) {
  const [row] = await sql`
    SELECT sort_order::float AS s FROM route_orders WHERE address_id = ${addressId}
  `;
  return row ? Number(row.s) : undefined;
}

async function rosterNames(orgId = "org_a") {
  const rows = await getClientsForInfoDb(orgId, 50, 0);
  return rows.map((r) => r.name);
}

describe("client roster order", () => {
  it("lists clients by route position, then unrouted clients by name", async () => {
    const zed = await seedClient("org_a", "Zed");
    const amy = await seedClient("org_a", "Amy");
    const bob = await seedClient("org_a", "Bob");
    await seedClient("org_a", "Carl"); // no address
    const zedAddr = await seedAddress(zed.id);
    const amyAddr = await seedAddress(amy.id);
    await seedAddress(bob.id); // address, but no route position
    await route(zedAddr.id, 1000);
    await route(amyAddr.id, 2000);

    expect(await rosterNames()).toEqual(["Zed", "Amy", "Bob", "Carl"]);
    expect(await getClientOrderDb("org_a")).toEqual([
      { clientId: zed.id, key: 1000, hasAddresses: true },
      { clientId: amy.id, key: 2000, hasAddresses: true },
      { clientId: bob.id, key: null, hasAddresses: true },
      { clientId: expect.any(String), key: null, hasAddresses: false },
    ]);
  });

  it("moves all of a client's addresses together and keeps their order", async () => {
    const amy = await seedClient("org_a", "Amy");
    const bob = await seedClient("org_a", "Bob");
    const amy1 = await seedAddress(amy.id, { street: "A1" });
    const amy2 = await seedAddress(amy.id, { street: "A2" });
    const amyNew = await seedAddress(amy.id, { street: "A3" }); // unrouted
    const bob1 = await seedAddress(bob.id);
    await route(amy1.id, 1000);
    await route(amy2.id, 1500);
    await route(bob1.id, 2000);

    await setClientOrderKeysDb("org_a", [{ clientId: amy.id, newKey: 3000 }]);

    expect(await sortOrderOf(amy1.id)).toBe(3000);
    expect(await sortOrderOf(amy2.id)).toBe(3500);
    expect(await sortOrderOf(amyNew.id)).toBe(3000);
    expect(await sortOrderOf(bob1.id)).toBe(2000);
    expect(await rosterNames()).toEqual(["Bob", "Amy"]);
  });

  it("gives an unrouted client a route position", async () => {
    const amy = await seedClient("org_a", "Amy");
    const addr = await seedAddress(amy.id);

    await setClientOrderKeysDb("org_a", [{ clientId: amy.id, newKey: 500 }]);

    expect(await sortOrderOf(addr.id)).toBe(500);
  });

  it("never touches another org's client", async () => {
    const other = await seedClient("org_b", "Other");
    const addr = await seedAddress(other.id);
    await route(addr.id, 1000, "org_b");

    await setClientOrderKeysDb("org_a", [{ clientId: other.id, newKey: 9 }]);

    expect(await sortOrderOf(addr.id)).toBe(1000);
  });
});

describe("route order repair", () => {
  it("renumbers a route with tied or missing positions, keeping its order", async () => {
    const pat = await seedClient("org_a", "Pat client");
    const dan = await seedClient("org_a", "Dan client");
    const zed = await seedClient("org_a", "Zed");
    const p1 = await seedAddress(pat.id);
    const d1 = await seedAddress(dan.id);
    const z1 = await seedAddress(zed.id); // no position
    await route(p1.id, 771.1181640625);
    await route(d1.id, 771.1181640625); // tie

    await normalizeRouteOrderDb("org_a");

    expect(await sortOrderOf(d1.id)).toBe(1000); // tie broken by name
    expect(await sortOrderOf(p1.id)).toBe(2000);
    expect(await sortOrderOf(z1.id)).toBe(3000);
    expect((await getRouteOrderDb("org_a")).map((e) => e.addressId)).toEqual([
      d1.id,
      p1.id,
      z1.id,
    ]);
  });

  it("leaves a healthy route alone", async () => {
    const amy = await seedClient("org_a", "Amy");
    const a1 = await seedAddress(amy.id);
    const a2 = await seedAddress(amy.id);
    await route(a1.id, 10);
    await route(a2.id, 1234.5);

    await normalizeRouteOrderDb("org_a");

    expect(await sortOrderOf(a1.id)).toBe(10);
    expect(await sortOrderOf(a2.id)).toBe(1234.5);
  });

  it("never touches another org", async () => {
    const other = await seedClient("org_b", "Other");
    const o1 = await seedAddress(other.id);
    const o2 = await seedAddress(other.id);
    await route(o1.id, 5, "org_b");
    await route(o2.id, 5, "org_b");

    await normalizeRouteOrderDb("org_a");
    await setRouteOrdersDb("org_a", [{ addressId: o1.id, sortOrder: 99 }]);

    expect(await sortOrderOf(o1.id)).toBe(5);
    expect(await sortOrderOf(o2.id)).toBe(5);
  });
});

describe("new addresses", () => {
  it("go to the end of the route when added to a client", async () => {
    const amy = await seedClient("org_a", "Amy");
    const a1 = await seedAddress(amy.id);
    await route(a1.id, 4000);

    const added = await insertAddressDb(amy.id, "1 New St", "Town");

    expect(await sortOrderOf(added.id)).toBe(5000);
  });

  it("go to the end of the route when a client is created", async () => {
    const amy = await seedClient("org_a", "Amy");
    const a1 = await seedAddress(amy.id);
    await route(a1.id, 4000);

    const created = await insertClientDb("org_a", "Bob", null, null, [
      { street: "1 A St", city: "Town", status: "active" },
      { street: "2 B St", city: "Town", status: "active" },
    ]);

    expect(await sortOrderOf(created.addresses[0].id)).toBe(5000);
    expect(await sortOrderOf(created.addresses[1].id)).toBe(6000);
  });
});
