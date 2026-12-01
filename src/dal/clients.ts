import { auth } from "@clerk/nextjs/server";
import { errAsync, type Result, ResultAsync } from "neverthrow";
import { z } from "zod";
import { checkOrgMemberLimit } from "@/db/queries/clerk";
import { type MoveDirection, planClientMove } from "@/lib/client-order";
import { clientLimitFor } from "@/lib/plan-limits";
import type { Address, Client, ClientRow } from "@/types/types";
import {
  type AddressInputSchema,
  type CreateClientInput,
  CreateClientInputSchema,
} from "@/zod/schemas";
import { sql } from "../db/client";
import {
  checkClientLimit,
  deleteAddressDb,
  deleteClientDb,
  getClientOrderDb,
  getClientsForCutListDb,
  getClientsForInfoDb,
  insertAddressDb,
  insertClientDb,
  normalizeRouteOrderDb,
  searchClientsDb,
  setClientOrderKeysDb,
  updateAddressDb,
  updateClientDb,
} from "../db/queries/clients";
import { getOrganizationMembersDal } from "./clerk";

export async function getClientsForInfoDal(
  page: number,
  searchQuery?: string,
  clientId?: string,
): Promise<{ clients: Client[]; totalPages: number }> {
  const [{ orgId, orgRole }, members] = await Promise.all([
    auth.protect(),
    getOrganizationMembersDal(),
  ]);

  if (!orgId || orgRole !== "org:admin") {
    console.error("Unauthorized");
    return { clients: [], totalPages: 0 };
  }

  let matchedAssigneeIds: string[] = [];
  if (searchQuery) {
    matchedAssigneeIds = members
      .filter((m) => m.name.toLowerCase().includes(searchQuery.toLowerCase()))
      .map((m) => m.id);
  }

  return getClientsForInfoDb(
    orgId,
    6,
    (page - 1) * 6,
    searchQuery,
    matchedAssigneeIds,
    clientId,
  )
    .then((results) => {
      if (!results || results.length === 0) {
        return { clients: [], totalPages: 1 };
      }

      return {
        clients: results,
        totalPages: Math.max(1, Math.ceil(results[0].total_count / 6)),
      };
    })
    .catch((error) => {
      console.error("Error in getClientsForInfoDal:", error);
      return { clients: [], totalPages: 0 };
    });
}

export async function getClientsForCutListDal(
  date: string,
  searchQuery?: string,
  userIdOverride?: string,
  clientId?: string,
): Promise<Client[]> {
  if (date === "") return [];
  const { orgId, userId, orgRole } = await auth.protect();
  if (!orgId || !userId) {
    console.error("Unauthorized");
    return [];
  }

  const memberLimitCheck = await checkOrgMemberLimit(orgId);
  if (memberLimitCheck.isErr()) {
    console.warn(
      `[getClientsForCutListDal] Org ${orgId} has exceeded its member limit: ${memberLimitCheck.error.reason}`,
    );
    return [];
  }

  const targetUserId =
    orgRole === "org:admin" && userIdOverride ? userIdOverride : userId;
  const showAll = orgRole === "org:admin" && userIdOverride === "all";

  return await getClientsForCutListDb(
    orgId,
    date,
    targetUserId,
    showAll,
    searchQuery,
    clientId,
  ).catch((e) => {
    console.error("DAL Error:", e);
    return [];
  });
}

export async function createClientDal(
  data: CreateClientInput,
): Promise<Result<Client, { reason: string }>> {
  const { orgId, orgRole, has } = await auth.protect();

  if (!orgId || orgRole !== "org:admin")
    return errAsync({ reason: "Unauthorized" });

  const result = CreateClientInputSchema.safeParse(data);
  if (!result.success) return errAsync({ reason: result.error.message });

  const { name, email, phone, addresses } = result.data;

  const limit = clientLimitFor((feature) => has({ feature }));

  const [limitCheck, orgMembershipCheck] = await Promise.all([
    checkClientLimit(orgId, limit),
    checkOrgMemberLimit(orgId),
  ]);

  if (orgMembershipCheck.isErr()) {
    return errAsync({ reason: orgMembershipCheck.error.reason });
  }

  if (limitCheck.isErr()) {
    return errAsync({ reason: limitCheck.error.reason });
  }

  // The client and its addresses are written in one statement, so a failed
  // address never leaves a half-created client behind.
  return ResultAsync.fromPromise(
    (async () => {
      const { addresses: createdAddresses, ...client } = await insertClientDb(
        orgId,
        name,
        email ?? null,
        phone ?? null,
        addresses.map((addr) => ({
          street: addr.street,
          city: addr.city,
          state: addr.state,
          zip: addr.zip,
          status: addr.status,
          assignedMemberIds:
            addr.assigned_member_ids ||
            (addr.assigned_to ? [addr.assigned_to] : []),
        })),
      );

      return {
        ...client,
        addresses: (createdAddresses ?? []).map((addr) => ({
          ...addr,
          sort_order: 0,
          schedule: null,
          assignment: null,
          completed_job: null,
        })),
      } as Client;
    })(),
    () => ({ reason: "Database command failed" }),
  );
}

