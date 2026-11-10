# CI runtime and dependency security audit — 2026-11-10

The initial backend dependency audit reproduced the reported **40 package findings: 8 low, 14 moderate, 18 high, and no critical findings**, including **5 production findings: 1 moderate and 4 high**. The public compressed-request parser exposure justified a targeted compatible update: **body-parser 2.3.0 → 2.4.0 and its qs dependency 6.16.0 → 6.17.1**.

The completed post-update audits now report **38 findings: 8 low, 13 moderate, 17 high, no critical**, with **3 production findings, all high**: `@nestjs/platform-express`, `multer`, and `nodemailer`. The body-parser and qs findings are resolved in both the lockfile and actual installed modules.

## Scope and evidence

- Repository: backend checkout, branch `main`, HEAD `a3c0721146352ccb0857d31758873555b1e62aee`, upstream `origin/main`. The parent folder is not a Git checkout. Initial backend status was clean; other agents subsequently made the authorized test/backup changes.
- Executed `npm.cmd audit --json` and `npm.cmd audit --omit=dev --json --fetch-retries=0 --fetch-timeout=30000` against the public npm registry with approved network escalation. Exit code 1 reports vulnerabilities and is expected; both results contain valid audit metadata.
- The initial sandbox attempt returned only a registry network error. That error artifact is not used as an audit result and is removed.
- Dependency classification uses the production-only audit and the exact lockfile nodes reported by npm. Package severity can be inherited through a dependency chain; 40 package findings does not mean 40 independent advisories.
- This task accessed no database, production configuration, environment files, or credentials. Installation was limited to the two reviewed dependency nodes. No automatic audit fix, schema/index/map edit, application test, commit, push, or deployment was performed.
- The complete final integration gate passed **21 suites and 428 tests** with the updated parser and test synchronization fix. Backend/Compute typechecks passed again, and the Compute bundle was rebuilt. The broader completed gate includes 323 backend unit tests, 40 script mocks, standard/frontend builds and lint. Root owns these application checks; this audit did not duplicate them.

## Node and Compute compatibility

| Source | Exact locked version | Node requirement |
| --- | --- | --- |
| Application package before this correction | 1.0.0 | >=20.12.0 |
| `@nestjs/core` | 11.2.7 | >=20 |
| `@prisma/cli-engine` | 0.7.0 | >=22.12.0 |
| `@prisma/compute` | 0.1.0-beta.0 | >=22.12.0 |
| `@prisma/composer` | 0.29.1 | >=22.18.0 |
| `@prisma/composer-prisma-cloud` | 0.29.1 | >=22.18.0 |
| `prisma` CLI | 8.0.0-rc.22 | >=22.18.0 |
| `@prisma/orm-postgres` runtime | 8.0.0-rc.17 | No package engines field |
| Local audit runtime | Node 24.19.0; npm 11.17.0 | Meets all above |
| Reported failed CI runtime | Node 22.23.4 | Meets all above |

The previously declared Node 20.12 floor was inconsistent with the locked Prisma/Compute packages. **`package.json` and the root package metadata in `package-lock.json` now declare `node: >=22.18.0`.** This engine metadata correction itself changes no dependency versions; the separately justified parser updates are recorded below.

Both deployment workflow setup steps retain `node-version: '22'`. The reported CI patch 22.23.4 already satisfies 22.18, so changing the CI major solely to match the local Node 24 machine would not fix these failures. `@types/node` 22 is a development type package and does not select the executing runtime.

`compute/service.ts` declares a Node build for the bundled server and does not pin a hosted Node patch. `npm run build:compute` targets Node through Bun; it is distinct from the Node version running npm/Composer in CI. This audit establishes declared/locked compatibility and does not sample the hosted VM version.

## Baseline production exposure and targeted recommendations

