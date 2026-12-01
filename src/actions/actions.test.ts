import { auth } from "@clerk/nextjs/server";
import { del, put } from "@vercel/blob";
import { err, ok } from "neverthrow";
import { updateTag } from "next/cache";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as clientsDal from "@/dal/clients";
import * as invoicesDal from "@/dal/invoices";
import * as serviceDal from "@/dal/service";
import * as sitemapDal from "@/dal/sitemap";
import { addressBelongsToOrgDb } from "@/db/queries/clients";
import { mockAuth } from "../../tests/helpers/clerk";
import { upsertAssignmentAction } from "./assignments";
import {
  createClientAction,
  deleteClientAction,
  updateAddressAssigneeAction,
  updateClientAction,
} from "./clients";
import {
  createInvoiceAction,
  deleteInvoiceWithOrgAction,
  sendInvoiceEmailAction,
  updateInvoiceStatusAction,
} from "./invoices";
import { completeJobAction } from "./jobs";
import {
  deleteOneTimeServiceAction,
  insertOneTimeServiceAction,
  updateOneTimeServiceAction,
} from "./one-time";
import { updateRouteOrderAction } from "./routes";
import { deleteScheduleAction, upsertScheduleAction } from "./schedules";
import {
  deleteSiteMapAction,
  saveSiteMapAction,
  updateSiteMapAction,
} from "./sitemaps";

vi.mock("@clerk/nextjs/server", () => ({ auth: { protect: vi.fn() } }));
vi.mock("next/cache", () => ({ updateTag: vi.fn() }));
vi.mock("@vercel/blob", () => ({ del: vi.fn(), put: vi.fn() }));
vi.mock("@/dal/clients", () => ({
  createClientDal: vi.fn(),
  updateClientDal: vi.fn(),
  deleteClientDal: vi.fn(),
}));
vi.mock("@/dal/invoices", () => ({
  createInvoiceDal: vi.fn(),
  deleteInvoiceDal: vi.fn(),
  sendInvoiceEmailDal: vi.fn(),
  updateInvoiceStatusDal: vi.fn(),
}));
vi.mock("@/dal/service", () => ({
  completeJobDal: vi.fn(),
  deleteOneTimeServiceDal: vi.fn(),
  deleteScheduleDal: vi.fn(),
  insertOneTimeServiceDal: vi.fn(),
  updateOneTimeServiceDal: vi.fn(),
  updateAddressAssigneeDal: vi.fn(),
  updateRouteOrderDal: vi.fn(),
  upsertAssignmentDal: vi.fn(),
  upsertScheduleDal: vi.fn(),
}));
vi.mock("@/dal/sitemap", () => ({
  deleteSiteMapDal: vi.fn(),
  saveSiteMapDal: vi.fn(),
  updateSiteMapDal: vi.fn(),
}));
vi.mock("@/db/queries/clients", () => ({ addressBelongsToOrgDb: vi.fn() }));

const ORG = "org_a";
const row = { id: "row_1", org_id: ORG };

const tags = () => vi.mocked(updateTag).mock.calls.map(([tag]) => tag);

function formData(fields: Record<string, string | File>) {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.append(key, value);
  return fd;
}

// Leading bytes of real image files; uploads are type-checked by content.
const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
]);
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const jpegFile = (name = "IMG_0001.jpg") =>
  new File([JPEG_BYTES], name, { type: "image/jpeg" });
const pngFile = (name = "map.png") =>
  new File([PNG_BYTES], name, { type: "image/png" });
const htmlFile = (name = "photo.html") =>
  new File(["<p>not an image</p>"], name, { type: "text/html" });

