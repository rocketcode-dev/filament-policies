import { createClient } from "redis";

import type {
  RedisClient,
  RedisConnectionHealth,
  RedisConnectionOptions,
  RedisErrorHandler,
} from "./types.js";

function budget(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
    throw new RangeError(`${name} must be a positive timer-safe integer`);
  return value;
}

function defaultErrorHandler(): void {
  console.error("Redis connection operation failed");
}

function bounded<T>(
  pending: Promise<T>, milliseconds: number, signal?: AbortSignal,
): Promise<T> {
  let cleanup = () => {};
  const result = new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal?.reason);
    const timer = setTimeout(
      () => {
        const error = new Error("Redis operation timed out");
        error.name = "RedisTimeoutError";
        reject(error);
      }, milliseconds,
    );
    cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject);
  });
  return result.finally(() => cleanup());
}

export class RedisConnection {
  readonly #abort = new AbortController();
  readonly #client: RedisClient;
  readonly #commandTimeout: number;
  readonly #connectTimeout: number;
  readonly #maximum: number;
  readonly #onError: RedisErrorHandler;
  readonly #owned: boolean;
  #closed = false;
  #closing: Promise<void> | undefined;
  #lastError: Error | undefined;
  #opening: Promise<void> | undefined;
  #pending = 0;

  constructor(options: RedisConnectionOptions = {}) {
    if (options.client !== undefined && options.url !== undefined)
      throw new TypeError(
        "url cannot be used with an application-owned client",
      );
    this.#commandTimeout = budget(options.commandTimeoutMs ?? 5_000,
      "commandTimeoutMs");
    this.#connectTimeout = budget(options.connectTimeoutMs ?? 5_000,
      "connectTimeoutMs");
    this.#maximum = budget(options.maxPendingCommands ?? 1_000,
      "maxPendingCommands");
    this.#owned = options.client === undefined;
    this.#client = options.client ?? createClient({
      ...(options.url === undefined ? {} : { url: options.url }),
      commandsQueueMaxLength: Math.max(this.#maximum, 16),
      commandOptions: { timeout: this.#commandTimeout },
      disableOfflineQueue: true,
      socket: {
        connectTimeout: this.#connectTimeout, reconnectStrategy: false,
      },
    });
    this.#onError = options.onError ?? defaultErrorHandler;
    this.#client.on("error", (error) => {
      this.#lastError = error;
      try {
        Promise.resolve(this.#onError(error)).catch(defaultErrorHandler);
      } catch {
        defaultErrorHandler();
      }
    });
  }

  get client(): RedisClient {
    return this.#client;
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    this.#abort.abort(new Error("Redis connection is closed"));
    this.#closing = Promise.resolve().then(() => {
      if (this.#owned && this.#client.isOpen) this.#client.destroy?.();
    });
    return this.#closing;
  }

  async eval(
    script: string, options: { keys: string[]; arguments: string[] },
  ): Promise<unknown> {
    await this.open();
    return this.run(
      () => this.#client.eval(script, options), this.#commandTimeout,
    );
  }

  health(): RedisConnectionHealth {
    return Object.freeze({
      ownership: this.#owned ? "package" : "application",
      open: this.#client.isOpen,
      ready: this.#client.isReady,
      closed: this.#closed,
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
    });
  }

  async open(): Promise<void> {
    if (this.#closed) throw new Error("Redis connection is closed");
    if (this.#client.isReady) return;
    if (this.#opening !== undefined) return this.#opening;
    this.#opening = this.run(async () => {
      if (!this.#client.isOpen) await this.#client.connect();
      if (!this.#client.isReady)
        throw new Error("Redis client opened but did not become ready");
    }, this.#connectTimeout);
    try {
      await this.#opening;
    } finally {
      this.#opening = undefined;
    }
  }

  async ping(): Promise<number> {
    await this.open();
    const started = performance.now();
    const reply = await this.run(
      () => this.#client.ping(), this.#commandTimeout,
    );
    if (reply !== "PONG") throw new Error("Unexpected Redis PING reply");
    return performance.now() - started;
  }

  private async run<T>(operation: () => Promise<T>, timeout: number)
  : Promise<T> {
    if (this.#closed) throw new Error("Redis connection is closed");
    if (this.#pending >= this.#maximum)
      throw new Error("Redis pending-operation capacity exceeded");
    this.#pending++;
    const pending = Promise.resolve().then(() => {
      this.#abort.signal.throwIfAborted();
      return operation();
    });
    /* Retain slots until actual work settles, even after local timeouts. */
    pending.then(() => { this.#pending--; }, () => { this.#pending--; });
    try {
      return await bounded(pending, timeout, this.#abort.signal);
    } catch (error) {
      if (!this.#closed && this.#owned && this.#client.isOpen &&
        error instanceof Error && error.name === "RedisTimeoutError")
        this.#client.destroy?.();
      throw error;
    }
  }
}

export function createRedisConnection(
  options?: RedisConnectionOptions,
): RedisConnection {
  return new RedisConnection(options);
}

export async function openRedisConnection(
  options?: RedisConnectionOptions,
): Promise<RedisConnection> {
  const connection = createRedisConnection(options);
  await connection.open();
  return connection;
}
