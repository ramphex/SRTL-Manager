// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobPage, JobRecord, JobType } from "../src/shared/types";

const api = vi.hoisted(() => ({
  jobPage: vi.fn(),
  mediaLinksByIds: vi.fn(async () => []),
  me: vi.fn(async () => ({ user: { id: 1, role: "owner" } })),
  saveUserPreferences: vi.fn()
}));

vi.mock("../src/client/api", () => ({ api }));
vi.mock("../src/client/App", () => ({
  Panel: ({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      <div>{actions}</div>
      {children}
    </section>
  ),
  StatusPill: ({ value }: { value: string }) => <span>{value}</span>,
  TerminateJobDialog: () => null,
  JobStatusTerminateAction: () => null,
  LogChipList: () => null,
  ScanProgressPanel: () => null
}));

const { JobsTable, recentJobsSearchDebounceMs } = await import("../src/client/jobPresentation");

function job(id: number, type: JobType): JobRecord {
  return {
    id,
    type,
    status: "completed",
    createdAt: "2026-07-07T00:00:00.000Z",
    startedAt: "2026-07-07T00:01:00.000Z",
    finishedAt: new Date().toISOString(),
    progress: {},
    options: {}
  };
}

// 60 jobs, newest first; every fifth one is an audit so a search has something to find.
const plainJobs = Array.from({ length: 60 }, (_, index) => job(60 - index, (60 - index) % 5 === 0 ? "audit" : "scan"));
let allJobs = plainJobs;
const auditIds = plainJobs.filter((entry) => entry.type === "audit").map((entry) => entry.id);

// A rescan of one title, repeated: adjacent repeats fold into one row.
function titleRescan(id: number, itemName: string): JobRecord {
  return { ...job(id, "scan"), options: { scanSymlinks: true, scanLocal: false, scanRemote: false, symlinkSections: ["shows"], titleScopes: [{ section: "shows", itemName }] } };
}

function serve({ offset = 0, limit = 10, search }: { offset?: number; limit?: number; search?: string }): JobPage {
  const matching = search ? allJobs.filter((entry) => entry.type.includes(search.toLowerCase())) : allJobs;
  const jobs = matching.slice(offset, offset + limit);
  return { jobs, hasMore: offset + limit < matching.length, nextOffset: offset + jobs.length };
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

async function waitFor(check: () => void, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() - started > timeoutMs) throw error;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
  }
}

function shownJobIds(): number[] {
  return [...container.querySelectorAll("tbody tr td:first-child")].map((cell) => Number(cell.textContent?.replace(/\D+/g, "")));
}

function shownRowCount(): number {
  return container.querySelectorAll("tbody tr").length;
}

function button(label: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? [...container.querySelectorAll("button")].find((entry) => entry.textContent === label) ?? null;
}

async function click(target: HTMLElement | null) {
  expect(target).not.toBeNull();
  await act(async () => {
    target!.click();
  });
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function searchBox(): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>('input[aria-label="Search jobs"]');
}

