import { z } from "zod";

// Check for blank values without rewriting existing IDs or identity keys.
const nonblankString = z.string().refine((value) => value.trim().length > 0);

export const verifiedIdentitySchema = z.object({
  issuer: nonblankString,
  subject: nonblankString,
});

export const principalSchema = z.strictObject({
  userId: nonblankString,
});

export const userRowsSchema = z.array(z.object({ id: nonblankString })).max(1);

export type VerifiedIdentity = z.infer<typeof verifiedIdentitySchema>;
export type Principal = z.infer<typeof principalSchema>;
