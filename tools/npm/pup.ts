/**
 * CLI entry point of the npm package, started by `bin/pup`
 *
 * @file      tools/npm/pup.ts
 * @license   MIT
 */

import { main } from "../../lib/cli/main.ts"
import { dirname, fromFileUrl } from "@std/path"

// The bundle is located at dist/cli/pup.js
const servicePath = [fromFileUrl(new URL("../../bin", import.meta.url))]

// Set by the launcher, removed here to not reach the processes started by pup
const node = Deno.env.get("PUP_NPM_NODE")
if (node) {
  servicePath.push(dirname(node))
  Deno.env.delete("PUP_NPM_NODE")
}

// The Windows service wrapper runs `deno`, on other platforms its directory is always included
if (Deno.build.os === "windows") servicePath.push(dirname(Deno.execPath()))

main({ upgradeCommand: "npm install -g @hexagon/pup@latest", servicePath })
