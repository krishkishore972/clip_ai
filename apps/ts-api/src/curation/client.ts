import { z } from "zod";
import { CurationFailure, type CurationRequest } from "./contracts.js";

const configSchema = z.object({
  CURATION_SERVICE_URL: z
    .string()
    .url()
    .default("http://127.0.0.1:8090/internal/curate"),
  CURATION_SERVICE_TOKEN: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/),
});
export type CurationConfig = z.infer<typeof configSchema>;

export function loadCurationConfig(env: NodeJS.ProcessEnv): CurationConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) throw new CurationFailure("CURATION_CONFIG_INVALID");
  const url = new URL(parsed.data.CURATION_SERVICE_URL);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/internal/curate" ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    )
  )
    throw new CurationFailure("CURATION_CONFIG_INVALID");
  return parsed.data;
}

export async function readBoundedResponse(
  response: Response,
  maximum: number,
): Promise<Buffer> {
  if (!response.body) throw new CurationFailure("CURATION_RESPONSE_INVALID");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum)
        throw new CurationFailure("CURATION_RESPONSE_TOO_LARGE");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export function createCurationClient(
  config: CurationConfig,
  fetcher: typeof fetch = fetch,
) {
  const validated = loadCurationConfig(config);
  return async (
    request: CurationRequest,
    signal: AbortSignal,
  ): Promise<unknown> => {
    if (signal.aborted) throw new CurationFailure("CURATION_CANCELED", true);
    const body = JSON.stringify(request);
    if (Buffer.byteLength(body) > 1024 * 1024)
      throw new CurationFailure("CURATION_INPUT_TOO_LARGE");
    try {
      const response = await fetcher(validated.CURATION_SERVICE_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${validated.CURATION_SERVICE_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(70_000)]),
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
      });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 401 || response.status === 403)
          throw new CurationFailure("CURATION_SERVICE_AUTH");
        if (
          response.status === 429 ||
          response.status === 408 ||
          response.status >= 500
        )
          throw new CurationFailure("CURATION_SERVICE_UNAVAILABLE", true);
        throw new CurationFailure("CURATION_SERVICE_REJECTED");
      }
      const bytes = await readBoundedResponse(response, 64 * 1024);
      try {
        return JSON.parse(bytes.toString("utf8")) as unknown;
      } catch {
        throw new CurationFailure("CURATION_RESPONSE_INVALID");
      }
    } catch (error) {
      if (error instanceof CurationFailure) throw error;
      throw new CurationFailure("CURATION_SERVICE_UNAVAILABLE", true);
    }
  };
}
