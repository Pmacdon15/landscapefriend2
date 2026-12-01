import { describe, expect, it } from "vitest";
import { planRouteMove, renumber } from "./route-order";

const order = (...keys: [string, number][]) =>
  keys.map(([addressId, sortOrder]) => ({ addressId, sortOrder }));

describe("planRouteMove", () => {
  // Pat's stops are p1, p2; Dan's d1 sits between them in the org's route.
  const route = order(["p1", 1000], ["d1", 2000], ["p2", 3000], ["d2", 4000]);

  it("places the stop right after the stop shown above it", () => {
    // Pat drags p1 below p2 in a list that only shows Pat's stops.
    expect(planRouteMove(route, "p1", { afterAddressId: "p2" })).toEqual([
      { addressId: "p1", sortOrder: 3500 },
    ]);
  });

  it("places the stop right before the stop shown below it when it goes to the top", () => {
    expect(planRouteMove(route, "p2", { beforeAddressId: "p1" })).toEqual([
      { addressId: "p2", sortOrder: 0 },
    ]);
  });

  it("does not average across stops hidden from the list", () => {
    // The old client-side math averaged p1 and p2 (2000) and tied with d1.
    const updates = planRouteMove(route, "d2", { afterAddressId: "p1" });
    expect(updates).toEqual([{ addressId: "d2", sortOrder: 1500 }]);
  });

  it("goes to the end after the last stop", () => {
    expect(planRouteMove(route, "p1", { afterAddressId: "d2" })).toEqual([
      { addressId: "p1", sortOrder: 5000 },
    ]);
  });

  it("does nothing when the stop is already in place", () => {
    expect(planRouteMove(route, "d1", { afterAddressId: "p1" })).toEqual([]);
  });

  it("returns null for an unknown stop or neighbour", () => {
    expect(planRouteMove(route, "zz", { afterAddressId: "p1" })).toBeNull();
    expect(planRouteMove(route, "p1", { afterAddressId: "zz" })).toBeNull();
  });

  it("renumbers the whole route when the gap is used up", () => {
    const tight = order(["a", 1000], ["b", 1000 + 1e-7], ["c", 3000]);
    expect(planRouteMove(tight, "c", { afterAddressId: "a" })).toEqual([
      { addressId: "c", sortOrder: 2000 },
      { addressId: "b", sortOrder: 3000 },
    ]);
  });
});

describe("renumber", () => {
  it("spaces stops evenly and skips ones already in place", () => {
    expect(renumber(order(["a", 1000], ["b", 1500], ["c", 1500]))).toEqual([
      { addressId: "b", sortOrder: 2000 },
      { addressId: "c", sortOrder: 3000 },
    ]);
  });
});
