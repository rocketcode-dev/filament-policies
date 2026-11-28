export interface RedisClient {
  readonly isOpen: boolean;
  readonly isReady: boolean;
  connect(): Promise<unknown>;
  ping(): Promise<string>;
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
  quit(): Promise<unknown>;
  destroy?(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type RedisErrorHandler = (error: Error) => void;

export interface RedisConnectionOptions {
  /** A node-redis URL; never log it because it may contain secrets. */
  readonly url?: string;
  /** Application-owned compatible client; never closed by this package. */
  readonly client?: RedisClient;
  readonly onError?: RedisErrorHandler;
  /** Wrapper command budget in milliseconds; defaults to 5,000. */
  readonly commandTimeoutMs?: number;
  /** Total opening budget in milliseconds; defaults to 5,000. */
  readonly connectTimeoutMs?: number;
  /** Wrapper operation count limit, including opening; defaults to 1,000. */
  readonly maxPendingCommands?: number;
}

export interface RedisConnectionHealth {
  readonly ownership: "package" | "application";
  readonly open: boolean;
  readonly ready: boolean;
  readonly closed: boolean;
  /** Unredacted diagnostic for trusted consumers; do not expose publicly. */
  readonly lastError?: Error;
}
