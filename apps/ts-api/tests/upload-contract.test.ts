import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { uploadOpenApi } from "../src/upload/openapi.js";

test("published TS upload contract matches runtime schemas and documents cookie auth", async () => {
  const published: unknown = JSON.parse(
    await readFile(new URL("../openapi/openapi.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(published, uploadOpenApi);
  assert.equal(uploadOpenApi.openapi, "3.1.0");
  assert.deepEqual(uploadOpenApi.security, [{ betterAuthSession: [] }]);
  assert.equal(
    "uploadToken" in uploadOpenApi.components.schemas.UploadSession.properties!,
    false,
  );
  assert.ok(uploadOpenApi.paths["/uploads/{uploadId}/complete"].post);
});
