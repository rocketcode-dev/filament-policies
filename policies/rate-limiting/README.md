# @filamentjs/rate-limiting

Named, caller-specific rate-limit buckets with multiple simultaneous fixed
windows. Endpoints can share a bucket, use independent cost groups, or
atomically charge several buckets in one request.

**Status: Beta**

Hardened and tested, but awaiting use in real applications. The interface may
change as development experience reveals gaps; no API freeze is promised.

## Key features

- Named endpoint buckets shared across routes, with per-endpoint request cost.
- Multiple fixed-window limits and plan-specific quota definitions per bucket.
- Trusted subject and plan resolver hooks plus secure missing-identity failure.
- Bounded standalone state and an optional atomic server-time Redis adapter.
- All-or-none multi-bucket accounting with explicit 401, 429, and 503 behavior.

## Quick start

```sh
npm install @filamentjs/rate-limiting filamentjs
```

```ts
import { createApp, type ContextMeta as BaseContext, type FrameworkMeta } from "filamentjs";
import {
  createStandaloneStore,
  setup,
  type AppMeta,
  type ContextMeta,
} from "@filamentjs/rate-limiting";

const store = createStandaloneStore({ maxEntries: 100_000 });
const app = createApp<FrameworkMeta & AppMeta, BaseContext & ContextMeta>(
  { application: { maxRequestSize: "1MiB" } },
  {},
);
setup(app, {
  store,
  defaultPlan: "basic",
  plans: {
    basic: {
      buckets: {
        groupA: { limits: [{ id: "second", capacity: 100, windowSeconds: 1 }] },
        groupB: { limits: [{ id: "second", capacity: 5, windowSeconds: 1 }] },
      },
    },
  },
  resolveSubject: () => "replace-with-authenticated-subject",
});
app.get(
  "/expensive",
  { rateLimiting: { buckets: [{ name: "groupB", cost: 1 }] } },
  async (_req, res) => res.json({ ok: true }),
);
// On shutdown: await app.close(); await store.close();
```

Requires Node 24+ and the exact supported peer `filamentjs@0.7.0`.

## How it works and options

Endpoints sharing `groupA` share its quota for the same subject; `groupB`
remains independent, and one request may atomically charge both.

The standalone store is bounded, single-process, non-durable, and uses fixed
windows. Rejected multi-limit attempts consume no quota, so a failed batch never
partially charges another bucket. Operators must synchronize participating host
clocks. This policy is not designed to maintain rate-limit consistency across
large geographic distances, and it makes no millisecond-precision claim.

Storage and configuration errors fail closed with 503 unless an endpoint
explicitly chooses `failOpen`. Missing subject/plan fails closed with 401.
`resolvePlan(req)` takes precedence over endpoint/default plan selection, which
allows an earlier authentication policy to place user/subscription data in
context. No forwarding header is trusted as identity by default.

> **Draft warning:** `RateLimit-Policy` and `RateLimit` use
> `draft-ietf-httpapi-ratelimit-headers-11` (May 2026), a work in progress that
> may change. The wire serializer is isolated from store decisions. Rejections
> also send `Retry-After` and the draft quota-exceeded problem shape as
> `application/problem+json`. The wire format stays pinned to this revision.

Redis is optional. The beta Redis backend targets one primary through
`@filamentjs/redis`, using server-time Lua accounting. It is tested against
Redis 6.2.23 for contention, expiry, lost replies, stalled connections and
reopening on a later call. Redis Cluster and Sentinel topologies remain
experimental. Idempotency and OAuth adapters in that support package are alpha.

Requests cancelled during identity resolution are not charged. A command
already sent to Redis may count even if its reply is lost or the HTTP request
ends. Commands are never automatically retried; the default policy fails closed
with 503. Identity-hook failures stay closed even when failOpen is enabled.
Plan definitions are snapshotted at setup; reconfigure through a new setup/app.
Capacities are limited to 999,999,999,999,999 so advertised quota values fit
[HTTP Structured Fields][sf]. Window durations must fit safe milliseconds.
Batch size also affects response-header size; keep endpoint limits within the
header budget of the clients and proxies serving that endpoint.

[sf]: https://www.rfc-editor.org/rfc/rfc9651.html#section-3.3.1

Redis state must not evict live quota keys. Configure capacity and noeviction
for strict quota accounting. Restart or failover state loss can reset quotas;
stability here does not promise durable quotas across database loss. Use trusted
transport and credentials for remote Redis connections.

