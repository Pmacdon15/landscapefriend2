import { errAsync, ok, type Result } from "neverthrow";
import { cacheTag } from "next/cache";
import type { ClientKeyUpdate, ClientOrderEntry } from "@/lib/client-order";
import type { RouteOrderEntry, RouteOrderUpdate } from "@/lib/route-order";
import type {
  AddressRow,
  AssignmentRow,
  ClientRow,
  CompletedJobRow,
  CompletionPhotoRow,
  DbClientResult,
  OneTimeServiceRow,
  RouteOrderRow,
  ScheduleRow,
  SiteMapRow,
} from "@/types/types";
import type {
  ScheduleWithOrgSchema,
  SiteMapWithOrgSchema,
} from "@/zod/schemas";
import { sql } from "../client";
export async function getClientsDb(orgId: string): Promise<ClientRow[]> {
  "use cache";
  cacheTag(`clients-${orgId}`);
  const result = await sql`
    SELECT * FROM clients
    WHERE org_id = ${orgId}
    ORDER BY name ASC
  `;
  return result as unknown as ClientRow[];
}

export interface NewAddressInput {
  street: string;
  city: string;
  state?: string | null;
  zip?: string | null;
  status: "active" | "disabled" | "deleted";
  assignedMemberIds?: string[] | null;
}

/**
 * Inserts a client and all of its addresses in one statement, so they commit
 * together or not at all. Neon's HTTP driver runs each query as its own
 * transaction, so separate address inserts could leave a client with missing
 * addresses behind (counted against the plan limit, and duplicated when the
 * user retries). Each address gets a created_at offset by its index so the
 * entered order is kept.
 */
export async function insertClientDb(
  orgId: string,
  name: string,
  email: string | null | undefined,
  phone: string | null | undefined,
  addresses: NewAddressInput[],
): Promise<ClientRow & { addresses: AddressRow[] }> {
  const addressesJson = JSON.stringify(
    addresses.map((addr, index) => ({
      address_index: index,
      street: addr.street,
      city: addr.city,
      state: addr.state || null,
      zip: addr.zip || null,
      status: addr.status,
      assigned_member_ids: addr.assignedMemberIds || [],
    })),
  );

  const [row] = (await sql`
    WITH new_client AS (
      INSERT INTO clients (org_id, name, email, phone)
      VALUES (${orgId}, ${name}, ${email || null}, ${phone || null})
      RETURNING *
    ),
    new_addresses AS (
      INSERT INTO addresses (client_id, street, city, state, zip, status, assigned_member_ids, created_at)
      SELECT
        new_client.id,
        addr.street,
        addr.city,
        addr.state,
        addr.zip,
        addr.status,
        COALESCE(addr.assigned_member_ids, '{}'),
        CURRENT_TIMESTAMP + addr.address_index * INTERVAL '1 microsecond'
      FROM new_client,
        jsonb_to_recordset(${addressesJson}::jsonb) AS addr(
          address_index INT,
          street TEXT,
          city TEXT,
          state TEXT,
          zip TEXT,
          status TEXT,
          assigned_member_ids TEXT[]
        )
      RETURNING *
    ),
    -- New addresses go to the end of the org's route, in the order given.
    new_orders AS (
      INSERT INTO route_orders (address_id, org_id, sort_order)
      SELECT
        na.id,
        ${orgId},
        COALESCE((SELECT MAX(sort_order) FROM route_orders WHERE org_id = ${orgId}), 0)
          + 1000 * ROW_NUMBER() OVER (ORDER BY na.created_at, na.id)
      FROM new_addresses na
      RETURNING 1
    )
    SELECT
      new_client.*,
      COALESCE(
        (
          SELECT jsonb_agg(new_addresses ORDER BY new_addresses.created_at)
          FROM new_addresses
        ),
        '[]'::jsonb
      ) AS addresses
    FROM new_client
  `) as unknown as (ClientRow & { addresses: AddressRow[] })[];

  return row;
}

export async function updateClientDb(
  clientId: string,
  orgId: string,
  name: string,
  email?: string | null,
  phone?: string | null,
): Promise<ClientRow> {
  const result = await sql`
    UPDATE clients
    SET name = ${name}, email = ${email || null}, phone = ${phone || null}, updated_at = CURRENT_TIMESTAMP
    WHERE id = ${clientId} AND org_id = ${orgId}
    RETURNING *
  `;
  return result[0] as unknown as ClientRow;
}

export async function insertAddressDb(
  clientId: string,
  street: string,
  city: string,
  state?: string | null,
  zip?: string | null,
  status: "active" | "disabled" | "deleted" = "active",
  assignedMemberIds?: string[] | null,
): Promise<AddressRow> {
  // A new address goes to the end of the org's route, so it has a position
  // to be moved from straight away (not only once it gets a schedule).
  const result = await sql`
    WITH new_address AS (
      INSERT INTO addresses (client_id, street, city, state, zip, status, assigned_member_ids)
      VALUES (${clientId}, ${street}, ${city}, ${state || null}, ${zip || null}, ${status}, ${assignedMemberIds || null})
      RETURNING *
    ),
    new_order AS (
      INSERT INTO route_orders (address_id, org_id, sort_order)
      SELECT
        na.id,
        c.org_id,
        COALESCE((SELECT MAX(sort_order) FROM route_orders WHERE org_id = c.org_id), 0) + 1000
      FROM new_address na
      JOIN clients c ON c.id = na.client_id
      RETURNING 1
    )
    SELECT * FROM new_address
  `;
  return result[0] as unknown as AddressRow;
}

export async function updateAddressDb(
  addressId: string,
  clientId: string,
  street: string,
  city: string,
  state?: string | null,
  zip?: string | null,
  status: "active" | "disabled" | "deleted" = "active",
  assignedMemberIds?: string[] | null,
): Promise<AddressRow> {
  const result = await sql`
    UPDATE addresses
    SET street = ${street}, city = ${city}, state = ${state || null}, zip = ${zip || null}, status = ${status}, assigned_member_ids = ${assignedMemberIds || null}, updated_at = CURRENT_TIMESTAMP
    WHERE id = ${addressId} AND client_id = ${clientId}
    RETURNING *
  `;
  return result[0] as unknown as AddressRow;
}

export async function deleteAddressDb(
  addressId: string,
  clientId: string,
): Promise<void> {
  await sql`
    UPDATE addresses
    SET status = 'deleted', updated_at = CURRENT_TIMESTAMP
    WHERE id = ${addressId} AND client_id = ${clientId}
  `;
}

/**
 * Deletes the client (its addresses and site maps cascade) and returns the
 * stored site map files that belonged to it, so the caller can remove them
 * from Blob storage. The CTE reads the site maps before the delete applies.
 */
