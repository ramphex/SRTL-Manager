import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import type { JobRecord, LinkDrop, ScanOptions } from "../shared/types";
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

/** The library folders a failed scan found without a single symlink, though they had some. */
function emptiedSectionsOf(job: JobRecord | null): string[] {
  if (job?.type !== "scan" || job.status !== "failed") return [];
  const listed = recordFromUnknown(job.progress)?.emptiedSections;
  if (!Array.isArray(listed)) return [];
  return listed.map((entry) => recordFromUnknown(entry)?.section).filter((section): section is string => typeof section === "string");
}

/** Shown on a scan that failed over an emptied library folder, for when it was emptied on purpose. */
export function EmptiedSectionsAction({ job, compact }: { job: JobRecord | null; compact?: boolean }) {
  const emptied = emptiedSectionsOf(job);
  if (!job || emptied.length === 0) return null;
  const options = scanOptionsFromProgress(job);
  return (
    <ConfirmScanAction
      compact={compact}
      label="Emptied on purpose"
      options={{
        scanSymlinks: true,
        scanLocal: options.scanLocal === true,
        scanRemote: options.scanRemote === true,
        ...(options.symlinkSections ? { symlinkSections: options.symlinkSections } : {}),
        ...(options.localSections ? { localSections: options.localSections } : {}),
        confirmFewerLinks: { ...options.confirmFewerLinks, ...Object.fromEntries(emptied.map((section) => [section, 0])) }
      }}
    />
  );
}
