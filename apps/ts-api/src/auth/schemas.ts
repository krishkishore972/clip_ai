import { z } from "zod";

// A principal is the Better Auth user ID. Never derive it from client input.
export const principalSchema = z.strictObject({
  userId: z
    .string()
    .min(1)
    .refine((value) => value.trim().length > 0),
});

export type Principal = z.infer<typeof principalSchema>;