export async function deleteClientDb(
  clientId: string,
  orgId: string,
): Promise<(ClientRow & { site_map_blob_paths: string[] }) | undefined> {
  const [client] = (await sql`
    WITH client_site_maps AS (
      SELECT sm.blob_path FROM site_maps sm
      JOIN addresses a ON a.id = sm.address_id
      WHERE a.client_id = ${clientId} AND sm.blob_path IS NOT NULL
    ),
    deleted AS (
      DELETE FROM clients
      WHERE id = ${clientId} AND org_id = ${orgId}
      RETURNING *
    )
    SELECT
      deleted.*,
      COALESCE(
        (SELECT array_agg(blob_path) FROM client_site_maps),
        '{}'
      ) AS site_map_blob_paths
    FROM deleted
  `) as unknown as (ClientRow & { site_map_blob_paths: string[] })[];

  return client;
}

export async function getAddressesDb(orgId: string): Promise<AddressRow[]> {
  "use cache";
  cacheTag(`addresses-${orgId}`);
  const result = await sql`
    SELECT a.* FROM addresses a
    JOIN clients c ON a.client_id = c.id
    WHERE c.org_id = ${orgId} AND a.status != 'deleted'
  `;
  return result as unknown as AddressRow[];
}

export async function getSchedulesDb(orgId: string): Promise<ScheduleRow[]> {
  "use cache";
  cacheTag(`schedules-${orgId}`);
  const result = await sql`
    SELECT s.* FROM schedules s
    JOIN addresses a ON s.address_id = a.id
    JOIN clients c ON a.client_id = c.id
    WHERE c.org_id = ${orgId} AND a.status != 'deleted' AND c.status = 'active'
  `;
  return result as unknown as ScheduleRow[];
}

export async function getRouteOrdersDb(
  orgId: string,
): Promise<RouteOrderRow[]> {
  "use cache";
  cacheTag(`route-order-${orgId}`);
  const result = await sql`
    SELECT * FROM route_orders
    WHERE org_id = ${orgId}
  `;
  return result as unknown as RouteOrderRow[];
}

export async function upsertScheduleDb(
  addressId: string,
  orgId: string,
  frequency: string,
  firstCutDate: string,
  notes?: string | null,
  serviceName?: string | null,
  serviceType?: string | null,
  assignedMemberIds?: string[] | null,
): Promise<ScheduleWithOrgSchema> {
  const results = (await sql`
    WITH upserted_schedule AS (
      INSERT INTO schedules (address_id, day_of_week, frequency, first_cut_date, notes, service_name, service_type, assigned_member_ids)
      VALUES (${addressId}, EXTRACT(DOW FROM ${firstCutDate}::DATE), ${frequency}, ${firstCutDate}, ${notes || null}, ${serviceName || null}, ${serviceType || null}, ${assignedMemberIds || null})
      ON CONFLICT (address_id)
      DO UPDATE SET
        day_of_week = EXCLUDED.day_of_week,
        frequency = EXCLUDED.frequency,
        first_cut_date = EXCLUDED.first_cut_date,
        notes = EXCLUDED.notes,
        service_name = EXCLUDED.service_name,
        service_type = EXCLUDED.service_type,
        assigned_member_ids = EXCLUDED.assigned_member_ids,
        updated_at = CURRENT_TIMESTAMP
      RETURNING *
    ),
    inserted_order AS (
      INSERT INTO route_orders (address_id, org_id, sort_order)
      SELECT 
        ${addressId}, 
        ${orgId}, 
        COALESCE((SELECT MAX(sort_order) + 1000 FROM route_orders WHERE org_id = ${orgId}), 1000)
      WHERE NOT EXISTS (SELECT 1 FROM route_orders WHERE address_id = ${addressId})
      RETURNING 1
    )
    SELECT *, ${orgId} AS org_id FROM upserted_schedule;
  `) as unknown as ScheduleRow[];

  return results[0] as unknown as ScheduleWithOrgSchema;
}

export async function deleteScheduleDb(
  addressId: string,
  orgId: string,
): Promise<ScheduleRow | undefined> {
  const [row] = (await sql`
    DELETE FROM schedules s
    USING addresses a
    JOIN clients c ON c.id = a.client_id
    WHERE s.address_id = ${addressId}
      AND a.id = s.address_id
      AND c.org_id = ${orgId}
    RETURNING s.*
  `) as unknown as ScheduleRow[];
  return row;
}

export async function getAssignmentsDb(
  orgId: string,
  date: string,
): Promise<AssignmentRow[]> {
  "use cache";
  cacheTag(`assignments-${orgId}`, `assignments-${orgId}-${date}`);
  const result = await sql`
    SELECT * FROM assignments
    WHERE org_id = ${orgId} AND scheduled_date = ${date}
  `;
  return result as unknown as AssignmentRow[];
}

export async function upsertAssignmentDb(
  addressId: string,
  orgId: string,
  userId: string,
  date: string,
): Promise<AssignmentRow> {
  const result = await sql`
    INSERT INTO assignments (address_id, org_id, user_id, scheduled_date)
    VALUES (${addressId}, ${orgId}, ${userId}, ${date})
    ON CONFLICT (address_id, scheduled_date)
    DO UPDATE SET 
      user_id = EXCLUDED.user_id,
      updated_at = CURRENT_TIMESTAMP
    WHERE assignments.org_id = EXCLUDED.org_id
    RETURNING *
  `;
  return result[0] as unknown as AssignmentRow;
}

export async function deleteAssignmentDb(
  addressId: string,
  orgId: string,
  date: string,
): Promise<void> {
  await sql`
    DELETE FROM assignments
    WHERE address_id = ${addressId}
      AND org_id = ${orgId}
      AND scheduled_date = ${date}
  `;
}

/**
 * Renumbers the org's route (1000, 2000, ...) in its current order, but only
 * when it is broken: an active address with no position, or two addresses
 * sharing one. Ties are broken the way the lists show them (client name, then
 * age), so nothing visibly jumps. One statement, so it applies whole or not.
 */
export async function normalizeRouteOrderDb(orgId: string): Promise<void> {
  await sql`
    WITH ordered AS (
      SELECT
        a.id AS address_id,
        ro.sort_order,
        ROW_NUMBER() OVER (
          ORDER BY ro.sort_order ASC NULLS LAST, c.name ASC, a.created_at ASC, a.id ASC
        ) AS rn
      FROM addresses a
      JOIN clients c ON c.id = a.client_id
      LEFT JOIN route_orders ro ON ro.address_id = a.id
      WHERE c.org_id = ${orgId} AND a.status != 'deleted'
    ),
    broken AS (
      SELECT (
        EXISTS (SELECT 1 FROM ordered WHERE sort_order IS NULL)
        OR EXISTS (
          SELECT 1 FROM ordered
          WHERE sort_order IS NOT NULL
          GROUP BY sort_order HAVING COUNT(*) > 1
        )
      ) AS yes
    )
    INSERT INTO route_orders (address_id, org_id, sort_order)
    SELECT o.address_id, ${orgId}, o.rn * 1000
    FROM ordered o, broken b
    WHERE b.yes
    ON CONFLICT (address_id) DO UPDATE
      SET sort_order = EXCLUDED.sort_order, updated_at = CURRENT_TIMESTAMP
      WHERE route_orders.org_id = EXCLUDED.org_id
  `;
}

