/*
 * Tests of starting, stopping and restarting processes in situations where pup could lose track of them
 *
 * @file test/core/process-lifecycle.test.ts
 */

import type { ProcessConfiguration } from "../../lib/core/configuration.ts"
import { ApiProcessState } from "@pup/api-definitions"
import { Pup } from "../../lib/core/pup.ts"
import { PupApi } from "../../lib/core/api.ts"
import { assertEquals } from "@std/assert"
import { test } from "@cross/test"

const TEST_PROCESS_COMMAND = "deno run -A lib/test/core/test-data/test_process.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timed out waiting for condition")
    await sleep(50)
  }
}

// Starts pup, and counts how many runs are active by following the log
async function startPup(process: ProcessConfiguration) {
  const pup = new Pup({ processes: [process] })
  const log: string[] = []
  await pup.init()
  // deno-lint-ignore no-explicit-any
  pup.events.on("log", (e: any) => log.push(`${e.processId}:${e.category}`))
  const count = (entry: string) => log.filter((e) => e === entry).length
  return { pup, count, status: () => pup.allProcesses().at(-1)!.getStatus().status }
}

test("Process - start while stopping waits for the previous run to exit", async () => {
  const { pup, count, status } = await startPup({ id: "slow-stop", cmd: TEST_PROCESS_COMMAND, terminateGracePeriod: 2 })
  try {
    pup.start("slow-stop", "test")
    await waitFor(() => status() === ApiProcessState.RUNNING)

    const stopped = pup.stop("slow-stop", "test")
    assertEquals(status(), ApiProcessState.STOPPING)
    assertEquals(pup.start("slow-stop", "test"), true)
    // Not started a second time while the first one is still there
    assertEquals(status(), ApiProcessState.STOPPING)

    await stopped
    await waitFor(() => status() === ApiProcessState.RUNNING)
    assertEquals(count("slow-stop:finished"), 1)
  } finally {
    await pup.terminate(0)
  }
})

test("Process - stop cancels a start that waits for the previous run", async () => {
  const { pup, status } = await startPup({ id: "slow-stop", cmd: TEST_PROCESS_COMMAND, terminateGracePeriod: 1 })
  try {
    pup.start("slow-stop", "test")
    await waitFor(() => status() === ApiProcessState.RUNNING)
    pup.stop("slow-stop", "test")
    pup.start("slow-stop", "test")
    await pup.stop("slow-stop", "test")
    await sleep(2500)
    assertEquals(status(), ApiProcessState.FINISHED)
  } finally {
    await pup.terminate(0)
  }
})

test("Process - stop ends all runs of a process with overrun", async () => {
  const { pup, count, status } = await startPup({ id: "overrun", cmd: TEST_PROCESS_COMMAND, overrun: true })
  try {
    for (let i = 0; i < 3; i++) pup.start("overrun", "test")
    await waitFor(() => status() === ApiProcessState.RUNNING)
    await sleep(500)
    assertEquals(await pup.stop("overrun", "test"), true)
    assertEquals(status(), ApiProcessState.FINISHED)
    // The log is written asynchronously
    await waitFor(() => count("overrun:finished") === 3)
  } finally {
    await pup.terminate(0)
  }
})

test("Cluster - instances wait for restartDelayMs before restarting", async () => {
  const { pup, count } = await startPup({
    id: "failing",
    cmd: "deno eval 'Deno.exit(1)'",
    autostart: true,
    restartDelayMs: 60_000,
    cluster: { instances: 2 },
  })
  try {
    await waitFor(() => count("failing-1:errored") === 1 && count("failing-2:errored") === 1)
    await sleep(2500)
    assertEquals(count("failing-1:errored"), 1)
    assertEquals(count("failing-2:errored"), 1)
  } finally {
    await pup.terminate(0)
  }
})

test("Process - a watched path that does not exist does not end pup", async () => {
  const { pup, count, status } = await startPup({ id: "watch-missing", cmd: TEST_PROCESS_COMMAND, watch: ["./does-not-exist"] })
  try {
    pup.start("watch-missing", "test")
    await waitFor(() => count("watch-missing:watcher") === 1 && status() === ApiProcessState.RUNNING)
  } finally {
    await pup.terminate(0)
  }
})

test("PupApi - process ids are matched ignoring case", async () => {
  const { pup } = await startPup({ id: "MyApp", cmd: TEST_PROCESS_COMMAND })
  try {
    const api = new PupApi(pup)
    assertEquals(api.block("myapp", "test"), true)
    assertEquals(pup.allProcesses()[0].getStatus().blocked, true)
    assertEquals(api.unblock("MYAPP", "test"), true)
    assertEquals(api.block("other", "test"), false)
  } finally {
    await pup.terminate(0)
  }
})