### Expiry and large counter populations

Redis is the recommended backend when API instances must share quotas and
counter cleanup must run outside Node. Each consume call sends one atomic
script covering only that request's counters. The script uses Redis time,
treats stale windows as empty on access, and attaches an absolute expiry to
accepted counters. Redis owns physical expiry; Node has no counter sweep or
cleanup timer on this path. Work scales with counters in the batch, not all
stored callers. A large atomic batch still occupies Redis while its script runs.

Install `@filamentjs/redis` separately and replace the standalone store above:

```ts
import {
  createRedisConnection,
  createRedisRateLimitStore,
} from "@filamentjs/redis";

const connection = createRedisConnection({ url: process.env.REDIS_URL });
await connection.open();
const store = createRedisRateLimitStore(connection);
// Pass store to setup(app, options), as in the quick start.
// On shutdown: await app.close(); await connection.close();
```

The standalone store lazily resets accessed counters and examines at most 64
other entries per consume call using a persistent sweep cursor. There are no
background timers or full-store scans. Idle expired entries remain within the
maxEntries bound until subsequent calls reclaim them or close() clears them.
Near capacity, unreclaimed expired entries can conservatively cause a store
failure until the sweep reaches them. Live counters are never evicted to make
room. Registering Redis avoids this in-process storage limit and cleanup work.

Both stores reject repeated counter keys within a batch and windows whose
millisecond conversion exceeds the safe integer range. Charge unique counters
in one batch; a rejected quota batch never partially consumes its other limits.
The Redis adapter accepts at most 4,096 charges per call by default; its
maxCharges option can set another positive safe integer limit. Large batches
share Redis execution time, so size this limit for the deployment. Connection
budgets default to 5 seconds for opening and each command, with at most 1,000
pending operations. These can be set through connectTimeoutMs,
commandTimeoutMs and maxPendingCommands on createRedisConnection().
Public interfaces and fixed-window semantics are unchanged.

### Public API

| Surface | Meaning |
| --- | --- |
| `setup(app, options)` | Registers the quota middleware once. |
| `createStandaloneStore(options?)` | Creates bounded, local fixed-window state. |
| `RateLimitStore` | Structural atomic backend contract implemented by `@filamentjs/redis`. |
| `AppMeta.rateLimiting` | `false`, or endpoint buckets, costs, optional plan, and `failOpen`. |
| `ContextMeta.rateLimiting` | Effective plan, subject, and immutable decision. |

The middleware runs before the route and can stop with 401, 429, or 503. It
does not transform response bodies and works with buffered or streaming routes.
Authenticate before identity-based resolution; use a deliberately safe
pre-authentication subject if limiting expensive authentication itself. Unknown
plans/buckets and invalid costs fail securely.

## Request body and registration order

Does not consume the request body itself. Keep `resolveSubject(req)` and
`resolvePlan(req)` body-independent to preserve that behaviour.

Register this policy before the first middleware that consumes the request
body, so quota checks retain priority over body validation. Authentication may
run first when quota identity depends on it; body-independent rate limiting
can run before authentication that consumes the body.

## Development and demo

From a source checkout:

```sh
npm test
npm run example
npm run demo
```

The unattended demo makes three live requests against a two-request window,
prints draft rate-limit fields and bodies, demonstrates the terminal 429, then
closes the server/store and exits. There is no pre-0.1 migration contract.

## License

ISC

## Runtime type guards

Every exported interface has a corresponding exported `is<TypeName>(value:
unknown)` guard: `isFixedWindowLimit`, `isPlan`, `isBucketCharge`,
`isRateLimitEndpointOptions`, `isAppMeta`, `isLimitDecision`,
`isRateLimitDecision`, `isContextMeta`, `isRateLimitStore`, `isSetupOptions`,
and `isStandaloneStoreOptions`.

`isPlan` checks bucket names, nonempty limit arrays, unique IDs per bucket,
and positive capacities that fit HTTP integers and safe millisecond windows. Empty bucket maps remain
valid, matching setup's existing validation. `isSetupOptions` requires at least
one valid named plan and checks that `defaultPlan`, when present, is an own
entry in `plans`. Endpoint guards require nonempty, unique bucket charges.
Decision guards check numeric bounds and consistency between `allowed` and
`violated`. Optional fields may be omitted; explicit `undefined` is rejected,
matching the package's exact optional property types.

Store methods and callbacks are checked for callability without executing them;
the guards cannot verify their signatures or returned values.