/** Every active address of the org in route order. Not cached: read right before a move. */
export async function getRouteOrderDb(
  orgId: string,
): Promise<RouteOrderEntry[]> {
  const rows = (await sql`
    SELECT a.id AS address_id, ro.sort_order::float AS sort_order
    FROM addresses a
    JOIN clients c ON c.id = a.client_id
    JOIN route_orders ro ON ro.address_id = a.id
    WHERE c.org_id = ${orgId} AND a.status != 'deleted'
    ORDER BY ro.sort_order ASC, c.name ASC, a.created_at ASC, a.id ASC
  `) as unknown as { address_id: string; sort_order: number }[];
  return rows.map((r) => ({
    addressId: r.address_id,
    sortOrder: Number(r.sort_order),
  }));
}

/** Writes new route positions, only for addresses of the org. One statement. */
export async function setRouteOrdersDb(
  orgId: string,
  updates: RouteOrderUpdate[],
): Promise<void> {
  if (updates.length === 0) return;
  const ids = updates.map((u) => u.addressId);
  const orders = updates.map((u) => u.sortOrder);
  await sql`
    INSERT INTO route_orders (address_id, org_id, sort_order)
    SELECT a.id, ${orgId}, u.sort_order
    FROM unnest(${ids}::uuid[], ${orders}::float8[]) AS u(address_id, sort_order)
    JOIN addresses a ON a.id = u.address_id
    JOIN clients c ON c.id = a.client_id AND c.org_id = ${orgId}
    ON CONFLICT (address_id) DO UPDATE
      SET sort_order = EXCLUDED.sort_order, updated_at = CURRENT_TIMESTAMP
      WHERE route_orders.org_id = EXCLUDED.org_id
  `;
}

export async function updateAddressAssigneeDb(
  addressId: string,
  orgId: string,
  assignedMemberIds: string[] | null,
): Promise<AddressRow | undefined> {
  const [row] = (await sql`
    UPDATE addresses a
    SET assigned_member_ids = ${assignedMemberIds}, updated_at = CURRENT_TIMESTAMP
    FROM clients c
    WHERE a.id = ${addressId}
      AND c.id = a.client_id
      AND c.org_id = ${orgId}
    RETURNING a.*, c.org_id
  `) as unknown as AddressRow[];

  return row;
}

type CompletedJobWithService = CompletedJobRow & {
  one_time_service_id: string | null;
};

export async function insertCompletedJobDb(
  addressId: string,
  orgId: string,
  serviceType: string,
  completedBy?: string | null,
  assignedMemberIds?: string[] | null,
  completedAt: Date = new Date(),
  capturedAt: Date | null = null,
  notes?: string | null,
  scheduledDate: Date | null = null,
  oneTimeServiceId?: string | null,
): Promise<CompletedJobRow> {
  // The job only links a one-time service of the same org and address. An ID
  // from another org (or another property) is dropped, so a job can never
  // reference or be tied to rows the caller doesn't own.
  const [job] = (await sql`
    INSERT INTO completed_jobs (address_id, org_id, service_type, completed_by, assigned_member_ids, completed_at, captured_at, notes, scheduled_date, one_time_service_id)
    VALUES (${addressId}, ${orgId}, ${serviceType}, ${completedBy || null}, ${assignedMemberIds || null}, ${completedAt}, ${capturedAt}, ${notes || null}, ${scheduledDate}, (
      SELECT id FROM one_time_services
      WHERE id = ${oneTimeServiceId || null}
        AND org_id = ${orgId}
        AND address_id = ${addressId}
    ))
    RETURNING *
  `) as unknown as CompletedJobWithService[];

  if (job.one_time_service_id) {
    await sql`
      UPDATE one_time_services
      SET completed_job_id = ${job.id}
      WHERE id = ${job.one_time_service_id} AND org_id = ${orgId}
    `;
  }

  return job;
}

export async function getCompletedJobsDb(
  orgId: string,
  date?: string,
): Promise<CompletedJobRow[]> {
  "use cache";
  cacheTag(`job-history-${orgId}`);
  if (date) {
    cacheTag(`job-history-${orgId}-${date}`);
  }
  const result = date
    ? await sql`
    SELECT cj.*, 
           COALESCE(
             (SELECT json_agg(cp.*) FROM completion_photos cp WHERE cp.completed_job_id = cj.id),
             '[]'::json
           ) as photos
    FROM completed_jobs cj
    WHERE cj.org_id = ${orgId} AND (cj.completed_at::date = ${date}::date OR cj.scheduled_date = ${date}::date)
  `
    : await sql`
    SELECT cj.*, 
           COALESCE(
             (SELECT json_agg(cp.*) FROM completion_photos cp WHERE cp.completed_job_id = cj.id),
             '[]'::json
           ) as photos
    FROM completed_jobs cj
    WHERE cj.org_id = ${orgId}
    ORDER BY cj.completed_at DESC
  `;
  return result as unknown as CompletedJobRow[];
}

export async function insertCompletionPhotoDb(
  completedJobId: string,
  blobPath: string,
  capturedAt: Date | null = null,
): Promise<CompletionPhotoRow> {
  const result = await sql`
    INSERT INTO completion_photos (completed_job_id, blob_path, captured_at)
    VALUES (${completedJobId}, ${blobPath}, ${capturedAt})
    RETURNING *
  `;
  return result[0] as unknown as CompletionPhotoRow;
}

export async function getSiteMapsDb(orgId: string): Promise<SiteMapRow[]> {
  "use cache";
  cacheTag(`sitemaps-${orgId}`);
  const result = await sql`
    SELECT sm.* FROM site_maps sm
    JOIN addresses a ON sm.address_id = a.id
    JOIN clients c ON a.client_id = c.id
    WHERE c.org_id = ${orgId}
  `;
  return result as unknown as SiteMapRow[];
}

export async function insertSiteMapDb(
  addressId: string,
  name: string | null,
  notes: string | null,
  blobPath: string | null,
  mapData: Record<string, unknown> | null,
): Promise<SiteMapWithOrgSchema> {
  const jsonMapData = mapData ? JSON.stringify(mapData) : null;

  const [row] = (await sql`
    INSERT INTO site_maps (address_id, name, notes, blob_path, map_data)
    VALUES (${addressId}, ${name}, ${notes}, ${blobPath}, ${jsonMapData})
    RETURNING *
  `) as unknown as SiteMapRow[];

  const [orgRow] = (await sql`
    SELECT c.org_id FROM addresses a
    JOIN clients c ON a.client_id = c.id
    WHERE a.id = ${addressId}
  `) as unknown as { org_id: string }[];

  return { ...row, org_id: orgRow.org_id };
}

