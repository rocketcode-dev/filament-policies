# FilamentJS policies

Opinionated, composable policies for
[FilamentJS](https://www.npmjs.com/package/filamentjs). Each package is
independently installable, uses secure defaults, and documents the Filament
lifecycle stages it can and cannot affect.

All package names use the `@filamentjs/` scope.

| Package | Status | Purpose |
| --- | --- | --- |
| [request-logging][logging] | Beta | Completion logs |
| [rate-limiting][limits] | Beta | Atomic fixed-window quotas |
| [static-resources][static] | Beta | Versioned, bounded resource reads |
| [redis][redis] | Mixed | Beta single-primary rate-limit support |
| [foundation][foundation] | Alpha | Shared user, session and lifecycle types |
| [idempotency][idempotency] | Alpha | Duplicate suppression and replay |
| [output-format][format] | Alpha | JSON, JSONP and YAML negotiation |
| [cache][cache] | Alpha | Local representation cache |
| [oauth-authorization-code][oauth] | Alpha | OAuth code/PKCE and tokens |
| [oauth-client-authentication][client] | Alpha | OAuth client authentication |
| [proxy][proxy] | Alpha | Explicit upstream routes |
| security-headers | Deferred | Named security-header profiles |

[logging]: policies/request-logging/README.md
[limits]: policies/rate-limiting/README.md
[static]: policies/static-resources/README.md
[redis]: redis/README.md
[foundation]: foundation/README.md
[idempotency]: policies/idempotency/README.md
[format]: policies/output-format/README.md
[cache]: policies/cache/README.md
[oauth]: policies/oauth-authorization-code/README.md
[client]: policies/oauth-client-authentication/README.md
[proxy]: policies/proxy/README.md

The three beta policies target Node 24 and exactly Filament 0.7.0. They have
received focused hardening and testing, but need use in real applications
before their interfaces or maturity can be called stable. Interfaces may change
as development experience reveals gaps; no API freeze is promised.

Logging is bounded and best effort, static asset directories require trusted
writers, and rate limiting supports local storage or one Redis primary.
Redis Cluster/Sentinel and the Redis OAuth and idempotency adapters remain
experimental/alpha. Versions and npm release tags are unchanged.

The living implementation plan is maintained in `PROJECT.md` locally. Package
READMEs are the public source of installation and API guidance.

Install only the policies an application uses, plus their documented peers:

```sh
npm install @filamentjs/request-logging filamentjs
```

Each policy exports a named `setup(app, options?)` function and composable
`AppMeta`/`ContextMeta` types where it contributes metadata. Intersect those
types at `createApp`, call the relevant setup functions, then mark only the
endpoints that need opt-in policies. The package READMEs contain complete typed
examples and the sequencing constraints that actually apply.

## Request body ordering

Each policy README describes whether it consumes the request body. Register
authentication, authorisation, and rate limiting before the first middleware
that consumes it. First access to `req.body`, even without awaiting it, gives
body validation priority over middleware; destructuring or spreading the
request can also trigger that access. Body readers run eagerly regardless of
registration order. Keep early access-control hooks body-independent where
possible.

## Releasing policies

From any working directory, run these scripts by their path:

```sh
node prepare-policies.mjs
node publish-policies.mjs --dry-run
node publish-policies.mjs
```

Preparation sets every `policies/*` package version and its `filamentjs` peer
from `../filament/package.json`, updates policy-to-policy peers and lockfiles,
and runs all policy test suites. Any failed suite returns exit code 100.
Install each policy's development dependencies before running preparation.

Publishing always runs preparation first and stops if it fails. `--dry-run`
is forwarded to every `npm publish`; preparation still updates versions and
runs tests. Publishing stops at the first publish failure; packages already
published remain published. The `foundation` and `redis` support packages
are released separately.

## License

ISC
