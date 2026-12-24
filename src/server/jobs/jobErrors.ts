import { AdmissionError, AppError } from "../errors";

interface FailedQuery {
  query?: unknown;
  cause?: unknown;
}

/** The database error somewhere in this error's causes, or null. */
function databaseError(error: unknown): FailedQuery | null {
  for (let current: unknown = error, depth = 0; current instanceof Error && depth < 6; current = current.cause, depth += 1) {
    if (current instanceof AppError) return null;
    if ("query" in current || "severity" in current || current.message.startsWith("Failed query:")) return current as FailedQuery;
  }
  return null;
}

/**
 * The text a job records about a failure. Jobs write their own messages about files, which people need to see, but a
 * failed database request carries its SQL and values in the message: that goes to the server log instead.
 */
export function jobErrorMessage(error: unknown): string {
  const failed = databaseError(error);
  if (!failed) return error instanceof Error ? error.message : String(error);
  const cause = failed.cause instanceof Error ? failed.cause.message : failed instanceof Error && !failed.message.startsWith("Failed query:") ? failed.message : "unknown cause";
  // The values are left out: they can hold sealed credentials and personal details.
  console.error(`A database request failed: ${cause}${typeof failed.query === "string" ? `\n${failed.query}` : ""}`);
  return "A database request failed. The server log has the details.";
}

/** Passes on an error that was written for the person asking; anything else becomes `message`, with its text only logged. */
export function admissionErrorFrom(error: unknown, message: string): AppError {
  if (error instanceof AppError) return error;
  return new AdmissionError(message, { detail: error instanceof Error ? error.message : String(error), cause: error });
}
