function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`${name} is required`);
  }

  return value;
}

requiredEnv("CLERK_PUBLISHABLE_KEY");
requiredEnv("CLERK_SECRET_KEY");

export const authConfig = {
  issuer: requiredEnv("CLERK_ISSUER"),
  authorizedParties: requiredEnv("CLERK_AUTHORIZED_PARTIES")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  audience: process.env.CLERK_AUDIENCE?.trim() || undefined,
};

if (authConfig.authorizedParties.length === 0) {
  throw new Error("CLERK_AUTHORIZED_PARTIES must contain an allowed origin");
}