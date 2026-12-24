import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import type { JobRecord, LinkDrop, ScanOptions, StorageRootType } from "../shared/types";
import { useAccess } from "./access";
import { api } from "./api";
import { recordFromUnknown, scanOptionsFromProgress } from "./appShared";

/** Queues a scan that carries the person's word that missing links, or their files, really are gone. */
export function ConfirmScanAction({ label, options, compact = false }: { label: string; options: ScanOptions; compact?: boolean }) {
  const { can } = useAccess();
  const queryClient = useQueryClient();
  const scan = useMutation({
    mutationFn: () => api.startScan(options),
    onSettled: () => {
      for (const key of ["jobs", "scans"]) void queryClient.invalidateQueries({ queryKey: [key] });
    }
  });
  if (!can("library.delete")) return null;
  if (scan.data) return <small className="copy-retry-note" role="status">{`Scan job #${scan.data.jobId} queued.`}</small>;
  return (
    <span className={compact ? "copy-retry-action compact" : "copy-retry-action"}>
      <button type="button" className={compact ? "table-action-button secondary copy-retry-button" : "secondary copy-retry-button"} disabled={scan.isPending} onClick={() => scan.mutate()}>
        <Check size={15} aria-hidden />
        <span>{label}</span>
      </button>
      {scan.error ? <small className="copy-retry-note action-error" role="alert">{scan.error.message}</small> : null}
    </span>
  );
}

/** For library folders that lost many symlinks at once, when they really are gone. */
export function LinkDropsAction({ drops }: { drops: LinkDrop[] }) {
  if (drops.length === 0) return null;
  const options: ScanOptions = {
    scanSymlinks: true,
    scanLocal: false,
    scanRemote: false,
    symlinkSections: drops.map((drop) => drop.section),
    localSections: [],
    confirmFewerLinks: Object.fromEntries(drops.map((drop) => [drop.section, drop.current]))
  };
  return <ConfirmScanAction label="They are gone" options={options} />;
}

/** The library folders without a single symlink, and the storage without a single file, that failed a scan though they had some. */
function emptiedBy(job: JobRecord | null): { sections: string[]; storage: StorageRootType[] } {
  const progress = job?.type === "scan" && job.status === "failed" ? recordFromUnknown(job.progress) : null;
  const sections = Array.isArray(progress?.emptiedSections) ? progress.emptiedSections : [];
  const storage = Array.isArray(progress?.emptiedStorage) ? progress.emptiedStorage : [];
  return {
    sections: sections.map((entry) => recordFromUnknown(entry)?.section).filter((section): section is string => typeof section === "string"),
    storage: storage.filter((root): root is StorageRootType => root === "local" || root === "remote")
  };
}

/** Shown on a scan that failed over an emptied library folder or storage, for when it was emptied on purpose. */
export function EmptiedScanAction({ job, compact }: { job: JobRecord | null; compact?: boolean }) {
  const emptied = emptiedBy(job);
  if (!job || (emptied.sections.length === 0 && emptied.storage.length === 0)) return null;
  const options = scanOptionsFromProgress(job);
  const storage = [...new Set([...(options.confirmEmptyStorage ?? []), ...emptied.storage])];
  const sections = { ...options.confirmFewerLinks, ...Object.fromEntries(emptied.sections.map((section) => [section, 0])) };
  return (
    <ConfirmScanAction
      compact={compact}
      label="Emptied on purpose"
      options={{
        scanSymlinks: options.scanSymlinks === true || emptied.sections.length > 0,
        scanLocal: options.scanLocal === true,
        scanRemote: options.scanRemote === true,
        ...(options.symlinkSections ? { symlinkSections: options.symlinkSections } : {}),
        ...(options.localSections ? { localSections: options.localSections } : {}),
        ...(Object.keys(sections).length > 0 ? { confirmFewerLinks: sections } : {}),
        ...(storage.length > 0 ? { confirmEmptyStorage: storage } : {})
      }}
    />
  );
}
