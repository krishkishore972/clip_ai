import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Reuse the repository's formatter; do not hand-format generated output.
const { format, resolveConfig } = createRequire(
  new URL("../../../package.json", import.meta.url),
)("prettier");

// Upload/status types now belong to the TS API, not the historical Go service.
const contract = JSON.parse(
  readFileSync(
    new URL("../../ts-api/openapi/openapi.json", import.meta.url),
    "utf8",
  ),
);
function typeFor(schema, schemas) {
  if (Object.hasOwn(schema, "const")) return JSON.stringify(schema.const);
  if (schema.anyOf)
    return schema.anyOf.map((item) => typeFor(item, schemas)).join(" | ");
  if (schema.$ref) {
    const name = schema.$ref.split("/").at(-1);
    if (!(name in schemas)) throw new Error(`Unknown schema ${name}`);
    return name;
  }
  if (schema.enum)
    return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  if (Array.isArray(schema.type)) {
    return schema.type
      .map((type) => typeFor({ ...schema, type }, schemas))
      .join(" | ");
  }
  switch (schema.type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return `(${typeFor(schema.items, schemas)})[]`;
    case "object": {
      const properties = Object.entries(schema.properties ?? {});
      if (properties.length === 0) {
        return `Record<string, ${typeof schema.additionalProperties === "object" ? typeFor(schema.additionalProperties, schemas) : "unknown"}>`;
      }
      const required = new Set(schema.required ?? []);
      return `{\n${properties.map(([name, property]) => `  ${JSON.stringify(name)}${required.has(name) ? "" : "?"}: ${typeFor(property, schemas)};`).join("\n")}\n}`;
    }
    case undefined:
      return "unknown";
    default:
      throw new Error(`Unsupported schema type ${schema.type}`);
  }
}

async function generate(filename, source, schemas, aliases = "") {
  const output =
    `// Generated from ${source}. Do not edit.\n` +
    "// Regenerate: pnpm --filter mobile gen:api\n\n" +
    Object.entries(schemas)
      .map(
        ([name, schema]) =>
          `export type ${name} = ${typeFor(schema, schemas)};\n`,
      )
      .join("\n") +
    aliases;
  const target = new URL(`../src/lib/api/${filename}`, import.meta.url);
  const filepath = fileURLToPath(target);
  const formatted = await format(output, {
    ...(await resolveConfig(filepath)),
    filepath,
  });
  if (process.argv.includes("--check")) {
    if (readFileSync(target, "utf8") !== formatted)
      throw new Error(`${filename} is stale; run gen:api`);
  } else {
    writeFileSync(target, formatted);
  }
}

await generate(
  "generated.ts",
  "apps/ts-api/openapi/openapi.json",
  contract.components.schemas,
  '\nexport type ClipPreferences = CreateUploadRequest["clipPreferences"];\n' +
    'export type CompleteUploadPart = CompleteUploadRequest["parts"][number];\n' +
    'export type SignedUploadPart = SignedUploadParts["parts"][number];\n' +
    "export type MediaAssetStatus = MediaStatus;\n" +
    'export type MediaValidationState = MediaStatus["status"];\n',
);

// Preparation is not ported. Preserve only its schema closure in an explicitly
// legacy file; never fall back to the Go contract for uploads, status or /me.
const legacy = JSON.parse(
  readFileSync(
    new URL("../../api/openapi/openapi.yaml", import.meta.url),
    "utf8",
  ),
);
const legacyNames = [
  "Token",
  "MediaPreparationState",
  "MediaPreparationStatus",
];
await generate(
  "generated-legacy.ts",
  "apps/api/openapi/openapi.yaml (legacy preparation only)",
  Object.fromEntries(
    legacyNames.map((name) => {
      if (!legacy.components.schemas[name])
        throw new Error(`Missing legacy schema ${name}`);
      return [name, legacy.components.schemas[name]];
    }),
  ),
);
