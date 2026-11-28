#!/usr/bin/env node

import { spawnSync } from "node:child_process";

import { preparePolicies } from "./prepare-policies.mjs";

try {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--dry-run")) {
    throw new Error("Usage: node publish-policies.mjs [--dry-run]");
  }
  const directories = await preparePolicies();
  if (directories) {
    for (const directory of directories) {
      console.log(`\nPublishing ${directory}`);
      const result = spawnSync("npm", ["publish", ...args], {
        cwd: directory,
        stdio: "inherit",
      });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        process.exitCode = result.status ?? 1;
        break;
      }
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
