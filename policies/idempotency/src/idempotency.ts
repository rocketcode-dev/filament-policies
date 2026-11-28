import { createHash } from "node:crypto";
import type {
  Application,
  ContextMeta as BaseContext,
  FrameworkMeta,
  Request,
  Response,
  ResponseDescription,
} from "filamentjs";
import type {
  AppMeta,
  ContextMeta,
  IdempotencyRecord,
  SetupOptions,
} from "./types.js";
const installed = new WeakSet<object>();
const SAFE_HEADERS = ["content-language", "content-type", "etag", "location"];
function header(req: Request, name: string): string | undefined {
  const value = req.headers.get(name);
  return Array.isArray(value)
    ? value.length === 1
      ? value[0]
      : undefined
    : (value ?? undefined);
}
function canonicalQuery(req: Request): string {
  return Object.entries(req.query)
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map(
        (item) => `${encodeURIComponent(name)}=${encodeURIComponent(item)}`,
      ),
    )
    .join("&");
}
async function fingerprint(req: Request): Promise<string> {
  const hash = createHash("sha256");
  hash.update(req.method);
  hash.update("\0");
  hash.update(req.path);
  hash.update("\0");
  hash.update(canonicalQuery(req));
  hash.update("\0");
  hash.update(header(req, "content-type") ?? "");
  hash.update("\0");
  const body = await req.body;
  if (body === undefined)
    throw new Error("Idempotency requires a buffered request body");
  hash.update(body);
  return hash.digest("base64url");
}
function record(
  res: Response,
  body: Buffer,
  fingerprintValue: string,
): IdempotencyRecord {
  const headers: Record<string, string> = {};
  for (const name of SAFE_HEADERS) {
    const value = res.headers.get(name);
    if (typeof value === "string") headers[name] = value;
  }
  return {
    fingerprint: fingerprintValue,
    statusCode: res.statusCode,
    headers,
    body: Buffer.from(body),
  };
}
function validReplay(
  value: IdempotencyRecord,
  expectedFingerprint: string,
  maximum: number,
): boolean {
  if (
    typeof value !== "object" ||
    value === null ||
    value.fingerprint !== expectedFingerprint ||
    !Number.isSafeInteger(value.statusCode) ||
    value.statusCode < 200 ||
    value.statusCode > 599 ||
    !Buffer.isBuffer(value.body) ||
    value.body.byteLength > maximum ||
    typeof value.headers !== "object" ||
    value.headers === null
  )
    return false;
  return Object.entries(value.headers).every(
    ([name, field]) =>
      name === name.toLowerCase() &&
      SAFE_HEADERS.includes(name) &&
      typeof field === "string",
  );
}
function replay(value: IdempotencyRecord): ResponseDescription {
  return {
    statusCode: value.statusCode,
    headers: {
      set: {
        ...value.headers,
        "Idempotency-Replayed": "true",
      },
    },
    body: value.body,
  };
}

export function setup<
  A extends FrameworkMeta & AppMeta,
  C extends BaseContext & ContextMeta,
