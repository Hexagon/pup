/**
 * Class that writes the current status of pup to disk
 *
 * @file      lib/core/status.ts
 * @license   MIT
 */

import { Application } from "../../application.meta.ts"
import { APPLICATION_STATE_WRITE_LIMIT_MS } from "./configuration.ts"
import { type Process, type ProcessInformation } from "./process.ts"
import { ApiApplicationState, ApiProcessState } from "@pup/api-definitions"
import { KV } from "@cross/kv"

import { Prop } from "../common/prop.ts"
import { loadAvg, memoryUsage, systemMemoryInfo, uptime } from "@cross/utils/sysinfo"
import { getCurrentOS, getCurrentRuntime, getCurrentVersion } from "@cross/runtime"
import { pid } from "@cross/utils"
import { rename } from "@cross/fs"

const started = new Date()

// @cross/kv wraps the actual problem in a generic "Error during ledger sync"
function rootCause(e: unknown): unknown {
  return e instanceof Error && e.cause instanceof Error ? e.cause : e
}

function describeError(e: unknown): string {
  const cause = rootCause(e)
  return cause instanceof Error ? cause.message : "Unknown"
}

// Errors from the operating system, such as EACCES or EMFILE, have a code
function isSystemError(e: unknown): boolean {
  const cause = rootCause(e)
  return cause instanceof Error && typeof (cause as Error & { code?: unknown }).code === "string"
}

/**
 * Represents the status of the application and provides methods to write the status to disk or store.
 */
class Status {
  private storeName?: string
  private lastWrite = 0
  // Store operations run one at a time, so that a damaged store is not replaced while another operation uses it
  private queue: Promise<unknown> = Promise.resolve()

  /**
   * Constructs a new `Status` instance.
   * @param storeName Optional name for the KV store. If not provided, a default name will be used.
   */
  constructor(storeName?: string) {
    this.storeName = storeName
  }

  /**
   * Writes the application status to the KV store with a timestamp as part of the key.
   *
   * Both keys are written at most once per APPLICATION_STATE_WRITE_LIMIT_MS milliseconds, failed attempts included.
   * Key ["last_application_state"] stores the most recent state (deleted on clean shutdown).
   * Key ["application_state", <timestamp>] stores the historical state log.
   * @param applicationState The application state to be stored.
   */
  public async writeToStore(applicationState: ApiApplicationState) {
    if (!this.storeName || Date.now() - this.lastWrite <= APPLICATION_STATE_WRITE_LIMIT_MS) return
    this.lastWrite = Date.now()
    try {
      await this.withStore({ disableIndex: true }, async (kv) => {
        await kv.set(["application_state", Date.now()], applicationState)
        await kv.set(["last_application_state"], applicationState)
      })
    } catch (e) {
      console.error("Error while writing status to kv store: " + describeError(e))
    }
  }

  /**
   * Should make any changes necessary when the application exits, like
   * unsetting last_application_state in the kv store.
   */
  public async cleanup() {
    if (!this.storeName) return
    try {
      await this.withStore({ disableIndex: true }, async (kv) => {
        await kv.delete(["last_application_state"])
      })
    } catch (e) {
      console.error("Error while writing status to kv store: " + describeError(e))
    }
  }

  /**
   * Deletes the application_state logs older than the given number of hours.
   *
   * @param keepHours The number of hours worth of logs to keep.
   * @returns The number of rows deleted.
   */
  public async purge(keepHours: number): Promise<number> {
    if (!this.storeName) {
      return 0
    }
    try {
      return await this.withStore({ enableIndexCache: false }, async (kv) => {
        const now = Date.now()
        const startTime = now - keepHours * 60 * 60 * 1000
        const logsByTimeSelector = ["application_state", { to: startTime }]
        let rowsDeleted = 0
        for await (const entry of kv.iterate(logsByTimeSelector)) {
          rowsDeleted++
          await kv.delete(entry.key)
        }
        await kv.vacuum()
        return rowsDeleted
      })
    } catch (error) {
      console.error(`Failed to purge logs from store '${this.storeName}': ${describeError(error)}`)
      return 0
    }
  }

  /**
   * Opens the store, runs an operation on it, and closes it again. Operations run one at a time, in call order.
   */
  private withStore<T>(options: { disableIndex?: boolean; enableIndexCache?: boolean }, operation: (kv: KV) => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      const kv = await this.openStore(options)
      try {
        return await operation(kv)
      } finally {
        await kv.close()
      }
    })
    this.queue = result.catch(() => {})
    return result
  }

  /**
   * Opens the store. A damaged store is moved out of the way and replaced by an empty one, like the log store.
   */
  private async openStore(options: { disableIndex?: boolean; enableIndexCache?: boolean }): Promise<KV> {
    const kv = new KV({ autoSync: false, ...options })
    try {
      await kv.open(this.storeName!)
      return kv
    } catch (e) {
      // The file itself is not at fault if the operating system refused to open or read it
      if (isSystemError(e)) throw e

      const backupName = `${this.storeName}.corrupt`
      await rename(this.storeName!, backupName)
      console.error(`The status store could not be opened (${describeError(e)}). It was moved to '${backupName}', and a new one was created.`)

      // A store that failed to open can still report being open, use a fresh instance
      const newKv = new KV({ autoSync: false, ...options })
      await newKv.open(this.storeName!)
      return newKv
    }
  }

  /**
   * Generates the current application state based on the statuses of the processes.
   * @param processes The list of processes to retrieve the statuses from.
   * @returns The application state object.
   */
  public applicationState(processes: Process[], port?: Prop): ApiApplicationState {
    const processStates: ProcessInformation[] = []
    for (const p of processes) {
      processStates.push(p.getStatus())
    }
    const memory = memoryUsage()
    const systemMemory = systemMemoryInfo()
    const loadAverage = loadAvg()
    const osUptime = uptime()
    const osRelease = getCurrentOS().toString()
    const runtime = getCurrentRuntime().toString() + " " + getCurrentVersion()
    return {
      pid: pid(),
      version: Application.version,
      status: ApiProcessState[ApiProcessState.RUNNING],
      updated: new Date().toISOString(),
      started: started.toISOString(),
      memory,
      port: port ? parseInt(port.fromCache()!, 10) : 0,
      systemMemory,
      loadAvg: loadAverage,
      osUptime,
      osRelease,
      runtime,
      type: "main",
      processes: processStates,
    }
  }
}

export { Status }
