import type {
  Application,
  ContextMeta as BaseContext,
  FrameworkMeta,
  Request,
  ResponseDescription,
} from "filamentjs";
import { MAX_WIRE_INTEGER } from "./constants.js";
import type {
  AppMeta,
  ContextMeta,
  FixedWindowLimit,
  LimitDecision,
  Plan,
  RateLimitDecision,
  SetupOptions,
} from "./types.js";
const installed = new WeakSet<object>();
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const QUOTA_PROBLEM =
  "https://iana.org/assignments/http-problem-types#quota-exceeded";
function validateLimit(limit: FixedWindowLimit): void {
  if (!NAME.test(limit.id)) throw new TypeError("limit id is invalid");
  if (!Number.isSafeInteger(limit.capacity) || limit.capacity < 1 ||
    limit.capacity > MAX_WIRE_INTEGER)
    throw new RangeError("limit capacity must fit a positive HTTP integer");
  if (
    !Number.isSafeInteger(limit.windowSeconds) ||
    limit.windowSeconds < 1 ||
    !Number.isSafeInteger(limit.windowSeconds * 1_000)
  )
    throw new RangeError("limit window milliseconds must be positive and safe");
}
function validatePlans(plans: Readonly<Record<string, Plan>>): void {
  if (Object.keys(plans).length === 0)
    throw new TypeError("at least one plan is required");
  for (const [planName, plan] of Object.entries(plans)) {
    if (!NAME.test(planName)) throw new TypeError("plan name is invalid");
    for (const [bucket, config] of Object.entries(plan.buckets)) {
      if (!NAME.test(bucket) || config.limits.length === 0)
        throw new TypeError("bucket name or limits are invalid");
      const ids = new Set<string>();
      for (const limit of config.limits) {
        validateLimit(limit);
        if (ids.has(limit.id)) throw new TypeError("duplicate limit id");
        ids.add(limit.id);
      }
    }
  }
}
function fields(decision: RateLimitDecision): { policy: string; rate: string } {
  return {
    policy: decision.limits
      .map(
        (item) => `"${item.policy}";q=${item.capacity};w=${item.windowSeconds}`,
      )
      .join(","),
    rate: decision.limits
      .map(
        (item) =>
          `"${item.policy}";r=${item.remaining};t=${item.resetAfterSeconds}`,
      )
      .join(","),
  };
}
function validDecision(
  value: RateLimitDecision,
  charges: readonly {
    readonly policy: string;
    readonly capacity: number;
    readonly windowSeconds: number;
  }[],
): boolean {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof value.allowed !== "boolean" ||
    !Array.isArray(value.limits) ||
    value.limits.length !== charges.length
  )
    return false;
  const limits = value.limits as readonly LimitDecision[];
  for (let index = 0; index < charges.length; index++) {
    const charge = charges[index]!;
    const limit = limits[index];
    if (
      typeof limit !== "object" ||
      limit === null ||
      limit.policy !== charge.policy ||
      limit.capacity !== charge.capacity ||
      limit.windowSeconds !== charge.windowSeconds ||
      !Number.isSafeInteger(limit.remaining) ||
      limit.remaining < 0 ||
      limit.remaining > limit.capacity ||
      !Number.isSafeInteger(limit.resetAfterSeconds) ||
      limit.resetAfterSeconds < 0 ||
      limit.resetAfterSeconds > MAX_WIRE_INTEGER ||
      typeof limit.violated !== "boolean"
    )
      return false;
  }
  return value.allowed === !limits.some((limit) => limit.violated);
}
export function setup<
  A extends FrameworkMeta & AppMeta,
  C extends BaseContext & ContextMeta,
