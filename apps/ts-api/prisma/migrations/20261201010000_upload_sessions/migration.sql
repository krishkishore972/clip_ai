BEGIN;

CREATE TABLE "upload_sessions" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "storage_bucket" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "s3_upload_id" TEXT NOT NULL,
    "original_filename" TEXT NOT NULL,
    "declared_content_type" TEXT NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "part_size_bytes" INTEGER NOT NULL,
    "candidate_count" INTEGER NOT NULL,
    "min_duration_ms" BIGINT NOT NULL,
    "max_duration_ms" BIGINT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'uploading',
    "claim_token" TEXT,
    "lease_until" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "upload_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "upload_sessions_identifiers_check" CHECK (
        btrim("id") <> ''
        AND btrim("user_id") <> ''
        AND btrim("storage_bucket") <> ''
        AND btrim("storage_key") <> ''
        AND btrim("s3_upload_id") <> ''
    ),
    CONSTRAINT "upload_sessions_filename_check" CHECK (
        octet_length("original_filename") BETWEEN 1 AND 255
        AND "original_filename" !~ '[[:cntrl:]]'
        AND position('/' IN "original_filename") = 0
        AND position(chr(92) IN "original_filename") = 0
    ),
    CONSTRAINT "upload_sessions_content_type_check" CHECK (
        ("declared_content_type" = 'video/mp4' AND lower("original_filename") LIKE '%.mp4')
        OR ("declared_content_type" = 'video/quicktime' AND lower("original_filename") LIKE '%.mov')
        OR ("declared_content_type" = 'video/webm' AND lower("original_filename") LIKE '%.webm')
    ),
    CONSTRAINT "upload_sessions_size_check" CHECK (
        "size_bytes" BETWEEN 1 AND 2000000000
    ),
    CONSTRAINT "upload_sessions_part_size_check" CHECK (
        "part_size_bytes" BETWEEN 5242880 AND 16777216
    ),
    CONSTRAINT "upload_sessions_preferences_check" CHECK (
        "candidate_count" BETWEEN 1 AND 5
        AND "min_duration_ms" >= 1
        AND "max_duration_ms" >= "min_duration_ms"
        AND "max_duration_ms" <= 60000
    ),
    CONSTRAINT "upload_sessions_status_check" CHECK (
        "status" IN ('uploading', 'completing', 'completed', 'aborting', 'aborted')
    ),
    CONSTRAINT "upload_sessions_expiry_check" CHECK (
        "expires_at" > "created_at"
    ),
    CONSTRAINT "upload_sessions_claim_check" CHECK (
        (
            "status" IN ('completing', 'aborting')
            AND "claim_token" IS NOT NULL
            AND btrim("claim_token") <> ''
            AND "lease_until" IS NOT NULL
            AND "lease_until" > "created_at"
        )
        OR (
            "status" NOT IN ('completing', 'aborting')
            AND "claim_token" IS NULL
            AND "lease_until" IS NULL
        )
    ),
    CONSTRAINT "upload_sessions_completion_check" CHECK (
        (
            "status" = 'completed'
            AND "completed_at" IS NOT NULL
            AND "completed_at" >= "created_at"
        )
        OR (
            "status" <> 'completed'
            AND "completed_at" IS NULL
        )
    )
);

CREATE UNIQUE INDEX "upload_sessions_storage_unique"
    ON "upload_sessions" ("storage_bucket", "storage_key");

CREATE INDEX "upload_sessions_owner_idx"
    ON "upload_sessions" ("user_id", "created_at" DESC);

CREATE INDEX "upload_sessions_recovery_idx"
    ON "upload_sessions" ("status", "lease_until");

CREATE INDEX "upload_sessions_expiry_idx"
    ON "upload_sessions" ("expires_at");

ALTER TABLE "upload_sessions"
    ADD CONSTRAINT "upload_sessions_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "user" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;

COMMIT;
