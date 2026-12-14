import fs from "node:fs/promises";
import net from "node:net";
import type { StackSettings } from "../config";
import type { StackAction, StackBootSettings, StackHelperProblem, StackHelperStatus, StackLogs, StackOperationPage, StackOperationSummary, StackStats } from "../../shared/stacks";

/** One line of JSON each way; the helper refuses anything larger than 16 KiB. */
const maxResponseBytes = 8 * 1024 * 1024;
const protocolVersion = 1;
const minimumSecretLength = 32;

/** Why a call to the helper did not get an answer, in words fit for the Stacks page. */
export class StackHelperError extends Error {
  constructor(
    readonly problem: StackHelperProblem,
    message: string,
    /** The helper's own error code when it refused the request. */
    readonly code: string | null = null
  ) {
    super(message);
    this.name = "StackHelperError";
  }
}

type HelperRequest =
  | { action: "status" | "check-updates" | "boot-settings" | "up-all" | "down-all" }
  | { action: StackAction; stack: string }
  | { action: "operation"; operation: string; since: number }
  | { action: "set-autostart" | "hold-next-boot"; value: boolean }
  | { action: "logs"; stack: string; container?: string; lines: number }
  | { action: "stats" };

export interface StackHelper {
  status(): Promise<StackHelperStatus>;
  operation(id: string, since: number): Promise<StackOperationPage>;
  act(action: StackAction, stack: string): Promise<StackOperationSummary>;
  orderedStart(): Promise<StackOperationSummary>;
  orderedStop(): Promise<StackOperationSummary>;
  checkUpdates(): Promise<{ checkedAt: string; checked: number }>;
  setAutostart(value: boolean): Promise<StackBootSettings>;
  holdNextBoot(value: boolean): Promise<StackBootSettings>;
  /** The last lines of one of a stack's containers (the first when none is named), or of its unit. Read-only. */
  logs(stack: string, container: string | null, lines: number): Promise<StackLogs>;
  /** CPU and memory per stack and container, and the host's memory and swap. Read-only. */
  stats(): Promise<StackStats>;
}

/**
 * Talks to srtl-stack-helper over its Unix socket. Only the fixed actions exist here, and the only
 * thing ever passed through is a stack name, which the helper checks against its own config.
 */
export class SocketStackHelper implements StackHelper {
  constructor(
    private readonly settings: Pick<StackSettings, "socketPath" | "secretFile">,
    private readonly timeoutMs = 15_000
  ) {}

  status(): Promise<StackHelperStatus> {
    return this.call<StackHelperStatus>({ action: "status" });
  }

  operation(id: string, since: number): Promise<StackOperationPage> {
    return this.call<StackOperationPage>({ action: "operation", operation: id, since });
  }

  act(action: StackAction, stack: string): Promise<StackOperationSummary> {
    return this.call<StackOperationSummary>({ action, stack });
  }

  orderedStart(): Promise<StackOperationSummary> {
    return this.call<StackOperationSummary>({ action: "up-all" });
  }

  orderedStop(): Promise<StackOperationSummary> {
    return this.call<StackOperationSummary>({ action: "down-all" });
  }

  checkUpdates(): Promise<{ checkedAt: string; checked: number }> {
    // The helper asks every image's registry in turn, which can take a while.
    return this.call<{ checkedAt: string; checked: number }>({ action: "check-updates" }, 120_000);
  }

  setAutostart(value: boolean): Promise<StackBootSettings> {
    return this.call<StackBootSettings>({ action: "set-autostart", value });
  }

  holdNextBoot(value: boolean): Promise<StackBootSettings> {
    return this.call<StackBootSettings>({ action: "hold-next-boot", value });
  }

  logs(stack: string, container: string | null, lines: number): Promise<StackLogs> {
    return this.call<StackLogs>({ action: "logs", stack, lines, ...(container ? { container } : {}) });
  }

  stats(): Promise<StackStats> {
    // docker stats samples every container for about two seconds before it answers.
    return this.call<StackStats>({ action: "stats" }, 30_000);
  }

  private async secret(): Promise<string> {
    if (!this.settings.secretFile) throw new StackHelperError("not_configured", "Set SRTL_STACK_HELPER_SECRET_FILE to the helper's secret file.");
    let secret: string;
    try {
      secret = (await fs.readFile(this.settings.secretFile, "utf8")).trim();
    } catch {
      throw new StackHelperError("not_configured", "The stack helper's secret file cannot be read.");
    }
    if (secret.length < minimumSecretLength) throw new StackHelperError("not_configured", "The stack helper's secret file is too short.");
    return secret;
  }

  private async call<T>(request: HelperRequest, timeoutMs = this.timeoutMs): Promise<T> {
    const secret = await this.secret();
    try {
      await fs.stat(this.settings.socketPath);
    } catch {
      throw new StackHelperError("not_configured", "The stack helper's socket is not there. Install the helper on the host and mount its folder into this container.");
    }
    const line = await exchange(this.settings.socketPath, `${JSON.stringify({ v: protocolVersion, secret, ...request })}\n`, timeoutMs);
    let body: unknown;
    try {
      body = JSON.parse(line);
    } catch {
      throw new StackHelperError("unreachable", "The stack helper sent an answer SRTL cannot read.");
    }
    if (!body || typeof body !== "object") throw new StackHelperError("unreachable", "The stack helper sent an answer SRTL cannot read.");
    const answer = body as { ok?: unknown; result?: unknown; error?: unknown; message?: unknown };
    if (answer.ok === true) return answer.result as T;
    const code = typeof answer.error === "string" ? answer.error : "error";
    const message = typeof answer.message === "string" ? answer.message : "The stack helper refused the request.";
    throw new StackHelperError(code === "unauthorized" || code === "unavailable" ? "not_configured" : "rejected", code === "unauthorized" ? "The stack helper does not accept SRTL's secret. Check that both use the same secret file." : message, code);
  }
}

function exchange(socketPath: string, payload: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const socket = net.createConnection({ path: socketPath });
    const finish = (error: Error | null, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value ?? "");
    };
    const timer = setTimeout(() => finish(new StackHelperError("unreachable", "The stack helper did not answer in time.")), timeoutMs);
    socket.on("connect", () => socket.write(payload));
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxResponseBytes) {
        finish(new StackHelperError("unreachable", "The stack helper's answer was too large."));
        return;
      }
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("utf8");
      const end = text.indexOf("\n");
      if (end >= 0) finish(null, text.slice(0, end));
    });
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text) finish(null, text);
      else finish(new StackHelperError("unreachable", "The stack helper closed the connection without answering."));
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const refused = error.code === "ECONNREFUSED" || error.code === "ENOENT";
      const denied = error.code === "EACCES" || error.code === "EPERM";
      finish(
        new StackHelperError(
          denied ? "not_configured" : "unreachable",
          denied ? "SRTL may not open the stack helper's socket. Check the socket group matches SRTL_GID." : refused ? "The stack helper is not running." : "The stack helper could not be reached."
        )
      );
    });
  });
}

/** The helper for this configuration, or null when the Stacks feature is off. */
export function stackHelperFor(settings: StackSettings): StackHelper | null {
  return settings.enabled ? new SocketStackHelper(settings) : null;
}