>(app: Application<A, C>, options: SetupOptions): void {
  if (installed.has(app))
    throw new Error("rate-limiting is already installed on this application");
  validatePlans(options.plans);
  const plans = structuredClone(options.plans);
  const report = (error: unknown) => {
    try {
      Promise.resolve(options.onError?.(error)).catch(() => {
        console.error("Rate-limit error callback failed");
      });
    } catch {
      console.error("Rate-limit error callback failed");
    }
  };
  if (
    options.defaultPlan !== undefined &&
    !Object.hasOwn(plans, options.defaultPlan)
  )
    throw new TypeError("defaultPlan is unknown");
  async function rateLimitingMiddleware(
    req: Request<A, C>,
  ): Promise<void | ResponseDescription> {
    const endpoint = req.endpointMeta.rateLimiting;
    if (endpoint === false || endpoint === undefined) return;
    let resolvedPlan: string | undefined;
    let subject: string | undefined;
    try {
      resolvedPlan = await options.resolvePlan?.(req);
      req.signal.throwIfAborted();
      subject = await options.resolveSubject(req);
      req.signal.throwIfAborted();
    } catch (error) {
      req.signal.throwIfAborted();
      report(error);
      return { statusCode: 503, body: "Rate-limit identity unavailable" };
    }
    const planName = resolvedPlan ?? endpoint.plan ?? options.defaultPlan;
    if (
      typeof planName !== "string" ||
      typeof subject !== "string" ||
      subject.length === 0 ||
      subject.length > 512 ||
      subject.includes("\u0000")
    ) {
      return {
        statusCode: 401,
        body: "Rate-limit identity or plan unavailable",
      };
    }
    const plan = Object.hasOwn(plans, planName) ? plans[planName] : undefined;
    if (plan === undefined) {
      return { statusCode: 500, body: "Rate-limit configuration error" };
    }
    try {
      const bucketNames = endpoint.buckets.map((bucket) => bucket.name);
      if (new Set(bucketNames).size !== bucketNames.length)
        throw new Error("endpoint repeats a rate-limit bucket");
      const charges = endpoint.buckets.flatMap((bucket) => {
        const definition = Object.hasOwn(plan.buckets, bucket.name)
          ? plan.buckets[bucket.name]
          : undefined;
        if (definition === undefined)
          throw new Error(`Unknown rate-limit bucket: ${bucket.name}`);
        const cost = bucket.cost ?? 1;
        if (!Number.isSafeInteger(cost) || cost < 1)
          throw new RangeError("rate-limit cost must be positive");
        return definition.limits.map((limit) => ({
          key: [planName, bucket.name, limit.id, subject].join("\u0000"),
          policy: `${planName}.${bucket.name}.${limit.id}`,
          capacity: limit.capacity,
          windowSeconds: limit.windowSeconds,
          cost,
        }));
      });
      if (charges.length === 0)
        throw new Error("endpoint has no rate-limit buckets");
      req.signal.throwIfAborted();
      const decision = await options.store.consume(charges);
      req.signal.throwIfAborted();
      if (!validDecision(decision, charges))
        throw new Error("rate-limit store returned an invalid decision");
      req.context.rateLimiting = Object.freeze({
        plan: planName,
        subject,
        decision,
      });
      const serialized = fields(decision);
      const headers: Record<string, string> = {
        "RateLimit-Policy": serialized.policy,
        RateLimit: serialized.rate,
      };
      if (!decision.allowed) {
        const retry = decision.limits.reduce((maximum, item) =>
          item.violated ? Math.max(maximum, item.resetAfterSeconds) : maximum,
        0);
        headers["Retry-After"] = retry.toString();
        headers["Content-Type"] = "application/problem+json";
        return {
          statusCode: 429,
          headers: { set: headers },
          body: JSON.stringify({
            type: QUOTA_PROBLEM,
            title:
              "Request cannot be satisfied as assigned quota has been exceeded",
            "violated-policies": decision.limits
              .filter((item) => item.violated)
              .map((item) => item.policy),
          }),
        };
      }
      return { headers: { set: headers } };
    } catch (error) {
      req.signal.throwIfAborted();
      report(error);
      if (endpoint.failOpen === true) return;
      return { statusCode: 503, body: "Rate limiter unavailable" };
    }
  }
  app.use(rateLimitingMiddleware);
  installed.add(app);
}
