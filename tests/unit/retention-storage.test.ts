/**
 * The storage helpers the retention cleanup uses, with the UploadThing and
 * Cloudinary SDKs mocked (no network call).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { destroy, config, listFiles, deleteFiles } = vi.hoisted(() => ({
  destroy: vi.fn(),
  config: vi.fn(),
  listFiles: vi.fn(),
  deleteFiles: vi.fn(),
}));
vi.mock("cloudinary", () => ({ v2: { config, uploader: { destroy }, url: vi.fn() } }));
vi.mock("uploadthing/server", () => ({
  UTApi: class {
    listFiles = listFiles;
    deleteFiles = deleteFiles;
  },
}));

import {
  parseCloudinaryUrl,
  deleteRebuttalDocumentFromStorage,
  listStoredMemberFiles,
  deleteStoredMemberFiles,
} from "@/services/file-storage.service";

beforeEach(() => vi.clearAllMocks());

describe("parseCloudinaryUrl", () => {
  it("splits raw, image and signed URLs", () => {
    expect(parseCloudinaryUrl("https://res.cloudinary.com/demo/raw/authenticated/v12/carehomes_rebuttals/doc.pdf")).toEqual({
      cloudName: "demo", resourceType: "raw", type: "authenticated", version: "12", publicId: "carehomes_rebuttals/doc.pdf", format: undefined,
    });
    expect(parseCloudinaryUrl("https://res.cloudinary.com/demo/image/upload/s--abc--/v3/folder/scan.png")).toMatchObject({
      resourceType: "image", type: "upload", publicId: "folder/scan", format: "png",
    });
    expect(parseCloudinaryUrl("https://example.com/doc.pdf")).toBeNull();
    expect(parseCloudinaryUrl("data:application/pdf;base64,AAAA")).toBeNull();
  });
});

describe("deleteRebuttalDocumentFromStorage", () => {
  const url = "https://res.cloudinary.com/demo/raw/authenticated/v1/carehomes_rebuttals/doc.pdf";

  it("destroys the right asset and accepts 'ok' and 'not found'", async () => {
    for (const result of ["ok", "not found"]) {
      destroy.mockResolvedValueOnce({ result });
      await expect(deleteRebuttalDocumentFromStorage(url)).resolves.toBeUndefined();
    }
    expect(destroy).toHaveBeenCalledWith("carehomes_rebuttals/doc.pdf", { resource_type: "raw", type: "authenticated", invalidate: true });
    expect(config).toHaveBeenCalledWith(expect.objectContaining({ cloud_name: "demo" }));
  });

  it("throws when Cloudinary does not confirm, or the URL is not Cloudinary's", async () => {
    destroy.mockResolvedValueOnce({ result: "error" });
    await expect(deleteRebuttalDocumentFromStorage(url)).rejects.toThrow(/did not delete/);
    await expect(deleteRebuttalDocumentFromStorage("https://example.com/x.pdf")).rejects.toThrow(/Not a Cloudinary URL/);
  });
});

describe("UploadThing listing and deletion", () => {
  it("pages through every file", async () => {
    const file = (k: string) => ({ key: k, uploadedAt: 1, size: 2, status: "Uploaded", name: k, id: k, customId: null });
    listFiles
      .mockResolvedValueOnce({ files: Array.from({ length: 500 }, (_, i) => file(`a${i}`)), hasMore: true })
      .mockResolvedValueOnce({ files: [file("last")], hasMore: false });
    const all = await listStoredMemberFiles();
    expect(all).toHaveLength(501);
    expect(listFiles).toHaveBeenNthCalledWith(2, { limit: 500, offset: 500 });
  });

  it("deletes by key and throws when UploadThing does not confirm", async () => {
    deleteFiles.mockResolvedValueOnce({ success: true, deletedCount: 1 });
    await deleteStoredMemberFiles(["k1"]);
    expect(deleteFiles).toHaveBeenCalledWith(["k1"]);

    deleteFiles.mockResolvedValueOnce({ success: false, deletedCount: 0 });
    await expect(deleteStoredMemberFiles(["k2"])).rejects.toThrow(/did not confirm/);

    await deleteStoredMemberFiles([]);
    expect(deleteFiles).toHaveBeenCalledTimes(2);
  });
});
