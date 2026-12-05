import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CURATION_LIMITS } from "../src/config/curation.ts";
import { createCurationSchemas } from "../src/schemas/curation.ts";

const schemas = createCurationSchemas(CURATION_LIMITS);
const request = z.toJSONSchema(schemas.requestSchema);
const response = z.toJSONSchema(schemas.responseSchema);
request.properties.words.items.properties.text["x-maxUtf8Bytes"] =
  CURATION_LIMITS.maxWordBytes;
for (const name of ["title", "hook", "reason"]) {
  response.properties.candidates.items.properties[name]["x-maxUtf16CodeUnits"] =
    CURATION_LIMITS.maxMetadataCharacters;
}
const error = z.toJSONSchema(
  z.object({
    code: z.string(),
    message: z.string(),
    traceId: z.string(),
    providerStatus: z.number().int().min(400).max(599).optional(),
  }),
);
const security = [{ LLMServiceBearer: [] }];
const servers = [{ url: "http://127.0.0.1:8090" }];
const doc = {
  openapi: "3.1.0",
  info: {
    title: "Internal clip curation",
    version: "1.0.0",
    description:
      "Generated from LLM runtime Zod schemas. Runtime also enforces contiguous word indexes, ordered starts, positive word durations, ordered duration constraints, trimmed nonblank text and UTF-8 word byte limits.",
  },
  servers,
  security,
  paths: {
    "/internal/curate": {
      post: {
        operationId: "curateTranscript",
        security,
        servers,
        requestBody: {
          required: true,
          content: { "application/json": { schema: request } },
        },
        responses: Object.fromEntries(
          [200, 400, 401, 413, 415, 500, 502, 503, 504].map((status) => [
            status,
            {
              description:
                status === 200
                  ? "Validated clip proposals"
                  : status === 413
                    ? "Body, serialized prompt or Harmony token budget exceeded; subdivide the input"
                    : "Safe service error",
              content: {
                "application/json": {
                  schema: status === 200 ? response : error,
                },
              },
            },
          ]),
        ),
      },
    },
  },
  components: {
    securitySchemes: { LLMServiceBearer: { type: "http", scheme: "bearer" } },
  },
};
const output = new URL("../openapi/curation.json", import.meta.url);
const content = execFileSync(
  "pnpm",
  ["exec", "prettier", "--stdin-filepath", fileURLToPath(output)],
  { input: `${JSON.stringify(doc, null, 2)}\n`, encoding: "utf8" },
);
if (process.argv.includes("--check")) {
  if (readFileSync(output, "utf8") !== content)
    throw new Error("Curation OpenAPI is stale; run pnpm --filter llm gen:api");
} else {
  mkdirSync(new URL("../openapi/", import.meta.url), { recursive: true });
  writeFileSync(output, content);
}
