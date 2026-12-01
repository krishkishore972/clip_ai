-- Initial schema for an EMPTY database, not an upgrade of the Goose database.
-- CHECK constraints below are maintained in SQL: Prisma cannot represent them.
BEGIN;

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "media_assets" (
    "id" TEXT NOT NULL,
    "storage_bucket" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "original_filename" TEXT,
    "declared_content_type" TEXT NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'uploaded_unvalidated',
    "duration_ms" BIGINT,
    "width" INTEGER,
    "height" INTEGER,
    "fps_num" INTEGER,
    "fps_den" INTEGER,
    "video_codec" TEXT,
    "audio_codec" TEXT,
    "failure_code" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "validated_at" TIMESTAMPTZ(6),
    "user_id" TEXT NOT NULL,
    "validation_attempts" INTEGER NOT NULL DEFAULT 0,
    "validation_claim_token" TEXT,
    "validation_lease_until" TIMESTAMPTZ(6),
    "probed_metadata" JSONB,

    CONSTRAINT "media_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_curation_candidates" (
    "id" TEXT NOT NULL,
    "asset_id" TEXT NOT NULL,
    "candidate_index" INTEGER NOT NULL,
    "start_word_index" INTEGER NOT NULL,
    "end_word_index_exclusive" INTEGER NOT NULL,
    "start_ms" BIGINT NOT NULL,
    "end_ms" BIGINT NOT NULL,
    "title" TEXT NOT NULL,
    "hook" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_curation_candidates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_curation_jobs" (
    "asset_id" TEXT NOT NULL,
    "candidate_count" INTEGER NOT NULL,
    "min_duration_ms" BIGINT NOT NULL,
    "max_duration_ms" BIGINT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claim_token" TEXT,
    "lease_until" TIMESTAMPTZ(6),
    "failure_code" TEXT,
    "recovery_generation" BIGINT NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "transcript_bucket" TEXT,
    "transcript_key" TEXT,
    "transcript_sha256" TEXT,
    "transcript_size_bytes" BIGINT,
    "transcript_word_count" INTEGER,
    "source_duration_ms" BIGINT,
    "model" TEXT NOT NULL DEFAULT 'openai/gpt-oss-120b',
    "prompt_version" TEXT NOT NULL DEFAULT 'v1',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "media_curation_jobs_pkey" PRIMARY KEY ("asset_id")
);

-- CreateTable
CREATE TABLE "media_preparations" (
    "asset_id" TEXT NOT NULL,
    "pipeline_version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "failure_code" TEXT,
    "claim_token" TEXT,
    "lease_until" TIMESTAMPTZ(6),
    "output_id" TEXT,
    "storage_bucket" TEXT,
    "audio_key" TEXT,
    "audio_sha256" TEXT,
    "source_sha256" TEXT,
    "audio_size_bytes" BIGINT,
    "audio_start_ms" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "prepared_at" TIMESTAMPTZ(6),

    CONSTRAINT "media_preparations_pkey" PRIMARY KEY ("asset_id")
);

-- CreateTable
CREATE TABLE "media_transcript_files" (
    "asset_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "requested_language" TEXT NOT NULL,
    "storage_bucket" TEXT NOT NULL,
    "audio_key" TEXT NOT NULL,
    "audio_sha256" TEXT NOT NULL,
    "audio_size_bytes" BIGINT NOT NULL,
    "audio_start_ms" BIGINT NOT NULL,
    "source_duration_ms" BIGINT NOT NULL,
    "claim_token" TEXT,
    "output_id" TEXT,
    "lease_until" TIMESTAMPTZ(6),
    "failure_code" TEXT,
    "transcript_key" TEXT,
    "transcript_sha256" TEXT,
    "transcript_size_bytes" BIGINT,
    "word_count" INTEGER,
    "duration_ms" BIGINT,
    "model" TEXT,
    "recovery_generation" BIGINT NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "media_transcript_files_pkey" PRIMARY KEY ("asset_id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" TEXT NOT NULL,
    "asset_id" TEXT NOT NULL,
    "task_type" TEXT NOT NULL,
    "queue_name" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "dispatch_attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error_code" TEXT,
    "dispatched_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "image" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "session" (
    "id" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "token" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "userId" TEXT NOT NULL,

    CONSTRAINT "session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "account" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "idToken" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "refreshTokenExpiresAt" TIMESTAMP(3),
    "scope" TEXT,
    "password" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "verification" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "verification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "media_assets_user_id_idx" ON "media_assets"("user_id");

-- CreateIndex
CREATE INDEX "media_assets_validation_expiry_idx" ON "media_assets"("validation_lease_until", "id") WHERE (status = 'validating'::text);

-- CreateIndex
CREATE UNIQUE INDEX "media_assets_storage_unique" ON "media_assets"("storage_bucket", "storage_key");

-- CreateIndex
CREATE UNIQUE INDEX "media_curation_candidates_order" ON "media_curation_candidates"("asset_id", "candidate_index");

-- CreateIndex
CREATE UNIQUE INDEX "media_curation_candidates_range" ON "media_curation_candidates"("asset_id", "start_word_index", "end_word_index_exclusive");

-- CreateIndex
CREATE INDEX "media_curation_jobs_expired_idx" ON "media_curation_jobs"("lease_until", "asset_id") WHERE (status = 'running'::text);

-- CreateIndex
CREATE INDEX "media_curation_jobs_pending_idx" ON "media_curation_jobs"("next_attempt_at", "asset_id") WHERE ((status = 'pending'::text) AND (transcript_sha256 IS NOT NULL));

-- CreateIndex
CREATE INDEX "media_preparations_expired_idx" ON "media_preparations"("lease_until", "asset_id") WHERE (status = 'preparing'::text);

-- CreateIndex
CREATE INDEX "media_transcript_files_recovery_idx" ON "media_transcript_files"("updated_at", "asset_id") WHERE (status = ANY (ARRAY['pending'::text, 'transcribing'::text]));

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_dedupe_key_key" ON "outbox_events"("dedupe_key");

-- CreateIndex
CREATE INDEX "outbox_events_pending_idx" ON "outbox_events"("next_attempt_at", "created_at", "id") WHERE (dispatched_at IS NULL);

-- CreateIndex
CREATE INDEX "outbox_events_preparation_asset_idx" ON "outbox_events"("asset_id", "created_at" DESC, "id" DESC) WHERE ((task_type = 'media:prepare'::text) AND (queue_name = 'preparation'::text));

-- CreateIndex
CREATE INDEX "outbox_events_process_asset_idx" ON "outbox_events"("asset_id", "created_at" DESC, "id" DESC) WHERE ((task_type = 'media:process'::text) AND (queue_name = 'processing'::text));

-- CreateIndex
CREATE UNIQUE INDEX "user_email_key" ON "user"("email");

-- CreateIndex
CREATE INDEX "session_userId_idx" ON "session"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "session_token_key" ON "session"("token");

-- CreateIndex
CREATE INDEX "account_userId_idx" ON "account"("userId");

-- CreateIndex
CREATE INDEX "verification_identifier_idx" ON "verification"("identifier");

-- AddForeignKey
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "media_curation_candidates" ADD CONSTRAINT "media_curation_candidates_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "media_curation_jobs"("asset_id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "media_curation_jobs" ADD CONSTRAINT "media_curation_jobs_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "media_assets"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "media_preparations" ADD CONSTRAINT "media_preparations_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "media_assets"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "media_transcript_files" ADD CONSTRAINT "media_transcript_files_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "media_assets"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "media_assets"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "session" ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account" ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Original assets: ownership, identifiers and verified metadata.
ALTER TABLE "media_assets"
    ADD CONSTRAINT "media_assets_nonblank_fields" CHECK (
        btrim(id) <> ''
        AND btrim(user_id) <> ''
        AND btrim(storage_bucket) <> ''
        AND btrim(storage_key) <> ''
        AND btrim(declared_content_type) <> ''
    ),
    ADD CONSTRAINT "media_assets_positive_size" CHECK (size_bytes > 0),
    ADD CONSTRAINT "media_assets_status" CHECK (
        status IN (
            'uploaded_unvalidated', 'validating', 'ready',
            'rejected', 'validation_failed'
        )
    ),
    ADD CONSTRAINT "media_assets_positive_metadata" CHECK (
        (duration_ms IS NULL OR duration_ms > 0)
        AND (width IS NULL OR width > 0)
        AND (height IS NULL OR height > 0)
        AND (video_codec IS NULL OR btrim(video_codec) <> '')
        AND (audio_codec IS NULL OR btrim(audio_codec) <> '')
    ),
    ADD CONSTRAINT "media_assets_fps" CHECK (
        (fps_num IS NULL AND fps_den IS NULL)
        OR (
            fps_num IS NOT NULL AND fps_num > 0
            AND fps_den IS NOT NULL AND fps_den > 0
        )
    ),
    ADD CONSTRAINT "media_assets_ready_metadata" CHECK (
        status <> 'ready'
        OR (
            validated_at IS NOT NULL
            AND duration_ms IS NOT NULL
            AND width IS NOT NULL
            AND height IS NOT NULL
            AND fps_num IS NOT NULL
            AND fps_den IS NOT NULL
            AND video_codec IS NOT NULL
        )
    ),
    ADD CONSTRAINT "media_assets_validation_attempts" CHECK (
        validation_attempts BETWEEN 0 AND 4
    ),
    ADD CONSTRAINT "media_assets_validation_claim" CHECK (
        (validation_claim_token IS NULL) = (validation_lease_until IS NULL)
        AND (
            validation_claim_token IS NULL
            OR (btrim(validation_claim_token) <> '' AND status = 'validating')
        )
    ),
    ADD CONSTRAINT "media_assets_probe_object" CHECK (
        probed_metadata IS NULL OR jsonb_typeof(probed_metadata) = 'object'
    );

-- Outbox delivery attempts are separate from worker execution attempts.
ALTER TABLE "outbox_events"
    ADD CONSTRAINT "outbox_events_nonblank_fields" CHECK (
        btrim(id) <> ''
        AND btrim(task_type) <> ''
        AND btrim(queue_name) <> ''
        AND btrim(dedupe_key) <> ''
    ),
    ADD CONSTRAINT "outbox_events_payload_object" CHECK (
        jsonb_typeof(payload) = 'object'
    ),
    ADD CONSTRAINT "outbox_events_attempts" CHECK (dispatch_attempts >= 0);

-- Audio preparation: incomplete results cannot be published as ready.
ALTER TABLE "media_preparations"
    ADD CONSTRAINT "media_preparations_version" CHECK (pipeline_version = 1),
    ADD CONSTRAINT "media_preparations_status" CHECK (
        status IN ('pending', 'preparing', 'ready', 'failed')
    ),
    ADD CONSTRAINT "media_preparations_attempts" CHECK (attempts BETWEEN 0 AND 2),
    ADD CONSTRAINT "media_preparations_safe_fields" CHECK (
        (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{0,63}$')
        AND (claim_token IS NULL OR btrim(claim_token) <> '')
        AND (output_id IS NULL OR output_id ~ '^[0-9a-f]{32}$')
    ),
    ADD CONSTRAINT "media_preparations_claim" CHECK (
        (status = 'preparing') = (claim_token IS NOT NULL)
        AND (claim_token IS NULL) = (lease_until IS NULL)
        AND (claim_token IS NULL) = (output_id IS NULL)
        AND (claim_token IS NULL OR attempts > 0)
    ),
    ADD CONSTRAINT "media_preparations_result" CHECK (
        CASE WHEN status = 'ready' THEN
            prepared_at IS NOT NULL
            AND storage_bucket IS NOT NULL AND btrim(storage_bucket) <> ''
            AND audio_key IS NOT NULL AND btrim(audio_key) <> ''
            AND audio_sha256 IS NOT NULL AND audio_sha256 ~ '^[0-9a-f]{64}$'
            AND source_sha256 IS NOT NULL AND source_sha256 ~ '^[0-9a-f]{64}$'
            AND audio_size_bytes IS NOT NULL
                AND audio_size_bytes BETWEEN 1 AND 240000000
            AND audio_start_ms IS NOT NULL
                AND audio_start_ms BETWEEN -86400000 AND 86400000
            AND attempts > 0
            AND failure_code IS NULL
        ELSE
            prepared_at IS NULL
            AND storage_bucket IS NULL
            AND audio_key IS NULL
            AND audio_sha256 IS NULL
            AND source_sha256 IS NULL
            AND audio_size_bytes IS NULL
            AND audio_start_ms IS NULL
        END
    ),
    ADD CONSTRAINT "media_preparations_failure" CHECK (
        (status = 'failed' AND failure_code IS NOT NULL)
        OR status = 'pending'
        OR (status IN ('preparing', 'ready') AND failure_code IS NULL)
    );

-- Transcription input snapshots bind the exact private audio artifact.
ALTER TABLE "media_transcript_files"
    ADD CONSTRAINT "media_transcript_files_status" CHECK (
        status IN ('pending', 'transcribing', 'ready', 'failed')
    ),
    ADD CONSTRAINT "media_transcript_files_attempts" CHECK (attempts BETWEEN 0 AND 2),
    ADD CONSTRAINT "media_transcript_files_language" CHECK (
        requested_language IN ('multi', 'te', 'hi', 'en', 'ta', 'kn', 'ml')
    ),
    ADD CONSTRAINT "media_transcript_files_input" CHECK (
        btrim(storage_bucket) <> ''
        AND btrim(audio_key) <> ''
        AND audio_sha256 ~ '^[0-9a-f]{64}$'
        AND audio_size_bytes BETWEEN 1 AND 240000000
        AND audio_start_ms BETWEEN -86400000 AND 86400000
        AND source_duration_ms BETWEEN 1 AND 7200000
    ),
    ADD CONSTRAINT "media_transcript_files_safe_fields" CHECK (
        (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{0,63}$')
        AND recovery_generation >= 0
    ),
    ADD CONSTRAINT "media_transcript_files_claim" CHECK (
        (status = 'transcribing') = (claim_token IS NOT NULL)
        AND (claim_token IS NULL) = (lease_until IS NULL)
        AND (claim_token IS NULL) = (output_id IS NULL)
        AND (
            claim_token IS NULL
            OR (
                btrim(claim_token) <> ''
                AND btrim(output_id) <> ''
                AND output_id <> claim_token
                AND attempts > 0
            )
        )
    ),
    ADD CONSTRAINT "media_transcript_files_result" CHECK (
        CASE WHEN status = 'ready' THEN
            completed_at IS NOT NULL
            AND transcript_key IS NOT NULL AND btrim(transcript_key) <> ''
            AND transcript_sha256 IS NOT NULL
                AND transcript_sha256 ~ '^[0-9a-f]{64}$'
            AND transcript_size_bytes IS NOT NULL
                AND transcript_size_bytes BETWEEN 1 AND 16777216
            AND word_count IS NOT NULL AND word_count BETWEEN 0 AND 200000
            AND duration_ms IS NOT NULL AND duration_ms BETWEEN 1 AND 86400000
            AND model IS NOT NULL AND btrim(model) <> ''
            AND attempts > 0
            AND failure_code IS NULL
        ELSE
            completed_at IS NULL
            AND transcript_key IS NULL
            AND transcript_sha256 IS NULL
            AND transcript_size_bytes IS NULL
            AND word_count IS NULL
            AND duration_ms IS NULL
            AND model IS NULL
        END
    ),
    ADD CONSTRAINT "media_transcript_files_failure" CHECK (
        (status = 'failed' AND failure_code IS NOT NULL)
        OR status = 'pending'
        OR (status IN ('transcribing', 'ready') AND failure_code IS NULL)
    );

-- Curation preferences and all-or-nothing transcript snapshots.
ALTER TABLE "media_curation_jobs"
    ADD CONSTRAINT "media_curation_jobs_preferences" CHECK (
        candidate_count BETWEEN 1 AND 5
        AND min_duration_ms BETWEEN 1 AND 60000
        AND max_duration_ms BETWEEN min_duration_ms AND 60000
    ),
    ADD CONSTRAINT "media_curation_jobs_status" CHECK (
        status IN ('pending', 'running', 'ready', 'failed')
    ),
    ADD CONSTRAINT "media_curation_jobs_counters" CHECK (
        attempts >= 0 AND recovery_generation >= 0
    ),
    ADD CONSTRAINT "media_curation_jobs_safe_fields" CHECK (
        (claim_token IS NULL OR btrim(claim_token) <> '')
        AND (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{0,63}$')
        AND btrim(model) <> ''
        AND char_length(model) <= 128
        AND prompt_version ~ '^v[1-9][0-9]{0,8}$'
    ),
    ADD CONSTRAINT "media_curation_jobs_snapshot" CHECK (
        (
            transcript_bucket IS NULL
            AND transcript_key IS NULL
            AND transcript_sha256 IS NULL
            AND transcript_size_bytes IS NULL
            AND transcript_word_count IS NULL
            AND source_duration_ms IS NULL
        )
        OR (
            transcript_bucket IS NOT NULL AND btrim(transcript_bucket) <> ''
            AND transcript_key IS NOT NULL AND btrim(transcript_key) <> ''
            AND transcript_sha256 IS NOT NULL
                AND transcript_sha256 ~ '^[0-9a-f]{64}$'
            AND transcript_size_bytes IS NOT NULL
                AND transcript_size_bytes BETWEEN 1 AND 16777216
            AND transcript_word_count IS NOT NULL
                AND transcript_word_count BETWEEN 0 AND 12000
            AND source_duration_ms IS NOT NULL
                AND source_duration_ms BETWEEN 1 AND 7200000
        )
    ),
    ADD CONSTRAINT "media_curation_jobs_claim" CHECK (
        (status = 'running') = (claim_token IS NOT NULL)
        AND (claim_token IS NULL) = (lease_until IS NULL)
        AND (
            status <> 'running'
            OR (
                attempts > 0
                AND started_at IS NOT NULL
                AND transcript_sha256 IS NOT NULL
            )
        )
    ),
    ADD CONSTRAINT "media_curation_jobs_completion" CHECK (
        (status IN ('ready', 'failed')) = (completed_at IS NOT NULL)
        AND (
            status <> 'ready'
            OR (
                attempts > 0
                AND started_at IS NOT NULL
                AND transcript_sha256 IS NOT NULL
            )
        )
    ),
    ADD CONSTRAINT "media_curation_jobs_failure" CHECK (
        (status = 'failed' AND failure_code IS NOT NULL)
        OR status = 'pending'
        OR (status IN ('running', 'ready') AND failure_code IS NULL)
    );

-- Half-open candidate ranges. Parent-specific count/duration/source bounds
-- still require transactional application validation; CHECK cannot join tables.
ALTER TABLE "media_curation_candidates"
    ADD CONSTRAINT "media_curation_candidates_id" CHECK (
        id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'
    ),
    ADD CONSTRAINT "media_curation_candidates_order_bounds" CHECK (
        candidate_index BETWEEN 0 AND 4
    ),
    ADD CONSTRAINT "media_curation_candidates_word_bounds" CHECK (
        start_word_index BETWEEN 0 AND 11999
        AND end_word_index_exclusive > start_word_index
        AND end_word_index_exclusive <= 12000
    ),
    ADD CONSTRAINT "media_curation_candidates_time_bounds" CHECK (
        start_ms BETWEEN 0 AND 7199999
        AND end_ms > start_ms
        AND end_ms <= 7200000
        AND end_ms - start_ms <= 60000
    ),
    ADD CONSTRAINT "media_curation_candidates_text" CHECK (
        btrim(title) <> '' AND char_length(title) <= 1000
        AND btrim(hook) <> '' AND char_length(hook) <= 1000
        AND btrim(reason) <> '' AND char_length(reason) <= 1000
    );

COMMIT;
