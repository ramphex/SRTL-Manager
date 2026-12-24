import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, TriangleAlert, X } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { JobRecord, LinkDrop, ScanOptions, StorageRootType } from "../shared/types";
import { useAccess } from "./access";
import { api } from "./api";
import { recordFromUnknown, scanOptionsFromProgress, storageLocationName, useModalLifecycle, useStorageLocations } from "./appShared";

/** Queues a scan that carries the person's word that missing links, or their files, really are gone. */
export function ConfirmScanAction({ label, options, compact = false, question }: { label: string; options: ScanOptions; compact?: boolean; question?: ScanQuestion }) {
  const { can } = useAccess();
  const [asking, setAsking] = useState(false);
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
      <button type="button" className={compact ? "table-action-button secondary copy-retry-button" : "secondary copy-retry-button"} disabled={scan.isPending} onClick={() => (question ? setAsking(true) : scan.mutate())}>
        <Check size={15} aria-hidden />
        <span>{label}</span>
      </button>
      {scan.error ? <small className="copy-retry-note action-error" role="alert">{scan.error.message}</small> : null}
      {question && asking ? (
        <ScanQuestionDialog
          {...question}
          label={label}
          onClose={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            scan.mutate();
          }}
        />
      ) : null}
    </span>
  );
}

interface ScanQuestion {
  title: string;
  effect: ReactNode;
  warning: string;
}

function ScanQuestionDialog({ title, effect, warning, label, onClose, onConfirm }: ScanQuestion & { label: string; onClose: () => void; onConfirm: () => void }) {
  const dialogRef = useModalLifecycle(true, onClose);
  const titleId = useId();
  // Events of a portal still reach the row or dialog the button is in.
  return createPortal(
    <div className="modal-backdrop" role="presentation" onClick={(event) => event.stopPropagation()} onMouseDown={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} className="audit-dialog terminate-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <div className="audit-dialog-header">
          <div className="audit-dialog-title-block">
            <h2 id={titleId}>{title}</h2>
            <p>{effect}</p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="terminate-dialog-warning">
          <TriangleAlert size={18} aria-hidden />
          <div>
            <strong>{warning}</strong>
          </div>
        </div>
        <div className="terminate-dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="danger-button" onClick={onConfirm}>
            {label}
          </button>
        </div>
      </section>
    </div>,
    document.body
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
function emptiedBy(job: JobRecord | null): { sections: Array<{ section: string; title: string }>; storage: StorageRootType[] } {
  const progress = job?.type === "scan" && job.status === "failed" ? recordFromUnknown(job.progress) : null;
  const sections = Array.isArray(progress?.emptiedSections) ? progress.emptiedSections : [];
  const storage = Array.isArray(progress?.emptiedStorage) ? progress.emptiedStorage : [];
  return {
    sections: sections.flatMap((entry) => {
      const drop = recordFromUnknown(entry);
      return typeof drop?.section === "string" ? [{ section: drop.section, title: typeof drop.title === "string" ? drop.title : drop.section }] : [];
    }),
    storage: storage.filter((root): root is StorageRootType => root === "local" || root === "remote")
  };
}

/** Shown on a scan that failed over an emptied library folder or storage, for when it was emptied on purpose. */
export function EmptiedScanAction({ job, compact }: { job: JobRecord | null; compact?: boolean }) {
  const locations = useStorageLocations();
  const emptied = emptiedBy(job);
  if (!job || (emptied.sections.length === 0 && emptied.storage.length === 0)) return null;
  const options = scanOptionsFromProgress(job);
  const storage = [...new Set([...(options.confirmEmptyStorage ?? []), ...emptied.storage])];
  const sections = { ...options.confirmFewerLinks, ...Object.fromEntries(emptied.sections.map(({ section }) => [section, 0])) };
  const names = [...emptied.storage.map((root) => `${storageLocationName(locations, root)} storage`), ...emptied.sections.map(({ title }) => title)].join(", ");
  return (
    <ConfirmScanAction
      compact={compact}
      label="Emptied on purpose"
      question={{
        title: `Was ${names} emptied on purpose?`,
        effect: emptied.storage.length > 0 ? "SRTL will treat every file recorded there as gone." : "SRTL will treat every symlink recorded there as gone, and the files they used as orphans.",
        warning: "A drive or share that is not mounted looks the same. Check that it is mounted first."
      }}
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
