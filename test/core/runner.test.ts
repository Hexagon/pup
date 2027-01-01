/*
 * Tests for command runner
 *
 * @file test/core/runner.test.ts
 */

import type { Configuration } from "../../lib/core/configuration.ts"
import { Pup } from "../../lib/core/pup.ts"
import { buildProcessEnv, Runner } from "../../lib/core/runner.ts"
import { delay } from "@std/async"
import { assertEquals } from "@std/assert"
import { test } from "@cross/test"
import { ApiProcessState } from "@pup/api-definitions"

test("Runner properly handles multi-word commands like 'deno task'", async () => {
  const TEST_PROCESS_ID = "test-deno-task"
  // Use deno eval to verify arguments are passed correctly
  const TEST_PROCESS_COMMAND = 'deno eval "console.log(\\"hello-from-task\\")"'

  const config: Configuration = {
    processes: [
      {
        "id": TEST_PROCESS_ID,
        "cmd": TEST_PROCESS_COMMAND,
      },
    ],
  }
  const pup = new Pup(config)
  await pup.init()

  // Find process
  const testProcess = pup.processes.findLast((p) => p.getConfig().id === TEST_PROCESS_ID)
  assertEquals(testProcess !== undefined, true)

  // Start process
  const startResult = pup.start(TEST_PROCESS_ID, "test")
  assertEquals(startResult, true)

  // Wait a moment for process to complete
  await new Promise((resolve) => setTimeout(resolve, 500))

  // Stop and cleanup
  await pup.terminate(2500)
})

test("Runner handles commands with pipes and redirects", async () => {
  const TEST_PROCESS_ID = "test-pipe-command"
  // Echo something and pipe it through a command
  const TEST_PROCESS_COMMAND = 'echo "test" | deno eval "const decoder = new TextDecoder(); for await (const chunk of Deno.stdin.readable) { console.log(decoder.decode(chunk).trim()); }"'

  const config: Configuration = {
    processes: [
      {
        "id": TEST_PROCESS_ID,
        "cmd": TEST_PROCESS_COMMAND,
      },
    ],
  }
  const pup = new Pup(config)
  await pup.init()

  // Find process
  const testProcess = pup.processes.findLast((p) => p.getConfig().id === TEST_PROCESS_ID)
  assertEquals(testProcess !== undefined, true)

  // Start process
  const startResult = pup.start(TEST_PROCESS_ID, "test")
  assertEquals(startResult, true)

  // Wait a moment for process to complete
  await new Promise((resolve) => setTimeout(resolve, 500))

  // Stop and cleanup
  await pup.terminate(2500)
})

test("Runner honours a kill requested before the command is spawned", async () => {
  const config: Configuration = {
    processes: [{ id: "test-early-kill", cmd: 'deno eval "setInterval(() => {}, 1000)"' }],
  }
  const pup = new Pup(config)
  await pup.init()
  try {
    const runner = new Runner(pup, config.processes[0])
    let spawned = false
    // run() is still preparing the environment when kill() is called
    const running = runner.run(() => spawned = true)
    runner.kill("SIGTERM")
    const result = await Promise.race([running, delay(5000).then(() => undefined)])
    assertEquals(result?.code, 124)
    assertEquals(spawned, false)
  } finally {
    await pup.terminate(0)
  }
})

test("Runner reports the real exit code of a failing process", async () => {
  const TEST_PROCESS_ID = "test-exit-code"
  const config: Configuration = {
    processes: [{ id: TEST_PROCESS_ID, cmd: 'deno eval "Deno.exit(3)"', restartLimit: 0 }],
  }
  const pup = new Pup(config)
  await pup.init()
  const testProcess = pup.processes.findLast((p) => p.getConfig().id === TEST_PROCESS_ID)!

  assertEquals(pup.start(TEST_PROCESS_ID, "test"), true)
  for (let i = 0; i < 50 && testProcess.getStatus().code === undefined; i++) await delay(100)

  assertEquals(testProcess.getStatus().code, 3)
  assertEquals(testProcess.getStatus().status, ApiProcessState.ERRORED)

  await pup.terminate(0)
})

test("Runner matches Windows environment names case-insensitively before appending to PATH", () => {
  const options = { excludeEnv: ["Path", "Debug"], path: "extra" }
  const parent = { PATH: "parent", DEBUG: "on" }
  assertEquals(buildProcessEnv(parent, options, true), { PATH: "extra" })
  assertEquals(buildProcessEnv(parent, { ...options, env: { pAtH: "child", debug: "off" } }, true), { PATH: "child;extra", DEBUG: "off" })
  assertEquals(buildProcessEnv({ Path: "parent" }, { path: "extra" }, true), { PATH: "parent;extra" })
  assertEquals(parent, { PATH: "parent", DEBUG: "on" })
})

test("Runner keeps differently cased environment names separate outside Windows", () => {
  const parent = { PATH: "parent", Path: "other" }
  const options = { excludeEnv: ["Path"], env: { path: "child" }, path: "extra" }
  assertEquals(buildProcessEnv(parent, options, false), { PATH: "parent:extra", path: "child" })
})

test("Runner excludes selected inherited variables before applying process overrides", async () => {
  const key = "Pup_Test_Inherited"
  const previous = Deno.env.get(key)
  const process = {
    id: "test-exclude-env",
    cmd: `deno eval "if (Deno.env.has('${key}') || Deno.env.get('PUP_TEST_OVERRIDE') !== 'child') Deno.exit(1)"`,
    excludeEnv: [key, "PUP_TEST_OVERRIDE"],
    env: { PUP_TEST_OVERRIDE: "child" },
  }
  const pup = new Pup({ processes: [process] })
  await pup.init()
  try {
    Deno.env.set(key, "parent")
    const result = await new Runner(pup, process).run(() => {})
    assertEquals(result.code, 0)
    assertEquals(Deno.env.get(key), "parent")
  } finally {
    if (previous === undefined) Deno.env.delete(key)
    else Deno.env.set(key, previous)
    await pup.terminate(0)
  }
})
