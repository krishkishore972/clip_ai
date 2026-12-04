# Chorus Clip mobile

Expo SDK 58 / React Native application for private video uploads and validation status, with Better Auth sign-in and branded Home, Upload and Account screens. The separate Next.js web starter is retained; this native client is the current product path.

**Last reviewed:** 2026-12-04. **Evidence:** [V] source/automated checks or explicitly identified user confirmation; [U] unverified behavior. This is a development slice, not a production-ready editor.

## What works

[V] Automated checks cover the Better Auth session client, authenticated request
headers and API client parsers. The active flow uses the TypeScript API:

```text
Better Auth sign-in → private multipart S3 upload → PostgreSQL/outbox
                    → dispatcher → BullMQ → combined media worker
                    → mobile validation/preparation status
```

Uploads show confirmed-part progress and support best-effort cancellation. They require the foreground; automatic upload retries, background transfer and resume are intentionally excluded. Validation status is read separately, so a failed status check does not turn a completed upload into an upload failure or start another upload.

[V] The current-upload preparation card reads separate preparation status.
The user confirmed live audio preparation and backend transcription storage.
[U] That is not verification of every native interaction or failure/recovery
case. A persistent asset library, transcript/candidate mobile views, projects,
rendered clips, editing, captions and export remain future work.

## Install and configure

Run commands below from the repository root unless stated otherwise. Use Node.js 24+ and the workspace's pnpm 11.25.0; do not install dependencies with npm or yarn.

```bash
pnpm install --frozen-lockfile
```

Create a local environment file from the [mobile example](.env.example) only if one does not already exist. Configure:

```dotenv
EXPO_PUBLIC_API_URL=http://YOUR_COMPUTER_LAN_IP:8080
```

- The API URL must point at the TypeScript API (`apps/ts-api`), which owns `/api/auth` and `/me`.
- The URL must be reachable from the phone. On a physical device, `localhost` points to the phone, not the API host.
- Keep the phone/computer on the same LAN and allow the required local-network/firewall access. Prefer HTTPS; native development builds may need explicit local HTTP configuration.
- Public environment values are bundled into the client. Never add AWS credentials, database/Redis URLs, Better Auth secrets, upload-signing secrets or upload tokens.
- Better Auth cookies are stored with `expo-secure-store`; sign-in creates the session, and every product request sends the stored cookie explicitly.
- Restart Expo after changing environment configuration.

## Start the backend and Expo

Configure the TypeScript API and LLM service using the
[root backend guide](../../README.md#backend-setup). The active backend uses
Prisma migrations and Better Auth sessions, not the historical Go/Clerk setup.
Verify migration state for the intended environment before starting work.

From the repository root:

```bash
# API, dispatcher and workers; start LLM separately in another terminal
pnpm dev:ts-api
pnpm --filter llm dev
```

These services may consume existing queued work and incur storage and model
charges. They are not started by Expo; do not point them at unintended resources.

Start the native client from the repository root:

```bash
pnpm --filter mobile start --go --lan --clear
```

Open the QR code in an SDK 58-compatible Expo Go client. For a configured development build instead, use the appropriate Expo launch target; native modules not included in Expo Go require a development build. See the [Expo CLI guide](https://docs.expo.dev/more/expo-cli/) and [SDK 58 reference](https://docs.expo.dev/versions/v58.0.0/).

An Expo tunnel only exposes the bundler; it does not automatically expose the local API. The API needs its own reachable address. For this first test, prefer the shared LAN setup.

## Manual smoke test

1. Sign in and open Upload.
2. Choose a small known-good MP4 with H.264 video and AAC audio.
3. Tap **Upload video** and keep the app foregrounded until finalization finishes.
4. Confirm **Upload complete**, then the separate validation card.
5. Expect **Waiting for validation → Validating video → Validation passed**. A fast task may finish between polls, so intermediate states can be skipped visually.
6. Check the worker terminal for `MEDIA_READY`, the matching asset ID and its attempt count.
7. After upload completes, background/return to the app or temporarily disconnect the network. Confirm that checks pause/resume or show a safe status-read error without reuploading.

The current status card polls sequentially, approximately sixty seconds after each settled nonterminal check, only while focused and foregrounded. It stops automatic polling at ready/rejected/failed states or an authentication failure. **Check status** reads state only; it does not retry validation or reupload media.

Keep the upload screen mounted during observation: the current completed asset ID is component state, not a persistent asset library. Selecting another video or remounting the screen does not restore the previous card.

If testing upload cancellation, use a disposable test video and remember that cleanup is best-effort. Do not interpret cancellation as proof that all remote parts were removed; the bucket's incomplete-upload lifecycle rule is the backstop.

## Preparation

After validation passes, the current-upload screen reads separate preparation
state. New uploads prepare automatically. The card only reads status: it cannot
start preparation, reset attempts or retry failed work. Errors never repeat or
undo the upload.

See the [backend preparation setup](../../README.md#media-preparation). It uses
the combined TypeScript worker, dispatcher and FFmpeg/FFprobe. Migration and
environment approval remain separate from starting the native client.

Preparation produces an internal 16 kHz mono PCM WAV for transcription. It does not create a playback file or expose a media URL. Original media remains unchanged.

## Checks and contracts

From the repository root:

```bash
pnpm --filter mobile test:uploads
pnpm --filter mobile test:design-system
pnpm --filter mobile check-types
pnpm --filter mobile lint
```

[V] These suites cover offline upload/client/poller behavior, API type drift, design-system/asset invariants and static checks. They do not replace live device, authentication, S3 or worker-recovery testing.

The [TypeScript API contract](../ts-api/openapi/openapi.json) is the source for the [generated API types](src/lib/api/generated.ts). After a contract change:

```bash
pnpm --filter mobile gen:api
node apps/mobile/scripts/generate-api-types.mjs --check
```

Do not hand-edit generated types. Backend routes and middleware remain responsible for authorization and authoritative media validation.

## Source map

- [Routes](src/app/): Expo Router Home, Upload, Account and root layout.
- [Design system](src/design-system/): semantic tokens, native fonts and UI wrappers.
- [API client](src/lib/api/): authenticated control requests and defensive status parsing.
- [Upload helpers](src/lib/uploads/): native file access, sequential upload engine, status polling and safe copy.
- [UI components](components/ui/): provider, button and progress primitives, including platform-specific provider implementations.
- [Metro configuration](metro.config.js): NativeWind and asset-registry compatibility wiring; its helpers are runtime dependencies, not unused scripts.

The native flow is the verified target. The existing Expo web provider/configuration is preserved; it is not proof of a fully verified browser upload flow. The root Next.js app is separate and also remains in the repository.
