/**
 * Client roster ordering (#111).
 *
 * A client's position is its route position: the lowest `route_orders.sort_order`
 * among its active addresses (its "key"). Clients without a key sort after
 * every client that has one, by name. Moving a client therefore also moves it
 * in the crew's route, which is the order the roster is meant to follow.
 */

export const CLIENT_ORDER_STEP = 1000;

export type MoveDirection = "up" | "down";

export interface ClientOrderEntry {
  clientId: string;
  /** Lowest route sort_order of the client's addresses, or null if none. */
  key: number | null;
  /** Only clients with an address can hold a route position. */
  hasAddresses: boolean;
}

export interface ClientKeyUpdate {
  clientId: string;
  newKey: number;
}

/**
 * Works out which clients need a new key so that `clientId` swaps places with
 * its neighbour in `direction`. `entries` must be in roster order.
 *
 * Returns null when the client can't be found (or has no address to order),
 * and an empty list when it is already at the top or bottom.
 */
export function planClientMove(
  entries: ClientOrderEntry[],
  clientId: string,
  direction: MoveDirection,
): ClientKeyUpdate[] | null {
  const ordered = entries.filter((e) => e.hasAddresses);
  const index = ordered.findIndex((e) => e.clientId === clientId);
  if (index === -1) return null;

  const target = direction === "up" ? index - 1 : index + 1;
  if (target < 0 || target >= ordered.length) return [];

  const next = [...ordered];
  [next[index], next[target]] = [next[target], next[index]];

  // Usually one new key between the new neighbours is enough.
  const before = target > 0 ? next[target - 1].key : undefined;
  const after = target < next.length - 1 ? next[target + 1].key : undefined;
  if (before !== null && after !== null) {
    let newKey: number | undefined;
    if (before === undefined && after !== undefined) {
      newKey = after - CLIENT_ORDER_STEP;
    } else if (after === undefined && before !== undefined) {
      newKey = before + CLIENT_ORDER_STEP;
    } else if (before !== undefined && after !== undefined) {
      newKey = (before + after) / 2;
    }
    if (
      newKey !== undefined &&
      (before === undefined || newKey > before) &&
      (after === undefined || newKey < after)
    ) {
      return [{ clientId, newKey }];
    }
  }

  // A neighbour has no key yet, two keys tie, or the gap is used up:
  // renumber every client in the new order.
  return next
    .map((e, i) => ({
      clientId: e.clientId,
      oldKey: e.key,
      newKey: (i + 1) * CLIENT_ORDER_STEP,
    }))
    .filter((u) => u.oldKey !== u.newKey)
    .map(({ clientId: id, newKey }) => ({ clientId: id, newKey }));
}
