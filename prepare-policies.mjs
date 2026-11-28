#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function preparePolicies() {
  // Read every manifest before making changes.
  const filament = await readJson(join(root, "../filament/package.json"));
  if (filament.name !== "filamentjs" ||
      typeof filament.version !== "string" || !filament.version) {
    throw new Error("Expected ../filament/package.json to identify filamentjs");
  }
  const policies = [];
  const entries = await readdir(join(root, "policies"), {
    withFileTypes: true,
  });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      const directory = join(root, "policies", entry.name);
      const manifest = await readJson(join(directory, "package.json"));
      let lock;
      try {
        lock = await readJson(join(directory, "package-lock.json"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      policies.push({ directory, manifest, lock });
    }
  }
  if (policies.length === 0) throw new Error("No policies found");
  const names = new Set(policies.map(({ manifest }) => manifest.name));

  // Align policy versions and exact peers, including peers on other policies.
  for (const { directory, manifest, lock } of policies) {
    manifest.version = filament.version;
    manifest.peerDependencies ??= {};
    manifest.peerDependencies.filamentjs = filament.version;
    for (const name of Object.keys(manifest.peerDependencies)) {
      if (names.has(name)) manifest.peerDependencies[name] = filament.version;
    }
    await writeJson(join(directory, "package.json"), manifest);
    if (lock) {
      lock.version = filament.version;
      if (lock.packages?.[""]) {
        lock.packages[""].version = filament.version;
        lock.packages[""].peerDependencies = { ...manifest.peerDependencies };
      }
      await writeJson(join(directory, "package-lock.json"), lock);
    }
  }

  // Run all suites so one failure does not hide failures in other policies.
  const failures = [];
  for (const { directory, manifest } of policies) {
    console.log(`\nTesting ${manifest.name} ${manifest.version}`);
    const result = spawnSync("npm", ["test"], {
      cwd: directory,
      stdio: "inherit",
    });
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) failures.push(manifest.name);
  }
  if (failures.length > 0) {
    console.error(`\nPolicy tests failed: ${failures.join(", ")}`);
    process.exitCode = 100;
    return;
  }
  return policies.map(({ directory }) => directory);
}

if (process.argv[1] &&
    pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await preparePolicies();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
