import { createUploadthing, type FileRouter } from "uploadthing/next";
import { UploadThingError } from "uploadthing/server";
import { getSessionUser } from "@/lib/auth";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { recordAudit } from "@/services/audit.service";
import { memberFileFetchUrl, readStoredBytes, uploadThingPrivateFiles } from "@/services/file-storage.service";
import { scanAndRecordMemberFile, scanningEnabled } from "@/services/malware-scan.service";
import { assertWithinStorageLimit, StorageLimitExceededError } from "@/services/storage.service";
import { checkStorageAlerts } from "@/services/storage-alert.service";

const f = createUploadthing();

// File size limit: 16MB
const MAX_FILE_SIZE = "16MB";

// Private files (SOW 11.3). UploadThing rejects acl unless "Allow overriding
// ACL" / private files is enabled for the app in its dashboard, so this is
// switched on with UPLOADTHING_PRIVATE_FILES=true once that setting is on.
// Downloads use signed URLs either way (src/services/file-storage.service.ts).
const ACL = uploadThingPrivateFiles() ? ({ acl: "private" } as const) : {};

export const ourFileRouter = {
    memberFileUploader: f({
        pdf: { maxFileSize: MAX_FILE_SIZE, maxFileCount: 10, ...ACL },
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {
            maxFileSize: MAX_FILE_SIZE,
            maxFileCount: 10,
            ...ACL,
        },
        image: { maxFileSize: MAX_FILE_SIZE, maxFileCount: 10, ...ACL },
    })
        .middleware(async ({ files }) => {
            // Auth check
            const cookieStore = await cookies();
            const token = cookieStore.get("auth-token")?.value;

            if (!token) throw new Error("Unauthorized");

            const user = await getSessionUser(token);
            if (!user) throw new Error("Unauthorized");

            // Per-organization storage limit, checked before UploadThing
            // accepts the file (src/services/storage.service.ts).
            const incoming = (files ?? []).reduce((sum, f) => sum + (Number(f.size) || 0), 0);
            try {
                await assertWithinStorageLimit(user.userId, incoming);
            } catch (err) {
                if (err instanceof StorageLimitExceededError) {
                    throw new UploadThingError({ code: "FORBIDDEN", message: err.message });
                }
                throw err;
            }

            return { userId: user.userId };
        })
        .onUploadComplete(async ({ metadata, file }) => {
            // Determine file type
            let fileType: "PDF" | "DOCX" | "JPG" | "PNG" | "OTHER" = "OTHER";
            if (file.type === "application/pdf") fileType = "PDF";
            else if (file.type.includes("wordprocessingml")) fileType = "DOCX";
            else if (file.type === "image/jpeg" || file.type === "image/jpg") fileType = "JPG";
            else if (file.type === "image/png") fileType = "PNG";

            // Save file metadata to DB
            const created = await prisma.memberFile.create({
                data: {
                    filename: file.name,
                    fileKey: file.key,
                    fileUrl: file.ufsUrl,
                    fileSize: file.size,
                    fileType,
                    mimeType: file.type,
                    userId: metadata.userId,
                    scanStatus: scanningEnabled() ? "PENDING" : "NOT_SCANNED",
                },
            });

            await recordAudit({
                action: "FILE_UPLOADED",
                actorId: metadata.userId,
                targetType: "MemberFile",
                targetId: created.id,
                metadata: { fileType, size: file.size },
            });

            // 80% / 100% storage alerts to the organization's ADMIN users.
            // Never fails the upload (src/services/storage-alert.service.ts).
            const owner = await prisma.user.findUnique({
                where: { id: metadata.userId },
                select: { organizationId: true },
            });
            if (owner?.organizationId) {
                try {
                    await checkStorageAlerts(owner.organizationId);
                } catch (err) {
                    console.error("[storage-alert] Check failed:", err instanceof Error ? err.message : "error");
                }
            }

            // Malware scan right after upload. Files go straight from the
            // browser to UploadThing, so this is the first moment the server
            // can see them. A file that is not CLEAN cannot be downloaded or
            // shared; if this scan fails it is retried on first download.
            if (scanningEnabled()) {
                try {
                    const bytes = await readStoredBytes(await memberFileFetchUrl(created));
                    await scanAndRecordMemberFile({ ...created, scanStatus: "PENDING" }, bytes);
                } catch (err) {
                    console.error("[scan] Post-upload scan failed:", err instanceof Error ? err.name : "error");
                    await prisma.memberFile.update({ where: { id: created.id }, data: { scanStatus: "ERROR" } });
                }
            }
        }),
} satisfies FileRouter;

export type OurFileRouter = typeof ourFileRouter;
