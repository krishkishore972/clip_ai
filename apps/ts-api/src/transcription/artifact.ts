import {
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";

export function createTranscriptUploader(client: S3Client, bucket: string) {
  return async (
    key: string,
    bytes: Buffer,
    sha256: string,
    signal: AbortSignal,
  ) => {
    if (
      !/^uploads\/[a-f0-9]{32}\/derived\/v1\/[a-f0-9]{32}\/transcript\.json$/.test(
        key,
      ) ||
      bytes.length < 1 ||
      bytes.length > 16_777_216 ||
      !/^[a-f0-9]{64}$/.test(sha256)
    )
      throw new Error("Invalid transcript artifact");
    const abortSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: bytes,
        ContentLength: bytes.length,
        ContentType: "application/json",
        ChecksumSHA256: Buffer.from(sha256, "hex").toString("base64"),
        Metadata: { sha256 },
      }),
      { abortSignal },
    );
    const head = await client.send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
      { abortSignal },
    );
    if (
      head.ContentLength !== bytes.length ||
      head.ContentType !== "application/json" ||
      head.Metadata?.sha256 !== sha256
    )
      throw new Error("Transcript artifact verification failed");
  };
}
