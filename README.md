# Mokelay Server

Mokelay public API service. It owns Mokelay orchestration execution and the PostgreSQL/Drizzle schema that used to live in `mokelay-website`.

## Built-in App Assets

Built-in app resources live under `server/assets/{app}/pages`, `apis`, and `layouts`.
The existing Mokelay resources are in `server/assets/mokelay`; built-in API fragments
live in `{app}/apis/fragment`. `server/assets/mokelay-schema` remains a temporary
exception for shared AI DSL schemas. The route `/api/{app}/{uuid}` selects the matching application directory.
Built-in Fragments stay in that application; only `mokelay` retains the existing
R2/database fallback and `mokelay-apis` R2 prefix. Pages are discovered across applications
and retain globally unique UUIDs. Asset list/read responses include `assetApp`.

The server requires the matching `mokelay-server-core` loader for these paths. In the
workspace, run `npm run sync:server-core` before verification. Deployments must use a
core release containing this loader change together with the reorganized assets.

## API

- `GET|POST /api/{app}/{API_JSON_UUID}` (platform `mokelay`, Lark `lark` including the reimbursement example)
- `GET /api/database/schema`
- `POST /api/mokelay/analyze-data-source`
- `POST /api/mokelay/ai-generate-dsl`
- `POST /api/mokelay/ai-translate`

Auth-like flows such as register, login, current user, and logout are exposed through Mokelay orchestration JSON definitions under `server/assets/mokelay/apis` and use the internal signed `mokelay_orchestration_session` HTTP-only cookie. Runtime loading checks local server assets first, then Cloudflare R2, then published records in the `apis` table. See `docs/auth-json-apis.md` for the generated interface documentation. In production, set `COOKIE_DOMAIN=.mokelay.com` so `www.mokelay.com` can call `api.mokelay.com` with credentials.

OAuth login and signup also use Mokelay orchestration JSON definitions. The public entrypoints are `GET /api/mokelay/oauth_google_start`, `GET /api/mokelay/oauth_google_callback`, `GET /api/mokelay/oauth_github_start`, and `GET /api/mokelay/oauth_github_callback`. Set `OAUTH_CALLBACK_BASE_URL` to the public API origin, for example `https://api.mokelay.com`.

Pages and API Builder outputs are exposed through Mokelay orchestration JSON definitions under `server/assets/mokelay/apis`, Cloudflare R2 object keys under `mokelay-apis/*.json`, or published `apis` table records. See `docs/api-json-schema.md` for the full API JSON schema and `docs/orchestration-blocks.md` for block configuration. Database blocks read connections from `${datasource}_DATABASE_URL`, based on each block's `inputs.datasource`.

Read public database table metadata with `GET /api/database/schema`. The response is `{ "tables": [{ "name": "users", "columns": [{ "name": "id", "type": "uuid", "dataType": "uuid" }] }] }`.

`POST /api/mokelay/analyze-data-source` recognizes data sources from an image or text through the generic OpenAI JSON block. Send image files as multipart data in the `image` field as JPEG, PNG, or WebP up to 10MB:

```bash
curl --cacert "${LARK_DEV_TLS_CERT:-$HOME/.local/share/mokelay/lark-dev/localhost.crt}" -X POST https://127.0.0.1:8787/api/mokelay/analyze-data-source \
  -F "image=@./source.png"
```

Send text as JSON with a non-empty `userInput` field:

```bash
curl --cacert "${LARK_DEV_TLS_CERT:-$HOME/.local/share/mokelay/lark-dev/localhost.crt}" -X POST https://127.0.0.1:8787/api/mokelay/analyze-data-source \
  -H "Content-Type: application/json" \
  -d '{ "userInput": "GET https://api.mokelay.com/api/mokelay/me?debug=true" }'
```

When the input contains JSON data, `data` is `{ "type": "JSON", "rawData": ... }`. When it contains API information, `data` is `{ "type": "API", "domain": "...", "path": "...", "method": "...", "headerData": [], "bodyData": [], "queryData": [] }`. Unrecognized input returns `{ "type": "UNKNOWN" }`.

