# `@filamentjs/request-logging`

Emits one concise completion record from Filament's finalized observation. It
uses a finalizer, so it sees successful and failed matched requests after the
response has been committed and cannot alter the response.

**Status: Beta**

Hardened and tested, but awaiting use in real applications. The interface may
change as development experience reveals gaps; no API freeze is promised.

## Key features

- One structured completion record and injection-safe default line per request.
- Successful, error, streaming, buffered, terminal-middleware, and 404 coverage
  when Filament retains the necessary observation fields.
- Endpoint opt-out plus explicit skip and callback-failure hooks.
- Pluggable synchronous or asynchronous sinks without a logging dependency.
- Query strings, headers, bodies, and thrown callback values omitted by default.

## Quick start

```sh
npm install @filamentjs/request-logging filamentjs
```

Initial compatibility: Node.js 24 LTS and exactly `filamentjs@0.7.0` while
Filament remains pre-1.0.

```ts
import { createApp, type FrameworkMeta } from "filamentjs";
import * as requestLogging from "@filamentjs/request-logging";

type AppMeta = FrameworkMeta & requestLogging.AppMeta;

const app = createApp<AppMeta>(
  {
    application: {
      maxRequestSize: "1MiB",
      observability: { enabled: true },
    },
  },
  {},
);

requestLogging.setup(app);

app.get("/hello", async (_req, res) => {
  await res.json({ hello: "world" });
});
```

## How it works and options

The default line is:

```text
[request-id] METHOD PATH - STATUS MODE LATENCYms
```

The request ID already contains a UTC timestamp. The default formatter escapes
ASCII/C1 controls and Unicode line separators so an untrusted path cannot inject another log line. Query
strings, headers, and bodies are not logged.

### Endpoint metadata

| Field                    | Default | Meaning                             |
| ------------------------ | ------- | ----------------------------------- |
| `requestLogging`         | enabled | Set to `false` to skip an endpoint. |
| `requestLogging.enabled` | `true`  | Set to `false` to skip an endpoint. |

Filament must retain observed method and path for the final status. When
observability is disabled or pruning removes either field, the policy emits no
partial line. `onSkip` can diagnose that configuration.

### Setup options

- `maxPendingRecords` bounds scheduled and in-flight jobs (default 1,000)
- `sink(record, formattedLine)` receives a frozen, structured record and the
  formatted line. It may be synchronous or asynchronous.
- `formatter(record)` replaces the default one-line formatter.
- `now()` supplies epoch milliseconds for deterministic tests.
- `onSkip(reason)` observes skipped logs, including `delivery-capacity`
- `onError(error, stage)` observes formatter, sink, or diagnostic callback
  failures.

The finaliser snapshots a frozen record and schedules formatting and delivery
for a later event-loop turn. Sink and diagnostic promises are independent of
request completion and later finalisers. Delivery calls may overlap; completion
order is not guaranteed. `app.close()` does not drain pending logs. Applications
requiring guaranteed delivery must manage sink flushing and shutdown themselves.
Only the record is passed to delivery; request/response objects are not passed.
Synchronous callbacks still share the event loop and should remain short.
At capacity, new jobs are dropped without waiting. One coalesced overflow
notification runs through onSkip, or a generic stderr warning when no hook is
configured. There can be at most maxPendingRecords pending jobs plus one
overflow diagnostic. A permanently stalled callback occupies its slot until it
settles. This is best-effort completion logging, not durable audit storage.

The default sink calls `console.log`. Callback failures are contained because
the response is already committed; the default error report deliberately omits
the thrown value in case a transport error contains credentials.

Custom formatters and sinks receive untrusted path text and must preserve
redaction and log-injection safety themselves.

### Lifecycle and composition

- Stage: finalizer.
- Registering twice on one application throws before the second finalizer is
  installed.
- Finalizer order controls whether logged latency includes earlier finalizer
  work.
- The policy does not need a transformer and does not change buffering.
- It can observe streaming, buffered, terminal-middleware, route-error, and 404
  completion only to the extent Filament's final observation retains method and
  path. Unmatched routes use default application metadata.
- Sink failure cannot change the response and does not stop later finalizers.

## Request body and registration order

Does not consume the request body. The finaliser reads Filament's completed
observation rather than accessing `req.body`; request-body telemetry is
controlled by Filament's observability settings.

## Development and demo

From a source checkout:

```sh
npm test
npm run example
npm run demo
```

The unattended demo starts a real Filament server, calls a logged endpoint and
an endpoint that opts out, prints the live responses/log evidence, closes the
server, and exits. Tests use the local Filament source configured by the root
`filament.yaml`; set `FILAMENTJS_SOURCE` to override that checkout.

## License

ISC
