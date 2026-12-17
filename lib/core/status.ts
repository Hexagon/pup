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

const started = new Date()

/**
 * Represents the status of the application and provides methods to write the status to disk or store.
 */
class Status {
  private storeName?: string
  private lastWrite = 0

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
   * Both keys are written at most once per APPLICATION_STATE_WRITE_LIMIT_MS milliseconds.
   * Key ["last_application_state"] stores the most recent state (deleted on clean shutdown).
   * Key ["application_state", <timestamp>] stores the historical state log.
   * @param applicationState The application state to be stored.
   */
  public async writeToStore(applicationState: ApiApplicationState) {
    if (this.storeName) {
      try {
        // Write application_state at most once per APPLICATION_STATE_WRITE_LIMIT_MS
        if (Date.now() - this.lastWrite > APPLICATION_STATE_WRITE_LIMIT_MS) {
          const kv = new KV({ autoSync: false, disableIndex: true })
          await kv.open(this.storeName)

          this.lastWrite = Date.now()
          await kv.set(["application_state", Date.now()], applicationState)

          // Always write last_application_state
          await kv.set(["last_application_state"], applicationState)
          await kv.close()
        }
      } catch (e) {
        console.error("Error while writing status to kv store: " + (e instanceof Error ? e.message : "Unknown"))
      }
    }
  }

  /**
   * Should make any changes necessary when the application exits, like
   * unsetting last_application_state in the kv store.
   */
  public async cleanup() {
    if (this.storeName) {
      try {
        const kv = new KV({ autoSync: false, disableIndex: true })
        await kv.open(this.storeName)
        await kv.delete(["last_application_state"])
        await kv.close()
      } catch (e) {
        console.error("Error while writing status to kv store: " + (e instanceof Error ? e.message : "Unknown"))
      }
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
      const kv = new KV({ autoSync: false, enableIndexCache: false })
      await kv.open(this.storeName)
      const now = Date.now()
      const startTime = now - keepHours * 60 * 60 * 1000
      const logsByTimeSelector = ["application_state", { to: startTime }]
      let rowsDeleted = 0
      for await (const entry of kv.iterate(logsByTimeSelector)) {
        rowsDeleted++
        await kv.delete(entry.key)
      }
      await kv.vacuum()
      await kv.close()
      return rowsDeleted
    } catch (error) {
      console.error(`Failed to purge logs from store '${this.storeName}': ${error instanceof Error ? error.message : "Unknown"}`)
      return 0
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