describe("Recent jobs list", () => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    allJobs = plainJobs;
    api.jobPage.mockReset();
    api.jobPage.mockImplementation(async (options: { offset?: number; limit?: number; search?: string }) => serve(options));
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <JobsTable sections={[]} />
        </QueryClientProvider>
      );
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    container.remove();
  });

  it("shows the newest 25 rows, then 25 more per Show more, and hides the button at the end", async () => {
    await waitFor(() => expect(shownJobIds()).toHaveLength(25));
    expect(shownJobIds()).toEqual(allJobs.slice(0, 25).map((entry) => entry.id));
    expect(api.jobPage).toHaveBeenCalledWith(expect.objectContaining({ offset: 0, limit: 100, search: undefined }));

    await click(button("Show more"));
    await waitFor(() => expect(shownJobIds()).toHaveLength(50));

    await click(button("Show more"));
    await waitFor(() => expect(shownJobIds()).toHaveLength(60));
    expect(shownJobIds()).toEqual(allJobs.map((entry) => entry.id));
    expect(button("Show more")).toBeNull();
  });

  it("counts a folded run of repeats as one row, loading past it so Show more always adds rows", async () => {
    // 250 rescans of one title, then 30 of different titles, then 250 rescans of another title and 40 more.
    let id = 570;
    allJobs = [
      ...Array.from({ length: 250 }, () => titleRescan(id--, "Repeated Show")),
      ...Array.from({ length: 30 }, () => titleRescan(id--, `Show ${id}`)),
      ...Array.from({ length: 250 }, () => titleRescan(id--, "Other Repeated Show")),
      ...Array.from({ length: 40 }, () => titleRescan(id--, `Show ${id}`))
    ];
    await act(async () => root.unmount());
    queryClient.clear();
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <JobsTable sections={[]} />
        </QueryClientProvider>
      );
    });
    await waitFor(() => expect(shownRowCount()).toBe(25));
    expect(container.querySelector(".job-group-count")?.textContent).toBe("×250");
    expect(button("Show more")).not.toBeNull();

    await click(button("Show more"));
    await waitFor(() => expect(shownRowCount()).toBe(50));
    expect([...container.querySelectorAll(".job-group-count")].map((cell) => cell.textContent)).toEqual(["×250", "×250"]);

    await click(button("Show more"));
    await waitFor(() => expect(shownRowCount()).toBe(72));
    expect(button("Show more")).toBeNull();
  });

  it("starts folded at 25 again when the page is opened again", async () => {
    await waitFor(() => expect(shownJobIds()).toHaveLength(25));
    await click(button("Show more"));
    await waitFor(() => expect(shownJobIds()).toHaveLength(50));
    await act(async () => root.render(<QueryClientProvider client={queryClient}><div /></QueryClientProvider>));
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <JobsTable sections={[]} />
        </QueryClientProvider>
      );
    });
    await waitFor(() => expect(shownJobIds()).toHaveLength(25));
    expect(button("Show more")).not.toBeNull();
  });

  it("opens a search from the header, asks the server once typing settles, and pages through the results", async () => {
    await waitFor(() => expect(shownJobIds()).toHaveLength(25));
    expect(searchBox()).toBeNull();
    await click(button("Search jobs"));
    const input = searchBox()!;
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);

    api.jobPage.mockClear();
    await type(input, "a");
    await type(input, "au");
    await type(input, "audit");
    // Nothing goes to the server until the typing pauses.
    expect(api.jobPage).not.toHaveBeenCalled();
    await waitFor(() => expect(shownJobIds()).toEqual(auditIds), recentJobsSearchDebounceMs + 2000);
    expect(api.jobPage.mock.calls.map(([options]) => (options as { search?: string }).search)).toEqual(["audit"]);
    expect(api.jobPage).toHaveBeenCalledWith(expect.objectContaining({ offset: 0, limit: 100, search: "audit", completedWithinMinutes: undefined }));
    expect(button("Show more")).toBeNull();
  });

  it("closes the search with Escape or the X, clearing it and showing the recent jobs again", async () => {
    await waitFor(() => expect(shownJobIds()).toHaveLength(25));
    await click(button("Search jobs"));
    await type(searchBox()!, "audit");
    await waitFor(() => expect(shownJobIds()).toEqual(auditIds), recentJobsSearchDebounceMs + 2000);

    await act(async () => {
      searchBox()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(searchBox()).toBeNull();
    await waitFor(() => expect(shownJobIds()).toEqual(allJobs.slice(0, 25).map((entry) => entry.id)));

    await click(button("Search jobs"));
    expect(searchBox()!.value).toBe("");
    await type(searchBox()!, "audit");
    await waitFor(() => expect(shownJobIds()).toEqual(auditIds), recentJobsSearchDebounceMs + 2000);
    await click(button("Close search"));
    expect(searchBox()).toBeNull();
    expect(button("Search jobs")).not.toBeNull();
    await waitFor(() => expect(shownJobIds()).toHaveLength(25));
  });

  it("says so when nothing matches the search", async () => {
    await waitFor(() => expect(shownJobIds()).toHaveLength(25));
    await click(button("Search jobs"));
    await type(searchBox()!, "nothing-like-this");
    await waitFor(() => expect(container.textContent).toContain("No jobs match “nothing-like-this”."), recentJobsSearchDebounceMs + 2000);
    expect(container.querySelector("table")).toBeNull();
    expect(button("Show more")).toBeNull();
  });
});
