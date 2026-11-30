import { NextRequest, NextResponse } from "next/server";
import { resolveSessionUser } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { createRebuttal } from "@/services/rebuttal.service";
import { notifyModeratorsOfNewRebuttal } from "@/services/rebuttal-notification.service";
import { auditContextFromRequest, recordAudit } from "@/services/audit.service";

export async function POST(req: NextRequest) {
  try {
    // ── 1. Auth ────────────────────────────────────────────────────────────
    const token = req.cookies.get("auth-token")?.value;

    if (!token) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // orgId comes from the database, not the token (see resolveSessionUser).
    const user = await resolveSessionUser(token);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // ── 2. Permission — only MEMBERs may submit rebuttals ──────────────────
    if (!hasPermission(user.role, "submit_rebuttal")) {
      return NextResponse.json(
        { error: "Admins and moderators cannot submit rebuttals" },
        { status: 403 }
      );
    }

    // ── 3. Parse body ──────────────────────────────────────────────────────
    const body = await req.json();
    const { title, content, facilityId } = body as {
      title?: string;
      content?: string;
      facilityId?: string;
    };

    if (!title || !content || !facilityId) {
      return NextResponse.json(
        { error: "title, content, and facilityId are required" },
        { status: 400 }
      );
    }

    // ── 4. Facility ownership — the caller's ORGANIZATION must own the
    //       (non-deleted) facility, so every seat in the org can submit ────
    const facility = await prisma.facility.findFirst({
      where: { id: facilityId, deletedAt: null },
    });

    if (!facility) {
      return NextResponse.json({ error: "Facility not found" }, { status: 404 });
    }

    if (!user.orgId || facility.organizationId !== user.orgId) {
      return NextResponse.json(
        { error: "You can only submit rebuttals for facilities your organization owns" },
        { status: 403 }
      );
    }

    // ── 5. Create rebuttal ─────────────────────────────────────────────────
    const rebuttal = await createRebuttal({
      title,
      content,
      userId: user.userId,
      facilityId,
    });

    await recordAudit({
      action: "REBUTTAL_SUBMITTED",
      actorId: user.userId,
      actorRole: user.role,
      targetType: "Rebuttal",
      targetId: rebuttal.id,
      metadata: { facilityId },
      ...auditContextFromRequest(req),
    });

    // ── 6. Notify ADMIN and MODERATOR accounts (shared with the dashboard form) ──
    await notifyModeratorsOfNewRebuttal({ rebuttalTitle: title, facilityName: facility.name });

    return NextResponse.json(rebuttal);
  } catch {
    return NextResponse.json(
      { error: "Failed to create rebuttal" },
      { status: 500 }
    );
  }
}