import assert from "node:assert/strict";
import test from "node:test";
import {
  createRedisConnection,
  openRedisConnection,
  type RedisClient,
} from "../redis.js";

class FakeClient implements RedisClient {
  isOpen = false;
  isReady = false;
  connects = 0;
  quits = 0;
  destroyed = false;
  pingReply = "PONG";
  listener: ((error: Error) => void) | undefined;

  async connect(): Promise<void> {
    this.connects++;
    this.isOpen = true;
    this.isReady = true;
  }
  async ping(): Promise<string> {
    return this.pingReply;
  }
  async eval(): Promise<unknown> {
    return [1];
  }
  async quit(): Promise<void> {
    this.quits++;
    this.isOpen = false;
    this.isReady = false;
  }
  destroy(): void {
    this.destroyed = true;
  }
  on(_event: "error", listener: (error: Error) => void): this {
    this.listener = listener;
    return this;
  }
}

test("opens an injected client once and reports application ownership", async () => {
  const client = new FakeClient();
  const connection = await openRedisConnection({ client });
  await connection.open();
  assert.equal(client.connects, 1);
  assert.deepEqual(connection.health(), {
    ownership: "application",
    open: true,
    ready: true,
    closed: false,
  });
  await connection.close();
  assert.equal(client.quits, 0);
});

test("coalesces concurrent open calls", async () => {
  const client = new FakeClient();
  const connection = createRedisConnection({ client });
  await Promise.all([connection.open(), connection.open(), connection.open()]);
  assert.equal(client.connects, 1);
});

test("records client errors and calls the configured exporter", () => {
  const client = new FakeClient();
  const seen: Error[] = [];
  const connection = createRedisConnection({
    client,
    onError: (error) => seen.push(error),
  });
  const error = new Error("offline");
  client.listener?.(error);
  assert.deepEqual(seen, [error]);
  assert.equal(connection.health().lastError, error);
});

test("rejects conflicting ownership configuration and reopening after close", async () => {
  const client = new FakeClient();
  assert.throws(
    () => createRedisConnection({ client, url: "redis://example.invalid" }),
    /cannot/,
  );
  const connection = createRedisConnection({ client });
  await connection.close();
  await assert.rejects(connection.open(), /closed/);
});

test("validates the PING reply", async () => {
  const client = new FakeClient();
  client.pingReply = "NOT-PONG";
  const connection = createRedisConnection({ client });
  await assert.rejects(connection.ping(), /Unexpected/);
});

test("pending work is bounded even after the caller times out", async () => {
  const client = new FakeClient();
  client.isOpen = client.isReady = true;
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<unknown>();
  client.eval = () => { entered.resolve(); return pending.promise; };
  const connection = createRedisConnection({
    client, commandTimeoutMs: 20, maxPendingCommands: 1,
  });
  const request = connection.eval("return 1", { keys: [], arguments: [] });
  await entered.promise;
  await assert.rejects(request, /timed out/);
  await assert.rejects(
    connection.eval("return 1", { keys: [], arguments: [] }), /capacity/,
  );
  pending.resolve(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const closing = connection.close();
  assert.equal(connection.close(), closing);
  await closing;
  assert.equal(client.destroyed, false);
});

test("closing rejects an opening wait without taking injected ownership", async () => {
  const client = new FakeClient();
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  client.connect = async () => {
    entered.resolve();
    await pending.promise;
    client.isOpen = client.isReady = true;
  };
  const connection = createRedisConnection({ client });
  const opening = connection.open();
  await entered.promise;
  await connection.close();
  await assert.rejects(opening, /closed/);
  pending.resolve();
  assert.equal(client.destroyed, false);
  await assert.rejects(connection.open(), /closed/);
});

test("error-exporter failures use a redacted fallback", async (t) => {
  const messages: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    messages.push(args.map(String).join(" "));
  });
  for (const asynchronous of [false, true]) {
    const client = new FakeClient();
    createRedisConnection({
      client,
      onError() {
        if (asynchronous) return Promise.reject(new Error("private-marker"));
        throw new Error("private-marker");
      },
    });
    client.listener?.(new Error("connection-secret"));
  }
  const client = new FakeClient();
  createRedisConnection({ client });
  client.listener?.(new Error("connection-secret"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(messages.length, 3);
  assert.ok(messages.every((message) => !/secret|private/.test(message)));
});

test("connection limits must be positive and timer safe", () => {
  for (const key of [
    "connectTimeoutMs", "commandTimeoutMs",
    "maxPendingCommands",
  ]) {
    assert.throws(() => createRedisConnection({ [key]: 0 }), /positive/);
  }
});