export async function updateClientDal(
  clientId: string,
  data: {
    name: string;
    email?: string | null;
    phone?: string | null;
    addresses: z.infer<typeof AddressInputSchema>[];
  },
): Promise<Result<Client, { reason: string }>> {
  const { orgId, orgRole } = await auth.protect();

  if (!orgId || orgRole !== "org:admin")
    return errAsync({ reason: "Unauthorized" });

  const clientIdResult = z.uuid().safeParse(clientId);
  if (!clientIdResult.success) return errAsync({ reason: "Invalid client ID" });

  const result = CreateClientInputSchema.safeParse(data);
  if (!result.success) return errAsync({ reason: result.error.message });

  const { name, email, phone, addresses } = result.data;
  const parsedClientId = clientIdResult.data;

  // Prevent updates to disabled clients
  try {
    const [existingClient] = (await sql`
      SELECT status FROM clients
      WHERE id = ${parsedClientId} AND org_id = ${orgId}
    `) as unknown as { status: string }[];

    // No row means the client doesn't exist or belongs to another org. Stop
    // here: the address writes below are only scoped by client id.
    if (!existingClient) {
      return errAsync({ reason: "Client not found" });
    }

    if (existingClient.status === "disabled") {
      return errAsync({
        reason:
          "This client is disabled due to plan limits. Please upgrade your plan to edit.",
      });
    }
  } catch (error) {
    console.error("Failed to verify client status in updateClientDal:", error);
    return errAsync({ reason: "Failed to verify client status." });
  }

  return ResultAsync.fromPromise(
    (async () => {
      const updatedClient = await updateClientDb(
        parsedClientId,
        orgId,
        name,
        email || null,
        phone || null,
      );

      const finalAddresses: Address[] = [];

      for (const addr of addresses) {
        if (addr.id) {
          if (addr.status === "deleted") {
            await deleteAddressDb(addr.id, parsedClientId);
          } else {
            const updatedAddr = await updateAddressDb(
              addr.id,
              parsedClientId,
              addr.street,
              addr.city,
              addr.state,
              addr.zip,
              addr.status,
              addr.assigned_member_ids ||
                (addr.assigned_to ? [addr.assigned_to] : []),
            );
            finalAddresses.push({
              ...updatedAddr,
              sort_order: 0,
              schedule: null,
              assignment: null,
              completed_job: null,
            } as Address);
          }
        } else if (addr.status !== "deleted") {
          const newAddr = await insertAddressDb(
            parsedClientId,
            addr.street,
            addr.city,
            addr.state,
            addr.zip,
            addr.status,
            addr.assigned_member_ids ||
              (addr.assigned_to ? [addr.assigned_to] : []),
          );
          finalAddresses.push({
            ...newAddr,
            sort_order: 0,
            schedule: null,
            assignment: null,
            completed_job: null,
          } as Address);
        }
      }

      return {
        ...updatedClient,
        addresses: finalAddresses,
      } as Client;
    })(),
    () => ({ reason: "Failed to update client" }),
  );
}

export async function deleteClientDal(
  clientId: string,
): Promise<
  Result<ClientRow & { site_map_blob_paths?: string[] }, { reason: string }>
> {
  const { orgId, orgRole } = await auth.protect();

  if (!orgId || orgRole !== "org:admin")
    return errAsync({ reason: "Unauthorized" });

  const parsedClientId = z.uuid().safeParse(clientId);
  if (!parsedClientId.success) return errAsync({ reason: "Invalid client ID" });

  return ResultAsync.fromPromise(
    deleteClientDb(parsedClientId.data, orgId),
    (error) => {
      console.error(error); // Good for debugging server-side
      return { reason: "Failed to delete client" };
    },
  ).andThen((client) => {
    if (!client) {
      return errAsync({ reason: "Client not found or already deleted" });
    }
    return ResultAsync.fromSafePromise(Promise.resolve(client));
  });
}

export async function searchClientsDal(query: string): Promise<Client[]> {
  const { orgId, orgRole } = await auth.protect();
  if (!orgId || orgRole !== "org:admin") throw new Error("Unauthorized");

  const members = await getOrganizationMembersDal();
  const matchedAssigneeIds = members
    .filter((m) => m.name.toLowerCase().includes(query.toLowerCase()))
    .map((m) => m.id);

  const results = await searchClientsDb(orgId, query, matchedAssigneeIds);

  return results as Client[];
}

/**
 * Moves a client one place up or down the roster (#111). The roster follows
 * the route, so this also moves the client's addresses in the route.
 */
export async function moveClientDal(
  clientId: string,
  direction: MoveDirection,
): Promise<Result<{ orgId: string; moved: boolean }, { reason: string }>> {
  const { orgId, orgRole } = await auth.protect();

  if (!orgId || orgRole !== "org:admin")
    return errAsync({ reason: "Unauthorized" });

  const parsedClientId = z.uuid().safeParse(clientId);
  if (!parsedClientId.success) return errAsync({ reason: "Invalid client ID" });

  const parsedDirection = z.enum(["up", "down"]).safeParse(direction);
  if (!parsedDirection.success)
    return errAsync({ reason: "Invalid direction" });

  return ResultAsync.fromPromise(
    (async () => {
      // Repair tied or missing route positions first, so the move is made
      // against a clean order.
      await normalizeRouteOrderDb(orgId);
      const entries = await getClientOrderDb(orgId);
      const updates = planClientMove(
        entries,
        parsedClientId.data,
        parsedDirection.data,
      );
      if (updates === null) throw new Error("not-orderable");
      await setClientOrderKeysDb(orgId, updates);
      return { orgId, moved: updates.length > 0 };
    })(),
    (error) => {
      if (error instanceof Error && error.message === "not-orderable") {
        return {
          reason: "Add an address to this client before reordering it.",
        };
      }
      console.error("Failed to move client:", error);
      return { reason: "Failed to move client" };
    },
  );
}
