import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { getEventDetail, getFilteredEvents, getProductSetByGameAndSlug } from "@/data/calendar/calendarRepo";
import { listSubscriptions, subscribe } from "@/data/subscriptions/subscriptionsRepo";

/**
 * Everything these queries return can reach a browser (server-action return
 * values, RSC props), so the package must carry only the fields callers read
 * -- never its crawler config. The package here is seeded with config that
 * would be obvious if it leaked.
 */

const PUBLIC_KEYS = ["id", "name", "slug"];
const SECRET_MARKER = "should-never-leave-the-server";

let pkgSlug: string;
let installId: string;
let eventId: string;
let userId: string;
const setSlug = "payload-test-set";

beforeAll(async () => {
  pkgSlug = `payload-test-${crypto.randomUUID()}`;
  const pkg = await prisma.tcgProfilePackage.create({
    data: {
      slug: pkgSlug,
      name: "Payload Test",
      version: "9.9.9",
      discoveryConfig: { marker: SECRET_MARKER },
      sourceConfigs: [{ url: `https://${SECRET_MARKER}.example` }],
      imageSourceConfig: { marker: SECRET_MARKER },
    },
  });
  const install = await prisma.tcgProfileInstall.create({ data: { packageId: pkg.id, installedVersion: "9.9.9", enabled: true } });
  installId = install.id;
  const set = await prisma.productSet.create({
    data: { tcgProfileInstallId: installId, code: "PT-1", name: "Payload Test Set", slug: setSlug },
  });
  const event = await prisma.releaseEvent.create({
    data: { productSetId: set.id, type: "SHELF", dateType: "EXACT", dateExact: new Date("2026-05-01"), status: "ANNOUNCED", confidence: 0.4 },
  });
  eventId = event.id;
  userId = (await prisma.user.create({ data: { email: `payload-${crypto.randomUUID()}@example.com` } })).id;
  await subscribe(userId, installId);
});

afterAll(async () => {
  await prisma.subscription.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.tcgProfilePackage.deleteMany({ where: { slug: pkgSlug } });
  await prisma.$disconnect();
});

function expectPublicPackage(pkg: unknown) {
  expect(Object.keys(pkg as object).sort()).toEqual(PUBLIC_KEYS);
}

describe("public queries carry only id/slug/name of the package", () => {
  it("getFilteredEvents", async () => {
    const events = await getFilteredEvents({ installIds: [installId], from: new Date("2026-04-01"), to: new Date("2026-06-01") });
    expect(events).toHaveLength(1);
    expectPublicPackage(events[0].productSet.install.package);
    expect(JSON.stringify(events)).not.toContain(SECRET_MARKER);
  });

  it("getEventDetail", async () => {
    const detail = await getEventDetail(eventId);
    expectPublicPackage(detail?.productSet.install.package);
    expect(JSON.stringify(detail)).not.toContain(SECRET_MARKER);
  });

  it("getProductSetByGameAndSlug", async () => {
    const set = await getProductSetByGameAndSlug(pkgSlug, setSlug);
    expectPublicPackage(set?.install.package);
    expect(JSON.stringify(set)).not.toContain(SECRET_MARKER);
  });

  it("listSubscriptions", async () => {
    const subs = await listSubscriptions(userId);
    expect(subs).toHaveLength(1);
    expectPublicPackage(subs[0].install.package);
    expect(JSON.stringify(subs)).not.toContain(SECRET_MARKER);
  });
});
