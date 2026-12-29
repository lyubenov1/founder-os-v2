import { z } from "zod";

/* Parts of the schemas for what the owner enters. Empty text means unknown. */

export const clean = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    // PostgreSQL stores neither NUL nor half of a surrogate pair.
    .refine((value) => !value.includes("\0") && !/\p{Surrogate}/u.test(value));
export const optional = clean(5000);
export const required = clean(5000).min(1);
export const revision = z.number().int().min(1);
// PostgreSQL has no year 0.
export const date = z.iso.date().refine((value) => !value.startsWith("0000"));
/** Made by the sender, so a repeated request adds one record. */
export const id = z.uuid().transform((value) => value.toLowerCase());
/** Text in one line. */
export const line = (max: number) =>
  clean(max).refine((value) => !/\p{Cc}/u.test(value));
