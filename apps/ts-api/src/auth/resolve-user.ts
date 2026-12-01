import { randomBytes } from "node:crypto";
import { Prisma } from "../generated/prisma/client.js";
import { getPrismaClient } from "../lib/prisma.js";
import {
  userRowsSchema,
  verifiedIdentitySchema,
  type Principal,
  type VerifiedIdentity,
} from "./schemas.js";

export type { Principal, VerifiedIdentity } from "./schemas.js";

// A narrow database boundary allows offline tests without replacing Prisma.
export interface IdentityTransaction {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

export interface IdentityDatabase {
  $transaction<T>(
    operation: (transaction: IdentityTransaction) => Promise<T>,
    options: { maxWait: number; timeout: number },
  ): Promise<T>;
}

export class IdentityResolutionError extends Error {
  constructor() {
    // Do not retain the driver error/cause: it can contain SQL or credentials.
    super("User account is temporarily unavailable.");
    this.name = "IdentityResolutionError";
  }
}

function readPrincipal(rows: unknown): Principal | undefined {
  const result = userRowsSchema.safeParse(rows);

  if (!result.success) {
    throw new IdentityResolutionError();
  }

  const row = result.data[0];

  return row ? { userId: row.id } : undefined;
}

// Only call after Clerk verification; never pass identity from client JSON.
export async function resolveUser(
  identity: VerifiedIdentity,
  database?: IdentityDatabase,
): Promise<Principal> {
  const verified = verifiedIdentitySchema.safeParse(identity);

  if (!verified.success) {
    throw new IdentityResolutionError();
  }

  const { issuer, subject } = verified.data;

  try {
    const db: IdentityDatabase = database ?? getPrismaClient();

    return await db.$transaction(
      async (transaction) => {
        // Server-side timeout also bounds lock waits during ON CONFLICT.
        await transaction.$queryRaw(
          Prisma.sql`SELECT set_config('statement_timeout', '5000', true)`,
        );

        const existing = readPrincipal(
          await transaction.$queryRaw(
            Prisma.sql`
              SELECT id
              FROM users
              WHERE clerk_issuer = ${issuer}
                AND clerk_subject = ${subject}
            `,
          ),
        );

        if (existing) {
          return existing;
        }

        const principal = readPrincipal(
          await transaction.$queryRaw(
            Prisma.sql`
              INSERT INTO users (
                id,
                clerk_issuer,
                clerk_subject
              )
              VALUES (
                ${randomBytes(16).toString("hex")},
                ${issuer},
                ${subject}
              )
              ON CONFLICT (clerk_issuer, clerk_subject) DO UPDATE
              SET updated_at = users.updated_at
              RETURNING id
            `,
          ),
        );

        if (!principal) {
          throw new IdentityResolutionError();
        }

        return principal;
      },
      { maxWait: 5_000, timeout: 5_000 },
    );
  } catch {
    throw new IdentityResolutionError();
  }
}
