import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

async function schemaSource(): Promise<string> {
  return readFile(new URL("../prisma/schema.prisma", import.meta.url), "utf8");
}

function modelBody(schema: string, name: string): string {
  const model = schema.match(
    new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`),
  );
  assert.ok(model, `Missing model: ${name}`);
  return model[1];
}

test("schema has one Better Auth user model and no legacy users", async () => {
  const schema = await schemaSource();
  const user = modelBody(schema, "User");

  assert.match(user, /@@map\("user"\)/);
  assert.doesNotMatch(schema, /\bmodel\s+users\s*\{/);
  assert.doesNotMatch(user, /\bclerk_(issuer|subject)\b/);
  assert.match(user, /\bmedia_assets\s+media_assets\[\]/);
});

test("asset ownership requires Better Auth and restricts owner deletion", async () => {
  const asset = modelBody(await schemaSource(), "media_assets");

  assert.match(asset, /\buser_id\s+String\s*$/m);
  assert.doesNotMatch(asset, /\buser_id\s+String\?/);
  assert.match(
    asset,
    /\buser\s+User\s+@relation\(fields: \[user_id\], references: \[id\], onDelete: Restrict, onUpdate: NoAction\)/,
  );
});

test("upload sessions have required ownership, typed preferences and claim fields", async () => {
  const schema = await schemaSource();
  const upload = modelBody(schema, "upload_sessions");

  assert.match(
    modelBody(schema, "User"),
    /\bupload_sessions\s+upload_sessions\[\]/,
  );
  assert.match(upload, /\buser_id\s+String\s*$/m);
  assert.match(
    upload,
    /\buser\s+User\s+@relation\(fields: \[user_id\], references: \[id\], onDelete: Restrict, onUpdate: NoAction\)/,
  );
  assert.match(upload, /\bcandidate_count\s+Int\s*$/m);
  for (const field of ["size_bytes", "min_duration_ms", "max_duration_ms"]) {
    assert.match(upload, new RegExp(`\\b${field}\\s+BigInt\\s*$`, "m"));
  }
  assert.match(upload, /\bclaim_token\s+String\?/);
  assert.match(upload, /\blease_until\s+DateTime\?/);
  assert.doesNotMatch(upload, /\b(upload_token|clip_preferences)\b/);
});
