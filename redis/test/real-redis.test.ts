import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import {
  createRedisConnection,
  createRedisIdempotencyStore,
  createRedisKeyspace,
  createRedisOAuthStore,
  createRedisRateLimitStore,
} from "../redis.js";

const redisUrl = process.env.REDIS_URL;

test(
  "real Redis adapters preserve atomicity, contention, and expiry",
  {
    skip:
      redisUrl === undefined
        ? "set REDIS_URL to run the real Redis suite"
        : false,
    timeout: 15_000,
  },
  async () => {
    const connection = createRedisConnection({ url: redisUrl! });
    try {
      await connection.open();

      const limiter = createRedisRateLimitStore(connection);
      const unique = `${Date.now()}-${Math.random()}`;
      const charges = [
        {
          key: `test\0bucket\0second\0${unique}`,
          policy: "test.bucket.second",
          capacity: 5,
          windowSeconds: 1,
          cost: 1,
        },
      ];
      const decisions = await Promise.all(
        Array.from({ length: 20 }, () => limiter.consume(charges)),
      );
      assert.equal(decisions.filter((decision) => decision.allowed).length, 5);
      assert.equal(
        decisions.filter((decision) => !decision.allowed).length,
        15,
      );

      const idempotency = createRedisIdempotencyStore(connection);
      const acquisitions = await Promise.all(
        Array.from({ length: 20 }, () =>
          idempotency.acquire(`scope-${unique}`, "key", "fingerprint", 2_000),
        ),
      );
      const owners = acquisitions.filter(
        (result) => result.status === "acquired",
      );
      assert.equal(owners.length, 1);
      assert.equal(
        acquisitions.filter((result) => result.status === "in-progress").length,
        19,
      );
      const owner = owners[0];
      assert.ok(owner && owner.status === "acquired");
      assert.equal(
        await idempotency.complete(
          `scope-${unique}`,
          "key",
          owner.token,
          {
            fingerprint: "fingerprint",
            statusCode: 201,
            headers: {},
            body: Buffer.from("created"),
          },
          2_000,
        ),
        true,
      );
      const replay = await idempotency.acquire(
        `scope-${unique}`,
        "key",
        "fingerprint",
        2_000,
      );
      assert.equal(replay.status, "replay");

      const oauth = createRedisOAuthStore(connection);
      const code = `code-${unique}`;
      const codeRecord = {
        clientId: "client",
        clientType: "public" as const,
        redirectUri: "https://client.example/cb",
        scopes: ["read"],
        resourceOwner: { subject: "user" },
        user: { username: "alice", roles: ["read"] },
        codeChallenge: "x".repeat(43),
      };
      assert.equal(await oauth.putCode(code, codeRecord, 2_000), true);
      const consumed = await Promise.all(
        Array.from({ length: 20 }, () => oauth.consumeCode(code)),
      );
      assert.equal(consumed.filter(Boolean).length, 1);

      const accessToken = `token-${unique}`;
      assert.equal(
        await oauth.putToken(
          accessToken,
          {
            client: { clientId: "client" },
            resourceOwner: { subject: "user" },
            user: { username: "alice", roles: ["read"] },
            scopes: ["read"],
            expiresAt: Date.now() + 50,
          },
          50,
        ),
        true,
      );
      assert.ok(await oauth.getToken(accessToken));
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(await oauth.getToken(accessToken), undefined);
    } finally {
      await connection.close();
    }
  },
);

test(
  "real Redis rate limiting uses lazy reset and Redis-owned expiry",
  { skip: redisUrl === undefined, timeout: 15_000 },
  async () => {
    const connection = createRedisConnection({ url: redisUrl! });
    const keyspace = createRedisKeyspace({
      namespace: `expiry-${randomUUID()}`,
    });
    const subject = "subject";
    const tag = createHash("sha256").update(subject).digest("base64url");
    const keys: string[] = [];
    const charge = (name: string, capacity = 1, windowSeconds = 60) => {
      keys.push(keyspace.clusterKey(tag, "rate-limiting", name));
      return {
        key: `${name}\0${subject}`, policy: name,
        capacity, windowSeconds, cost: 1,
      };
    };
    try {
      await connection.open();
      const store = createRedisRateLimitStore(connection, { keyspace });
      const stale = charge("stale");
      // Leave a logically expired counter physically present, without a TTL.
      await connection.client.eval(
        "return redis.call('HSET', KEYS[1], 'count', 1, 'reset', 1)",
        { keys: [keys[0]!], arguments: [] },
      );
      assert.equal((await store.consume([stale])).allowed, true);
      assert.equal((await store.consume([stale])).allowed, false);
      const ttl = await connection.client.eval(
        "return redis.call('PTTL', KEYS[1])",
        { keys: [keys[0]!], arguments: [] },
      );
      assert.ok(typeof ttl === "number" && ttl > 0 && ttl <= 60_000);

      const untouched = charge("untouched", 2);
      const denied = await store.consume([stale, untouched]);
      assert.equal(denied.allowed, false);
      assert.equal(
        await connection.client.eval("return redis.call('EXISTS', KEYS[1])", {
          keys: [keys[1]!], arguments: [],
        }),
        0,
      );
      assert.equal((await store.consume([untouched])).limits[0]!.remaining, 1);

      const expiring = charge("expiring", 1, 1);
      assert.equal((await store.consume([expiring])).allowed, true);
      const expiryTtl = await connection.client.eval(
        "return redis.call('PTTL', KEYS[1])",
        { keys: [keys[2]!], arguments: [] },
      );
      assert.ok(typeof expiryTtl === "number" && expiryTtl > 0);
      await new Promise((resolve) => setTimeout(resolve, expiryTtl + 30));
      assert.equal(
        await connection.client.eval("return redis.call('EXISTS', KEYS[1])", {
          keys: [keys[2]!], arguments: [],
        }),
        0,
      );
      assert.equal((await store.consume([expiring])).allowed, true);

      const fresh = charge("fresh-before-corruption");
      const corrupt = charge("corrupt");
      const freshKey = keys[keys.length - 2]!;
      const corruptKey = keys[keys.length - 1]!;
      await connection.client.eval(
        "return redis.call('HSET', KEYS[1], 'count', 'bad', 'reset', 1)",
        { keys: [corruptKey], arguments: [] },
      );
      await assert.rejects(store.consume([fresh, corrupt]), /Invalid.*counter/);
      assert.equal(await connection.client.eval(
        "return redis.call('EXISTS', KEYS[1])",
        { keys: [freshKey], arguments: [] },
      ), 0);

      const large = {
        ...charge("large", Number.MAX_SAFE_INTEGER, 3_600),
        cost: Number.MAX_SAFE_INTEGER,
      };
      assert.equal((await store.consume([large])).limits[0]!.remaining, 0);
      assert.equal((await store.consume([{ ...large, cost: 1 }])).allowed, false);

      const many = Array.from({ length: 1_000 }, (_, i) => charge(`many-${i}`));
      const admitted = await store.consume(many);
      assert.equal(admitted.allowed, true);
      assert.equal(admitted.limits.length, many.length);
      assert.equal((await store.consume(many)).allowed, false);
    } finally {
      try {
        if (connection.health().ready && keys.length > 0) {
          await connection.client.eval(
            "for _, key in ipairs(KEYS) do redis.call('DEL', key) end return 1",
            { keys, arguments: [] },
          );
        }
      } finally {
        await connection.close();
      }
    }
  },
);
