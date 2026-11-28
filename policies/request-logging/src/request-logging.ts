import type {
  Application,
  ContextMeta as FilamentContextMeta,
  FrameworkMeta,
  Request,
  Response,
} from "filamentjs";

import type {
  AppMeta,
  ContextMeta,
  RequestLogFailureStage,
  RequestLogFormatter,
  RequestLogRecord,
  RequestLogSink,
  RequestLoggingSkipReason,
  SetupOptions,
} from "./types.js";

const registeredApplications = new WeakSet<object>();

function escapeLogField(value: string): string {
  const controls = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
  return value.replace(controls, (character) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export const formatRequestLog: RequestLogFormatter = (record): string => {
  const requestId = escapeLogField(record.requestId);
  const method = escapeLogField(record.method);
  const path = escapeLogField(record.path);
  return `[${requestId}] ${method} ${path} - ${record.statusCode} ` +
    `${record.mode} ${record.latencyMs}ms`;
};

function defaultSink(
  _record: Readonly<RequestLogRecord>,
  formattedLine: string,
): void {
  console.log(formattedLine);
}

function defaultErrorReporter(): void {
  console.error("Request logging callback failed");
}

function assertOptionalFunction(name: string, value: unknown): void {
  if (value !== undefined && typeof value !== "function") {
    throw new TypeError(`${name} must be a function`);
  }
}

function endpointEnabled(meta: {
  readonly requestLogging?: AppMeta["requestLogging"] | undefined;
}): boolean {
  return (
    meta.requestLogging !== false && meta.requestLogging?.enabled !== false
  );
}

function calculateLatency(now: () => number, startTime: number): number {
  const value = now() - startTime;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

async function safelyReportFailure(
  reporter: NonNullable<SetupOptions["onError"]>,
  error: unknown,
  stage: RequestLogFailureStage,
): Promise<void> {
  try {
    await reporter(error, stage);
  } catch {
    defaultErrorReporter();
  }
}

export function setup<
  A extends FrameworkMeta & AppMeta,
  C extends FilamentContextMeta & ContextMeta,
>(app: Application<A, C>, options: SetupOptions = {}): void {
  if (typeof app !== "object" || app === null) {
    throw new TypeError("app must be a Filament Application");
  }
  if (typeof app.onFinalize !== "function") {
    throw new TypeError("app must provide onFinalize()");
  }
  assertOptionalFunction("options.sink", options.sink);
  assertOptionalFunction("options.formatter", options.formatter);
  assertOptionalFunction("options.now", options.now);
  assertOptionalFunction("options.onSkip", options.onSkip);
  assertOptionalFunction("options.onError", options.onError);
  if (registeredApplications.has(app)) {
    throw new Error(
      "request-logging is already registered on this application",
    );
  }

  const maximum = options.maxPendingRecords ?? 1_000;
  if (!Number.isSafeInteger(maximum) || maximum < 1)
    throw new RangeError("maxPendingRecords must be a positive safe integer");
  let pending = 0;
  let overflowPending = false;
  let overflowReported = false;
  const sink: RequestLogSink = options.sink ?? defaultSink;
  const formatter = options.formatter ?? formatRequestLog;
  const now = options.now ?? Date.now;
  const onError = options.onError ?? defaultErrorReporter;
  const onSkip = options.onSkip;

  async function reportSkip(reason: RequestLoggingSkipReason): Promise<void> {
    if (!onSkip) return;
    try {
      await onSkip(reason);
    } catch (error) {
      await safelyReportFailure(onError, error, "diagnostic");
    }
  }

  async function deliver(record: Readonly<RequestLogRecord>): Promise<void> {
    let line: string;
    try {
      line = formatter(record);
    } catch (error) {
      await safelyReportFailure(onError, error, "formatter");
      return;
    }

    try {
      await sink(record, line);
    } catch (error) {
      await safelyReportFailure(onError, error, "sink");
    }
  }

  function schedule(work: () => Promise<void>): void {
    if (pending >= maximum) {
      if (!overflowPending && !overflowReported) {
        overflowPending = true;
        overflowReported = true;
        setImmediate(() => {
          const diagnostic = onSkip
            ? reportSkip("delivery-capacity")
            : Promise.resolve().then(() => {
              console.error("Request log delivery capacity exceeded");
            });
          void diagnostic.catch(defaultErrorReporter).finally(() => {
            overflowPending = false;
          });
        });
      }
      return;
    }
    pending++;
    setImmediate(() => {
      void work().catch(defaultErrorReporter).finally(() => {
        pending--;
        overflowReported = false;
      });
    });
  }

  function scheduleDelivery(record: Readonly<RequestLogRecord>): void {
    schedule(() => deliver(record));
  }

  function scheduleSkip(reason: RequestLoggingSkipReason): void {
    if (onSkip) schedule(() => reportSkip(reason));
  }

  function requestLoggingFinalizer(
    req: Request<A, C>,
    res: Response,
  ): void {
    if (!endpointEnabled(req.endpointMeta)) {
      scheduleSkip("endpoint-disabled");
      return;
    }

    const observed = req.context.application?.observed;
    if (!observed) {
      scheduleSkip("missing-observation");
      return;
    }
    if (!observed.requestInfo) {
      scheduleSkip("missing-request-info");
      return;
    }
    if (!observed.requestInfo.method) {
      scheduleSkip("missing-method");
      return;
    }
    if (!observed.requestInfo.path) {
      scheduleSkip("missing-path");
      return;
    }

    let latencyMs: number;
    try {
      latencyMs = calculateLatency(now, observed.startTime);
    } catch (error) {
      schedule(() => safelyReportFailure(onError, error, "diagnostic"));
      return;
    }
    const record = Object.freeze<RequestLogRecord>({
      requestId: observed.requestId,
      method: observed.requestInfo.method,
      path: observed.requestInfo.path,
      statusCode: res.statusCode,
      mode: res.streaming ? "streaming" : "buffered",
      latencyMs,
    });

    scheduleDelivery(record);
  }

  app.onFinalize(requestLoggingFinalizer);
  registeredApplications.add(app);
}
