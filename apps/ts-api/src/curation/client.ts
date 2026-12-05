import { z } from "zod";
import { CurationFailure, type CurationRequest } from "./contracts.js";
import type { RankRequest } from "./ranking.js";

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
  return createServiceRequest<CurationRequest>(config, fetcher, false);
}

export function createRankingClient(
  config: CurationConfig,
  fetcher: typeof fetch = fetch,
) {
  return createServiceRequest<RankRequest>(config, fetcher, true);
}

function createServiceRequest<T>(
  config: CurationConfig,
  fetcher: typeof fetch,
  ranking: boolean,
) {
  const validated = loadCurationConfig(config);
  return async (request: T, signal: AbortSignal): Promise<unknown> => {
    if (signal.aborted) throw new CurationFailure("CURATION_CANCELED", true);
    const body = JSON.stringify(request);
    if (Buffer.byteLength(body) > 1024 * 1024)
      throw new CurationFailure("CURATION_INPUT_TOO_LARGE");
    const deadline = AbortSignal.timeout(70_000);
    const requestSignal = AbortSignal.any([signal, deadline]);
    try {
      const endpoint = ranking
        ? `${validated.CURATION_SERVICE_URL}/rank`
        : validated.CURATION_SERVICE_URL;
      const response = await fetcher(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${validated.CURATION_SERVICE_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body,
        signal: requestSignal,
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
      });
      if (response.status !== 200) {
        // Interpret only allowlisted machine codes, never raw error text.
        let code: string | undefined;
        let providerStatus: number | undefined;
        try {
          const bytes = await readBoundedResponse(response, 64 * 1024);
          const payload: unknown = JSON.parse(bytes.toString("utf8"));
          const error = z
            .object({
              code: z.enum([
                "INVALID_RESPONSE",
                "INVALID_INPUT",
                "PROMPT_TOO_LARGE",
                "CONFIGURATION",
                "PROVIDER_FAILED",
                "TIMEOUT",
                "CANCELLED",
                "BUSY",
                "SERVICE_UNAVAILABLE",
                "INTERNAL_ERROR",
                "UNAUTHENTICATED",
                "NOT_FOUND",
                "BODY_TOO_LARGE",
                "INVALID_JSON",
                "UNSUPPORTED_MEDIA_TYPE",
              ]),
            })
            .safeParse(payload);
          if (error.success) code = error.data.code;
          const provider = z
            .object({
              providerStatus: z.number().int().min(400).max(599).optional(),
            })
            .safeParse(payload);
          if (provider.success) providerStatus = provider.data.providerStatus;
        } catch {
          /* Discard malformed/private service errors. */
        }
        console.info(
          JSON.stringify({
            component: "curation-client",
            event: "CURATION_HTTP_FAILED",
            operation: ranking ? "rank" : "curate",
            status: response.status,
            serviceCode: code ?? "UNKNOWN",
            ...(providerStatus === undefined ? {} : { providerStatus }),
          }),
        );
        if (
          response.status === 413 ||
          code === "PROMPT_TOO_LARGE" ||
          (code === "PROVIDER_FAILED" && providerStatus === 413)
        )
          throw new CurationFailure("CURATION_REQUEST_TOO_LARGE");
        if (code === "INVALID_RESPONSE")
          throw new CurationFailure("CURATION_RESPONSE_INVALID");
        if (code === "INVALID_INPUT")
          throw new CurationFailure("CURATION_SERVICE_REJECTED");
        if (code === "CONFIGURATION")
          throw new CurationFailure("CURATION_CONFIG_INVALID");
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
      const network = z
        .object({
          cause: z.object({
            code: z.enum([
              "ECONNREFUSED",
              "ECONNRESET",
              "ENOTFOUND",
              "EAI_AGAIN",
              "ETIMEDOUT",
              "UND_ERR_CONNECT_TIMEOUT",
              "UND_ERR_SOCKET",
              "UND_ERR_HEADERS_TIMEOUT",
              "UND_ERR_BODY_TIMEOUT",
            ]),
          }),
        })
        .safeParse(error);
      console.info(
        JSON.stringify({
          component: "curation-client",
          event: "CURATION_TRANSPORT_FAILED",
          operation: ranking ? "rank" : "curate",
          kind: signal.aborted
            ? "cancelled"
            : deadline.aborted
              ? "timeout"
              : "network",
          cancelled: signal.aborted,
          ...(network.success ? { networkCode: network.data.cause.code } : {}),
        }),
      );
      throw new CurationFailure("CURATION_SERVICE_UNAVAILABLE", true);
    }
  };
}