`POST /api/mokelay/ai-generate-dsl` generates Mokelay page DSL, API DSL, and capability upgrade specifications from a requirement document. See `docs/ai-dsl-generation.md` for the response contract.

```bash
curl --cacert "${LARK_DEV_TLS_CERT:-$HOME/.local/share/mokelay/lark-dev/localhost.crt}" -X POST https://127.0.0.1:8787/api/mokelay/ai-generate-dsl \
  -H "Content-Type: application/json" \
  -d '{ "requirementDocument": "客户管理：需要客户列表、创建客户、删除客户，删除前需要确认。" }'
```

`POST /api/mokelay/ai-translate` translates an ordered string array:

```bash
curl --cacert "${LARK_DEV_TLS_CERT:-$HOME/.local/share/mokelay/lark-dev/localhost.crt}" -X POST https://127.0.0.1:8787/api/mokelay/ai-translate \
  -H "Content-Type: application/json" \
  -d '{ "texts": ["Hello", "Welcome, {{name}}"], "sourceLanguage": "English", "targetLanguage": "中文" }'
```

The response data is `{ "translations": ["你好", "欢迎，{{name}}"] }` and preserves the input order.

## Local Development

```bash
npm install
test -f .env || cp .env.example .env
# Configure the platform and complete the one-time local setup below.
npm run dev
```

