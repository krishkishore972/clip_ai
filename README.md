# Chorus Clip

A mobile-first video application with a TypeScript API, private uploads,
transcription and AI clip selection. The Next.js web starter remains separate.

**Last reviewed:** 2026-12-04. **Evidence:** [V] source/tests or explicitly
identified user confirmation; [U] unverified. This is not a production-readiness
claim.

## Active services

| Location                    | Purpose                                                                       |
| --------------------------- | ----------------------------------------------------------------------------- |
| [apps/ts-api](apps/ts-api/) | Express, Better Auth, Prisma/PostgreSQL, outbox dispatcher and BullMQ workers |
| [apps/llm](apps/llm/)       | Internal Groq curation and ranking service                                    |
| [apps/mobile](apps/mobile/) | Expo/React Native client; [mobile guide](apps/mobile/README.md)               |
| [apps/web](apps/web/)       | Retained Next.js starter, not yet a product editor                            |
| [packages](packages/)       | Shared UI and tooling                                                         |

[V] The Go implementation remains in `apps/api` for reference only. It is no
longer a pnpm/Turbo workspace and no active TypeScript contract generator or
test depends on it. Its [archived README](apps/api/README.md) is historical.
The legacy `dev:all` command and `scripts/dev-all.sh` launcher are retired.

## Current scope

[V] Better Auth and direct user ownership, bounded foreground multipart uploads
with progress/cancellation, validation/audio preparation, private Deepgram
transcript JSON, and automatic curation are implemented. Uploads intentionally
have no automatic retry, background transfer or resume.

[V] Curation uses bounded overlapping chunks, global word indexes and
deduplicated/ranked clip selections. It stores ranges, not rendered video.
Tests cover the integration with mocked providers. The user confirmed live
audio extraction and transcript storage; [U] live chunked selection quality and
complete crash/network recovery remain unverified.

[U] Persistent media browsing, private playback, candidate UI, editing, captions,
rendering and secure export downloads remain future work.

## Backend setup

Requirements: Node.js 24+, pnpm 11.25.0, PostgreSQL, Redis, private S3 storage,
and FFmpeg/FFprobe for media workers. Go is not needed for the active stack.

```bash
pnpm install --frozen-lockfile
```

Configure the ignored local environment files in `apps/ts-api` and `apps/llm`.
The [API example](apps/ts-api/.env.example) is partial: do not overwrite an
existing environment file with it. Keep database/auth/storage/provider secrets
server-side. Configure the same `CURATION_SERVICE_TOKEN` in both services;
the Groq credential belongs only to the LLM service.

The API defaults to port 8080 and the LLM service to 8090. Configure a
device-reachable API URL for mobile. Workers need an absolute private
`MEDIA_TEMP_DIR`; the development supervisor creates a default directory if
unset.

### Migrations

Use Prisma, not the historical Go migration CLI:

```bash
pnpm --filter ts-api exec prisma migrate status --config prisma7.config.ts
```

Only after approving the target and pending migrations:

```bash
pnpm --filter ts-api exec prisma migrate deploy --config prisma7.config.ts
```

Applied migrations are immutable. Never use application data for rollback
tests. Development migration approval does not authorize production changes.

## Development

```bash
# Web + LLM + TypeScript API, dispatcher and workers
pnpm dev

# TypeScript API/dispatcher/workers only; LLM must run separately
pnpm dev:ts-api
pnpm --filter llm dev
```

These are live commands: workers can consume existing queued work and incur
storage/provider charges. They do not start PostgreSQL, Redis or Expo.
No provider calls are needed for the offline tests.

The API is watched; workers require a restart after changes. Restart the LLM
service and curation worker together when changing their internal contract.
`GET /healthz` returns 204 for liveness, not full dependency readiness.

## Media preparation

[V] A combined worker downloads the original once, validates it, extracts the
selected audio track to 16 kHz mono PCM WAV, and records a private derivative.
Originals remain unchanged. Validation/preparation each expose owner-only status
to the current-upload mobile card; neither endpoint exposes storage locations.

The validation policy includes 2 GB/two-hour limits, required audio, up to
4096-by-2160 coded edges in either orientation, and codec/container allowlists.
Workers use concurrency one per process and two durable attempts. Curation has
explicit chunk/call/time budgets; retries currently repeat completed chunks.
There is no automatic backfill of existing ready/failed assets.

## Checks and generated contracts

```bash
pnpm --filter ts-api check-types
pnpm --filter ts-api test
pnpm --filter ts-api build
pnpm --filter llm check-types
pnpm --filter llm test
pnpm --filter llm build
```

Database/Redis integration cases need explicit disposable local test URLs
(`TS_API_MIGRATION_TEST_DATABASE_URL` and `TS_API_REDIS_TEST_URL`). Without them,
those cases skip. Never point them at application resources.

Contracts belong to their services:

- [Public API](apps/ts-api/openapi/openapi.json), generated from ts-api Zod schemas.
- [Curation](apps/llm/openapi/curation.json), generated from LLM Zod schemas.
- [Ranking](apps/llm/openapi/ranking.json), generated from LLM Zod schemas.

```bash
pnpm --filter ts-api gen:openapi
pnpm --filter llm gen:api
pnpm --filter llm gen:api:check
pnpm --filter llm gen:ranking
pnpm --filter llm gen:ranking:check
pnpm --filter mobile gen:api
```

Never hand-edit generated contracts or types. Mobile consumes the TypeScript
API contract; curation DTOs consume the LLM-owned contract. See
[AGENTS.md](AGENTS.md) for repository safety rules and implementation history.
