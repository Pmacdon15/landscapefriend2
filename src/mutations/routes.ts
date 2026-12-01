import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { updateRouteOrderAction } from "@/actions/routes";
import type { RoutePlacement } from "@/lib/route-order";

export function useUpdateRouteOrder() {
  return useMutation({
    mutationFn: async ({
      addressId,
      placement,
    }: {
      addressId: string;
      placement: RoutePlacement;
    }) => {
      const { success, error } = await updateRouteOrderAction(
        addressId,
        placement,
      );

      if (!success) {
        throw new Error(error ?? "Failed to update route order");
      }
      toast.success("Success updating route order.");
      return { success: true };
    },
    onError: (error: Error) => {
      toast.error(error.message);
    },
  });
}