>(app: Application<A, C>, options: SetupOptions): void {
  if (installed.has(app))
    throw new Error("idempotency is already installed on this application");
  const ttlDefault = options.defaultTtlSeconds ?? 86_400,
    maximum = options.maxBodyBytes ?? 4 * 1024 * 1024;
  if (
    !Number.isSafeInteger(ttlDefault) ||
    ttlDefault < 1 ||
    !Number.isSafeInteger(maximum) ||
    maximum < 1
  )
    throw new RangeError("idempotency TTL and body limit must be positive");
  async function idempotencyMiddleware(
    req: Request<A, C>,
  ): Promise<void | ResponseDescription> {
    const config = req.endpointMeta.idempotency;
    if (config === false || config === undefined) return;
    if (req.method !== "POST" && req.method !== "PATCH") {
      return { statusCode: 500, body: "Idempotency configuration error" };
    }
    const raw = req.headers.get("idempotency-key");
    const key = Array.isArray(raw)
      ? raw.length === 1
        ? raw[0]
        : undefined
      : (raw ?? undefined);
    if (key === undefined) {
      if (config.required !== false) {
        return { statusCode: 400, body: "Idempotency-Key is required" };
      }
      return;
    }
    if (key.length < 1 || key.length > 255 || !/^[\x21-\x7E]+$/.test(key)) {
      return { statusCode: 400, body: "Invalid Idempotency-Key" };
    }
    const ttl = config.ttlSeconds ?? ttlDefault;
    if (!Number.isSafeInteger(ttl) || ttl < 1) {
      return { statusCode: 500, body: "Idempotency configuration error" };
    }
    const scope = await options.resolveScope(req);
    if (!scope || scope.length > 1024 || scope.includes("\0")) {
      return { statusCode: 401, body: "Idempotency scope unavailable" };
    }
    const scoped = `${scope}\0${req.method}\0${req.path}`;
    const print = await fingerprint(req);
    req.signal.throwIfAborted();
    try {
      const result = await options.store.acquire(
        scoped,
        key,
        print,
        ttl * 1_000,
      );
      if (result.status === "conflict") {
        return {
          statusCode: 409,
          body: "Idempotency-Key conflicts with an earlier request",
        };
      }
      if (result.status === "in-progress") {
        return {
          statusCode: 409,
          body: "An operation with this Idempotency-Key is in progress",
        };
      }
      if (result.status === "replay") {
        if (!validReplay(result.record, print, maximum))
          throw new Error("idempotency store returned an invalid replay");
        return replay(result.record);
      }
      if (
        result.status !== "acquired" ||
        typeof result.token !== "string" ||
        result.token.length < 1 ||
        result.token.length > 1024 ||
        result.token.includes("\u0000")
      )
        throw new Error("idempotency store returned an invalid acquisition");
      req.context.idempotency = {
        scope: scoped,
        key,
        fingerprint: print,
        token: result.token,
        ttlMs: ttl * 1_000,
        completed: false,
      };
    } catch (error) {
      options.onError?.(error);
      return { statusCode: 503, body: "Idempotency store unavailable" };
    }
  }
  async function idempotencyCapture(
    req: Request<A, C>,
    res: Response,
  ): Promise<void> {
    const state = req.context.idempotency;
    if (!state || state.completed || res.streaming) return;
    const body = res.body;
    try {
      if (body === null || body.byteLength > maximum)
        throw new Error("Idempotent response cannot be safely captured");
      const saved = await options.store.complete(
        state.scope,
        state.key,
        state.token,
        record(res, body, state.fingerprint),
        state.ttlMs,
      );
      if (saved !== true)
        throw new Error("Idempotency lease ownership was lost");
      state.completed = true;
    } catch (error) {
      options.onError?.(error);
      state.completed = true;
      res.statusCode = 503;
      res.headers.set("Content-Type", "text/plain; charset=utf-8");
      res.body = "Idempotency store unavailable";
    }
  }
  async function idempotencyFinalizer(
    req: Request<A, C>,
    res: Response,
  ): Promise<void> {
    const state = req.context.idempotency;
    if (!state || state.completed || !state.captured || res.streaming) return;
    const body = Buffer.concat(state.captured);
    if (body.byteLength > maximum) {
      options.onError?.(
        new Error("Idempotent response exceeded capture limit"),
      );
      return;
    }
    try {
      const saved = await options.store.complete(
        state.scope,
        state.key,
        state.token,
        record(res, body, state.fingerprint),
        state.ttlMs,
      );
      if (saved !== true)
        throw new Error("Idempotency lease ownership was lost");
      state.completed = true;
    } catch (error) {
      options.onError?.(error);
    }
  }
  app.use(idempotencyMiddleware);
  app.onTransform(idempotencyCapture);
  // Error responses bypass transformers; capture their emitted final bytes.
  app.onError((_error, req, res) => {
    const state = req.context.idempotency;
    if (!state || state.completed) return;
    const captured: Buffer[] = [];
    state.captured = captured;
    let bytes = 0;
    const capture = (data: Buffer) => {
      if (!state.captured) return;
      bytes += data.byteLength;
      if (bytes > maximum) {
        captured.length = 0;
        delete state.captured;
        options.onError?.(new Error("Idempotent response exceeded limit"));
        return;
      }
      captured.push(Buffer.from(data));
    };
    res.on("send", capture);
    res.on("sendChunk", capture);
  });
  app.onFinalize(idempotencyFinalizer);
  installed.add(app);
}
