import { z } from "zod";

/** The largest value of a Postgres integer, the type of every id column. */
export const maxDatabaseId = 2_147_483_647;

/** A database id from a URL or a body. Anything the database could not hold is refused before it gets there. */
export const idSchema = z.coerce.number().int().positive().max(maxDatabaseId);
/** Like {@link idSchema}, for JSON bodies that send ids as numbers. */
export const bodyIdSchema = z.number().int().positive().max(maxDatabaseId);
/** Like {@link idSchema}, for cursors that may start at 0. */
export const idCursorSchema = z.coerce.number().int().min(0).max(maxDatabaseId);
export const idParamsSchema = z.object({ id: idSchema });