Follow [Lark development](#lark-development) to provision MySQL and local keys before the first launch. The dev server listens on `https://127.0.0.1:8787`. Mokelay orchestration JSON examples use `Mokelay_DATABASE_URL`.

## Mokelay API JSON on R2

Runtime loading checks `server/assets/mokelay/apis` and Nitro server assets first, then Cloudflare R2 when all R2 environment variables are configured, then published rows in the `apis` table. R2 object keys use `mokelay-apis/{API_JSON_UUID}.json` by default.

Required R2 environment variables:

```env
CLOUDFLARE_R2_ACCOUNT_ID=your-cloudflare-account-id
CLOUDFLARE_R2_ACCESS_KEY_ID=your-r2-access-key-id
CLOUDFLARE_R2_SECRET_ACCESS_KEY=your-r2-secret-access-key
MOKELAY_APIS_R2_BUCKET=your-r2-bucket
MOKELAY_APIS_R2_PREFIX=mokelay-apis
```

`CLOUDFLARE_R2_ENDPOINT` is optional. When omitted, the server uses `https://<CLOUDFLARE_R2_ACCOUNT_ID>.r2.cloudflarestorage.com`.

Sync the repo JSON files to R2 after editing them:

```bash
npm run sync:mokelay-apis:r2
```

The sync command automatically loads `.env` from the `mokelay-server` directory.

The runtime token needs Cloudflare R2 Object Read permission for fallback loading and Object Write permission when API builder users publish APIs. The sync command also needs Object Read & Write permission.

## Database

```bash
npm run db:generate
npm run db:migrate
```

Production should use the existing Mokelay database URL so user records and migrations are preserved.

## Deployment

Deploy to Vercel and bind `api.mokelay.com`.

Required environment variables:

```env
NODE_ENV=production
Mokelay_DATABASE_URL=your-production-postgres-url
SESSION_SECRET=use-a-strong-random-string-at-least-32-chars
COOKIE_DOMAIN=.mokelay.com
CORS_ORIGINS=https://www.mokelay.com,https://mokelay.com,https://editor.mokelay.com
OPENAI_API_KEY=your-openai-api-key
OPENAI_MODEL=gpt-4.1-mini
OAUTH_CALLBACK_BASE_URL=https://api.mokelay.com
OAUTH_APP_BASE_URL=https://www.mokelay.com
OAUTH_GOOGLE_CLIENT_ID=your-google-oauth-client-id
OAUTH_GOOGLE_CLIENT_SECRET=your-google-oauth-client-secret
OAUTH_GITHUB_CLIENT_ID=your-github-oauth-client-id
OAUTH_GITHUB_CLIENT_SECRET=your-github-oauth-client-secret
CLOUDFLARE_R2_ACCOUNT_ID=your-cloudflare-account-id
CLOUDFLARE_R2_ACCESS_KEY_ID=your-r2-access-key-id
CLOUDFLARE_R2_SECRET_ACCESS_KEY=your-r2-secret-access-key
MOKELAY_APIS_R2_BUCKET=your-r2-bucket
MOKELAY_APIS_R2_PREFIX=mokelay-apis
```

Before production signups, run migrations against the production database:

```bash
Mokelay_DATABASE_URL="your-production-postgres-url" npm run db:migrate
```

## Verification

```bash
npm run typecheck
npm run test
npm run build
```

## Lark development

Run `npm run dev` from `mokelay-workspace` for all clients. In this repository the same command starts one loopback HTTPS Nitro Web process serving the platform and Lark, plus an independent Node Worker and local providers. The existing `dev:lark` command is an alias. Run only one launcher.

Lark HTTP routes use the filename of the published API without `.json`. For example, `server/assets/lark/apis/tasks_task_list.json` has `uuid: "tasks_task_list"` and accepts `GET /api/lark/tasks_task_list?limit=50&status=open&sort=created_desc&category=all`. API names start with a lowercase letter and use lowercase letters, digits and underscores. A release must bind each filename, DSL identifier, manifest identifier and URL to the same name. The old UUID paths are unregistered and return `API_JSON_NOT_FOUND` without redirection.

Register `GET /api/lark/auth_sso_oidc_callback` and `POST /api/lark/auth_sso_saml_callback` on the API origin with the respective identity providers before switching environments. Use the new path when signing internal requests. Existing HTTP methods, credential requirements, protocol formats and WSS paths remain unchanged.

Nitro reloads Web routes and server modules on save. The platform routes remain available while Lark initializes. The Worker loads a Node build, rebuilt on launch when stale. Restart for Worker code, credentials or port changes. Both roles read the local Lark asset directory. Publish a fresh manifest with a new release ID and matching digests to apply DSL changes.

| Process | Local endpoint | Purpose |
|---|---|---|
| Lark client | [Password sign-in](https://127.0.0.1:5188/auth/login?method=password) | Vite, with only `/api/workforce/` proxied to the development identity service |
| Web | [HTTPS health](https://127.0.0.1:8787/health) | Platform and Lark HTTPS, upload/download, Messenger and Docs WSS |
| Worker | [HTTP health](http://127.0.0.1:8793/health) | Background tasks with a separate MySQL identity |
| Internal services | `127.0.0.1:8794` | Mutual TLS, never exposed by Vite |
| Local workforce | `127.0.0.1:8792` | Development staff login and legal pages |

Both `wss://127.0.0.1:8787/api/messenger/v1/realtime` and `wss://127.0.0.1:8787/api/docs/v1/realtime` use the same listener as the HTTPS API. The optional `LARK_API_PORT` shell override changes it for all workspace clients. The launcher adds the editor and website origins to platform CORS, keeps Lark CORS separate and presents the local HTTPS host for the built-in `mokelay` domain without modifying database rows.

Use Node.js 22+, OpenSSL 3 and a local MySQL installation. Keep the matching design repository at `../../../mokelay-lark-workspace`, or set `LARK_SPEC_ROOT` for database tools. Keep `Lark_DATABASE_URL` in the ignored server `.env` pointed at a dedicated local `lark` database for installation. Lark APIs and jobs use the separate restricted identities in the private `artifacts/lark-mysql-local.env`. The platform still uses its own `Mokelay_DATABASE_URL`. For the original reimbursement sample, configure `Reimbursement_DATABASE_URL` for its tables. Older local MySQL installations using the same login as the platform for the `lark` database are recognized automatically. Neither a database reset nor a migration runs on startup.

### One-time local setup

For an existing installation, check its version with `node scripts/upgrade-lark-mysql-local.mjs`. Older incremental installs may have inherited the wrong collation for procedure parameters. With Web and Worker stopped, run `node scripts/repair-lark-mysql-routine-collations.mjs` to inspect. If it reports mismatches, repeat with `--apply`. This verifies the installed SQL and grants against the manifest, saves a private backup under `artifacts/mysql-migrations/` and recreates only the affected procedures under `lark_runtime`.

For a **fresh, empty** local database, provision the schema and roles once from this directory. The validators require access to create their own temporary databases. Installation uses a local administration socket, configurable via `LARK_MYSQL_ADMIN_SOCKET` and `LARK_MYSQL_ADMIN_USER`. The local installation account in `.env` needs access to the business tables for the explicit seed step.

```sh
node scripts/validate-lark-mysql-schema.mjs
node scripts/validate-lark-mysql-security.mjs
node scripts/install-lark-mysql-model.mjs
node scripts/install-lark-mysql-runtime.mjs
node scripts/seed-lark-mysql.mjs
npm run db:lark:dev-seed
```

The last command creates synthetic tenants, members, an administrator, service bots and two support reviewers. It refuses to overwrite accounts or seed nonempty business tables. For local use only, sign in as `alice@example.test` or `bob@example.test` with the initial password `Lark.Web.Example.2026!`. Use `npm run dev:lark:code -- admin` for the initial administrator's TOTP and `npm run dev:lark:code -- otp` for the latest local delivery code. The controlled workforce service accepts `reviewer-a` and `reviewer-b` with the development password and the local second factor `123456`.

Local keys, credentials and object bytes persist in `~/.local/share/mokelay/lark-dev` (override with an absolute `LARK_DEV_DIR` at setup and launch). Treat this directory and the database as a pair. The launcher generates one local certificate for the editor, website, Lark client and API. Visit the API health page before sign-in, or set `LARK_DEV_TLS_KEY` and `LARK_DEV_TLS_CERT` to trusted local PEM paths for 127.0.0.1. Keep the front end and API on the same hostname. The loopback identity, vault, delivery, object storage, document conversion and scan services use synthetic data only. They do not connect to real providers or perform production security scanning.

### Deployed origins

Build with `npm run build:lark`. Launch the Web and Worker separately using `npm run start:lark:web` and `npm run start:lark:worker` with their own ports and environment settings. Only the Web role belongs behind the public TLS gateway. Supply production service identities, storage, secrets, database roles, staff identity provider and external adapters separately. Keep the private listener and Worker internal. Do not use the development launcher in production.

- Set `LARK_API_ORIGIN=https://api.mokelay.com` on the server and `VITE_LARK_API_ORIGIN=https://api.mokelay.com` in the client build. Configure the gateway to pass through OPTIONS, cookies and WebSocket Upgrade on both realtime routes.
- Set `LARK_PUBLIC_ORIGINS` to comma-separated, exact trusted frontend origins without paths or wildcards. Put the SSO result page's frontend first. Keep frontend and API on the same HTTPS site for cookie and CSRF checks. The server uses the public API origin for SSO callbacks and Docs tickets. Any explicit `LARK_AUTH_SSO_CALLBACK_ORIGIN` must match it.
- Register staff UI origins independently in `LARK_STAFF_IDENTITY_JSON.allowedOrigins`. The staff client uses Bearer credentials without collaboration cookies. Set `VITE_LARK_WORKFORCE_ORIGIN` if staff login uses another host. Internal service endpoints require their own mTLS credentials.

## Local reimbursement example database

Configure `Lark_DATABASE_URL` with a separate `lark` database on your local MySQL or PostgreSQL instance. Keep `Mokelay_DATABASE_URL` for platform accounts and tenants. The database user needs permission to create/use the target database; a local administrator can create it and grant privileges on `lark.*` first.

From the server directory:

```sh
npm run db:lark:init -- --copy-existing
```

The command creates the business tables, copies the existing reimbursement categories/applications from the platform database, verifies every copied field including the generated settlement, then adds missing default categories. Conflicting rows abort the data transaction without overwriting. Source tables are retained. Repeating the command verifies existing rows without duplicating them. For a fresh installation without legacy reimbursement tables, omit `--copy-existing`. Use the same database engine for copying; stop old reimbursement writes during migration.

Lark schema and initialization SQL live in `server/database/lark`. The write Fragment uses `Lark` throughout its transaction. Employee membership is checked in `Mokelay` before that transaction; `reimbursement_write_locks` serializes concurrent writes per tenant/applicant through the generic `upsert` Block. No cross-database foreign keys or transactions are required.

The page remains available as `#/pages/reimbursement/preview?source=system` in the editor. Its MForm DSL sets `draft.apiApp: "lark"`; the visual draft panel exposes this application setting. Existing drafts without `apiApp` continue using `mokelay`. System API/Fragment detail links carry `assetApp=lark`.

To run the split-database integration suite, set `REIMBURSEMENT_TEST_MYSQL_URL` (platform) and `LARK_TEST_MYSQL_URL` (business), or the corresponding `REIMBURSEMENT_TEST_POSTGRES_URL` and `LARK_TEST_POSTGRES_URL`, then run `npx vitest run tests/integration/reimbursement.test.ts`. Fixtures clean up only their own records.

For the seven-module Lark DSL, use `npm run test:lark -- --module=auth` or `npm run test:lark -- --module=organization`. These tests build the Node Web/Worker artifact and create isolated MySQL instances named `lark`, with all 229 business tables and restricted runtime identities. They assert persisted data as well as HTTP responses and Job receipts. The existing local database is not cleared. Module runs require bindings for every declared operation; pending modules cannot be counted as accepted.

The default is one test file at a time because each suite owns an independent full-model MySQL instance and may start additional Web/Worker processes. Dedicated test machines can set `LARK_TEST_WORKERS` explicitly. Concurrency does not change API deadlines or the 45-second packaged-process readiness check. Machine-readable and browsable reports are written to `artifacts/lark-validation.json` and `artifacts/lark-validation.html`; failed, skipped, cancelled, or partial runs do not satisfy acceptance.

During development, select complete test files or the original stable operation ID:

```sh
npm run test:lark -- --test=tests/lark/contacts-actions.test.ts
npm run test:lark -- --operation=adminMemberLifecycle
npm run test:lark -- --operation=adminMemberLifecycle --plan
```

`--plan` lists the selected files, reasons and required cases without building or running tests. Operation selection includes its registered API cases and produced Job lifecycle files. Selectors can be repeated; they cannot be mixed with `--module`. Test-name filtering is deliberately unsupported: every selected file retains all existing response, MySQL data, transaction and permission assertions. Module acceptance always includes every declared operation, own-module suite and registered Job/lifecycle assertion. Files additionally uses the reviewed `design/platform/dsl/test-dependencies.json` catalog for shared infrastructure and specific cross-module regressions; other modules retain conservative coverage.

Files dependencies include Cookie/Bearer identity and revocation, restricted MySQL, quota/retention, owning Messenger/Docs authorization, all Files Jobs, the `messenger.media` Job and its actual `mediaResult` service operation. Non-Lark unit filenames are explicitly catalogued too. A dependency validates that entry only; it does not accept the rest of Messenger. Existing unrelated private-command registrations are preserved. Unknown tests, released Jobs/internal roots, invalid metadata or a dependency cycle trigger a visible conservative fallback; a missing required file/binding stops acceptance. Whole files always run, so none of their MySQL assertions are filtered out. Migration suites remain included until separately pinned passing evidence supports skipping unchanged history.

Packaged host checks (`tests/lark/node-artifact.test.ts`, three cases) and Auth documented flows (`tests/lark/auth-documentation-artifact.test.ts`, 21 cases) are separate complete suites. Files and other modules can depend on the host suite without rerunning Auth documentation flows. Full Auth acceptance still includes every documented flow. Each file keeps its own copy of the identical setup/hook prefix; maintain both copies together, as checked by the runner unit. Preserve the original order within the Auth suite because its controlled providers and database are shared by its 21 cases. Run both complete files after changing their common setup. `node scripts/test-lark-documentation.mjs` revalidates only the complete Auth documentation file and requires a newly passed full Auth baseline with identical source/artifact/database digests. Reports from before the split keep their original paths and evidence; they cannot be relabelled as runs of the new file.

The report pins the dependency catalog, planner, acceptance map and fixed operation identities. Recording may update completion status without changing those identities. A source/catalog change during execution rejects the run; the archived release includes its dependency and acceptance catalogs. `--plan` shows selection reasons without starting MySQL or rebuilding. Unimplemented mandatory dependencies still prevent an acceptance plan.

Development reports are written only to `artifacts/lark-development/<run>/lark-validation.json` and `.html`. They carry `execution.mode=development` and `acceptanceEligible=false`, do not overwrite the module acceptance report, and are rejected by acceptance registration and archiving even when every selected case passes. A changed operation still needs its complete module acceptance at the batch delivery gate.

The runner reuses a Node build only when its actual output digest and inputs match: server source/DSL assets, installed Core and local Mokelay package contents, all installed dependency package identities, lockfiles, Nitro/build configuration, public assets and hashed build environment. Changed, missing or corrupted inputs/output rebuild automatically; `--rebuild` forces a fresh build. Tests always execute anew. Reports record build reuse, selected cases, test duration and isolated MySQL fixture setup metrics. Environment values and credentials are never included in cache/report metadata.


### Isolated MySQL fixture baselines

The first suite for a model revision initializes all business tables, security views/guards, restricted-role grants and permission seeds, verifies the complete model and empty business state, then shuts down its bootstrap process cleanly. Its stopped data directory is cached privately. Each later suite copies that cold baseline into a new temporary directory, checks every copied file digest, generates a new server UUID and starts its own MySQL process. Runtime passwords are regenerated per copy; cached accounts remain locked. A previous suite's writes, DDL, failure triggers or credentials cannot become the next suite's starting state.

The cache key includes the initializer source, schema/security/seed manifests, MySQL executable identity/version and platform. Model, grant, seed or initialization changes therefore rebuild the baseline. A corrupted snapshot fails before its private server starts. Every instance still verifies the complete model and all four restricted runtime identities. No cache path points at the developer's existing local database.

`LARK_TEST_MYSQL_BASELINE_MODE=fresh` forces a complete installation for installation-focused checks. The default `snapshot` mode reuses only that installation work, never API results or mutable business rows. `LARK_TEST_MYSQL_BASELINE_DIR` may select a dedicated owned private cache directory. Per-fixture setup timings and cache mode are emitted under the run's `fixture-metrics` directory; no credentials are included. Every selected API/WS/Job test still runs its existing MySQL assertions.

### Files host adapters (development, not yet a complete Files release)

Files JSON endpoints reuse the registered Cookie/Bearer Auth Fragments. After authentication, the host removes the pre-auth database scope and preserves the original identity. The fixed `files.upload` PUT and `files.download` GET bindings then select a byte stream adapter; Cookie writes still require the configured Origin and CSRF proof. Invalid binary requests retain their HTTP status, and failures after response bytes begin terminate the stream. The `files.scan.result` callback uses `POST /api/lark/files_scan_result` through the independently registered mTLS listener.

Configure `LARK_FILES_ACCESS_KEY_B64` as a canonical base64 32-byte host key, `LARK_FILES_S3_CONFIG` with the existing approved private S3 settings, and `LARK_FILES_SCANNER_CONFIG` with `url`, `token`, `storageProfile`, `bucket` and optional `timeoutMs` (1–30000). Scanner URLs use HTTPS; `allowLoopbackTest: true` permits only explicit localhost test addresses. These settings are read only when a Files adapter is invoked. Storage locations and credentials never enter public configuration variables. Scoped authorization Fragments issue request-bound read/head/write/inspect proofs; the host verifies the proof before contacting private storage or a scanner.

The download DSL returns the host-only selection `{provider_ref, object_key, version_key, sha256, bytes, mime_type, name}`. `bytes` is an exact nonnegative decimal string capped at 104857600, and `version_key` is a validated string or null for an immutable nonversioned key. The host consumes this selection and sends only safe headers and verified bytes, including single Range responses. It never serializes the private selection as an API result.

`tests/lark-mysql/files-http-host.test.ts` uses a private test release with actual Auth DSL, the full isolated MySQL model, a controlled S3 service and a real mTLS listener. `files-scan-prepare.test.ts` validates the scan/inspection/report adapters against an independent controlled scanner. These tests keep MySQL data assertions and establish host wiring only; they do not mark the eight Files business APIs, the complete scan Job, or a real supplier integration as accepted. Production Files capability grants, complete business dependencies and release registration remain required.
