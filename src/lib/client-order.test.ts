import { describe, expect, it } from "vitest";
import { type ClientOrderEntry, planClientMove } from "./client-order";

const entry = (
  clientId: string,
  key: number | null,
  hasAddresses = true,
): ClientOrderEntry => ({ clientId, key, hasAddresses });

describe("planClientMove", () => {
  const list = [entry("a", 1000), entry("b", 2000), entry("c", 3000)];

  it("moves a client up between its new neighbours", () => {
    expect(planClientMove(list, "c", "up")).toEqual([
      { clientId: "c", newKey: 1500 },
    ]);
  });

  it("moves a client down between its new neighbours", () => {
    expect(planClientMove(list, "a", "down")).toEqual([
      { clientId: "a", newKey: 2500 },
    ]);
  });

  it("moves to the very top and bottom", () => {
    expect(planClientMove(list, "b", "up")).toEqual([
      { clientId: "b", newKey: 0 },
    ]);
    expect(planClientMove(list, "b", "down")).toEqual([
      { clientId: "b", newKey: 4000 },
    ]);
  });

  it("does nothing at either end", () => {
    expect(planClientMove(list, "a", "up")).toEqual([]);
    expect(planClientMove(list, "c", "down")).toEqual([]);
  });

  it("returns null for an unknown client or one without an address", () => {
    expect(planClientMove(list, "zzz", "up")).toBeNull();
    expect(
      planClientMove([...list, entry("x", null, false)], "x", "up"),
    ).toBeNull();
  });

  it("skips clients without addresses", () => {
    const withEmpty = [
      entry("a", 1000),
      entry("b", 2000),
      entry("empty", null, false),
    ];
    expect(planClientMove(withEmpty, "b", "down")).toEqual([]);
  });

  it("gives a client without a route position a key when it moves up", () => {
    const mixed = [entry("a", 1000), entry("b", 2000), entry("n", null)];
    expect(planClientMove(mixed, "n", "up")).toEqual([
      { clientId: "n", newKey: 1500 },
    ]);
  });

  it("renumbers when a neighbour has no route position yet", () => {
    const mixed = [entry("a", 1000), entry("n1", null), entry("n2", null)];
    expect(planClientMove(mixed, "n2", "up")).toEqual([
      { clientId: "n2", newKey: 2000 },
      { clientId: "n1", newKey: 3000 },
    ]);
  });

  it("renumbers when keys tie", () => {
    const tied = [entry("a", 0), entry("b", 0), entry("c", 0)];
    expect(planClientMove(tied, "c", "up")).toEqual([
      { clientId: "a", newKey: 1000 },
      { clientId: "c", newKey: 2000 },
      { clientId: "b", newKey: 3000 },
    ]);
  });
});
