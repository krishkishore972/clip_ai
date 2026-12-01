import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { UploadSessionClaimStore } from "../../src/upload/claim-store.js";
import { UploadSessionStore } from "../../src/upload/session-store.js";

// Called only inside the guarded disposable-database migration suite.
export async function testUploadClaims(
  t: TestContext,
  prisma: PrismaClient,
): Promise<void> {
  const principal = { userId: "owner" };
  const other = { userId: "other-owner" };
  const sessions = new UploadSessionStore(prisma);
  const claims = new UploadSessionClaimStore(prisma);
  const ids: string[] = [];
  async function create() {
    const id = randomBytes(16).toString("hex");
    ids.push(id);
    return sessions.create(principal, {
      id,
      storageBucket: "claim-test",
      storageKey: `${id}/source.mp4`,
      s3UploadId: `s3-${id}`,
      filename: "source.mp4",
      contentType: "video/mp4",
      sizeBytes: 100,
      partSizeBytes: 16_777_216,
      clipPreferences: {
        candidateCount: 2,
        minDurationMs: 5000,
        maxDurationMs: 20000,
      },
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  }
  try {
    await t.test("concurrent completions have exactly one winner", async () => {
      const session = await create();
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          claims.claimCompletion(principal, session.id),
        ),
      );
      const winners = results.filter((row) => row !== null);
      assert.equal(winners.length, 1);
      const winner = winners[0]!;
      assert.equal(winner.status, "completing");
      assert.ok(winner.claim_token);
      assert.ok(winner.lease_until);
      assert.ok(winner.lease_until > winner.updated_at);
      assert.equal(await claims.claimAbort(principal, session.id), null);
      const completed = await claims.finishCompletion(
        principal,
        session.id,
        winner.claim_token,
      );
      assert.equal(completed?.status, "completed");
      assert.ok(completed?.completed_at);
      assert.equal(completed?.claim_token, null);
      assert.equal(completed?.lease_until, null);
      assert.equal(
        await claims.finishCompletion(
          principal,
          session.id,
          winner.claim_token,
        ),
        null,
      );
      assert.equal(await claims.claimAbort(principal, session.id), null);
    });

    await t.test("completion versus abort has one winner", async () => {
      const session = await create();
      const [complete, abort] = await Promise.all([
        claims.claimCompletion(principal, session.id),
        claims.claimAbort(principal, session.id),
      ]);
      assert.equal(Number(complete !== null) + Number(abort !== null), 1);
      if (abort) {
        const finished = await claims.finishAbort(
          principal,
          session.id,
          abort.claim_token,
        );
        assert.equal(finished?.status, "aborted");
        assert.equal(finished?.completed_at, null);
        assert.equal(finished?.claim_token, null);
        assert.equal(await claims.claimCompletion(principal, session.id), null);
      }
    });

    await t.test(
      "claims and finishes cannot cross ownership or operation",
      async () => {
        const session = await create();
        assert.equal(await claims.claimCompletion(other, session.id), null);
        assert.equal(await claims.claimAbort(other, session.id), null);
        assert.equal(
          await claims.claimCompletion(principal, "e".repeat(32)),
          null,
        );
        const claim = await claims.claimCompletion(principal, session.id);
        assert.ok(claim);
        assert.equal(
          await claims.finishCompletion(other, session.id, claim.claim_token),
          null,
        );
        assert.equal(
          await claims.finishAbort(principal, session.id, claim.claim_token),
          null,
        );
        assert.equal(
          await claims.finishCompletion(
            principal,
            session.id,
            "11111111-1111-4111-8111-111111111111",
          ),
          null,
        );
        assert.equal(
          (await sessions.findOwned(principal, session.id))?.claim_token,
          claim.claim_token,
        );
      },
    );

    for (const operation of ["completion", "abort"] as const) {
      await t.test(
        `expired ${operation} recovery replaces the fence`,
        async () => {
          const session = await create();
          const acquire = () =>
            operation === "completion"
              ? claims.claimCompletion(principal, session.id)
              : claims.claimAbort(principal, session.id);
          const finish = (token: unknown) =>
            operation === "completion"
              ? claims.finishCompletion(principal, session.id, token)
              : claims.finishAbort(principal, session.id, token);
          const first = await acquire();
          assert.ok(first);
          await prisma.upload_sessions.update({
            where: { id: session.id },
            data: {
              created_at: new Date("2020-01-01T00:00:00Z"),
              expires_at: new Date("2020-01-02T00:00:00Z"),
              lease_until: new Date("2020-01-03T00:00:00Z"),
            },
          });
          assert.equal(await finish(first.claim_token), null);
          const replacement = await acquire();
          assert.ok(replacement);
          assert.notEqual(replacement.claim_token, first.claim_token);
          assert.equal(await finish(first.claim_token), null);
          assert.equal(
            (await finish(replacement.claim_token))?.status,
            operation === "completion" ? "completed" : "aborted",
          );
        },
      );
    }

    await t.test(
      "expired unclaimed upload cannot complete but can abort",
      async () => {
        const session = await create();
        await prisma.upload_sessions.update({
          where: { id: session.id },
          data: {
            created_at: new Date("2020-01-01T00:00:00Z"),
            expires_at: new Date("2020-01-02T00:00:00Z"),
          },
        });
        assert.equal(await claims.claimCompletion(principal, session.id), null);
        const claim = await claims.claimAbort(principal, session.id);
        assert.ok(claim);
        assert.equal(
          (await claims.finishAbort(principal, session.id, claim.claim_token))
            ?.status,
          "aborted",
        );
        assert.equal(await claims.claimAbort(principal, session.id), null);
      },
    );

    await t.test(
      "completion finalization participates in the caller transaction",
      async () => {
        const session = await create();
        const claim = await claims.claimCompletion(principal, session.id);
        assert.ok(claim);
        const rollback = new Error("intentional test rollback");
        await assert.rejects(
          prisma.$transaction(async (tx) => {
            const transactional = new UploadSessionClaimStore(tx);
            assert.equal(
              (
                await transactional.finishCompletion(
                  principal,
                  session.id,
                  claim.claim_token,
                )
              )?.status,
              "completed",
            );
            throw rollback;
          }),
          (error: unknown) => error === rollback,
        );
        const unchanged = await sessions.findOwned(principal, session.id);
        assert.equal(unchanged?.status, "completing");
        assert.equal(unchanged?.claim_token, claim.claim_token);
      },
    );
  } finally {
    await prisma.upload_sessions.deleteMany({ where: { id: { in: ids } } });
  }
}
