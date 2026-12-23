/**
 * Tool that builds the npm package `@hexagon/pup` in `./npm`, ready for `npm pack` or `npm publish`
 *
 * Pup and its dependencies are bundled to plain JavaScript, as npm can not install dependencies from JSR,
 * and Deno does not run TypeScript located in node_modules.
 *
 * @file      tools/build-npm.ts
 * @license   MIT
 */
import { parse } from "@std/semver"
import { Application } from "../application.meta.ts"

const OUT_DIR = "./npm"

async function bundle(entrypoint: string, output: string) {
  const { success } = await new Deno.Command(Deno.execPath(), {
    args: ["bundle", "--platform", "deno", "-o", `${OUT_DIR}/${output}`, entrypoint],
    stdout: "inherit",
    stderr: "inherit",
  }).output()
  if (!success) throw new Error(`Could not bundle ${entrypoint}`)
}

try {
  await Deno.remove(OUT_DIR, { recursive: true })
} catch (e) {
  if (!(e instanceof Deno.errors.NotFound)) throw e
}
await Deno.mkdir(`${OUT_DIR}/bin`, { recursive: true })
await Deno.mkdir(`${OUT_DIR}/dist`)

// lib/core/cluster.ts starts the worker at ../workers/loadbalancer.js, relative to its own location.
// Keep the bundles in directories next to each other, so that this works in the package too.
await bundle("tools/npm/pup.ts", "dist/cli/pup.js")
await bundle("lib/workers/loadbalancer.js", "dist/workers/loadbalancer.js")

// Same permissions as an installation from JSR, unaffected by configuration files in the current directory
await Deno.writeTextFile(`${OUT_DIR}/dist/deno-args.json`, JSON.stringify([...Application.permissions, "--quiet", "--no-config", "--no-lock"], null, 2))

// The launcher is CommonJS and the bundles are ES modules
await Deno.writeTextFile(`${OUT_DIR}/dist/package.json`, JSON.stringify({ type: "module" }, null, 2))

await Deno.copyFile("tools/npm/bin/pup", `${OUT_DIR}/bin/pup`)
await Deno.copyFile("tools/npm/bin/pup.cmd", `${OUT_DIR}/bin/pup.cmd`)
await Deno.copyFile("README.md", `${OUT_DIR}/README.md`)
await Deno.copyFile("LICENSE", `${OUT_DIR}/LICENSE`)

const isPrerelease = (parse(Application.version).prerelease ?? []).length > 0
const packageJson = {
  name: `@hexagon/${Application.name}`,
  version: Application.version,
  description: Application.description,
  license: "MIT",
  homepage: "https://pup.56k.guru",
  repository: { type: "git", url: `git+${Application.repository}.git` },
  bin: { [Application.name]: "bin/pup" },
  files: ["bin", "dist"],
  engines: { node: ">=18" },
  dependencies: { deno: "^2.9.0" },
  // Never let a prerelease become `latest`
  publishConfig: { access: "public", tag: isPrerelease ? "prerelease" : "latest" },
}
await Deno.writeTextFile(`${OUT_DIR}/package.json`, JSON.stringify(packageJson, null, 2) + "\n")

console.log(`Built ${packageJson.name}@${packageJson.version} in ${OUT_DIR}`)
