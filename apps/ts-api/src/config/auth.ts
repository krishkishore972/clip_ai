import { z } from "zod";

const requiredString = z.string().trim().min(1);

const authEnvironmentSchema = z.object({
  CLERK_PUBLISHABLE_KEY: requiredString,
  CLERK_SECRET_KEY: requiredString,
  CLERK_ISSUER: requiredString,
  CLERK_AUTHORIZED_PARTIES: requiredString
    .transform((value) =>
      value
        .split(",")
        .map((party) => party.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string()).min(1)),
  CLERK_AUDIENCE: z.string().trim().optional(),
});

export function parseAuthConfig(environment: NodeJS.ProcessEnv) {
  const result = authEnvironmentSchema.safeParse(environment);

  if (!result.success) {
    // Only report field names, never values or full Zod errors containing input.
    const fields = [
      ...new Set(result.error.issues.map((issue) => String(issue.path[0]))),
    ];
    throw new Error(`Invalid auth configuration: ${fields.join(", ")}`);
  }

  return {
    issuer: result.data.CLERK_ISSUER,
    authorizedParties: result.data.CLERK_AUTHORIZED_PARTIES,
    audience: result.data.CLERK_AUDIENCE || undefined,
  };
}

export type AuthConfig = ReturnType<typeof parseAuthConfig>;

export const authConfig = parseAuthConfig(process.env);
