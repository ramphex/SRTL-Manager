// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { JobRecord } from "../src/shared/types";

const api = vi.hoisted(() => ({ startScan: vi.fn(async () => ({ jobId: 41, jobIds: [41] })) }));
const access = vi.hoisted(() => ({ canDelete: true }));
vi.mock("../src/client/api", () => ({ api }));
vi.mock("../src/client/access", () => ({ useAccess: () => ({ can: () => access.canDelete }) }));

const { EmptiedScanAction, LinkDropsAction } = await import("../src/client/confirmScan");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.startScan.mockClear();
  access.canDelete = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const render = (node: ReactNode) => act(async () => root.render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>));
const press = () =>
  act(async () => {
    container.querySelector("button")!.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

const dialog = () => document.querySelector('[role="dialog"]');
const choose = (label: string) =>
  act(async () => {
    [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === label)!.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

function scanJob(progress: Record<string, unknown>): JobRecord {
  return { id: 7, type: "scan", status: "failed", options: { scanSymlinks: true, scanLocal: true, scanRemote: false, symlinkSections: ["movies", "shows"], localSections: ["movies"] }, progress } as unknown as JobRecord;
}

it("scans again with the emptied folders confirmed", async () => {
  await render(<EmptiedScanAction job={scanJob({ emptiedSections: [{ section: "movies", title: "Movies", previous: 3, current: 0 }] })} />);
  await press();
  expect(dialog()?.querySelector("h2")?.textContent).toBe("Was Movies emptied on purpose?");
  expect(api.startScan).not.toHaveBeenCalled();
  await choose("Cancel");
  expect(dialog()).toBeNull();
  expect(api.startScan).not.toHaveBeenCalled();
  await press();
  await choose("Emptied on purpose");
  expect(api.startScan).toHaveBeenCalledWith({ scanSymlinks: true, scanLocal: true, scanRemote: false, symlinkSections: ["movies", "shows"], localSections: ["movies"], confirmFewerLinks: { movies: 0 } });
  expect(container.textContent).toBe("Scan job #41 queued.");
});

it("scans again with emptied storage confirmed, along with what was confirmed before", async () => {
  const job = scanJob({ emptiedStorage: ["local"] });
  job.options = { scanSymlinks: false, scanLocal: true, scanRemote: false, confirmFewerLinks: { shows: 0 } };
  await render(<EmptiedScanAction job={job} />);
  await press();
  expect(dialog()?.textContent).toContain("A drive or share that is not mounted looks the same.");
  await choose("Emptied on purpose");
  expect(api.startScan).toHaveBeenCalledWith(expect.objectContaining({ scanLocal: true, confirmFewerLinks: { shows: 0 }, confirmEmptyStorage: ["local"] }));
});

it("offers nothing for a scan that failed for another reason", async () => {
  await render(<EmptiedScanAction job={scanJob({})} />);
  expect(container.textContent).toBe("");
});

it("confirms a drop with the number shown, and only for people who may delete", async () => {
  const drops = [{ section: "shows", title: "TV", previous: 200, current: 20 }];
  await render(<LinkDropsAction drops={drops} />);
  await press();
  expect(api.startScan).toHaveBeenCalledWith({ scanSymlinks: true, scanLocal: false, scanRemote: false, symlinkSections: ["shows"], localSections: [], confirmFewerLinks: { shows: 20 } });
  access.canDelete = false;
  await render(<LinkDropsAction key="again" drops={drops} />);
  expect(container.textContent).toBe("");
});
