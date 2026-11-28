import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, createConnection, type Socket } from "node:net";
import test from "node:test";

import {
  createRedisConnection, createRedisKeyspace, createRedisRateLimitStore,
} from "../redis.js";

const redisUrl = process.env.REDIS_URL;

test("lost Redis replies are not retried; later calls reconnect", {
  skip: redisUrl === undefined, timeout: 10_000,
}, async () => {
  const upstream = new URL(redisUrl!);
  const sockets = new Set<Socket>();
  let mode: "forward" | "drop" | "blackhole" = "forward";
  let intercepted: (() => void) | undefined;
  const proxy = createServer((downstream) => {
    const remote = createConnection({
      host: upstream.hostname, port: Number(upstream.port || 6379),
    });
    for (const socket of [downstream, remote]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => { sockets.delete(socket); });
    }
    downstream.pipe(remote);
    downstream.on("close", () => { remote.destroy(); });
    remote.on("data", (data: Buffer) => {
      if (mode === "drop") {
        mode = "forward";
        downstream.destroy();
        remote.destroy();
      } else if (mode === "forward") downstream.write(data);
      else {
        intercepted?.();
        intercepted = undefined;
      }
    });
    remote.on("end", () => { downstream.end(); });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  const proxyUrl = new URL(upstream);
  proxyUrl.hostname = "127.0.0.1";
  proxyUrl.port = String(address.port);
  const connection = createRedisConnection({
    url: proxyUrl.toString(),
    commandTimeoutMs: 200, connectTimeoutMs: 1_000,
    maxPendingCommands: 1, onError() {},
  });
  const store = createRedisRateLimitStore(connection, {
    keyspace: createRedisKeyspace({ namespace: `fault-${Date.now()}` }),
  });
  const charge = {
    key: "api\0subject", policy: "api", capacity: 2,
    windowSeconds: 3_600, cost: 1,
  };
  try {
    await connection.open();
    mode = "drop";
    // Redis executes the charge, but the proxy discards its reply.
    await assert.rejects(store.consume([charge]));
    const second = await store.consume([charge]);
    assert.equal(second.allowed, true);
    assert.equal(second.limits[0]!.remaining, 0);
    assert.equal((await store.consume([charge])).allowed, false);

    mode = "blackhole";
    await assert.rejects(store.consume([charge]), /timed out|Timeout/);
    mode = "forward";
    assert.equal((await store.consume([charge])).allowed, false);

    mode = "blackhole";
    const hiddenReply = Promise.withResolvers<void>();
    intercepted = () => hiddenReply.resolve();
    const waiting = assert.rejects(store.consume([charge]), /closed/);
    await hiddenReply.promise;
    await connection.close();
    await waiting;
    assert.equal(connection.health().open, false);
  } finally {
    await connection.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});

test("multiple Node processes share one atomic quota", {
  skip: redisUrl === undefined, timeout: 10_000,
}, async () => {
  const entry = new URL("../redis.js", import.meta.url).href;
  const namespace = `processes-${Date.now()}`;
  const children: ChildProcess[] = [];
  const script = `
    import {
      createRedisConnection, createRedisKeyspace, createRedisRateLimitStore,
    } from ${JSON.stringify(entry)};
    const connection = createRedisConnection({ url: process.env.REDIS_URL });
    const store = createRedisRateLimitStore(connection, {
      keyspace: createRedisKeyspace({
        namespace: process.env.FILAMENT_REDIS_TEST_NAMESPACE,
      }),
    });
    try {
      const decisions = await Promise.all(Array.from({ length: 50 }, () =>
        store.consume([{
          key: "api\\0subject", policy: "api", capacity: 100,
          windowSeconds: 3600, cost: 1,
        }]),
      ));
      console.log(decisions.filter(decision => decision.allowed).length);
    } finally {
      await connection.close();
    }
  `;
  try {
    const totals = await Promise.all(Array.from({ length: 3 }, () =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e",
          script], {
          env: { ...process.env, FILAMENT_REDIS_TEST_NAMESPACE: namespace },
          stdio: ["ignore", "pipe", "pipe"],
        });
        children.push(child);
        let output = "";
        let errors = "";
        child.stdout.on("data", (chunk) => { output += chunk; });
        child.stderr.on("data", (chunk) => { errors += chunk; });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0) reject(new Error(`Quota worker failed: ${errors}`));
          else resolve(Number(output.trim()));
        });
      }),
    ));
    assert.equal(totals.reduce((total, value) => total + value, 0), 100);
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill();
    }
  }
});