export async function updateSiteMapDb(
  siteMapId: string,
  orgId: string,
  name: string | null,
  notes: string | null,
  mapData: Record<string, unknown> | null,
): Promise<SiteMapWithOrgSchema | undefined> {
  const jsonMapData = mapData ? JSON.stringify(mapData) : null;

  const [row] = (await sql`
    UPDATE site_maps sm
    SET name = ${name}, notes = ${notes}, map_data = ${jsonMapData}, updated_at = CURRENT_TIMESTAMP
    FROM addresses a
    JOIN clients c ON c.id = a.client_id
    WHERE sm.id = ${siteMapId}
      AND a.id = sm.address_id
      AND c.org_id = ${orgId}
    RETURNING sm.*, c.org_id
  `) as unknown as (SiteMapRow & { org_id: string })[];

  return row;
}

export async function deleteSiteMapDb(
  siteMapId: string,
  orgId: string,
): Promise<SiteMapWithOrgSchema | undefined> {
  const [row] = (await sql`
    DELETE FROM site_maps sm
    USING addresses a
    JOIN clients c ON c.id = a.client_id
    WHERE sm.id = ${siteMapId}
      AND a.id = sm.address_id
      AND c.org_id = ${orgId}
    RETURNING sm.*, c.org_id
  `) as unknown as (SiteMapRow & { org_id: string })[];

  return row;
}

export async function getSiteMapWithOrgDb(
  siteMapId: string,
  orgId: string,
): Promise<SiteMapRow | null> {
  const result = await sql`
    SELECT sm.* FROM site_maps sm
    JOIN addresses a ON sm.address_id = a.id
    JOIN clients c ON a.client_id = c.id
    WHERE sm.id = ${siteMapId} AND c.org_id = ${orgId}
  `;
  return (result[0] as unknown as SiteMapRow) || null;
}

export async function getCompletionPhotoWithOrgDb(
  photoId: string,
  orgId: string,
): Promise<{ id: string; blob_path: string } | null> {
  const result = await sql`
    SELECT cp.id, cp.blob_path FROM completion_photos cp
    JOIN completed_jobs cj ON cp.completed_job_id = cj.id
    JOIN addresses a ON cj.address_id = a.id
    JOIN clients c ON a.client_id = c.id
    WHERE cp.id = ${photoId} AND cj.org_id = ${orgId}
  `;
  return (result[0] as { id: string; blob_path: string }) || null;
}

// Max number of clients returned to search dropdowns (client list + history).
const SEARCH_RESULTS_LIMIT = 10;

export async function searchClientsDb(
  orgId: string,
  query: string,
  matchedAssigneeIds: string[] = [],
): Promise<DbClientResult[]> {
  "use cache";
  cacheTag(
    `clients-search-${orgId}-${query}-${matchedAssigneeIds.sort().join("-")}`,
    `clients-search-${orgId}`,
  );
  const searchPattern = `%${query}%`;
  const hasAssignees = matchedAssigneeIds.length > 0;

  const result = (await sql`
    WITH filtered_clients AS (
      SELECT DISTINCT c.*
      FROM clients c
      LEFT JOIN addresses a ON c.id = a.client_id AND a.status != 'deleted'
      LEFT JOIN schedules s ON a.id = s.address_id
      LEFT JOIN LATERAL (
        SELECT CASE
          WHEN s.frequency = 'weekly' THEN
            s.first_cut_date + (7 * CEIL(GREATEST(0, (CURRENT_DATE - s.first_cut_date)::int)::numeric / 7))::int * INTERVAL '1 day'
          WHEN s.frequency = 'bi-weekly' THEN
            s.first_cut_date + (14 * CEIL(GREATEST(0, (CURRENT_DATE - s.first_cut_date)::int)::numeric / 14))::int * INTERVAL '1 day'
          WHEN s.frequency = 'monthly' THEN
            -- This month's cut (day clamped to the month's length), or next
            -- month's if that has already passed.
            CASE
              WHEN EXTRACT(DAY FROM CURRENT_DATE) <= LEAST(EXTRACT(DAY FROM s.first_cut_date), EXTRACT(DAY FROM date_trunc('month', CURRENT_DATE) + INTERVAL '1 month - 1 day'))
              THEN date_trunc('month', CURRENT_DATE) + (LEAST(EXTRACT(DAY FROM s.first_cut_date), EXTRACT(DAY FROM date_trunc('month', CURRENT_DATE) + INTERVAL '1 month - 1 day')) - 1) * INTERVAL '1 day'
              ELSE date_trunc('month', CURRENT_DATE) + INTERVAL '1 month' + (LEAST(EXTRACT(DAY FROM s.first_cut_date), EXTRACT(DAY FROM date_trunc('month', CURRENT_DATE) + INTERVAL '2 month - 1 day')) - 1) * INTERVAL '1 day'
            END::date
          ELSE NULL
        END::date AS next_date
      ) nd ON true
      WHERE c.org_id = ${orgId}
      AND (
        c.name ILIKE ${searchPattern} OR
        c.email ILIKE ${searchPattern} OR
        c.phone ILIKE ${searchPattern} OR
        a.street ILIKE ${searchPattern} OR
        a.city ILIKE ${searchPattern} OR
        a.zip ILIKE ${searchPattern} OR
        (${hasAssignees}::boolean AND (a.assigned_member_ids && ${matchedAssigneeIds}::text[] OR a.assigned_to = ANY(${matchedAssigneeIds}::text[]))) OR
        (nd.next_date IS NOT NULL AND (
          to_char(nd.next_date, 'FMMonth') ILIKE ${searchPattern} OR
          to_char(nd.next_date, 'FMMonth FMDD') ILIKE ${searchPattern} OR
          to_char(nd.next_date, 'YYYY-MM-DD') ILIKE ${searchPattern} OR
          to_char(nd.next_date, 'FMMM/FMDD/YYYY') ILIKE ${searchPattern} OR
          to_char(nd.next_date, 'FMMonth FMDDth') ILIKE ${searchPattern}
        ))
      )
      ORDER BY c.name ASC
      LIMIT ${SEARCH_RESULTS_LIMIT}
    )
    SELECT 
      fc.id,
      fc.org_id,
      fc.name,
      fc.email,
      fc.phone,
      fc.status,
      0 as total_count, -- Not needed for this non-paginated search
      COALESCE(
        (
          SELECT jsonb_agg(addr_data ORDER BY addr_data.street ASC)
          FROM (
            SELECT 
              a.id,
              a.client_id,
              a.street,
              a.city,
              a.state,
              a.zip,
              a.status,
              a.assigned_to,
              a.assigned_member_ids,
              COALESCE((SELECT ro.sort_order FROM route_orders ro WHERE ro.address_id = a.id), 0)::float as sort_order,
              (
                SELECT jsonb_build_object(
                  'id', ass.id,
                  'address_id', ass.address_id,
                  'user_id', ass.user_id,
                  'scheduled_date', to_char(ass.scheduled_date, 'YYYY-MM-DD')
                )
                FROM assignments ass
                WHERE ass.address_id = a.id
                ORDER BY ass.scheduled_date DESC
                LIMIT 1
              ) as assignment,
              (
                SELECT jsonb_build_object(
                  'id', s.id,
                  'address_id', s.address_id,
                  'frequency', s.frequency,
                  'day_of_week', s.day_of_week,
                  'first_cut_date', to_char(s.first_cut_date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'notes', s.notes
                )
                FROM schedules s 
                WHERE s.address_id = a.id
              ) as schedule,
              COALESCE(
                (
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'id', ots.id,
                      'address_id', ots.address_id,
                      'org_id', ots.org_id,
                      'name', ots.name,
                      'service_type', ots.service_type,
                      'service_date', to_char(ots.service_date, 'YYYY-MM-DD'),
                      'notes', ots.notes,
                      'assigned_member_ids', ots.assigned_member_ids,
                      'completed_job_id', ots.completed_job_id
                    ) ORDER BY ots.service_date ASC
                  )
                  FROM one_time_services ots
                  WHERE ots.address_id = a.id
                ),
                '[]'::jsonb
              ) as one_time_services,
              COALESCE(
                (
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'id', sm.id,
                      'address_id', sm.address_id,
                      'name', sm.name,
                      'notes', sm.notes,
                      'map_data', sm.map_data,
                      'blob_path', sm.blob_path,
                      'created_at', to_char(sm.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                    ) ORDER BY sm.created_at DESC
                  ) 
                  FROM site_maps sm 
                  WHERE sm.address_id = a.id
                ), 
                '[]'::jsonb
              ) as site_maps,
              (
                SELECT jsonb_build_object(
                  'id', cj.id,
                  'address_id', cj.address_id,
                  'org_id', cj.org_id,
                  'service_type', cj.service_type,
                  'assigned_to', cj.assigned_to, 'assigned_member_ids', cj.assigned_member_ids,
                  'completed_by', cj.completed_by,
                  'completed_at', to_char(cj.completed_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'notes', cj.notes,
                  'photos', COALESCE(
                    (
                      SELECT jsonb_agg(
                        jsonb_build_object(
                          'id', cp.id,
                          'completed_job_id', cp.completed_job_id,
                          'blob_path', cp.blob_path,
                          'created_at', to_char(cp.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                        ) ORDER BY cp.created_at DESC
                      ) 
                      FROM completion_photos cp 
                      WHERE cp.completed_job_id = cj.id
                    ),
                    '[]'::jsonb
                  )
                )
                FROM completed_jobs cj
                WHERE cj.address_id = a.id
                ORDER BY cj.completed_at DESC
                LIMIT 1
              ) as completed_job
            FROM addresses a
            WHERE a.client_id = fc.id AND a.status != 'deleted'
          ) addr_data
        ),
        '[]'::jsonb
      ) as addresses
    FROM filtered_clients fc
    ORDER BY fc.name ASC;
  `) as unknown as DbClientResult[];

  return result;
}

