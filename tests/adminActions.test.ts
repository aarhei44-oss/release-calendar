import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-auth")>();
  return { ...actual, getServerSession: vi.fn() };
});

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { acquireJobLock, releaseJobLock } from "@/data/ingest/ingestRepo";
import { JOB_NAME, LOCK_SCOPE_KEY, LOCK_TTL_MS } from "@/lib/ingest/orchestrate";
import {
  listPackagesWithInstalls,
  toggleInstallEnabled,
  enableAndSeedInstall,
  listUsers,
  setUserRole,
  setUserActive,
  deleteUser,
  cancelUserDeletion,
  banUser,
  unbanUser,
  listScanRuns,
  triggerRescan,
  triggerCleanup,
  listIngestRunHealth,
  listProviderHealth,
  replayIngestRun,
  retryIngestRun,
  triggerFreshnessCheck,
  listDecisionLog,
} from "@/app/admin/actions";

const mockGetServerSession = vi.mocked(getServerSession);

/** Polls for the ScanRun a background (fire-and-forget) triggerRescan writes, instead of a fixed sleep. */
async function waitForScanRun(scopeId: string, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await prisma.scanRun.findFirst({
      where: { scopeId, status: { not: "RUNNING" } },
      orderBy: { createdAt: "desc" },
    });
    if (run) return run;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no completed ScanRun for scopeId ${scopeId} within ${timeoutMs}ms`);
}

function sessionFor(user: { id: string; role?: "USER" | "ADMIN"; active?: boolean }) {
  return {
    user: { id: user.id, role: user.role ?? "USER", active: user.active ?? true },
    expires: new Date(Date.now() + 60_000).toISOString(),
  };
}

let adminUser: { id: string };
let plainUser: { id: string };
let installId: string;

beforeAll(async () => {
  adminUser = await prisma.user.create({ data: { email: "admin-actions-admin@example.com", role: "ADMIN" } });
  plainUser = await prisma.user.create({ data: { email: "admin-actions-user@example.com" } });

  const pkg = await prisma.tcgProfilePackage.create({
    data: { slug: "admin-actions-test", name: "Admin Actions Test", version: "1.0.0", discoveryConfig: {}, sourceConfigs: [] },
  });
  const install = await prisma.tcgProfileInstall.create({
    data: { packageId: pkg.id, installedVersion: "1.0.0", enabled: false },
  });
  installId = install.id;
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("admin Server Actions -- authorization", () => {
  const unauthenticatedCases: [string, () => Promise<unknown>][] = [
    ["listPackagesWithInstalls", () => listPackagesWithInstalls()],
    ["toggleInstallEnabled", () => toggleInstallEnabled(installId, true)],
    ["enableAndSeedInstall", () => enableAndSeedInstall(installId)],
    ["listUsers", () => listUsers()],
    ["setUserRole", () => setUserRole(plainUser.id, "ADMIN")],
    ["setUserActive", () => setUserActive(plainUser.id, false)],
    ["deleteUser", () => deleteUser(plainUser.id)],
    ["cancelUserDeletion", () => cancelUserDeletion(plainUser.id)],
    ["banUser", () => banUser(plainUser.id)],
    ["unbanUser", () => unbanUser(plainUser.id)],
    ["listScanRuns", () => listScanRuns()],
    ["triggerRescan", () => triggerRescan(installId)],
    ["triggerCleanup", () => triggerCleanup()],
    ["listIngestRunHealth", () => listIngestRunHealth()],
    ["listProviderHealth", () => listProviderHealth()],
    ["replayIngestRun", () => replayIngestRun("no-such-run")],
    ["retryIngestRun", () => retryIngestRun("no-such-run")],
    ["triggerFreshnessCheck", () => triggerFreshnessCheck()],
    ["listDecisionLog", () => listDecisionLog()],
  ];

  for (const [name, call] of unauthenticatedCases) {
    it(`${name} rejects an unauthenticated caller`, async () => {
      mockGetServerSession.mockResolvedValueOnce(null);
      await expect(call()).rejects.toThrow();
    });

    it(`${name} rejects a signed-in non-admin caller`, async () => {
      mockGetServerSession.mockResolvedValueOnce(sessionFor(plainUser));
      await expect(call()).rejects.toThrow();
    });
  }
});

describe("deleteUser / cancelUserDeletion", () => {
  it("lets an admin delete another user: deactivated and scheduled for removal, not erased yet", async () => {
    const target = await prisma.user.create({ data: { email: "admin-delete-target@example.com", isPremium: true } });

    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    await deleteUser(target.id);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: target.id } });
    expect(after.removalDate).not.toBeNull();
    expect(after.active).toBe(false);
    expect(after.isPremium).toBe(false);
  });

  it("refuses to let an admin delete their own account from the Users screen", async () => {
    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    await expect(deleteUser(adminUser.id)).rejects.toThrow(/cannot delete your own account/i);

    const unchanged = await prisma.user.findUniqueOrThrow({ where: { id: adminUser.id } });
    expect(unchanged.removalDate).toBeNull();
  });

  it("lets an admin cancel a pending deletion", async () => {
    const target = await prisma.user.create({ data: { email: "admin-cancel-target@example.com" } });
    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    await deleteUser(target.id);

    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    await cancelUserDeletion(target.id);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: target.id } });
    expect(after.removalDate).toBeNull();
    expect(after.active).toBe(true);
  });
});

describe("enableAndSeedInstall", () => {
  it("enables the install and creates a placeholder product set when it has none", async () => {
    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    await enableAndSeedInstall(installId);

    const install = await prisma.tcgProfileInstall.findUniqueOrThrow({
      where: { id: installId },
      include: { productSets: true },
    });
    expect(install.enabled).toBe(true);
    expect(install.productSets.length).toBeGreaterThan(0);
  });

  it("does not create a second placeholder if product sets already exist", async () => {
    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    await enableAndSeedInstall(installId);

    const install = await prisma.tcgProfileInstall.findUniqueOrThrow({
      where: { id: installId },
      include: { productSets: true },
    });
    expect(install.productSets).toHaveLength(1);
  });
});

describe("triggerRescan (System tab)", () => {
  it("lets an admin start a rescan (this test install has no providers configured, so it's network-free)", async () => {
    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    const result = await triggerRescan(installId);
    expect(result).toEqual({ started: true });

    // triggerRescan fires the scan in the background rather than awaiting
    // it (a real scan can take too long for the Server Action's caller to
    // wait on) -- poll for the ScanRun it writes instead of a fixed sleep.
    const scanRun = await waitForScanRun(installId);
    expect(scanRun.status).toBe("SUCCEEDED");
  });
});

describe("triggerCleanup (System tab)", () => {
  it("lets an admin run the monthly cleanup, even in a month that is already done", async () => {
    for (let i = 0; i < 2; i++) {
      mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
      expect(await triggerCleanup()).toMatchObject({ status: "SUCCEEDED" });
    }
  });

  it("doesn't run it while an ingest run holds the lock", async () => {
    const lock = await acquireJobLock(JOB_NAME, LOCK_SCOPE_KEY, LOCK_TTL_MS);
    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    expect(await triggerCleanup()).toEqual({ status: "BUSY" });
    await releaseJobLock(JOB_NAME, LOCK_SCOPE_KEY, lock!.ownerId);
  });
});

describe("v2 ingest admin actions (System tab)", () => {
  it("reports provider health classified OK/PARTIAL/FAILED across a run's providers", async () => {
    const run = await prisma.scanRun.create({
      data: { scopeType: "ALL", trigger: "SCHEDULED", status: "SUCCEEDED", startedAt: new Date(), finishedAt: new Date() },
    });
    await prisma.providerRun.create({
      data: { scanRunId: run.id, providerKey: "admin-actions-ok", status: "OK", candidates: 3, startedAt: new Date(), finishedAt: new Date() },
    });
    await prisma.providerRun.create({
      data: { scanRunId: run.id, providerKey: "admin-actions-failed", status: "FAILED", error: "timeout", candidates: 0, startedAt: new Date(), finishedAt: new Date() },
    });

    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    const health = await listIngestRunHealth();

    const row = health.find((r) => r.id === run.id);
    expect(row?.providerHealth).toBe("PARTIAL");
    expect(row?.hasFailedProviders).toBe(true);
    // Only the newest run offers Replay and Retry.
    expect(health.filter((r) => r.isLatest).map((r) => r.id)).toEqual([run.id]);
  });

  it("lists per-provider freshness including a standing alarm", async () => {
    const providerKey = `admin-actions-freshness-${crypto.randomUUID()}`;
    await prisma.providerRun.create({
      data: { scanRunId: crypto.randomUUID(), providerKey, status: "OK", startedAt: new Date(0), finishedAt: new Date(0) },
    });
    await prisma.providerAlarm.create({
      data: { providerKey, openedAt: new Date(0), notifiedAt: new Date(0) },
    });

    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    const health = await listProviderHealth();

    const row = health.find((r) => r.providerKey === providerKey);
    expect(row?.stale).toBe(true);
    expect(row?.alarm).not.toBeNull();
  });

  it("rejects replaying/retrying an unknown run id", async () => {
    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    await expect(replayIngestRun("no-such-run")).rejects.toThrow(/No such run/);

    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    await expect(retryIngestRun("no-such-run")).rejects.toThrow();
  });

  it("lets an admin run a freshness check on demand", async () => {
    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    const result = await triggerFreshnessCheck();
    expect(result.checked).toBeGreaterThanOrEqual(0);
  });
});

describe("decision log (Decisions tab)", () => {
  let productSetId: string;

  beforeAll(async () => {
    const productSet = await prisma.productSet.create({
      data: { tcgProfileInstallId: installId, code: "DECISIONS-1", name: "Decision Log Test Set" },
    });
    productSetId = productSet.id;
  });

  async function createReviewItem(resolved?: { resolvedAt: Date; resolvedNote: string }) {
    const event = await prisma.releaseEvent.create({
      data: {
        productSetId,
        type: "SHELF",
        dateType: "EXACT",
        dateExact: new Date("2026-06-01"),
        status: "ANNOUNCED",
        confidence: 0.4,
      },
    });
    const item = await prisma.reviewItem.create({
      data: {
        releaseEventId: event.id,
        reason: "CONFLICT",
        ...resolved,
        detail: {
          publishedDate: { kind: "EXACT", date: "2026-06-01T00:00:00.000Z" },
          proposedDate: { kind: "EXACT", date: "2026-06-10T00:00:00.000Z" },
          gapDays: 9,
          claims: [
            {
              origin: "test-origin-a",
              tier: "RETAILER",
              date: { kind: "EXACT", date: "2026-06-01T00:00:00.000Z" },
              heldDays: 1,
              seenInCurrentRun: true,
              lastSeenAt: "2026-06-01T00:00:00.000Z",
            },
            {
              origin: "test-origin-b",
              tier: "RETAILER",
              date: { kind: "EXACT", date: "2026-06-10T00:00:00.000Z" },
              heldDays: 1,
              seenInCurrentRun: true,
              lastSeenAt: "2026-06-01T00:00:00.000Z",
            },
          ],
        },
      },
    });
    return { event, item };
  }

  it("lists an open item with its claims and what the calendar shows", async () => {
    const { item, event } = await createReviewItem();

    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    const row = (await listDecisionLog()).find((r) => r.id === item.id);
    expect(row?.eventId).toBe(event.id);
    expect(row?.claims).toHaveLength(2);
    expect(row?.claims[0].heldDays).toBe(1);
    expect(row?.currentDate).toEqual({ kind: "EXACT", date: new Date("2026-06-01") });
    expect(row?.resolvedAt).toBeNull();
  });

  it("keeps an ended item in the log, with how it ended, after the open ones", async () => {
    const ended = await createReviewItem({ resolvedAt: new Date(), resolvedNote: "Dropped: the evidence no longer gives that date." });
    const open = await createReviewItem();

    mockGetServerSession.mockResolvedValueOnce(sessionFor(adminUser));
    const log = await listDecisionLog();
    const at = (id: string) => log.findIndex((r) => r.id === id);
    expect(log[at(ended.item.id)].resolvedNote).toBe("Dropped: the evidence no longer gives that date.");
    expect(at(open.item.id)).toBeLessThan(at(ended.item.id));
  });
});

describe("self-protection on user management", () => {
  it("prevents an admin from removing their own admin role", async () => {
    mockGetServerSession.mockResolvedValueOnce(sessionFor({ id: adminUser.id, role: "ADMIN" }));
    await expect(setUserRole(adminUser.id, "USER")).rejects.toThrow(/cannot remove your own admin role/i);
  });

  it("prevents an admin from deactivating their own account", async () => {
    mockGetServerSession.mockResolvedValueOnce(sessionFor({ id: adminUser.id, role: "ADMIN" }));
    await expect(setUserActive(adminUser.id, false)).rejects.toThrow(/cannot deactivate your own account/i);
  });

  it("still allows an admin to change another user's role/active flag", async () => {
    mockGetServerSession.mockResolvedValueOnce(sessionFor({ id: adminUser.id, role: "ADMIN" }));
    await setUserRole(plainUser.id, "ADMIN");

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: plainUser.id } });
    expect(updated.role).toBe("ADMIN");
  });
});
