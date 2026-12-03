import { DeepgramClient, DeepgramError } from "@deepgram/sdk";
import { createReadStream } from "node:fs";
import { TranscriptionFailure } from "./contracts.js";

// Instantiate only in the explicit worker process. SDK retries are disabled:
// PostgreSQL owns retry accounting, including potentially billable resubmission.
export function createDeepgramTranscriber(
  client = new DeepgramClient({
    maxRetries: 0,
    logging: { silent: true },
    fetch: boundedDeepgramFetch,
  }),
) {
  return async (path: string, signal: AbortSignal): Promise<unknown> => {
    const stream = createReadStream(path);
    try {
      return await client.listen.v1.media.transcribeFile(
        stream,
        {
          model: "nova-3",
          language: "multi",
          punctuate: true,
          smart_format: true,
        },
        {
          maxRetries: 0,
          timeoutInSeconds: 12 * 60,
          abortSignal: signal,
          headers: { "Content-Type": "audio/wav" },
        },
      );
    } catch (error) {
      const status =
        error instanceof DeepgramError ? error.statusCode : undefined;
      if (status === 401 || status === 403)
        throw new TranscriptionFailure("TRANSCRIPT_PROVIDER_AUTH");
      if (
        status &&
        status >= 400 &&
        status < 500 &&
        status !== 429 &&
        status !== 408
      )
        throw new TranscriptionFailure("TRANSCRIPT_PROVIDER_REJECTED");
      throw new TranscriptionFailure("TRANSCRIPT_PROVIDER_UNAVAILABLE", true);
    } finally {
      stream.destroy();
    }
  };
}

// Bound response allocation before the SDK parses JSON, and never forward
// authorization or audio through a redirect. This fetch is provider-only.
export const boundedDeepgramFetch: typeof fetch = async (input, init) => {
  if (
    String(input) !== "https://api.deepgram.com/v1/listen" &&
    !String(input).startsWith("https://api.deepgram.com/v1/listen?")
  )
    throw new TranscriptionFailure("TRANSCRIPT_PROVIDER_ENDPOINT");
  const response = await fetch(input, { ...init, redirect: "error" });
  if (!response.body) return response;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_777_216)
        throw new TranscriptionFailure("TRANSCRIPT_RESPONSE_SIZE");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return new Response(Buffer.concat(chunks), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};