beforeEach(() => {
  vi.mocked(auth.protect).mockResolvedValue(mockAuth({ orgId: ORG }));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

/**
 * Every action follows the same pattern: call the DAL, and on success clear
 * the cache tags for the affected org. Each case lists the DAL function to
 * stub, how to call the action, and the exact tags it must clear.
 */
type Case = {
  name: string;
  // biome-ignore lint/suspicious/noExplicitAny: each DAL has its own signature
  dal: any;
  run: () => Promise<{ success: boolean; error: string | null }>;
  tags: string[];
  value?: unknown;
};

const cases: Case[] = [
  {
    name: "createClientAction",
    dal: clientsDal.createClientDal,
    run: () =>
      createClientAction({ name: "Jane", addresses: [] } as never) as never,
    tags: [
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `clients-search-${ORG}`,
    ],
  },
  {
    name: "updateClientAction",
    dal: clientsDal.updateClientDal,
    run: () => updateClientAction("c1", { name: "Jane", addresses: [] }),
    tags: [
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `clients-search-${ORG}`,
    ],
  },
  {
    name: "deleteClientAction",
    dal: clientsDal.deleteClientDal,
    run: () => deleteClientAction("c1"),
    tags: [
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `job-history-${ORG}`,
      `clients-search-${ORG}`,
    ],
  },
  {
    name: "updateAddressAssigneeAction",
    dal: serviceDal.updateAddressAssigneeDal,
    run: () => updateAddressAssigneeAction("a1", ["user_1"]),
    tags: [
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `addresses-${ORG}`,
      `clients-search-${ORG}`,
    ],
  },
  {
    name: "upsertAssignmentAction",
    dal: serviceDal.upsertAssignmentDal,
    run: () => upsertAssignmentAction("a1", "user_1", "2026-06-01"),
    tags: [
      `assignments-${ORG}`,
      `assignments-${ORG}-2026-06-01`,
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `clients-search-${ORG}`,
    ],
  },
  {
    name: "createInvoiceAction",
    dal: invoicesDal.createInvoiceDal,
    run: () => createInvoiceAction({} as never),
    tags: [`invoices-${ORG}`, `invoices-revenue-${ORG}`],
  },
  {
    name: "updateInvoiceStatusAction",
    dal: invoicesDal.updateInvoiceStatusDal,
    run: () => updateInvoiceStatusAction("row_1", "paid"),
    tags: [
      `invoices-${ORG}`,
      "invoice-detail-row_1",
      `invoices-revenue-${ORG}`,
    ],
  },
  {
    name: "deleteInvoiceWithOrgAction",
    dal: invoicesDal.deleteInvoiceDal,
    run: () => deleteInvoiceWithOrgAction("row_1"),
    tags: [
      `invoices-${ORG}`,
      `invoices-revenue-${ORG}`,
      "invoice-detail-row_1",
    ],
  },
  {
    name: "sendInvoiceEmailAction",
    dal: invoicesDal.sendInvoiceEmailDal,
    run: () => sendInvoiceEmailAction("row_1"),
    tags: [`invoices-${ORG}`, "invoice-detail-row_1"],
  },
  {
    name: "insertOneTimeServiceAction",
    dal: serviceDal.insertOneTimeServiceDal,
    run: () =>
      insertOneTimeServiceAction("a1", "Aeration", "other", "2026-06-01"),
    tags: [
      `schedules-${ORG}`,
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `clients-search-${ORG}`,
    ],
  },
  {
    name: "updateOneTimeServiceAction",
    dal: serviceDal.updateOneTimeServiceDal,
    run: () =>
      updateOneTimeServiceAction("s1", "Snow Removal", "snow", "2026-12-01"),
    tags: [
      `schedules-${ORG}`,
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `clients-search-${ORG}`,
    ],
  },
  {
    name: "deleteOneTimeServiceAction",
    dal: serviceDal.deleteOneTimeServiceDal,
    run: () => deleteOneTimeServiceAction("s1"),
    tags: [
      `schedules-${ORG}`,
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `clients-search-${ORG}`,
    ],
  },
  {
    name: "updateRouteOrderAction",
    dal: serviceDal.updateRouteOrderDal,
    run: () => updateRouteOrderAction("a1", { afterAddressId: "a2" }),
    value: { orgId: ORG, moved: true },
    tags: [
      `route-order-${ORG}`,
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
    ],
  },
  {
    name: "upsertScheduleAction",
    dal: serviceDal.upsertScheduleDal,
    run: () => upsertScheduleAction("a1", "weekly", "2026-06-01"),
    tags: [
      `schedules-${ORG}`,
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `clients-search-${ORG}`,
    ],
  },
  {
    name: "deleteScheduleAction",
    dal: serviceDal.deleteScheduleDal,
    run: () => deleteScheduleAction("a1"),
    tags: [
      `schedules-${ORG}`,
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `clients-search-${ORG}`,
    ],
  },
  {
    name: "updateSiteMapAction",
    dal: sitemapDal.updateSiteMapDal,
    run: () => updateSiteMapAction(formData({ siteMapId: "m1" })),
    tags: [`sitemaps-${ORG}`, `clients-info-${ORG}`, `clients-cutlist-${ORG}`],
  },
  {
    name: "deleteSiteMapAction",
    dal: sitemapDal.deleteSiteMapDal,
    run: () => deleteSiteMapAction("m1"),
    tags: [`sitemaps-${ORG}`, `clients-info-${ORG}`, `clients-cutlist-${ORG}`],
  },
];

describe.each(cases)("$name", ({ dal, run, tags: expected, value }) => {
  it("clears the org's cache tags on success", async () => {
    vi.mocked(dal).mockResolvedValue(ok(value ?? row));
    const result = await run();
    expect(result.success).toBe(true);
    expect(result.error).toBeNull();
    expect(tags()).toEqual(expected);
  });

  it("returns the DAL's error and clears nothing on failure", async () => {
    vi.mocked(dal).mockResolvedValue(err({ reason: "Nope" }));
    const result = await run();
    expect(result).toMatchObject({ success: false, error: "Nope" });
    expect(updateTag).not.toHaveBeenCalled();
  });
});

describe("completeJobAction", () => {
  const ADDRESS = "00000000-0000-4000-8000-0000000000a1";

  beforeEach(() => {
    vi.mocked(serviceDal.completeJobDal).mockResolvedValue(ok(row) as never);
    vi.mocked(addressBelongsToOrgDb).mockResolvedValue(true);
  });

  it("parses the form and passes every field to the DAL", async () => {
    await completeJobAction(
      formData({
        addressId: ADDRESS,
        serviceType: "grass",
        assignedMemberIds: JSON.stringify(["user_1", "user_2"]),
        notes: "Gate code 1234",
        capturedAt: "2026-06-01T15:00:00.000Z",
        completedAt: "2026-06-01T15:05:00.000Z",
        scheduledDate: "2026-06-01T06:00:00.000Z",
        oneTimeServiceId: "s1",
      }),
    );
    expect(serviceDal.completeJobDal).toHaveBeenCalledWith(
      ADDRESS,
      "grass",
      ["user_1", "user_2"],
      "Gate code 1234",
      null,
      new Date("2026-06-01T15:00:00.000Z"),
      new Date("2026-06-01T15:05:00.000Z"),
      new Date("2026-06-01T06:00:00.000Z"),
      "s1",
    );
  });

  it("uses nulls for missing optional fields", async () => {
    await completeJobAction(
      formData({ addressId: ADDRESS, serviceType: "snow" }),
    );
    expect(serviceDal.completeJobDal).toHaveBeenCalledWith(
      ADDRESS,
      "snow",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    expect(put).not.toHaveBeenCalled();
  });

  it("uploads the photo privately and stores its URL", async () => {
    vi.mocked(put).mockResolvedValue({
      url: "https://blob.example/completion-a1.jpg",
    } as never);
    const photo = jpegFile();

    await completeJobAction(
      formData({ addressId: ADDRESS, serviceType: "grass", photoFile: photo }),
    );

    const [name, , options] = vi.mocked(put).mock.calls[0];
    expect(name).toMatch(new RegExp(`^completion-${ADDRESS}-\\d+\\.jpg$`));
    expect(options).toEqual({ access: "private", contentType: "image/jpeg" });
    expect(vi.mocked(serviceDal.completeJobDal).mock.calls[0][4]).toBe(
      "https://blob.example/completion-a1.jpg",
    );
  });

  it("rejects a photo that is not an image (#79)", async () => {
    const result = await completeJobAction(
      formData({
        addressId: ADDRESS,
        serviceType: "grass",
        photoFile: htmlFile(),
      }),
    );
    expect(result.success).toBe(false);
    expect(put).not.toHaveBeenCalled();
    expect(serviceDal.completeJobDal).not.toHaveBeenCalled();
  });

  it("takes the stored extension and type from the bytes, not the name (#79)", async () => {
    vi.mocked(put).mockResolvedValue({
      url: "https://blob.example/p",
    } as never);
    await completeJobAction(
      formData({
        addressId: ADDRESS,
        serviceType: "grass",
        photoFile: new File([PNG_BYTES], "IMG_0001.html", {
          type: "text/html",
        }),
      }),
    );
    const [name, , options] = vi.mocked(put).mock.calls[0];
    expect(name).toMatch(new RegExp(`^completion-${ADDRESS}-\\d+\\.png$`));
    expect(options).toEqual({ access: "private", contentType: "image/png" });
  });

  it("rejects photos over 10MB (#79)", async () => {
    const big = new File(
      [JPEG_BYTES, new Uint8Array(10 * 1024 * 1024)],
      "big.jpg",
      { type: "image/jpeg" },
    );
    const result = await completeJobAction(
      formData({ addressId: ADDRESS, serviceType: "grass", photoFile: big }),
    );
    expect(result.success).toBe(false);
    expect(put).not.toHaveBeenCalled();
  });

  it("still completes the job when the photo upload fails", async () => {
    vi.mocked(put).mockRejectedValue(new Error("blob down"));
    const photo = pngFile("a.png");

    const result = await completeJobAction(
      formData({ addressId: ADDRESS, serviceType: "grass", photoFile: photo }),
    );

    expect(result.success).toBe(true);
    expect(vi.mocked(serviceDal.completeJobDal).mock.calls[0][4]).toBeNull();
  });

  it("clears the history tags for the completed and scheduled days", async () => {
    await completeJobAction(
      formData({
        addressId: ADDRESS,
        serviceType: "grass",
        // Local (America/Edmonton) dates, not UTC dates, name the tags.
        completedAt: "2026-06-02T03:00:00.000Z", // Jun 1, 9pm local
        scheduledDate: "2026-05-31T06:00:00.000Z", // May 31, midnight local
      }),
    );
    expect(tags()).toEqual([
      `job-history-${ORG}`,
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
      `job-history-${ORG}-2026-06-01`,
      `job-history-${ORG}-2026-05-31`,
    ]);
  });

  it("returns the DAL's error and clears nothing on failure", async () => {
    vi.mocked(serviceDal.completeJobDal).mockResolvedValue(
      err({ reason: "Address not found" }) as never,
    );
    const result = await completeJobAction(
      formData({ addressId: ADDRESS, serviceType: "grass" }),
    );
    expect(result).toEqual({
      success: false,
      job: null,
      error: "Address not found",
    });
    expect(updateTag).not.toHaveBeenCalled();
  });

  it("checks the address belongs to the org before uploading (#96)", async () => {
    vi.mocked(put).mockResolvedValue({
      url: "https://blob.example/p",
    } as never);
    await completeJobAction(
      formData({
        addressId: ADDRESS,
        serviceType: "grass",
        photoFile: jpegFile(),
      }),
    );
    expect(addressBelongsToOrgDb).toHaveBeenCalledWith(ADDRESS, ORG);
    expect(
      vi.mocked(addressBelongsToOrgDb).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(put).mock.invocationCallOrder[0]);
  });

  it("rejects an address ID that is not a UUID (#96)", async () => {
    const result = await completeJobAction(
      formData({
        addressId: "a1",
        serviceType: "grass",
        photoFile: jpegFile(),
      }),
    );
    expect(result).toEqual({
      success: false,
      job: null,
      error: "Invalid address ID",
    });
    expect(put).not.toHaveBeenCalled();
    expect(serviceDal.completeJobDal).not.toHaveBeenCalled();
  });

  it("removes the uploaded photo when the job can't be saved (#96)", async () => {
    vi.mocked(put).mockResolvedValue({
      url: "https://blob.example/orphan.jpg",
    } as never);
    vi.mocked(serviceDal.completeJobDal).mockResolvedValue(
      err({ reason: "Failed to complete job" }) as never,
    );
    const result = await completeJobAction(
      formData({
        addressId: ADDRESS,
        serviceType: "grass",
        photoFile: jpegFile(),
      }),
    );
    expect(result.success).toBe(false);
    expect(del).toHaveBeenCalledWith(["https://blob.example/orphan.jpg"]);
  });

  it("doesn't delete anything when the job is saved", async () => {
    vi.mocked(put).mockResolvedValue({
      url: "https://blob.example/p",
    } as never);
    await completeJobAction(
      formData({
        addressId: ADDRESS,
        serviceType: "grass",
        photoFile: jpegFile(),
      }),
    );
    expect(del).not.toHaveBeenCalled();
  });
});

describe("saveSiteMapAction", () => {
  const ADDRESS = "00000000-0000-4000-8000-000000000001";

  beforeEach(() => {
    vi.mocked(auth.protect).mockResolvedValue(
      mockAuth({ orgId: ORG, orgRole: "org:admin" }),
    );
    vi.mocked(addressBelongsToOrgDb).mockResolvedValue(true);
    vi.mocked(sitemapDal.saveSiteMapDal).mockResolvedValue(ok(row) as never);
  });

  it.each([
    ["a non-admin member", { orgId: ORG }],
    ["a user with no organization", { orgId: null, orgRole: "org:admin" }],
  ])("does not upload or save for %s (#82)", async (_who, opts) => {
    vi.mocked(auth.protect).mockResolvedValue(mockAuth(opts));
    const result = await saveSiteMapAction(
      formData({ addressId: ADDRESS, file: pngFile() }),
    );
    expect(result).toEqual({
      success: false,
      siteMap: null,
      error: "Unauthorized",
    });
    expect(put).not.toHaveBeenCalled();
    expect(sitemapDal.saveSiteMapDal).not.toHaveBeenCalled();
  });

  it("does not upload for unauthenticated callers (#82)", async () => {
    vi.mocked(auth.protect).mockRejectedValue(
      new Error("NEXT_HTTP_ERROR_FALLBACK;404"),
    );
    await expect(
      saveSiteMapAction(formData({ addressId: ADDRESS, file: pngFile() })),
    ).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });

  it("rejects an invalid address ID before uploading (#82)", async () => {
    const result = await saveSiteMapAction(
      formData({ addressId: "../x", file: pngFile() }),
    );
    expect(result.error).toBe("Invalid address ID");
    expect(put).not.toHaveBeenCalled();
  });

  it("does not upload for an address outside the org (#82)", async () => {
    vi.mocked(addressBelongsToOrgDb).mockResolvedValue(false);
    const result = await saveSiteMapAction(
      formData({ addressId: ADDRESS, file: pngFile() }),
    );
    expect(result.error).toBe("Address not found");
    expect(put).not.toHaveBeenCalled();
  });

  it("returns a validation error for malformed map data (#82)", async () => {
    const result = await saveSiteMapAction(
      formData({ addressId: ADDRESS, mapData: "{not json" }),
    );
    expect(result).toEqual({
      success: false,
      siteMap: null,
      error: "Invalid map data",
    });
    expect(sitemapDal.saveSiteMapDal).not.toHaveBeenCalled();
  });

  it("rejects a site map file that is not an image (#79)", async () => {
    const result = await saveSiteMapAction(
      formData({ addressId: ADDRESS, file: htmlFile("map.png") }),
    );
    expect(result.success).toBe(false);
    expect(put).not.toHaveBeenCalled();
    expect(sitemapDal.saveSiteMapDal).not.toHaveBeenCalled();
  });

  it("rejects files over 1MB without uploading", async () => {
    const big = new File([new Uint8Array(1024 * 1024 + 1)], "map.png");
    const result = await saveSiteMapAction(
      formData({ addressId: ADDRESS, file: big }),
    );
    expect(result).toEqual({
      success: false,
      siteMap: null,
      error: "File size exceeds 1MB limit",
    });
    expect(put).not.toHaveBeenCalled();
    expect(sitemapDal.saveSiteMapDal).not.toHaveBeenCalled();
  });

  it("uploads with a server-chosen name and saves the parsed map data", async () => {
    vi.mocked(put).mockResolvedValue({
      url: "https://blob.example/sitemap.png",
    } as never);
    const file = pngFile("../my map (1).html");

    const result = await saveSiteMapAction(
      formData({
        addressId: ADDRESS,
        name: "Front yard",
        notes: "Dog",
        mapData: JSON.stringify({ shapes: [1] }),
        file,
      }),
    );

    expect(result.success).toBe(true);
    const [name, , options] = vi.mocked(put).mock.calls[0];
    expect(name).toMatch(new RegExp(`^sitemap-${ADDRESS}-\\d+\\.png$`));
    expect(name).not.toContain("/");
    expect(options).toEqual({ access: "private", contentType: "image/png" });
    expect(sitemapDal.saveSiteMapDal).toHaveBeenCalledWith(
      ADDRESS,
      "Front yard",
      "Dog",
      "https://blob.example/sitemap.png",
      { shapes: [1] },
    );
    expect(tags()).toEqual([
      `sitemaps-${ORG}`,
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
    ]);
  });

  it("returns an error and saves nothing when the upload fails", async () => {
    vi.mocked(put).mockRejectedValue(new Error("blob down"));
    const result = await saveSiteMapAction(
      formData({ addressId: ADDRESS, file: pngFile() }),
    );
    expect(result).toEqual({
      success: false,
      siteMap: null,
      error: "Failed to upload to storage",
    });
    expect(sitemapDal.saveSiteMapDal).not.toHaveBeenCalled();
  });

  it("saves a drawn map with no file", async () => {
    await saveSiteMapAction(formData({ addressId: ADDRESS }));
    expect(put).not.toHaveBeenCalled();
    expect(sitemapDal.saveSiteMapDal).toHaveBeenCalledWith(
      ADDRESS,
      null,
      null,
      null,
      null,
    );
  });

  it("returns the DAL's error and clears nothing on failure", async () => {
    vi.mocked(sitemapDal.saveSiteMapDal).mockResolvedValue(
      err({ reason: "Address not found" }) as never,
    );
    const result = await saveSiteMapAction(formData({ addressId: ADDRESS }));
    expect(result).toEqual({
      success: false,
      siteMap: null,
      error: "Address not found",
    });
    expect(updateTag).not.toHaveBeenCalled();
  });
});

describe("updateSiteMapAction", () => {
  it("returns a validation error for malformed map data (#82)", async () => {
    const result = await updateSiteMapAction(
      formData({ siteMapId: "m1", mapData: "{not json" }),
    );
    expect(result).toEqual({
      success: false,
      siteMap: null,
      error: "Invalid map data",
    });
    expect(sitemapDal.updateSiteMapDal).not.toHaveBeenCalled();
  });
});

describe("deleteSiteMapAction", () => {
  const MAP_URL = "https://blob.example/sitemap-a1-1.png";

  it("removes the stored image after deleting the site map", async () => {
    vi.mocked(sitemapDal.deleteSiteMapDal).mockResolvedValue(
      ok({ ...row, blob_path: MAP_URL }) as never,
    );
    const result = await deleteSiteMapAction("m1");
    expect(result.success).toBe(true);
    expect(del).toHaveBeenCalledWith([MAP_URL]);
  });

  it("keeps the image when the site map wasn't deleted", async () => {
    vi.mocked(sitemapDal.deleteSiteMapDal).mockResolvedValue(
      err({ reason: "Failed to delete site map" }) as never,
    );
    await deleteSiteMapAction("m1");
    expect(del).not.toHaveBeenCalled();
  });

  it("doesn't touch storage for a drawn map with no file", async () => {
    vi.mocked(sitemapDal.deleteSiteMapDal).mockResolvedValue(
      ok({ ...row, blob_path: null }) as never,
    );
    await deleteSiteMapAction("m1");
    expect(del).not.toHaveBeenCalled();
  });

  it("still succeeds when storage can't delete the image", async () => {
    vi.mocked(sitemapDal.deleteSiteMapDal).mockResolvedValue(
      ok({ ...row, blob_path: MAP_URL }) as never,
    );
    vi.mocked(del).mockRejectedValue(new Error("blob down"));
    const result = await deleteSiteMapAction("m1");
    expect(result.success).toBe(true);
    expect(tags()).toEqual([
      `sitemaps-${ORG}`,
      `clients-info-${ORG}`,
      `clients-cutlist-${ORG}`,
    ]);
  });
});

describe("deleteClientAction", () => {
  it("removes the stored images of the client's site maps", async () => {
    vi.mocked(clientsDal.deleteClientDal).mockResolvedValue(
      ok({
        ...row,
        site_map_blob_paths: [
          "https://blob.example/sitemap-a1-1.png",
          "https://blob.example/sitemap-a2-2.png",
        ],
      }) as never,
    );
    const result = await deleteClientAction("c1");
    expect(del).toHaveBeenCalledWith([
      "https://blob.example/sitemap-a1-1.png",
      "https://blob.example/sitemap-a2-2.png",
    ]);
    expect(result).toEqual({ success: true, client: row, error: null });
  });

  it("doesn't touch storage when the client wasn't deleted", async () => {
    vi.mocked(clientsDal.deleteClientDal).mockResolvedValue(
      err({ reason: "Client not found or already deleted" }) as never,
    );
    await deleteClientAction("c1");
    expect(del).not.toHaveBeenCalled();
  });
});