export async function getClientByIdDb(
  id: string,
  orgId: string,
): Promise<ClientRow | null> {
  "use cache";
  cacheTag(`client-${id}-${orgId}`, `client-${orgId}`);
  cacheTag("days");
  const result = await sql`
    SELECT * FROM clients
    WHERE id = ${id} AND org_id = ${orgId}
  `;
  return (result[0] as unknown as ClientRow) || null;
}

export async function getClientsForCutListDb(
  orgId: string,
  date: string,
  targetUserId?: string,
  showAll = false,
  searchQuery?: string,
  clientId?: string,
): Promise<DbClientResult[]> {
  "use cache";
  cacheTag(`clients-cutlist-${orgId}-${date}`, `clients-cutlist-${orgId}`);
  if (targetUserId && !showAll) {
    cacheTag(`clients-cutlist-${orgId}-${date}-${targetUserId}`);
  }
  if (searchQuery) {
    cacheTag(`clients-cutlist-${orgId}-${date}-search-${searchQuery}`);
  }
  if (clientId) {
    cacheTag(`clients-cutlist-${orgId}-${date}-client-${clientId}`);
  }

  const searchPattern = searchQuery ? `%${searchQuery}%` : null;

  const result = (await sql`
    WITH scheduled_addresses AS (
      SELECT 
        a.*,
        s.frequency,
        s.first_cut_date,
        s.day_of_week as schedule_dow,
        ro.sort_order,
        ass.assignment_user_ids,
        ass.assignment_id,
        ass.assignment_date,
        COALESCE(ots.one_time_services_list, '[]'::jsonb) as active_one_times,
        (
          s.id IS NOT NULL AND s.first_cut_date <= ${date}::date AND (
            s.frequency = 'daily' OR
            (s.frequency = 'weekly' AND ((${date}::date - s.first_cut_date) % 7) = 0) OR
            (s.frequency = 'bi-weekly' AND ((${date}::date - s.first_cut_date) % 14) = 0) OR
            (s.frequency = 'monthly' AND EXTRACT(DAY FROM ${date}::date) = LEAST(EXTRACT(DAY FROM s.first_cut_date), EXTRACT(DAY FROM date_trunc('month', ${date}::date) + INTERVAL '1 month - 1 day')))
          )
        )::boolean as is_recurring_due
      FROM addresses a
      JOIN clients c ON a.client_id = c.id
      LEFT JOIN schedules s ON a.id = s.address_id
      LEFT JOIN route_orders ro ON a.id = ro.address_id
      LEFT JOIN LATERAL (
        SELECT array_agg(user_id) as assignment_user_ids, (array_agg(id))[1] as assignment_id, (array_agg(scheduled_date))[1] as assignment_date
        FROM assignments
        WHERE address_id = a.id AND scheduled_date = ${date}::date
      ) ass ON true
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', o.id,
            'address_id', o.address_id,
            'org_id', o.org_id,
            'name', o.name,
            'service_type', o.service_type,
            'service_date', to_char(o.service_date, 'YYYY-MM-DD'),
            'notes', o.notes,
            'assigned_member_ids', o.assigned_member_ids,
            'completed_job_id', o.completed_job_id,
            'completed_job', (
              SELECT jsonb_build_object(
                'id', cj.id,
                'address_id', cj.address_id,
                'org_id', cj.org_id,
                'service_type', cj.service_type,
                'assigned_to', cj.assigned_to, 'assigned_member_ids', cj.assigned_member_ids,
                'completed_by', cj.completed_by,
                'completed_at', to_char(cj.completed_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'notes', cj.notes,
                'photos', COALESCE(
                  (
                    SELECT jsonb_agg(
                      jsonb_build_object(
                        'id', cp.id,
                        'completed_job_id', cp.completed_job_id,
                        'blob_path', cp.blob_path,
                        'created_at', to_char(cp.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                      ) ORDER BY cp.created_at DESC
                    )
                    FROM completion_photos cp
                    WHERE cp.completed_job_id = cj.id
                  ),
                  '[]'::jsonb
                )
              )
              FROM completed_jobs cj
              WHERE cj.id = o.completed_job_id
            )
          )
        ) as one_time_services_list
        FROM one_time_services o
        WHERE o.address_id = a.id AND o.service_date = ${date}::date
      ) ots ON true
      WHERE c.org_id = ${orgId} 
        AND a.status = 'active'
        AND c.status = 'active'
        AND (
          -- Recurring schedule is due on this date
          (s.id IS NOT NULL AND s.first_cut_date <= ${date}::date AND (
            s.frequency = 'daily' OR
            (s.frequency = 'weekly' AND ((${date}::date - s.first_cut_date) % 7) = 0) OR
            (s.frequency = 'bi-weekly' AND ((${date}::date - s.first_cut_date) % 14) = 0) OR
            (s.frequency = 'monthly' AND EXTRACT(DAY FROM ${date}::date) = LEAST(EXTRACT(DAY FROM s.first_cut_date), EXTRACT(DAY FROM date_trunc('month', ${date}::date) + INTERVAL '1 month - 1 day')))
          ))
          OR
          -- OR has a one-off/one-time service scheduled for this date
          ots.one_time_services_list IS NOT NULL
        )
        AND (
          ${!clientId}::boolean OR c.id = ${clientId || null}
        )
        AND (
          ${!searchQuery}::boolean OR
          c.name ILIKE ${searchPattern} OR
          a.street ILIKE ${searchPattern} OR
          a.city ILIKE ${searchPattern}
        )
    ),
    filtered_addresses AS (
      SELECT * FROM scheduled_addresses
      WHERE 
        ${showAll}::boolean OR 
        (assignment_user_ids IS NOT NULL AND ${targetUserId || null} = ANY(assignment_user_ids)) OR
        (assignment_user_ids IS NULL AND (${targetUserId || null} = ANY(assigned_member_ids) OR assigned_to = ${targetUserId || null})) OR
        EXISTS (
          SELECT 1 FROM jsonb_to_recordset(active_one_times) AS x(assigned_member_ids text[])
          WHERE ${targetUserId || null} = ANY(x.assigned_member_ids)
        )
    )
    SELECT 
      c.id,
      c.org_id,
      c.name,
      c.email,
      c.phone,
      c.status,
      COALESCE(
        (
          SELECT jsonb_agg(addr_data ORDER BY addr_data.sort_order ASC, addr_data.id ASC)
          FROM (
            SELECT 
              fa.id,
              fa.client_id,
              fa.street,
              fa.city,
              fa.state,
              fa.zip,
              fa.status,
              fa.assigned_to,
              fa.assigned_member_ids,
              fa.is_recurring_due,
              COALESCE(fa.sort_order, 0)::float as sort_order,
              (
                SELECT jsonb_build_object(
                  'id', fa.assignment_id,
                  'address_id', fa.id,
                  'user_ids', fa.assignment_user_ids,
                  'scheduled_date', to_char(fa.assignment_date, 'YYYY-MM-DD')
                )
                WHERE fa.assignment_id IS NOT NULL
              ) as assignment,
              (
                SELECT jsonb_build_object(
                  'id', s.id,
                  'address_id', s.address_id,
                  'frequency', s.frequency,
                  'day_of_week', s.day_of_week,
                  'first_cut_date', to_char(s.first_cut_date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'notes', s.notes
                )
                FROM schedules s
                WHERE s.address_id = fa.id
              ) as schedule,
              fa.active_one_times as one_time_services,
              COALESCE(
                (
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'id', sm.id,
                      'address_id', sm.address_id,
                      'name', sm.name,
                      'notes', sm.notes,
                      'map_data', sm.map_data,
                      'blob_path', sm.blob_path,
                      'created_at', to_char(sm.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                    ) ORDER BY sm.created_at DESC
                  ) 
                  FROM site_maps sm 
                  WHERE sm.address_id = fa.id
                ), 
                '[]'::jsonb
              ) as site_maps,
              (
                SELECT jsonb_build_object(
                  'id', cj.id,
                  'address_id', cj.address_id,
                  'org_id', cj.org_id,
                  'service_type', cj.service_type,
                  'assigned_to', cj.assigned_to, 'assigned_member_ids', cj.assigned_member_ids,
                  'completed_by', cj.completed_by,
                  'completed_at', to_char(cj.completed_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'notes', cj.notes,
                  'photos', COALESCE(
                    (
                      SELECT jsonb_agg(
                        jsonb_build_object(
                          'id', cp.id,
                          'completed_job_id', cp.completed_job_id,
                          'blob_path', cp.blob_path,
                          'created_at', to_char(cp.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                        ) ORDER BY cp.created_at DESC
                      ) 
                      FROM completion_photos cp 
                      WHERE cp.completed_job_id = cj.id
                    ),
                    '[]'::jsonb
                  )
                )
                FROM completed_jobs cj
                WHERE cj.address_id = fa.id AND (cj.completed_at::date = ${date}::date OR cj.scheduled_date = ${date}::date)
                ORDER BY cj.completed_at DESC
                LIMIT 1
              ) as completed_job
            FROM filtered_addresses fa
            LEFT JOIN schedules s ON fa.id = s.address_id
            WHERE fa.client_id = c.id
          ) addr_data
        ),
        '[]'::jsonb
      ) as addresses
    FROM clients c
    WHERE c.id IN (SELECT client_id FROM filtered_addresses)
    ORDER BY (SELECT MIN(sort_order) FROM filtered_addresses WHERE client_id = c.id) ASC NULLS LAST, c.name ASC, c.id ASC;
  `) as unknown as DbClientResult[];

  return result;
}

