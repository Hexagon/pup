import { Status } from "../../lib/core/status.ts"
import { assertEquals } from "@std/assert"
import { test } from "@cross/test"
import { KV } from "@cross/kv"
import { exists } from "@cross/fs"
import { join } from "@std/path"

const TEST_FILE_PATH = "./test_data_Status.jsontest"

test("Status - Should create an instance with statusFileName property if provided", () => {
  const expectedFileName = TEST_FILE_PATH
  const status = new Status(expectedFileName)
  assertEquals(status["storeName"], expectedFileName)
})

test("Status - Should not have statusFileName property if not provided", () => {
  const status = new Status()
  assertEquals(status["storeName"], undefined)
})

/** Runs a test with a path to a status store in a temporary directory, and returns what was printed to stderr */
async function withStorePath(fn: (store: string) => Promise<void>): Promise<string[]> {
  const dir = await Deno.makeTempDir()
  const errors: string[] = []
  const consoleError = console.error
  console.error = (...args: unknown[]) => errors.push(args.join(" "))
  try {
    await fn(join(dir, ".main.status.db"))
  } finally {
    console.error = consoleError
    await Deno.remove(dir, { recursive: true })
  }
  return errors
}

async function countStates(store: string): Promise<number> {
  const kv = new KV({ autoSync: false })
  await kv.open(store, false)
  const rows = await kv.listAll(["application_state"])
  await kv.close()
  return rows.length
}

for (const [description, content] of [["damaged", "this is not a status store, but it is longer than a header"], ["empty", ""]]) {
  test(`Status - Replaces a store that is ${description}`, async () => {
    const errors = await withStorePath(async (store) => {
      await Deno.writeTextFile(store, content)
      const status = new Status(store)
      await status.writeToStore(status.applicationState([]))
      assertEquals(await Deno.readTextFile(store + ".corrupt"), content)
      assertEquals(await countStates(store), 1)
      await status.cleanup()
    })
    assertEquals(errors.length, 1)
    assertEquals(errors[0].startsWith("The status store could not be opened"), true)
  })
}

test("Status - Purge replaces a store with damaged content", async () => {
  const errors = await withStorePath(async (store) => {
    const status = new Status(store)
    await status.writeToStore(status.applicationState([]))

    // Keep the header, damage the rest
    const data = await Deno.readFile(store)
    data.fill(255, 256)
    await Deno.writeFile(store, data)

    assertEquals(await status.purge(1), 0)
    assertEquals(await exists(store + ".corrupt"), true)
    assertEquals(await countStates(store), 0)
  })
  assertEquals(errors.length, 1)
})

test("Status - Keeps an intact store, and history that is not old enough to purge", async () => {
  const errors = await withStorePath(async (store) => {
    // Operations started at the same time must not disturb each other
    const status = new Status(store)
    const written = status.writeToStore(status.applicationState([]))
    const purged = status.purge(1)
    await status.cleanup()
    await written
    assertEquals(await purged, 0)
    assertEquals(await countStates(store), 1)
    assertEquals(await exists(store + ".corrupt"), false)
  })
  assertEquals(errors, [])
})

test("Status - Failed writes are limited too, and a store that can not be read is left alone", async () => {
  const errors = await withStorePath(async (store) => {
    // A directory in place of the store gives an error from the operating system
    await Deno.mkdir(store)
    const status = new Status(store)
    await status.writeToStore(status.applicationState([]))
    await status.writeToStore(status.applicationState([]))
    assertEquals(await exists(store + ".corrupt"), false)
  })
  assertEquals(errors.length, 1)
})
