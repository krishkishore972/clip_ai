BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Match the existing transcript ceiling while keeping each LLM request bounded
-- independently. Full-transcript indexes are not chunk-local indexes.
ALTER TABLE "media_curation_jobs"
    DROP CONSTRAINT "media_curation_jobs_snapshot",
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
                AND transcript_word_count BETWEEN 0 AND 200000
            AND source_duration_ms IS NOT NULL
                AND source_duration_ms BETWEEN 1 AND 7200000
        )
    );

ALTER TABLE "media_curation_candidates"
    DROP CONSTRAINT "media_curation_candidates_word_bounds",
    ADD CONSTRAINT "media_curation_candidates_word_bounds" CHECK (
        start_word_index BETWEEN 0 AND 199999
        AND end_word_index_exclusive > start_word_index
        AND end_word_index_exclusive <= 200000
    );

COMMIT;
