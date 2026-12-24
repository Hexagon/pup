/*
 * Tests of `pup run` as a separate process
 *
 * @file test/cli/run.test.ts
 */

import { assertEquals, assertStringIncludes } from "@std/assert"
import { fromFileUrl, join } from "@std/path"
import { test } from "@cross/test"

const PUP = fromFileUrl(new URL("../../pup.ts", import.meta.url))

// The process writes its pid, so that the test can check if it is still there
const CHILD = `await Deno.writeTextFile("child.pid", String(Deno.pid)); setInterval(() => {}, 1000)`

async function setup(configuration: Record<string, unknown> = {}) {
  const dir = await Deno.makeTempDir()
  await Deno.writeTextFile(join(dir, "child.ts"), CHILD)
  await Deno.writeTextFile(join(dir, "pup.json"), JSON.stringify({ ...configuration, processes: [{ id: "child", cmd: "deno run -A child.ts", autostart: true }] }))
  return dir
}

function run(dir: string) {
  return new Deno.Command(Deno.execPath(), { args: ["run", "-A", PUP, "run"], cwd: dir, stdout: "piped", stderr: "piped", env: { NO_COLOR: "1" } }).spawn()
}

async function childPid(dir: string): Promise<number> {
  for (let i = 0; i < 300; i++) {
    const pid = parseInt(await Deno.readTextFile(join(dir, "child.pid")).catch(() => ""))
    if (pid) return pid
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error("The process did not start")
}

async function isAlive(pid: number): Promise<boolean> {
  return (await new Deno.Command("kill", { args: ["-0", String(pid)], stderr: "null" }).output()).success
}

if (Deno.build.os !== "windows") {
  test("pup run - SIGTERM stops the processes before pup exits", async () => {
    const dir = await setup()
    const pup = run(dir)
    const pid = await childPid(dir)
    pup.kill("SIGTERM")
    const { code } = await pup.output()
    const alive = await isAlive(pid)
    if (alive) Deno.kill(pid)
    await Deno.remove(dir, { recursive: true })
    assertEquals(alive, false)
    assertEquals(code, 0)
  })

  test("pup run - starts processes when the log store is damaged", async () => {
    const dir = await setup()
    const store = join(dir, ".pup", "pup.json-data", ".main.db")
    await Deno.mkdir(join(dir, ".pup", "pup.json-data"), { recursive: true })
    await Deno.writeTextFile(store, "this is not a log store")
    const pup = run(dir)
    await childPid(dir)
    pup.kill("SIGTERM")
    const { stderr } = await pup.output()
    const backup = await Deno.readTextFile(store + ".corrupt")
    await Deno.remove(dir, { recursive: true })
    assertStringIncludes(new TextDecoder().decode(stderr), "The log store could not be opened")
    assertEquals(backup, "this is not a log store")
  })

  test("pup run - keeps running processes when the api port is in use", async () => {
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 })
    const dir = await setup({ api: { port: (listener.addr as Deno.NetAddr).port } })
    const pup = run(dir)
    const pid = await childPid(dir)
    const alive = await isAlive(pid)
    pup.kill("SIGTERM")
    const { code, stderr } = await pup.output()
    listener.close()
    await Deno.remove(dir, { recursive: true })
    assertEquals(alive, true)
    assertEquals(code, 0)
    assertStringIncludes(new TextDecoder().decode(stderr), "pup continues without it")
  })

  test("pup run - instances started at the same time get an api port each", async () => {
    const dirs = await Promise.all([setup(), setup(), setup()])
    const pups = dirs.map(run)
    await Promise.all(dirs.map(childPid))
    const ports = await Promise.all(dirs.map((dir) => Deno.readTextFile(join(dir, ".pup", "pup.json-tmp", ".main.port"))))
    pups.forEach((pup) => pup.kill("SIGTERM"))
    const outputs = await Promise.all(pups.map((pup) => pup.output()))
    await Promise.all(dirs.map((dir) => Deno.remove(dir, { recursive: true })))
    assertEquals(new Set(ports).size, 3)
    assertEquals(outputs.map(({ code }) => code), [0, 0, 0])
  })
}
