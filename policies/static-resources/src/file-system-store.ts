import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

import type {
  FileSystemStoreOptions,
  ResourceMetadata,
  ResourceStore,
} from "./types.js";

const CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
});

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function version(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

export function createFileSystemStore(
  options: FileSystemStoreOptions,
): ResourceStore {
  if (options.root.length === 0) throw new TypeError("root must not be empty");
  const configuredRoot = resolve(options.root);
  const follow = options.followSymlinks ?? false;
  const dots = options.includeDotfiles ?? false;
  const maximum = options.maxBytes ?? 16 * 1024 * 1024;
  if (!Number.isSafeInteger(maximum) || maximum < 0)
    throw new RangeError("maxBytes must be a non-negative safe integer");
  let rootPromise: Promise<string> | undefined;
  const root = () => (rootPromise ??= realpath(configuredRoot));

  async function openResource(key: string) {
    /* Validate every path component before opening the final descriptor. */
    const parts = key.split("/");
    if (parts.some((part) => part === "" || part === "." || part === ".." ||
      part.includes("\\") || part.includes("\0") ||
      (!dots && part.startsWith("."))))
      throw new Error("Unsafe resource key");
    const base = await root();
    let target = base;
    for (const part of parts) {
      target = resolve(target, part);
      if (!inside(base, target)) throw new Error("Resource is outside root");
      if (!follow && (await lstat(target)).isSymbolicLink())
        throw new Error("Symbolic links are disabled");
    }
    const actual = await realpath(target);
    if (!inside(base, actual))
      throw new Error("Resource resolves outside root");
    const before = await lstat(actual, { bigint: true });
    if (before.isDirectory()) return undefined;
    if (!before.isFile()) throw new Error("Resource is not a regular file");
    const handle = await open(
      actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat({ bigint: true });
      const confirmed = await realpath(target);
      if (!info.isFile() || version(info) !== version(before) ||
        confirmed !== actual || !inside(base, confirmed))
        throw new Error("Resource changed while opening");
      if (info.size > BigInt(maximum))
        throw new Error("Resource exceeds maxBytes");
      return { handle, info };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async function metadata(key: string): Promise<ResourceMetadata | undefined> {
    try {
      const opened = await openResource(key);
      if (opened === undefined) return undefined;
      const { handle, info } = opened;
      try {
        const revision = version(info);
        const digest = createHash("sha256").update(revision).digest("hex");
        return {
          key,
          byteLength: Number(info.size),
          lastModified: new Date(Number(info.mtimeMs)),
          contentType: CONTENT_TYPES[extname(key).toLowerCase()] ??
            "application/octet-stream",
          etag: `W/"${digest}"`,
          version: revision,
        };
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error && typeof error === "object" && "code" in error &&
        error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  return {
    async list() {
      const base = await root();
      const result: ResourceMetadata[] = [];
      async function visit(directory: string, prefix: string): Promise<void> {
        const entries = await readdir(directory, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (!dots && entry.name.startsWith(".")) continue;
          if (entry.isSymbolicLink() && !follow) continue;
          const key = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
          if (entry.isDirectory())
            await visit(resolve(directory, entry.name), key);
          else {
            const item = await metadata(key);
            if (item !== undefined) result.push(item);
          }
        }
      }
      await visit(base, "");
      return result;
    },
    metadata,
    async read(key, expected) {
      const opened = await openResource(key);
      if (opened === undefined) throw new Error("Resource is not a file");
      const { handle, info } = opened;
      try {
        if (key !== expected.key || expected.version !== version(info) ||
          expected.byteLength !== Number(info.size))
          throw new Error("Resource version changed");

        /* Read at most the limit plus one detection byte, never readFile(). */
        const chunks: Buffer[] = [];
        let length = 0;
        while (true) {
          const available = expected.byteLength - length;
          const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, available || 1));
          const { bytesRead } = await handle.read(chunk);
          if (bytesRead === 0) break;
          length += bytesRead;
          if (length > maximum) throw new Error("Resource exceeds maxBytes");
          if (length > expected.byteLength)
            throw new Error("Resource version changed during read");
          chunks.push(chunk.subarray(0, bytesRead));
        }
        if (length !== expected.byteLength ||
          version(await handle.stat({ bigint: true })) !== expected.version)
          throw new Error("Resource version changed during read");
        return Buffer.concat(chunks, length);
      } finally {
        await handle.close();
      }
    },
  };
}
