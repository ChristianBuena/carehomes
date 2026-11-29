import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

// PUBLIC, unauthenticated: for uptime monitors and the load balancer.
// Returns only "ok"/"error" for the app and the database, and the check time.
// No version, host, error text, environment variable or connection detail.
export const dynamic = "force-dynamic";

const DB_TIMEOUT_MS = 3000;

async function databaseOk(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), DB_TIMEOUT_MS);
    });
    await Promise.race([prisma.$queryRaw`SELECT 1`, timeout]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function GET() {
  const db = await databaseOk();
  return NextResponse.json(
    { status: db ? "ok" : "error", database: db ? "ok" : "error", checkedAt: new Date().toISOString() },
    { status: db ? 200 : 503, headers: { "Cache-Control": "no-store" } }
  );
}