export async function getClientsForInfoDb(
  orgId: string,
  limit: number,
  offset: number,
  searchQuery?: string,
  matchedAssigneeIds: string[] = [],
  clientId?: string,
): Promise<DbClientResult[]> {
  "use cache";
  const searchPattern = searchQuery ? `%${searchQuery}%` : null;
  const hasAssignees = matchedAssigneeIds.length > 0;

  cacheTag(`clients-info-${orgId}`);
  if (searchQuery) {
    cacheTag(`clients-info-search-${orgId}-${searchQuery}`);
  }
  if (clientId) {
    cacheTag(`clients-info-client-${orgId}-${clientId}`);
  }

  const result = (await sql`
    WITH filtered_clients AS (
      SELECT DISTINCT c.*
      FROM clients c
      LEFT JOIN addresses a ON c.id = a.client_id AND a.status != 'deleted'
      LEFT JOIN schedules s ON a.id = s.address_id
      LEFT JOIN LATERAL (
        SELECT CASE
          WHEN s.frequency = 'weekly' THEN
            s.first_cut_date + (7 * CEIL(GREATEST(0, (CURRENT_DATE - s.first_cut_date)::int)::numeric / 7))::int * INTERVAL '1 day'
          WHEN s.frequency = 'bi-weekly' THEN
            s.first_cut_date + (14 * CEIL(GREATEST(0, (CURRENT_DATE - s.first_cut_date)::int)::numeric / 14))::int * INTERVAL '1 day'
          WHEN s.frequency = 'monthly' THEN
            -- This month's cut (day clamped to the month's length), or next
            -- month's if that has already passed.
            CASE
              WHEN EXTRACT(DAY FROM CURRENT_DATE) <= LEAST(EXTRACT(DAY FROM s.first_cut_date), EXTRACT(DAY FROM date_trunc('month', CURRENT_DATE) + INTERVAL '1 month - 1 day'))
              THEN date_trunc('month', CURRENT_DATE) + (LEAST(EXTRACT(DAY FROM s.first_cut_date), EXTRACT(DAY FROM date_trunc('month', CURRENT_DATE) + INTERVAL '1 month - 1 day')) - 1) * INTERVAL '1 day'
              ELSE date_trunc('month', CURRENT_DATE) + INTERVAL '1 month' + (LEAST(EXTRACT(DAY FROM s.first_cut_date), EXTRACT(DAY FROM date_trunc('month', CURRENT_DATE) + INTERVAL '2 month - 1 day')) - 1) * INTERVAL '1 day'
            END::date
          ELSE NULL
        END::date AS next_date
      ) nd ON true
      WHERE c.org_id = ${orgId}
      AND (
        ${!clientId}::boolean OR c.id = ${clientId || null}
      )
      AND (
        ${!searchQuery}::boolean OR
        c.name ILIKE ${searchPattern} OR
        c.email ILIKE ${searchPattern} OR
        c.phone ILIKE ${searchPattern} OR
        a.street ILIKE ${searchPattern} OR
        a.city ILIKE ${searchPattern} OR
        a.zip ILIKE ${searchPattern} OR
        (${hasAssignees}::boolean AND (a.assigned_member_ids && ${matchedAssigneeIds}::text[] OR a.assigned_to = ANY(${matchedAssigneeIds}::text[]))) OR
        (nd.next_date IS NOT NULL AND (
          to_char(nd.next_date, 'FMMonth') ILIKE ${searchPattern} OR
          to_char(nd.next_date, 'FMMonth FMDD') ILIKE ${searchPattern} OR
          to_char(nd.next_date, 'YYYY-MM-DD') ILIKE ${searchPattern} OR
          to_char(nd.next_date, 'FMMM/FMDD/YYYY') ILIKE ${searchPattern} OR
          to_char(nd.next_date, 'FMMonth FMDDth') ILIKE ${searchPattern}
        ))
      )
    ),
    total_count AS (
      SELECT count(*) as count FROM filtered_clients
    ),
    paginated_clients AS (
      SELECT fc.*, (
        -- Roster order follows the route (#111): the client's first stop.
        SELECT MIN(ro.sort_order)
        FROM addresses oa
        JOIN route_orders ro ON ro.address_id = oa.id
        WHERE oa.client_id = fc.id AND oa.status != 'deleted'
      ) AS order_key
      FROM filtered_clients fc
      ORDER BY order_key ASC NULLS LAST, fc.name ASC, fc.id ASC
      LIMIT ${limit} OFFSET ${offset}
    )
    SELECT 
      pc.id,
      pc.org_id,
      pc.name,
      pc.email,
      pc.phone,
      pc.status,
      (SELECT count FROM total_count)::int as total_count,
      COALESCE(
        (
          SELECT jsonb_agg(addr_data ORDER BY addr_data.street ASC)
          FROM (
            SELECT 
              a.id,
              a.client_id,
              a.street,
              a.city,
              a.state,
              a.zip,
              a.status,
              a.assigned_to,
              a.assigned_member_ids,
              COALESCE((SELECT ro.sort_order FROM route_orders ro WHERE ro.address_id = a.id), 0)::float as sort_order,
              (
                SELECT jsonb_build_object(
                  'id', ass.id,
                  'address_id', ass.address_id,
                  'user_id', ass.user_id,
                  'scheduled_date', to_char(ass.scheduled_date, 'YYYY-MM-DD')
                )
                FROM assignments ass
                WHERE ass.address_id = a.id
                ORDER BY ass.scheduled_date DESC
                LIMIT 1
              ) as assignment,
              (
                SELECT jsonb_build_object(
                  'id', s.id,
                  'address_id', s.address_id,
                  'frequency', s.frequency,
                  'day_of_week', s.day_of_week,
                  'first_cut_date', to_char(s.first_cut_date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'notes', s.notes
                )
                FROM schedules s 
                WHERE s.address_id = a.id
              ) as schedule,
              COALESCE(
                (
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'id', ots.id,
                      'address_id', ots.address_id,
                      'org_id', ots.org_id,
                      'name', ots.name,
                      'service_type', ots.service_type,
                      'service_date', to_char(ots.service_date, 'YYYY-MM-DD'),
                      'notes', ots.notes,
                      'assigned_member_ids', ots.assigned_member_ids,
                      'completed_job_id', ots.completed_job_id
                    ) ORDER BY ots.service_date ASC
                  )
                  FROM one_time_services ots
                  WHERE ots.address_id = a.id
                ),
                '[]'::jsonb
              ) as one_time_services,
              COALESCE(
                (
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'id', sm.id,
                      'address_id', sm.address_id,
                      'name', sm.name,
                      'notes', sm.notes,
                      'map_data', sm.map_data,
                      'blob_path', sm.blob_path,
                      'created_at', to_char(sm.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                    ) ORDER BY sm.created_at DESC
                  ) 
                  FROM site_maps sm 
                  WHERE sm.address_id = a.id
                ), 
                '[]'::jsonb
              ) as site_maps,
              (
                SELECT jsonb_build_object(
                  'id', cj.id,
                  'address_id', cj.address_id,
                  'org_id', cj.org_id,
                  'service_type', cj.service_type,
                  'assigned_to', cj.assigned_to, 'assigned_member_ids', cj.assigned_member_ids,
                  'completed_by', cj.completed_by,
                  'completed_at', to_char(cj.completed_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'notes', cj.notes,
                  'photos', COALESCE(
                    (
                      SELECT jsonb_agg(
                        jsonb_build_object(
                          'id', cp.id,
                          'completed_job_id', cp.completed_job_id,
                          'blob_path', cp.blob_path,
                          'created_at', to_char(cp.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                        ) ORDER BY cp.created_at DESC
                      ) 
                      FROM completion_photos cp 
                      WHERE cp.completed_job_id = cj.id
                    ),
                    '[]'::jsonb
                  )
                )
                FROM completed_jobs cj
                WHERE cj.address_id = a.id
                ORDER BY cj.completed_at DESC
                LIMIT 1
              ) as completed_job
            FROM addresses a
            WHERE a.client_id = pc.id AND a.status != 'deleted'
          ) addr_data
        ),
        '[]'::jsonb
      ) as addresses
    FROM paginated_clients pc
    ORDER BY pc.order_key ASC NULLS LAST, pc.name ASC, pc.id ASC;
  `) as unknown as DbClientResult[];

  return result;
}

