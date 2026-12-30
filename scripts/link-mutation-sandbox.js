#!/usr/bin/env node
/**
 * Link the dependencies of each workspace package into the sandbox of Stryker,
 * which is the working directory. `MUTATION_CHECKOUT` is the checkout that the
 * sandbox is a copy of.
 *
 * Stryker can link the node_modules directories itself, but then a workspace
 * package such as @idempot/core resolves to the checkout, without the mutants.
 * Do not install the dependencies here: that writes to the store of pnpm, which
 * other checkouts share.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync
} from "node:fs";
import { join, relative, sep } from "node:path";
import { PACKAGES } from "./mutation-scope.js";

if (!process.env.MUTATION_CHECKOUT) {
  throw new Error("MUTATION_CHECKOUT is not set.");
}
const sandbox = process.cwd();
const checkout = realpathSync(process.env.MUTATION_CHECKOUT);
const workspacePackages = join(checkout, "packages") + sep;

/**
 * @param {string} from A node_modules directory, or a scope in it.
 * @param {string} to
 */
function linkDependencies(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.name.startsWith(".")) {
      continue;
    }
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      linkDependencies(source, target);
      continue;
    }
    const dependency = realpathSync(source);
    symlinkSync(
      dependency.startsWith(workspacePackages)
        ? join(sandbox, relative(checkout, dependency))
        : dependency,
      target
    );
  }
}

for (const directory of [".", ...Object.keys(PACKAGES)]) {
  const modules = join(checkout, directory, "node_modules");
  if (existsSync(modules)) {
    linkDependencies(modules, join(sandbox, directory, "node_modules"));
  }
}
