"use server";
import { updateTag } from "next/cache";
import { updateRouteOrderDal } from "@/dal/service";
import type { RoutePlacement } from "@/lib/route-order";

export async function updateRouteOrderAction(
  addressId: string,
  placement: RoutePlacement,
) {
  const result = await updateRouteOrderDal(addressId, placement);

  return result.match(
    ({ orgId, moved }) => {
      if (moved) {
        updateTag(`route-order-${orgId}`);
        updateTag(`clients-info-${orgId}`);
        updateTag(`clients-cutlist-${orgId}`);
      }
      return { success: true, moved, error: null };
    },
    (err) => ({ success: false, moved: false, error: err.reason }),
  );
}
