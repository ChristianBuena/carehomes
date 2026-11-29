import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getUserFromRequest } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { formatBytes, storageReport } from "@/services/storage.service";

export const metadata: Metadata = {
  title: "Storage",
  description: "Member file storage used per organization (admin only).",
};

const PLAN_LABEL: Record<string, string> = { NONE: "No plan", TIER_A: "Tier A", TIER_B: "Tier B", TIER_C: "Tier C" };

/** Member file storage per organization. ADMIN only. */
export default async function StoragePage() {
  const user = await getUserFromRequest();
  if (!user) redirect("/login");
  if (!hasPermission(user.role, "manage_users")) redirect("/dashboard");

  const rows = await storageReport();
  const totalBytes = rows.reduce((s, r) => s + r.usedBytes, 0);
  const totalFiles = rows.reduce((s, r) => s + r.fileCount, 0);
  const nearLimit = rows.filter((r) => r.percentUsed !== null && r.percentUsed >= 80).length;

  return (
    <div className="mx-auto max-w-5xl space-y-8 py-6">
      <header>
        <h1 className="text-2xl font-bold text-[var(--color-primary)]">Storage</h1>
        <p className="mt-2 text-sm text-[var(--color-muted)]">
          Member files stored with UploadThing, per organization (all seats share one quota). Deleted files are not counted.
          Limits per tier are set with <code>STORAGE_LIMIT_MB_TIER_A</code>, <code>_B</code> and <code>_C</code>; &ldquo;No cap&rdquo;
          means the variable is not set.
        </p>
      </header>

      <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
          <dt className="text-xs font-medium uppercase text-[var(--color-muted)]">Total stored</dt>
          <dd className="mt-1 text-2xl font-bold text-[var(--color-text)]">{formatBytes(totalBytes)}</dd>
        </div>
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
          <dt className="text-xs font-medium uppercase text-[var(--color-muted)]">Files</dt>
          <dd className="mt-1 text-2xl font-bold text-[var(--color-text)]">{totalFiles}</dd>
        </div>
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
          <dt className="text-xs font-medium uppercase text-[var(--color-muted)]">At 80% or more of limit</dt>
          <dd className="mt-1 text-2xl font-bold text-[var(--color-text)]">{nearLimit}</dd>
        </div>
      </dl>

      <section aria-labelledby="storage-table-heading">
        <h2 id="storage-table-heading" className="mb-3 text-xl font-semibold text-[var(--color-text)]">
          By organization
        </h2>
        {rows.length === 0 ? (
          <p className="text-sm text-[var(--color-muted)]">No organizations yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-[var(--color-border)]">
            <table className="w-full text-left text-sm">
              <thead className="bg-[var(--color-bg)] text-xs uppercase text-[var(--color-muted)]">
                <tr>
                  <th scope="col" className="px-4 py-3">Organization</th>
                  <th scope="col" className="px-4 py-3">Plan</th>
                  <th scope="col" className="px-4 py-3 text-right">Files</th>
                  <th scope="col" className="px-4 py-3 text-right">Used</th>
                  <th scope="col" className="px-4 py-3 text-right">Limit</th>
                  <th scope="col" className="px-4 py-3 text-right">Used of limit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-border)] bg-[var(--color-surface)]">
                {rows.map((r) => (
                  <tr key={r.organizationId ?? "none"} data-testid="storage-row">
                    <th scope="row" className="px-4 py-3 font-medium text-[var(--color-text)]">{r.name}</th>
                    <td className="px-4 py-3 text-[var(--color-text)]">{PLAN_LABEL[r.plan] ?? r.plan}</td>
                    <td className="px-4 py-3 text-right text-[var(--color-text)]">{r.fileCount}</td>
                    <td className="px-4 py-3 text-right text-[var(--color-text)]">{formatBytes(r.usedBytes)}</td>
                    <td className="px-4 py-3 text-right text-[var(--color-text)]">{r.limitBytes === null ? "No cap" : formatBytes(r.limitBytes)}</td>
                    <td
                      className={`px-4 py-3 text-right font-medium ${
                        r.percentUsed !== null && r.percentUsed >= 100
                          ? "text-[var(--color-danger)]"
                          : r.percentUsed !== null && r.percentUsed >= 80
                            ? "text-[var(--color-warning)]"
                            : "text-[var(--color-text)]"
                      }`}
                    >
                      {r.percentUsed === null ? "—" : `${r.percentUsed}%`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
