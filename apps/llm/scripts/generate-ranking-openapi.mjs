import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  rankingRequestSchema,
  rankingResponseSchema,
} from "../src/schemas/ranking.ts";

const json = (schema) => ({
  "application/json": { schema: { $ref: `#/components/schemas/${schema}` } },
});
const doc = {
  openapi: "3.1.0",
  info: { title: "Internal curation ranking", version: "1.0.0" },
  servers: [{ url: "http://127.0.0.1:8090" }],
  security: [{ serviceToken: [] }],
  paths: {
    "/internal/curate/rank": {
      post: {
        operationId: "rankCurationCandidates",
        requestBody: { required: true, content: json("RankingRequest") },
        responses: Object.fromEntries(
          [200, 400, 401, 413, 415, 500, 502, 503, 504].map((status) => [
            status,
            {
              description:
                status === 200
                  ? "Ranked known candidate IDs"
                  : status === 413
                    ? "Body, serialized prompt or Harmony token budget exceeded; reduce the batch"
                    : "Safe service error",
              content: json(status === 200 ? "RankingResponse" : "Error"),
            },
          ]),
        ),
      },
    },
  },
  components: {
    securitySchemes: { serviceToken: { type: "http", scheme: "bearer" } },
    schemas: {
      RankingRequest: z.toJSONSchema(rankingRequestSchema),
      RankingResponse: z.toJSONSchema(rankingResponseSchema),
      Error: z.toJSONSchema(
        z.object({
          code: z.string(),
          message: z.string(),
          traceId: z.string(),
          providerStatus: z.number().int().min(400).max(599).optional(),
        }),
      ),
    },
  },
};
const output = new URL("../openapi/ranking.json", import.meta.url);
const content = execFileSync(
  "pnpm",
  ["exec", "prettier", "--stdin-filepath", fileURLToPath(output)],
  { input: `${JSON.stringify(doc, null, 2)}\n`, encoding: "utf8" },
);
if (process.argv.includes("--check")) {
  if (readFileSync(output, "utf8") !== content)
    throw new Error(
      "Ranking OpenAPI is stale; run pnpm --filter llm gen:ranking",
    );
} else {
  mkdirSync(new URL("../openapi/", import.meta.url), { recursive: true });
  writeFileSync(output, content);
}
