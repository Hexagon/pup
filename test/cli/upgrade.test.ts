/*
 * Tests for the version inventory used by `pup upgrade`
 *
 * @file test/cli/upgrade.test.ts
 */

import { denoInstallCommand, getVersions, protectCmdShim, windowsShimPath } from "../../lib/cli/upgrade.ts"
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert"
import { test } from "@cross/test"
import { join, resolve } from "@std/path"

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

/**
 * Runs a pup command against an inventory where `prerelease` is the latest prerelease. Deno is not allowed
 * to start subprocesses, so an installation is announced ("Running: ...") but never carried out.
 */
async function runWithPrerelease(prerelease: string, args: string[]) {
  const dir = await Deno.makeTempDir()
  try {
    const entry = { ...INVENTORY.prerelease[0], version: prerelease, url: `jsr:@pup/pup@${prerelease}` }
    await Deno.writeTextFile(join(dir, "versions.json"), JSON.stringify({ ...INVENTORY, prerelease: [entry] }))
    const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-sys", "--allow-ffi", "--deny-run", "--no-prompt", resolve("pup.ts"), ...args, "--local"],
      cwd: dir,
      env: { DENO_INSTALL_ROOT: dir },
    }).output()
    const decoder = new TextDecoder()
    return { code, output: decoder.decode(stdout) + decoder.decode(stderr) }
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
}

test("'pup upgrade --channel prerelease' does not install a prerelease older than the installed version", async () => {
  const { code, output } = await runWithPrerelease("0.0.1-dev.0", ["upgrade", "--channel", "prerelease"])
  assertStringIncludes(output, "There is no newer prerelease")
  assertEquals(output.includes("Running:"), false)
  assertEquals(code, 0)
})

for (
  const [description, prerelease, args] of [
    ["'pup upgrade --channel prerelease' installs a newer prerelease", "999.0.0-dev.0", ["upgrade", "--channel", "prerelease"]],
    ["'pup upgrade --version' can downgrade to an older prerelease", "0.0.1-dev.0", ["upgrade", "--channel", "prerelease", "--version", "0.0.1-dev.0"]],
    ["'pup setup --channel prerelease' installs the latest prerelease even if it is older", "0.0.1-dev.0", ["setup", "--channel", "prerelease"]],
  ] as [string, string, string[]][]
) {
  test(description, async () => {
    const { output } = await runWithPrerelease(prerelease, args)
    assertStringIncludes(output, "Running:")
    assertStringIncludes(output, `jsr:@pup/pup@${prerelease}`)
  })
}

const OLD_SHIM = '% generated by deno install %\n@deno "run" "--allow-all" "jsr:@pup/pup@1.0.6" %*\n'
const NEW_SHIM = '% generated by deno install %\n@deno "run" "--allow-all" "--config" "C:\\Users\\robin\\.deno\\bin\\.pup\\deno.json" "jsr:@pup/pup@1.0.7-dev.0" %*\n'

test("protectCmdShim puts @goto :eof where cmd.exe resumes the old shim", () => {
  const shim = protectCmdShim(OLD_SHIM, NEW_SHIM)!
  const resumeAt = new TextEncoder().encode(OLD_SHIM).length
  const rest = new TextDecoder().decode(new TextEncoder().encode(shim).slice(resumeAt))
  assertEquals(rest.startsWith("@goto :eof\r\n:pup_run\r\n"), true)
  // A normal run jumps past the stop to the new launch line
  assertEquals(shim.startsWith("@goto pup_run\r\n@rem "), true)
  assertStringIncludes(shim, NEW_SHIM.replaceAll("\n", "\r\n"))
})

test("protectCmdShim keeps working across repeated upgrades", () => {
  const first = protectCmdShim(OLD_SHIM, NEW_SHIM)!
  const next = NEW_SHIM.replace("1.0.7-dev.0", "1.0.7-dev.1 " + "x".repeat(200))
  const second = protectCmdShim(first, next)!
  const resumeAt = new TextEncoder().encode(first).length
  const rest = new TextDecoder().decode(new TextEncoder().encode(second).slice(resumeAt))
  assertEquals(rest.startsWith("@goto :eof\r\n"), true)
})

test("protectCmdShim leaves shims that are not longer unchanged", () => {
  assertEquals(protectCmdShim(OLD_SHIM, OLD_SHIM), OLD_SHIM)
  assertEquals(protectCmdShim("no launch line", NEW_SHIM), undefined)
})

test("protectCmdShim counts bytes, not characters", () => {
  const oldShim = OLD_SHIM.replace("1.0.6", "1.0.6 Åäö")
  const shim = protectCmdShim(oldShim, NEW_SHIM)!
  const resumeAt = new TextEncoder().encode(oldShim).length
  const rest = new TextDecoder().decode(new TextEncoder().encode(shim).slice(resumeAt))
  assertEquals(rest.startsWith("@goto :eof\r\n"), true)
})

test("windowsShimPath resolves like deno install", () => {
  const env = (vars: Record<string, string>) => (key: string) => vars[key]
  assertStringIncludes(windowsShimPath(env({ USERPROFILE: "/home/u" }))!.replaceAll("\\", "/"), "/home/u/.deno/bin/pup.cmd")
  assertStringIncludes(windowsShimPath(env({ DENO_INSTALL_ROOT: "/opt/deno", USERPROFILE: "/home/u" }))!.replaceAll("\\", "/"), "/opt/deno/bin/pup.cmd")
  assertStringIncludes(windowsShimPath(env({ DENO_INSTALL_ROOT: "/opt/deno/bin" }))!.replaceAll("\\", "/"), "/opt/deno/bin/pup.cmd")
  assertEquals(windowsShimPath(env({})), undefined)
})