/**
 * Every client of the org in roster order, with its route key (#111).
 * Not cached: it is read right before a reorder is written.
 */
export async function getClientOrderDb(
  orgId: string,
): Promise<ClientOrderEntry[]> {
  const rows = (await sql`
    SELECT
      c.id AS client_id,
      MIN(ro.sort_order)::float AS order_key,
      COUNT(a.id) > 0 AS has_addresses
    FROM clients c
    LEFT JOIN addresses a ON a.client_id = c.id AND a.status != 'deleted'
    LEFT JOIN route_orders ro ON ro.address_id = a.id
    WHERE c.org_id = ${orgId}
    GROUP BY c.id, c.name
    ORDER BY order_key ASC NULLS LAST, c.name ASC, c.id ASC
  `) as unknown as {
    client_id: string;
    order_key: number | null;
    has_addresses: boolean;
  }[];
  return rows.map((r) => ({
    clientId: r.client_id,
    key: r.order_key === null ? null : Number(r.order_key),
    hasAddresses: r.has_addresses,
  }));
}

/**
 * Gives each client its new key by shifting all of its addresses' route
 * positions together, so the order of its own addresses is kept. Addresses
 * with no route position yet get the new key. One statement, so a move is
 * applied whole or not at all.
 */
export async function setClientOrderKeysDb(
  orgId: string,
  updates: ClientKeyUpdate[],
): Promise<void> {
  if (updates.length === 0) return;
  const clientIds = updates.map((u) => u.clientId);
  const newKeys = updates.map((u) => u.newKey);
  await sql`
    WITH moves AS (
      SELECT * FROM unnest(${clientIds}::uuid[], ${newKeys}::float8[])
        AS m(client_id, new_key)
    ),
    current_keys AS (
      SELECT a.client_id, MIN(ro.sort_order) AS old_key
      FROM addresses a
      JOIN route_orders ro ON ro.address_id = a.id
      WHERE a.status != 'deleted'
        AND a.client_id IN (SELECT client_id FROM moves)
      GROUP BY a.client_id
    )
    INSERT INTO route_orders (address_id, org_id, sort_order)
    SELECT
      a.id,
      ${orgId},
      COALESCE(ro.sort_order - ck.old_key + m.new_key, m.new_key)
    FROM moves m
    JOIN clients c ON c.id = m.client_id AND c.org_id = ${orgId}
    JOIN addresses a ON a.client_id = c.id AND a.status != 'deleted'
    LEFT JOIN current_keys ck ON ck.client_id = m.client_id
    LEFT JOIN route_orders ro ON ro.address_id = a.id
    ON CONFLICT (address_id) DO UPDATE
      SET sort_order = EXCLUDED.sort_order, updated_at = CURRENT_TIMESTAMP
      WHERE route_orders.org_id = EXCLUDED.org_id
  `;
}

