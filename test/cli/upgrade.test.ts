/*
 * Tests for the version inventory used by `pup upgrade`
 *
 * @file test/cli/upgrade.test.ts
 */

import { denoInstallCommand, getVersions } from "../../lib/cli/upgrade.ts"
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert"
import { test } from "@cross/test"

const INVENTORY = {
  canary_url: "https://example.invalid/pup.ts",
  stable: [{ version: "1.0.4", url: "jsr:@pup/pup@1.0.4", deno: "2.0.0", deno_unstable: "2.0.0", default_permissions: [] }],
  prerelease: [{ version: "1.0.5-dev.0", url: "jsr:@pup/pup@1.0.5-dev.0", deno: "2.0.0", deno_unstable: "2.0.0", default_permissions: [] }],
}

async function withServer(handler: (req: Request) => Response, fn: (base: string) => Promise<void>) {
  const ac = new AbortController()
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen: () => {} }, handler)
  try {
    await fn(`http://127.0.0.1:${server.addr.port}`)
  } finally {
    ac.abort()
    await server.finished
  }
}

test("Version inventory reads main by default", async () => {
  const originalFetch = globalThis.fetch
  const requests: string[] = []
  try {
    globalThis.fetch = (input) => {
      requests.push(new Request(input).url)
      return Promise.resolve(Response.json(INVENTORY))
    }
    assertEquals(await getVersions(), INVENTORY)
    assertEquals(requests, ["https://raw.githubusercontent.com/Hexagon/pup/refs/heads/main/versions.json"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("Version inventory falls back to the next source when one fails", async () => {
  await withServer((req) => {
    const path = new URL(req.url).pathname
    if (path === "/broken") return new Response("not found", { status: 404 })
    if (path === "/invalid") return Response.json({ hello: "world" })
    return Response.json(INVENTORY)
  }, async (base) => {
    const versions = await getVersions(false, [`${base}/broken`, `${base}/invalid`, `${base}/ok`])
    assertEquals(versions.prerelease[0].version, "1.0.5-dev.0")
  })
})

test("Version inventory reports all sources when every one fails", async () => {
  await withServer(() => new Response("nope", { status: 500 }), async (base) => {
    await assertRejects(() => getVersions(false, [`${base}/a`, `${base}/b`]), Error, `${base}/b: HTTP 500`)
  })
})

test("denoInstallCommand spawns the running Deno binary when deno is not on PATH", async () => {
  const originalPath = Deno.env.get("PATH")
  const emptyDir = await Deno.makeTempDir()
  try {
    Deno.env.set("PATH", emptyDir)
    const output = await denoInstallCommand(["--version"]).output()
    assertEquals(output.success, true)
    assertStringIncludes(new TextDecoder().decode(output.stdout), "deno")
  } finally {
    if (originalPath === undefined) {
      Deno.env.delete("PATH")
    } else {
      Deno.env.set("PATH", originalPath)
    }
    await Deno.remove(emptyDir, { recursive: true })
  }
})

for (const [command, expected] of [["upgrade", "Could not upgrade pup"], ["update", "Could not upgrade pup"], ["setup", "Could not install pup"]]) {
  test(`A failed 'pup ${command}' is reported as '${expected}'`, async () => {
    const { code, stderr } = await new Deno.Command(Deno.execPath(), {
      // --local reads versions.json from the working directory, so no network is needed
      args: ["run", "-A", "pup.ts", command, "--local", "--version", "0.0.0"],
    }).output()
    assertEquals(code, 1)
    assertStringIncludes(new TextDecoder().decode(stderr), expected)
  })
}
