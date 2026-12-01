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