export async function getExpiredCompletionPhotosDb(): Promise<
  { id: string; blob_path: string; org_id: string }[]
> {
  const result = await sql`
    SELECT cp.id, cp.blob_path, cj.org_id FROM completion_photos cp
    JOIN completed_jobs cj ON cp.completed_job_id = cj.id
    WHERE cp.created_at < NOW() - INTERVAL '2 months'
  `;
  return result as unknown as {
    id: string;
    blob_path: string;
    org_id: string;
  }[];
}

export async function getActiveCompletionPhotoUrlsDb(): Promise<string[]> {
  const result = await sql`
    SELECT blob_path FROM completion_photos
    WHERE created_at >= NOW() - INTERVAL '2 months'
  `;
  return result.map((r) => (r as { blob_path: string }).blob_path);
}

export async function deleteCompletionPhotosDb(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await sql`
    DELETE FROM completion_photos
    WHERE id = ANY(${ids})
  `;
}

export async function checkClientLimit(
  orgId: string,
  limit: number,
): Promise<Result<void, { reason: string }>> {
  try {
    const [{ count }] = (await sql`
      SELECT COUNT(*)::int as count FROM clients
      WHERE org_id = ${orgId} AND status = 'active'
    `) as unknown as { count: number }[];

    if (count >= limit) {
      return errAsync({
        reason: `You have reached your plan limit of ${limit} active clients. Please upgrade your plan.`,
      });
    }
    return ok(undefined);
  } catch (error) {
    console.error("Failed to check client limit:", error);
    return errAsync({ reason: "Failed to verify plan limit." });
  }
}

export async function insertOneTimeServiceDb(
  addressId: string,
  orgId: string,
  name: string,
  serviceType: string,
  serviceDate: string,
  notes?: string | null,
  assignedMemberIds?: string[] | null,
): Promise<OneTimeServiceRow> {
  const result = await sql`
    INSERT INTO one_time_services (address_id, org_id, name, service_type, service_date, notes, assigned_member_ids)
    VALUES (${addressId}, ${orgId}, ${name}, ${serviceType}, ${serviceDate}, ${notes || null}, ${assignedMemberIds || null})
    RETURNING *
  `;
  return result[0] as unknown as OneTimeServiceRow;
}

export async function updateOneTimeServiceDb(
  serviceId: string,
  orgId: string,
  name: string,
  serviceType: string,
  serviceDate: string,
  notes?: string | null,
  assignedMemberIds?: string[] | null,
): Promise<OneTimeServiceRow> {
  // Only pending services can be edited; completed ones are history.
  const [row] = (await sql`
    UPDATE one_time_services
    SET name = ${name},
        service_type = ${serviceType},
        service_date = ${serviceDate},
        notes = ${notes || null},
        assigned_member_ids = ${assignedMemberIds || null},
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ${serviceId} AND org_id = ${orgId} AND completed_job_id IS NULL
    RETURNING *
  `) as unknown as OneTimeServiceRow[];
  return row;
}

export async function deleteOneTimeServiceDb(
  serviceId: string,
  orgId: string,
): Promise<OneTimeServiceRow> {
  const [row] = (await sql`
    DELETE FROM one_time_services
    WHERE id = ${serviceId} AND org_id = ${orgId}
    RETURNING *
  `) as unknown as OneTimeServiceRow[];
  return row;
}

// ---------------------------------------------------------------------------
// Tenant ownership checks
// Every write that takes an ID from the client must confirm the row belongs to
// the caller's organization before touching it.
// ---------------------------------------------------------------------------

export async function addressBelongsToOrgDb(
  addressId: string,
  orgId: string,
): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM addresses a
    JOIN clients c ON c.id = a.client_id
    WHERE a.id = ${addressId} AND c.org_id = ${orgId}
    LIMIT 1
  `;
  return rows.length > 0;
}

export async function clientBelongsToOrgDb(
  clientId: string,
  orgId: string,
): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM clients
    WHERE id = ${clientId} AND org_id = ${orgId}
    LIMIT 1
  `;
  return rows.length > 0;
}

export async function addressesBelongToOrgDb(
  addressIds: string[],
  orgId: string,
): Promise<boolean> {
  const uniqueIds = [...new Set(addressIds)];
  if (uniqueIds.length === 0) return true;

  const rows = (await sql`
    SELECT COUNT(DISTINCT a.id)::int AS count
    FROM addresses a
    JOIN clients c ON c.id = a.client_id
    WHERE a.id = ANY(${uniqueIds}) AND c.org_id = ${orgId}
  `) as unknown as { count: number }[];

  return Number(rows[0]?.count ?? 0) === uniqueIds.length;
}
