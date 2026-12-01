import { generateKeyPairSync, sign } from "node:crypto";

export const fixtureIssuer = "https://offline.clerk.accounts.dev";
export const fixtureParty = "http://localhost:3000";

// Deliberately synthetic configuration; do not load application .env files.
process.env.CLERK_PUBLISHABLE_KEY = `pk_test_${Buffer.from("offline.clerk.accounts.dev$").toString("base64")}`;
process.env.CLERK_SECRET_KEY = "sk_test_offline";
process.env.CLERK_TELEMETRY_DISABLED = "1";
process.env.CLERK_ISSUER = fixtureIssuer;
process.env.CLERK_AUTHORIZED_PARTIES = fixtureParty;
process.env.CLERK_AUDIENCE = "offline-api";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

export const fixtureClerkOptions = {
  jwtKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
};

export function fixtureToken(claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({
      alg: "RS256",
      typ: "JWT",
      kid: "offline-test-key",
      cat: "cl_B7d4PD111AAA",
    }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: fixtureIssuer,
      sub: "fixture_subject",
      sid: "sess_fixture",
      sts: "active",
      azp: fixtureParty,
      aud: "offline-api",
      iat: now,
      nbf: now - 5,
      exp: now + 60,
      ...claims,
    }),
  ).toString("base64url");
  const input = `${header}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(input), privateKey);

  return `${input}.${signature.toString("base64url")}`;
}
