import {
  UploadStorageError,
  type CompletionPart,
  type MultipartObject,
  type ObjectMetadata,
  type StoragePart,
} from "../../src/upload/s3-storage.js";

// Metadata-only storage double. Never sends bytes or requests to AWS.
export class FakeUploadStorage {
  readonly uploads = new Map<
    string,
    { id: string; contentType: string; parts: StoragePart[] }
  >();
  readonly objects = new Map<string, ObjectMetadata>();
  readonly calls: string[] = [];
  completeThenThrow = false;
  wrongHead = false;
  failAbort = false;
  failList = false;
  now = () => new Date();

  async begin(key: string, contentType: string, signal: AbortSignal) {
    signal.throwIfAborted();
    this.calls.push("begin");
    const id = `s3-${this.uploads.size}`;
    this.uploads.set(key, { id, contentType, parts: [] });
    return id;
  }
  async signPart(
    object: MultipartObject,
    partNumber: number,
    ttl: number,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    this.calls.push("sign");
    const date = this.now()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}/, "");
    return `https://private.example.invalid/${object.key}?partNumber=${partNumber}&X-Amz-Date=${date}&X-Amz-Expires=${ttl}`;
  }
  async listParts(object: MultipartObject, signal: AbortSignal) {
    signal.throwIfAborted();
    this.calls.push("list");
    if (this.failList) throw new UploadStorageError("unavailable");
    const upload = this.uploads.get(object.key);
    if (!upload || upload.id !== object.s3UploadId)
      throw new UploadStorageError("upload_missing");
    return structuredClone(upload.parts);
  }
  async complete(
    object: MultipartObject,
    _parts: CompletionPart[],
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    this.calls.push("complete");
    const upload = this.uploads.get(object.key);
    if (!upload) throw new UploadStorageError("upload_missing");
    this.objects.set(object.key, {
      sizeBytes: upload.parts.reduce((sum, part) => sum + part.sizeBytes, 0),
      contentType: upload.contentType,
    });
    this.uploads.delete(object.key);
    if (this.completeThenThrow) throw new UploadStorageError("unavailable");
  }
  async abort(object: MultipartObject, signal: AbortSignal) {
    signal.throwIfAborted();
    this.calls.push("abort");
    if (this.failAbort) throw new UploadStorageError("unavailable");
    this.uploads.delete(object.key);
  }
  async head(key: string, signal: AbortSignal) {
    signal.throwIfAborted();
    this.calls.push("head");
    const object = this.objects.get(key);
    if (!object) throw new UploadStorageError("object_missing");
    return { ...object, sizeBytes: object.sizeBytes + Number(this.wrongHead) };
  }
}
