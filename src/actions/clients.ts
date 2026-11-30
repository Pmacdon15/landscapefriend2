"use server";

import { updateTag } from "next/cache";
import {
  createClientDal,
  deleteClientDal,
  moveClientDal,
  updateClientDal,
} from "@/dal/clients";
import { updateAddressAssigneeDal } from "@/dal/service";
import type { MoveDirection } from "@/lib/client-order";
import { deleteBlobsQuietly } from "@/lib/utils/blob-cleanup";
import type { CreateClientInput } from "@/zod/schemas";

export async function createClientAction(data: CreateClientInput) {
  const result = await createClientDal(data);

  return result.match(
    (client) => {
      updateTag(`clients-info-${client.org_id}`);
      updateTag(`clients-cutlist-${client.org_id}`);
      updateTag(`clients-search-${client.org_id}`);
      return {
        success: true,
        client,
        error: null,
      };
    },
    (err) => ({ success: false, client: null, error: err.reason }),
  );
}

export async function updateClientAction(
  clientId: string,
  data: {
    name: string;
    email?: string | null;
    phone?: string | null;
    addresses: {
      id?: string;
      street: string;
      city: string;
      state?: string | null;
      zip?: string | null;
      status: "active" | "disabled" | "deleted";
      assigned_to?: string | null;
      assigned_member_ids?: string[];
    }[];
  },
) {
  const result = await updateClientDal(clientId, data);

  return result.match(
    (client) => {
      updateTag(`clients-info-${client.org_id}`);
      updateTag(`clients-cutlist-${client.org_id}`);
      updateTag(`clients-search-${client.org_id}`);
      return {
        success: true,
        client,
        error: null,
      };
    },
    (err) => ({ success: false, client: null, error: err.reason }),
  );
}

export async function updateAddressAssigneeAction(
  addressId: string,
  userIds: string[] | null,
) {
  const result = await updateAddressAssigneeDal(addressId, userIds);

  return result.match(
    (address) => {
      updateTag(`clients-info-${address.org_id}`);
      updateTag(`clients-cutlist-${address.org_id}`);
      updateTag(`addresses-${address.org_id}`);
      updateTag(`clients-search-${address.org_id}`);
      return {
        success: true,
        address,
        error: null,
      };
    },
    (err) => ({ success: false, error: err.reason }),
  );
}

export async function deleteClientAction(clientId: string) {
  const result = await deleteClientDal(clientId);

  // The client's site maps were deleted with it; remove their stored images
  // too so photos of the property don't stay in Blob storage forever.
  if (result.isOk()) {
    await deleteBlobsQuietly(result.value.site_map_blob_paths ?? []);
  }

  return result.match(
    ({ site_map_blob_paths: _blobPaths, ...client }) => {
      updateTag(`clients-info-${client.org_id}`);
      updateTag(`clients-cutlist-${client.org_id}`);
      updateTag(`job-history-${client.org_id}`);
      updateTag(`clients-search-${client.org_id}`);
      return {
        success: true,
        client,
        error: null,
      };
    },
    (err) => ({ success: false, error: err.reason }),
  );
}

export async function moveClientAction(
  clientId: string,
  direction: MoveDirection,
) {
  const result = await moveClientDal(clientId, direction);

  return result.match(
    ({ orgId, moved }) => {
      if (moved) {
        updateTag(`clients-info-${orgId}`);
        updateTag(`route-order-${orgId}`);
        updateTag(`clients-cutlist-${orgId}`);
      }
      return { success: true, moved, error: null };
    },
    (err) => ({ success: false, moved: false, error: err.reason }),
  );
}
