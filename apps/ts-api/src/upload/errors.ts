export type UploadErrorCode =
  | "invalid_upload"
  | "upload_not_found"
  | "upload_conflict"
  | "file_too_large"
  | "upload_unavailable";

export class UploadError extends Error {
  constructor(readonly code: UploadErrorCode) {
    super(
      {
        invalid_upload: "Invalid upload request.",
        upload_not_found: "Upload not found.",
        upload_conflict:
          "Upload state conflicts with this operation. Check its status before retrying.",
        file_too_large: "The file exceeds the upload size limit.",
        upload_unavailable:
          "Upload service is temporarily unavailable. The previous operation may have succeeded.",
      }[code],
    );
  }
}
