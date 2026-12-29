import { logEvent } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

/**
 * Public DB readiness probe (technical-spec.md §5.1).
 *
 * The 503 body is deliberately fixed: the raw Prisma/driver error can carry
 * the database file path, adapter/driver details or query text, and this
 * route needs no auth. The real error goes to the structured log instead, so
 * an operator finds it with `docker logs ... | grep '"action":"health"'`.
 */
export async function GET() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return Response.json({ status: "ok", database: "up" });
  } catch (error) {
    logEvent({
      action: "health",
      outcome: "error",
      error: error instanceof Error ? error.message : String(error),
    });
    return Response.json({ status: "error", database: "down" }, { status: 503 });
  }
}