| Dependency and exact path | Finding and current application exposure | Narrow next step |
| --- | --- | --- |
| `@nestjs/platform-express@11.2.7 → express@5.2.1 → body-parser@2.3.0` | **High**, [GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828): malformed trailing bytes after compressed request bodies can cause denial of service. `src/main.ts` installs JSON and extended URL-encoded parsers, plus a public WhatsApp JSON webhook parser. No `inflate: false` is configured. Body size limits and signature validation do not establish protection from this parser failure. This is a real deployed runtime surface. | Urgent targeted refresh to `body-parser >=2.4.0` within the existing Express `^2.2.1` transitive range, then review the small lock diff and verify parser/webhook behavior before release. npm reports a compatible resolver fix. Do not mass-update the dependency tree. |
| `@nestjs/platform-express@11.2.7 → multer@2.4.0` | **High**, [GHSA-q7qp-rjg7-q26m](https://github.com/advisories/GHSA-q7qp-rjg7-q26m): pending asynchronous `fileFilter` after request teardown. The application has an administrator image-upload interceptor in `src/domain/content/admin-content.controller.ts`, with file/count limits and a synchronous callback. Thus Multer is deployed, but the specifically described pending asynchronous filter path is not evident in this configuration. | Update `@nestjs/platform-express` within its declared 11.x range to a release selecting `multer >=2.5.0`. npm marks the parent fix compatible. The advisory lists 11.2.8 as still affected, so select a later non-vulnerable 11.x release and inspect its dependency metadata before installation. |
| Direct `nodemailer@6.10.1` | **High** package severity across multiple advisories, including recipient parser denial of service, address interpretation problems, raw-message file/URL access bypass and OAuth2 TLS validation. `src/core/mail/mail.service.ts` uses one configured SMTP transporter for password-reset codes, with fixed subject/text/HTML and a recipient string. It does not accept message-level `raw`, attachments, `envelope.size`, List-* options, JSON transport or OAuth2 configuration from request data. Member email DTOs apply `IsEmail` and a 254-character limit. These constrain several attacks; they do not justify declaring the package safe. | npm recommends `nodemailer@10.5.0`, a major change outside `^6.9.16`; no complete nonbreaking 6.x fix is reported. Schedule a dedicated mail upgrade with transporter/type compatibility and password-reset delivery verification. Do not silently introduce a four-major-version migration as warning cleanup. |
| `@nestjs/platform-express → express/body-parser → qs@6.16.0` | **Moderate**, [GHSA-6pq8-jhm2-2vcw](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw): `qs.stringify` with comma array format and a non-callable own `toString`. Express uses parsing; application source has no matching `qs.stringify` call. Package presence is established, exploit-path reachability is not. | Compatible refresh above 6.16.0 within existing `^6.14.0`/`^6.15.2` ranges is offered by npm. Bundle this small transitive refresh with the separately reviewed parser fix if appropriate. |

The 4 high production findings include the inherited `@nestjs/platform-express` finding and its Multer leaf; they are not four unrelated application bugs. There are **2 direct production dependencies** with findings and **3 transitive production dependencies**.

## Applied compatible security update

The authorized lock-only update changed exactly two package nodes, with **1,286 lockfile package entries before and after**:

| Package | Before | After | Post-update advisory status |
| --- | --- | --- | --- |
| `body-parser` | 2.3.0 | 2.4.0 | GHSA-27r3-jxmh-p828 resolved |
| `qs` | 6.16.0 | 6.17.1 | GHSA-6pq8-jhm2-2vcw resolved |

The body-parser update raises its existing `qs` dependency range from `^6.15.2` to `^6.16.1`; the fixed qs version remains within both Express and body-parser's permitted ranges. Its other dependency range adjustments were already satisfied by existing locked versions. No other dependency nodes changed.

Installation used scoped `npm update body-parser --ignore-scripts`. A generated hidden `node_modules/.package-lock.json` initially claimed the new versions while the real package files remained old. Removing only that generated inventory cache and rerunning the scoped update with `--package-lock-only=false` replaced exactly two packages. Fresh processes confirmed **actual installed and locked versions match 2.4.0 and 6.17.1**.

Both read-only post-update commands completed with valid results: `npm audit --json --fetch-retries=0 --fetch-timeout=30000` returned 38 findings, and `npm audit --omit=dev --json --fetch-retries=0 --fetch-timeout=30000` returned three high findings. No remaining body-parser or qs package finding appears. Exit code 1 remains expected because documented vulnerabilities still exist.

The remaining Multer/platform and Nodemailer recommendations have not been installed. They require the targeted compatibility work described above; no mass update or forced fix was used.

## Development/tooling exposure

The remaining **35 package findings (14 high, 13 moderate, 8 low)** are excluded by `--omit=dev`. The Compute service ships the application bundle. Its declaration does import Composer/Prisma Cloud data APIs, so npm's development classification alone is not treated as proof that all code from those packages is absent at runtime. Installed declaration entry points have no imports of the flagged Hono, Undici, Alchemy, Lodash or Prisma dev-server leaves; a static scan of the existing Compute bundle also found no module markers for the affected Hono, npm Undici, nested Lodash, Prisma dev-server or Deepmerge modules. Jest, ESLint and build-analysis CLIs are not application entry points. Development tooling risk still affects CI/install/build and locally exposed development services.

- Prisma/Composer toolchains pull vulnerable `@prisma/dev@0.20.0`, `hono@4.11.4`, `@hono/node-server@1.19.9`, `alchemy@2.0.0-beta.78`, `@mrleebo/prisma-ast@0.13.1` and Chevrotain/Lodash copies. These paths are not the Nest/Express API server. The flagged Lodash nodes are **nested 4.17.21 development copies**; the unflagged top-level `lodash@4.18.1` is not confused with them.
- `undici@7.30.0` and `8.11.2` flagged nodes belong to deployment/build tooling. Their advisory fixed floors are 7.30.1 and 8.12.2 respectively. These npm dependencies are distinct from Node's embedded fetch implementation; this audit does not assess Node core's own security release status.
- Jest/ts-jest/Deepmerge low findings concern configuration merging. Glob/Minimatch/TypeScript-ESLint and Fast-URI findings concern build/lint analysis. Review small compatible leaf updates where ranges permit; do not perform major toolchain moves during this test/backup fix.
- npm suggests **Prisma 7.10.1** for some Prisma 8 RC findings and **Jest 25.1.0 / ts-jest 25.5.1** for some current 29.x findings. These are breaking downgrades, not safe automatic recommendations for this repository. Composer 0.29.1 → 0.38.0 and Nest CLI 11 → 12 are also breaking under npm's report. No `npm audit fix --force` is acceptable here.
- A `fixAvailable: true` row below means npm reports a compatible resolver route; it does not prove every pinned upstream transitive dependency can be independently bumped. Confirm the owning package range and exact resolved versions before any targeted update.

## Complete baseline package inventory

This table preserves all 40 findings from the exact pre-update audit. Only body-parser and qs have subsequently changed and cleared; the other 38 flagged versions below remain outstanding.

| Affected package | Exact flagged version(s) | Package severity | Relationship | Exposure | npm-reported fix |
| --- | --- | --- | --- | --- | --- |
| `@chevrotain/cst-dts-gen` | 10.5.0 | high | Transitive | Development | Resolver fix available |
| `@chevrotain/gast` | 10.5.0 | high | Transitive | Development | Resolver fix available |
| `@hono/node-server` | 1.19.9 | high | Transitive | Development | @prisma/composer 0.38.0 (breaking) |
| `@jest/core` | 29.7.0 | low | Transitive | Development | Resolver fix available |
| `@mrleebo/prisma-ast` | 0.13.1 | high | Transitive | Development | @prisma/composer 0.38.0 (breaking) |
| `@nestjs/cli` | 11.0.24 | moderate | Direct | Development | @nestjs/cli 12.0.12 (breaking) |
| `@nestjs/platform-express` | 11.2.7 | high | Direct | Production | Resolver fix available |
| `@prisma/composer` | 0.29.1 | high | Direct | Development | @prisma/composer 0.38.0 (breaking) |
| `@prisma/composer-cli` | 0.29.1 | high | Transitive | Development | Resolver fix available |
| `@prisma/composer-prisma-cloud` | 0.29.1 | high | Direct | Development | @prisma/composer-prisma-cloud 0.38.0 (breaking) |
| `@prisma/compute-sdk` | 0.43.0 | moderate | Transitive | Development | prisma 7.10.1 (breaking) |
| `@prisma/dev` | 0.20.0 | high | Transitive | Development | @prisma/composer 0.38.0 (breaking) |
| `@typescript-eslint/eslint-plugin` | 8.71.1 | moderate | Transitive | Development | Resolver fix available |
| `@typescript-eslint/parser` | 8.71.1 | moderate | Transitive | Development | Resolver fix available |
| `@typescript-eslint/type-utils` | 8.71.1 | moderate | Transitive | Development | Resolver fix available |
| `@typescript-eslint/typescript-estree` | 8.71.1 | moderate | Transitive | Development | Resolver fix available |
| `@typescript-eslint/utils` | 8.71.1 | moderate | Transitive | Development | Resolver fix available |
| `@vercel/nft` | 1.11.0 | moderate | Transitive | Development | prisma 7.10.1 (breaking) |
| `alchemy` | 2.0.0-beta.78 | high | Transitive | Development | @prisma/composer 0.38.0 (breaking) |
| `body-parser` | 2.3.0 | high | Transitive | Production | Resolver fix available |
| `chevrotain` | 10.5.0 | high | Transitive | Development | @prisma/composer 0.38.0 (breaking) |
| `create-jest` | 29.7.0 | low | Transitive | Development | jest 25.1.0 (breaking) |
| `deepmerge` | 4.3.1 | low | Transitive | Development | @nestjs/cli 12.0.12 (breaking) |
| `fast-uri` | 3.1.8 | moderate | Transitive | Development | Resolver fix available |
| `fork-ts-checker-webpack-plugin` | 9.1.0 | low | Transitive | Development | @nestjs/cli 12.0.12 (breaking) |
| `glob` | 13.0.6 | moderate | Transitive | Development | @nestjs/cli 12.0.12 (breaking) |
| `hono` | 4.11.4 | high | Transitive | Development | Resolver fix available |
| `jest` | 29.7.0 | low | Direct | Development | jest 25.1.0 (breaking) |
| `jest-cli` | 29.7.0 | low | Transitive | Development | jest 25.1.0 (breaking) |
| `jest-config` | 29.7.0 | low | Transitive | Development | jest 25.1.0 (breaking) |
| `lodash` | 4.17.21 | high | Transitive | Development | @prisma/composer 0.38.0 (breaking) |
| `minimatch` | 10.2.6 | moderate | Transitive | Development | @nestjs/cli 12.0.12 (breaking) |
| `multer` | 2.4.0 | high | Transitive | Production | Resolver fix available |
| `nodemailer` | 6.10.1 | high | Direct | Production | nodemailer 10.5.0 (breaking) |
| `prisma` | 8.0.0-rc.22 | high | Direct | Development | prisma 7.10.1 (breaking) |
| `qs` | 6.16.0 | moderate | Transitive | Production | Resolver fix available |
| `ts-jest` | 29.4.14 | low | Direct | Development | ts-jest 25.5.1 (breaking) |
| `typescript-eslint` | 8.71.1 | moderate | Direct | Development | Resolver fix available |
| `undici` | 7.30.0, 8.11.2 | high | Transitive | Development | Resolver fix available |
| `valibot` | 1.2.0 | moderate | Transitive | Development | @prisma/composer 0.38.0 (breaking) |

Only versions at npm's exact flagged lockfile paths are included. Safe or differently constrained copies with the same package name are excluded from this table.

## Prisma schema warnings and deprecations

Prisma's exact-name SQL-body comparison warnings describe limitations in schema equivalence checks, not an npm security advisory. Exact `map:` names select body/content comparison rather than a content-derived wire name. Installed SQL IR implementation byte-compares exact-named expressions/predicates; formatting, casts or PostgreSQL reprinting can matter. A warning limits what schema verification proves about those bodies; it is not evidence that the contract is corrupt.

Root's contract-emission output reports exact-name comparison limitations for **40 checks and 11 SQL-body indexes**. Treat successful verification as limited by those diagnostics; do not rewrite physical names to suppress them.

The two redundant-index warnings identify `users_phone_normalized_prefix_idx` versus the unique `users_phone_normalized_key`, and `weight_entries_member_id_date_idx` versus the unique `weight_entries_member_id_date_key`. They concern potential overlapping access paths and avoidable write/storage work. The contract contains unique and nonunique indexes with related leading columns, and foreign-key index bindings; these cannot be removed solely because a static checker calls an index redundant. Review constraints, relation bindings and actual query plans in a separate migration change. This task changes no index or `map` definition.

Reported package/Node deprecation warnings are not the integration test exit cause. The retained `--experimental-vm-modules` Jest command is deliberate for the ESM test setup. Exact deprecation codes/stacks were not supplied in the security attachment, so no specific Node API is falsely attributed. Upgrade tooling selectively when its owning package's compatibility is established.

## Advisory references

The following references preserve the exact pre-update npm advisory titles, affected ranges and severities returned by the registry, including the two resolved parser findings for traceability. A package whose finding is inherited appears in the inventory; the originating advisory is listed under its leaf package. GitHub advisory IDs are used where npm does not provide a CVE identifier.

### @hono/node-server

- **high**, affected `<1.19.10`: [@hono/node-server has authorization bypass for protected static paths via encoded slashes in Serve Static Middleware](https://github.com/advisories/GHSA-wc8c-qw6v-h7f6).
- **moderate**, affected `<1.19.13`: [@hono/node-server: Middleware bypass via repeated slashes in serveStatic](https://github.com/advisories/GHSA-92pp-h63x-v22m).
- **moderate**, affected `<1.19.15`: [Node.js Adapter for Hono: Path traversal in `serve-static` on Windows via encoded backslash (`%5C`)](https://github.com/advisories/GHSA-frvp-7c67-39w9).

### body-parser

- **high**, affected `>=2.0.0 <2.4.0`: [body-parser vulnerable to Denial of Service via trailing bytes after a compressed request body](https://github.com/advisories/GHSA-27r3-jxmh-p828).

### deepmerge

- **low**, affected `>=4.2.0 <=4.3.1`: [deepmerge mergeObject() allows prototype poisoning of returned objects](https://github.com/advisories/GHSA-gcqx-w48m-w2h4).

### fast-uri

- **moderate**, affected `>=3.0.0 <3.1.9`: [fast-uri vulnerable to URI scheme spoofing via percent-encoded scheme decoding](https://github.com/advisories/GHSA-w74x-v6f9-j3xg).
- **low**, affected `>=3.0.0 <3.1.9`: [fast-uri vulnerable to improper path equivalence in relative reference normalization](https://github.com/advisories/GHSA-xhq7-xmqj-769h).
- **moderate**, affected `>=3.1.3 <3.1.9`: [fast-uri vulnerable to host confusion via unchecked WHATWG host canonicalization](https://github.com/advisories/GHSA-wjr9-j795-jxcr).
- **low**, affected `>=3.0.0 <3.1.9`: [fast-uri vulnerable to scheme injection via an unescaped first-segment colon in suffix references](https://github.com/advisories/GHSA-333x-w4r6-6crp).

### glob

- **moderate**, affected `>=9.0.0 <=14.0.1`: [Glob: AbortSignal cancellation bypass allows post-timeout filesystem traversal](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4).

### hono

- **moderate**, affected `<4.11.7`: [Hono vulnerable to XSS through ErrorBoundary component](https://github.com/advisories/GHSA-9r54-q6cx-xmh5).
- **moderate**, affected `<4.11.7`: [Hono cache middleware ignores "Cache-Control: private" leading to Web Cache Deception](https://github.com/advisories/GHSA-6wqw-2p9w-4vw4).
- **moderate**, affected `<4.11.7`: [Hono IPv4 address validation bypass in IP Restriction Middleware allows IP spoofing](https://github.com/advisories/GHSA-r354-f388-2fhh).
- **moderate**, affected `<4.11.7`: [Hono has an Arbitrary Key Read in Serve static Middleware (Cloudflare Workers Adapter)](https://github.com/advisories/GHSA-w332-q679-j88p).
- **low**, affected `<4.11.10`: [Hono added timing comparison hardening in basicAuth and bearerAuth](https://github.com/advisories/GHSA-gq3j-xvxp-8hrf).
- **moderate**, affected `<4.12.4`: [Hono Vulnerable to Cookie Attribute Injection via Unsanitized domain and path in setCookie()](https://github.com/advisories/GHSA-5pq2-9x2x-5p6w).
- **moderate**, affected `<4.12.4`: [Hono Vulnerable to SSE Control Field Injection via CR/LF in writeSSE()](https://github.com/advisories/GHSA-p6xx-57qc-3wxr).
- **high**, affected `<4.12.4`: [Hono vulnerable to arbitrary file access via serveStatic vulnerability](https://github.com/advisories/GHSA-q5qw-h33p-qvwr).
- **moderate**, affected `<4.12.12`: [Hono: Non-breaking space prefix bypass in cookie name handling in getCookie()](https://github.com/advisories/GHSA-r5rp-j6wh-rvv4).
- **moderate**, affected `>=4.0.0 <=4.12.11`: [Hono: Path traversal in toSSG() allows writing files outside the output directory](https://github.com/advisories/GHSA-xf4j-xp2r-rqqx).
- **moderate**, affected `<4.12.12`: [Hono: Middleware bypass via repeated slashes in serveStatic](https://github.com/advisories/GHSA-wmmm-f939-6g9c).
- **moderate**, affected `<4.12.12`: [Hono has incorrect IP matching in ipRestriction() for IPv4-mapped IPv6 addresses](https://github.com/advisories/GHSA-xpcf-pg52-r92g).
- **moderate**, affected `<4.12.18`: [Hono has CSS Declaration Injection via Style Object Values in JSX SSR](https://github.com/advisories/GHSA-qp7p-654g-cw7p).
- **low**, affected `<4.12.18`: [Hono has improper validation of NumericDate claims (exp, nbf, iat) in JWT verify()](https://github.com/advisories/GHSA-hm8q-7f3q-5f36).
- **moderate**, affected `<4.12.18`: [Hono's Cache Middleware ignores Vary: Authorization / Vary: Cookie leading to cross-user cache leakage](https://github.com/advisories/GHSA-p77w-8qqv-26rm).
- **moderate**, affected `<4.12.16`: [Hono: bodyLimit() can be bypassed for chunked / unknown-length requests](https://github.com/advisories/GHSA-9vqf-7f2p-gf9v).
- **moderate**, affected `<4.12.16`: [hono/jsx has Unvalidated JSX Tag Names that May Allow HTML Injection](https://github.com/advisories/GHSA-69xw-7hcm-h432).
- **moderate**, affected `<4.12.21`: [Hono: IP Restriction bypasses static deny rules for non-canonical IPv6](https://github.com/advisories/GHSA-xrhx-7g5j-rcj5).
- **moderate**, affected `<4.12.21`: [Hono: Cookie helper does not sanitize sameSite and priority, allowing Set-Cookie injection](https://github.com/advisories/GHSA-3hrh-pfw6-9m5x).
- **moderate**, affected `<4.12.21`: [Hono: JWT middleware accepts any Authorization scheme, not only Bearer](https://github.com/advisories/GHSA-f577-qrjj-4474).
- **moderate**, affected `<4.12.21`: [Hono: app.mount() strips mount prefix using undecoded path, causing incorrect routing for percent-encoded paths](https://github.com/advisories/GHSA-2gcr-mfcq-wcc3).
- **moderate**, affected `<4.12.14`: [hono Improperly Handles JSX Attribute Names Allows HTML Injection in hono/jsx SSR](https://github.com/advisories/GHSA-458j-xx4x-4375).
- **moderate**, affected `<4.12.25`: [hono: Body Limit Middleware can be bypassed on AWS Lambda by understating `Content-Length`](https://github.com/advisories/GHSA-rv63-4mwf-qqc2).
- **moderate**, affected `<4.12.25`: [hono: Lambda@Edge adapter keeps only the last value of a repeated request header, dropping the rest](https://github.com/advisories/GHSA-wgpf-jwqj-8h8p).
- **high**, affected `<4.12.25`: [hono: CORS Middleware reflects any Origin with credentials when `origin` defaults to the wildcard](https://github.com/advisories/GHSA-88fw-hqm2-52qc).
- **moderate**, affected `<4.12.25`: [hono: Path traversal in `serve-static` on Windows via encoded backslash (`%5C`)](https://github.com/advisories/GHSA-wwfh-h76j-fc44).
- **moderate**, affected `<4.12.25`: [hono: AWS Lambda adapter merges multiple `Set-Cookie` headers into one value, dropping cookies on ALB single-header and Lattice](https://github.com/advisories/GHSA-j6c9-x7qj-28xf).
- **moderate**, affected `>=4.3.3 <4.12.27`: [Hono: API Gateway v1 adapter can drop a distinct repeated request header value during de-duplication](https://github.com/advisories/GHSA-xgm2-5f3f-mvvc).
- **moderate**, affected `>=4.0.0 <4.12.27`: [Hono: Server-Side XSS via JSX Escaping Bypass in cx() Utility](https://github.com/advisories/GHSA-w62v-xxxg-mg59).
- **moderate**, affected `<4.12.34`: [Hono: ReDoS in CORS middleware via Access-Control-Request-Headers](https://github.com/advisories/GHSA-8j4g-w8fx-2239).
- **moderate**, affected `>=3.8.0 <4.12.34`: [Hono: `memo()` retains SSR output across requests, leading to cross-user data disclosure](https://github.com/advisories/GHSA-f23p-vx2j-j53r).
- **low**, affected `>=4.7.0 <4.12.34`: [Hono: Proxy Helper does not remove response headers listed in the `Connection` header](https://github.com/advisories/GHSA-79qm-7rj5-m7r9).
- **moderate**, affected `<4.13.5`: [Hono: Incomplete fix for CVE-2026-39408: `toSSG()` still writes files outside the output directory](https://github.com/advisories/GHSA-gqvv-2mrq-wpjv).
- **moderate**, affected `<4.13.5`: [Hono: Unbounded dot-notation nesting in `parseBody()` can cause memory exhaustion](https://github.com/advisories/GHSA-g6gw-c38x-mqfc).
- **moderate**, affected `<4.13.5`: [Hono: Query parser reads parameters after the URL fragment, causing cache-key and proxy interpretation differentials](https://github.com/advisories/GHSA-crvj-82cr-hjcx).
- **moderate**, affected `<4.12.12`: [Hono missing validation of cookie name on write path in setCookie()](https://github.com/advisories/GHSA-26pp-8wgv-hjvm).
- **moderate**, affected `<4.13.7`: [hono/jsx renders plain strings unescaped in boundary components, leading to XSS](https://github.com/advisories/GHSA-hxh3-vqpv-xpqv).
- **moderate**, affected `<4.12.7`: [Hono vulnerable to Prototype Pollution possible through __proto__ key allowed in parseBody({ dot: true })](https://github.com/advisories/GHSA-v8w9-8mx6-g223).

### lodash

- **high**, affected `>=4.0.0 <=4.17.23`: [lodash vulnerable to Code Injection via `_.template` imports key names](https://github.com/advisories/GHSA-r5fr-rjxr-66jc).
- **moderate**, affected `>=4.0.0 <=4.17.22`: [Lodash has Prototype Pollution Vulnerability in `_.unset`, `_.omit`, and `_.pullAt` functions](https://github.com/advisories/GHSA-xxjr-mmjv-4gpg).

### minimatch

- **moderate**, affected `>=7.0.0 <11.0.1`: [minimatch has potential denial of service via globparts amplification](https://github.com/advisories/GHSA-g3hv-75wg-m249).

### multer

- **high**, affected `>=2.0.0 <2.5.0`: [multer vulnerable to Denial of Service via a pending asynchronous fileFilter after request teardown](https://github.com/advisories/GHSA-q7qp-rjg7-q26m).

### nodemailer

- **moderate**, affected `<7.0.7`: [Nodemailer: Email to an unintended domain can occur due to Interpretation Conflict](https://github.com/advisories/GHSA-mm7p-fcc7-pg87).
- **low**, affected `<8.0.4`: [Nodemailer has SMTP command injection due to unsanitized `envelope.size` parameter](https://github.com/advisories/GHSA-c7w3-x93f-qmm8).
- **moderate**, affected `<=8.0.4`: [Nodemailer Vulnerable to SMTP Command Injection via CRLF in Transport name Option (EHLO/HELO)](https://github.com/advisories/GHSA-vvjj-xcjg-gr5g).
- **moderate**, affected `<=8.0.8`: [Nodemailer: CRLF injection in Nodemailer List-* header comments allows arbitrary message header injection](https://github.com/advisories/GHSA-268h-hp4c-crq3).
- **moderate**, affected `<=8.0.8`: [Nodemailer jsonTransport bypasses disableFileAccess and disableUrlAccess during message normalization](https://github.com/advisories/GHSA-wqvq-jvpq-h66f).
- **high**, affected `>=3.0.0 <=7.0.10`: [Nodemailer’s addressparser is vulnerable to DoS caused by recursive calls](https://github.com/advisories/GHSA-rcmh-qjqh-p98v).
- **high**, affected `<=9.0.0`: [Nodemailer: Message-level raw option bypasses disableFileAccess/disableUrlAccess, enabling arbitrary file read and full-response SSRF in the delivered message](https://github.com/advisories/GHSA-p6gq-j5cr-w38f).
- **moderate**, affected `<=9.1.0`: [Nodemailer: resolveContent() on a MailMessage bypasses disableFileAccess/disableUrlAccess when called with the legacy signature](https://github.com/advisories/GHSA-8m3c-c648-2xjj).
- **moderate**, affected `<9.1.0`: [Nodemailer: IDN/Punycode domain allow-list bypass leads to email delivery to an attacker-controlled domain](https://github.com/advisories/GHSA-wmmp-3585-3rmp).
- **high**, affected `<9.1.0`: [Nodemailer: Quadratic (O(n²)) time complexity in addressparser allows remote denial of service via a crafted address list](https://github.com/advisories/GHSA-2x7j-588g-ccc2).
- **moderate**, affected `>=6.9.16 <9.1.0`: [Nodemailer: Recipient-domain validation bypass via RFC 5322 comment mis-parsing leads to email delivery to an attacker-controlled domain](https://github.com/advisories/GHSA-cc9r-2j5m-2m83).
- **moderate**, affected `>=5.0.0 <10.0.2`: [Nodemailer: Process-global DNS cache reuses TLS `servername` across transports, enabling cross-tenant SMTP credential disclosure](https://github.com/advisories/GHSA-6vj9-mwq6-2f5v).
- **moderate**, affected `<10.0.2`: [Nodemailer: Nested structured recipient arrays bypass the parser depth limit and cause stack exhaustion DoS](https://github.com/advisories/GHSA-8vvx-rff5-p5rq).
- **high**, affected `<=10.0.5`: [Nodemailer: Quadratic backtracking in the addressparser free-text fallback allows remote denial of service](https://github.com/advisories/GHSA-v53p-9fqp-m79j).
- **high**, affected `<=8.0.7`: [Nodemailer: Improper TLS Certificate Validation in OAuth2 Token Fetch Enables Credential Interception](https://github.com/advisories/GHSA-r7g4-qg5f-qqm2).
- **moderate**, affected `>=3.0.0 <=10.0.9`: [Nodemailer: Quadratic (O(n^2)) DKIM header unfolding lets a large folded header cause remote denial of service during signing](https://github.com/advisories/GHSA-39m8-27wv-hr27).
- **moderate**, affected `>=3.0.0 <10.1.4`: [Nodemailer: A nested comment ends early in addressparser, releasing the rest of the comment as a recipient](https://github.com/advisories/GHSA-8c8m-p3m8-cjg8).
- **moderate**, affected `>=3.0.0 <10.1.4`: [Nodemailer: A ";" inside a quoted string or comment ends an address group early in addressparser, turning display text into a recipient](https://github.com/advisories/GHSA-m943-m63m-w62w).
- **moderate**, affected `>=3.0.0 <10.1.4`: [Nodemailer: A ">" inside a quoted local part ends an angle-addr early in addressparser, delivering to a domain the header does not name](https://github.com/advisories/GHSA-85x2-q946-cp5h).
- **moderate**, affected `>=3.0.0 <=10.0.12`: [Nodemailer: Quadratic backtracking in SMTP AUTH mechanism detection regexes allows pre-auth remote denial of service](https://github.com/advisories/GHSA-4ffr-jq9g-5ffx).
- **moderate**, affected `>=3.0.0 <=10.0.12`: [Nodemailer: RFC 5322 comment inside an angle-bracket address is never stripped](https://github.com/advisories/GHSA-g73g-hqqh-jr95).
- **moderate**, affected `>=3.0.0 <=10.0.9`: [Nodemailer: Quadratic (O(n^2)) SMTP client reply parsing lets a malicious server or MITM cause a pre-auth remote denial of service](https://github.com/advisories/GHSA-4g23-2xm8-66gc).

### qs

- **moderate**, affected `>=6.7.0 <=6.16.0`: [qs : qs.stringify with arrayFormat 'comma' throws an uncaught TypeError on array elements carrying a non-callable own toString (DoS)](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw).

### undici

- **moderate**, affected `>=8.0.0 <8.12.2`: [undici vulnerable to Denial of Service via unbounded memory in the EventSource parser](https://github.com/advisories/GHSA-4qv8-2p9j-2685).
- **moderate**, affected `>=8.0.0 <8.12.2`: [undici vulnerable to Subresource Integrity bypass via non-lowercase algorithm tokens](https://github.com/advisories/GHSA-f72v-6w45-q472).
- **high**, affected `>=8.0.0 <8.12.2`: [undici vulnerable to Denial of Service via unhandled error on excessive content-encodings](https://github.com/advisories/GHSA-xjj6-f33q-929c).
- **high**, affected `>=8.0.0 <8.12.2`: [undici vulnerable to cache poisoning and cross-user disclosure via cross-origin redirects](https://github.com/advisories/GHSA-4w7w-5xrc-9h26).
- **high**, affected `>=8.0.0 <8.12.2`: [undici vulnerable to TLS certificate validation bypass via dropped tls options in Agent](https://github.com/advisories/GHSA-2m5v-pch6-74hx).
- **high**, affected `>=8.0.0 <8.12.2`: [undici vulnerable to Denial of Service via TLS 1.2 certificate-changing renegotiation](https://github.com/advisories/GHSA-qrxm-fqhp-jwvm).
- **moderate**, affected `>=8.0.0 <8.12.2`: [undici WebSocket client vulnerable to Denial of Service via unbounded automatic PONG buffering](https://github.com/advisories/GHSA-9fm3-97px-rjf6).
- **moderate**, affected `>=8.0.0 <8.12.2`: [undici vulnerable to Denial of Service via unhandled exception in the decompress interceptor](https://github.com/advisories/GHSA-55wc-3pg8-jfw6).

### valibot

- **moderate**, affected `<=1.4.1`: [Valibot: record() issue paths can make flatten() throw for inherited Object property names](https://github.com/advisories/GHSA-5qjj-4xww-7phc).

