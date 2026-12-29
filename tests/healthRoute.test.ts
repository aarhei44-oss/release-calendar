import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/health/route";
import { prisma } from "@/lib/prisma";

describe("GET /api/health", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports the database as up", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ status: "ok", database: "up" });
  });

  it("returns a fixed 503 body and logs the real error when the database is down", async () => {
    const rawMessage = "SqliteError: unable to open database file /app/data/prod.db";
    vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(new Error(rawMessage));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await GET();

    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ status: "error", database: "down" });
    expect(text).not.toContain("prod.db");
    expect(text).not.toContain("SqliteError");

    const entries = log.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(entries).toContainEqual(
      expect.objectContaining({ action: "health", outcome: "error", error: rawMessage }),
    );
  });

  it("logs non-Error rejections too", async () => {
    vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce("connection refused");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await GET();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "error", database: "down" });
    const entries = log.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(entries).toContainEqual(
      expect.objectContaining({ action: "health", outcome: "error", error: "connection refused" }),
    );
  });
});
