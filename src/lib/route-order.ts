/**
 * Route stop ordering.
 *
 * Every active address in an org has one `route_orders.sort_order`, and the
 * whole org shares one order. Crews only ever see part of it (their own stops,
 * one day), so a stop dragged in a filtered list must be placed against the
 * full order, not by averaging the two stops that happen to be on screen:
 * doing that ignores the other crews' stops in between and leaves tied or
 * crossed positions behind.
 */

export const ROUTE_ORDER_STEP = 1000;

/** Gaps smaller than this are treated as used up, and the order renumbered. */
const MIN_GAP = 1e-6;

export interface RouteOrderEntry {
  addressId: string;
  sortOrder: number;
}

export interface RouteOrderUpdate {
  addressId: string;
  sortOrder: number;
}

export interface RoutePlacement {
  /** The stop shown just above the dropped stop, if any. */
  afterAddressId?: string | null;
  /** The stop shown just below the dropped stop, if any. */
  beforeAddressId?: string | null;
}

/**
 * Works out the new sort orders that put `addressId` right after
 * `afterAddressId` (or, when there is none, right before `beforeAddressId`)
 * in the org's full route order. `entries` must be in route order.
 *
 * Returns null when the stop isn't in the order, and an empty list when it is
 * already in place.
 */
export function planRouteMove(
  entries: RouteOrderEntry[],
  addressId: string,
  { afterAddressId, beforeAddressId }: RoutePlacement,
): RouteOrderUpdate[] | null {
  const from = entries.findIndex((e) => e.addressId === addressId);
  if (from === -1) return null;

  const rest = entries.filter((e) => e.addressId !== addressId);
  let to: number;
  const afterIndex = afterAddressId
    ? rest.findIndex((e) => e.addressId === afterAddressId)
    : -1;
  const beforeIndex = beforeAddressId
    ? rest.findIndex((e) => e.addressId === beforeAddressId)
    : -1;
  if (afterIndex !== -1) {
    to = afterIndex + 1;
  } else if (beforeIndex !== -1) {
    to = beforeIndex;
  } else {
    // No neighbour given means nothing to do; a neighbour that no longer
    // exists means the list on screen is stale, so refuse rather than guess.
    return afterAddressId || beforeAddressId ? null : [];
  }

  if (to === from) return [];

  const moved = entries[from];
  const next = [...rest.slice(0, to), moved, ...rest.slice(to)];

  const prevKey = to > 0 ? next[to - 1].sortOrder : undefined;
  const nextKey = to < next.length - 1 ? next[to + 1].sortOrder : undefined;
  let key: number | undefined;
  if (prevKey === undefined && nextKey !== undefined) {
    key = nextKey - ROUTE_ORDER_STEP;
  } else if (nextKey === undefined && prevKey !== undefined) {
    key = prevKey + ROUTE_ORDER_STEP;
  } else if (prevKey !== undefined && nextKey !== undefined) {
    key = (prevKey + nextKey) / 2;
  }
  if (
    key !== undefined &&
    (prevKey === undefined || key - prevKey > MIN_GAP) &&
    (nextKey === undefined || nextKey - key > MIN_GAP)
  ) {
    return [{ addressId, sortOrder: key }];
  }

  // The gap is used up (or the order had ties): renumber the whole route.
  return renumber(next);
}

/** Evenly spaced sort orders for `entries` in the given order. */
export function renumber(entries: RouteOrderEntry[]): RouteOrderUpdate[] {
  return entries
    .map((e, i) => ({
      addressId: e.addressId,
      old: e.sortOrder,
      sortOrder: (i + 1) * ROUTE_ORDER_STEP,
    }))
    .filter((u) => u.old !== u.sortOrder)
    .map(({ addressId, sortOrder }) => ({ addressId, sortOrder }));
}
