import { mkdir, writeFile } from "node:fs/promises";
import { uploadOpenApi } from "../src/upload/openapi.js";

const directory = new URL("../openapi/", import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(
  new URL("openapi.json", directory),
  `${JSON.stringify(uploadOpenApi, null, 2)}\n`,
);
