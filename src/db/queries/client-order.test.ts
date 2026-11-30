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
  setClientOrderKeysDb,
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
