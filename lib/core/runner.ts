/**
 * Class that run tasks as regular processes using Dax
 *
 * @file      lib/core/runner.ts
 * @license   MIT
 */

import type { ProcessConfiguration, Pup } from "./pup.ts"
import { TextLineStream } from "@std/streams"
import { BaseRunner, type RunnerCallback, type RunnerResult } from "../types/runner.ts"
import { $, type CommandChild } from "dax-sh"
import { getAllEnv } from "@cross/env"
import { CurrentOS, OperatingSystem } from "@cross/runtime"
import { GenerateToken } from "../common/token.ts"
import { DEFAULT_REST_API_HOSTNAME } from "./configuration.ts"

/** Apply process options using the same environment key casing as Dax. */
function buildProcessEnv(
  inherited: Record<string, string | undefined>,
  config: Pick<ProcessConfiguration, "excludeEnv" | "env" | "path">,
  windows = CurrentOS === OperatingSystem.Windows,
): Record<string, string | undefined> {
  const key = (name: string) => windows ? name.toUpperCase() : name
  const env: Record<string, string | undefined> = Object.create(null)
  for (const [name, value] of Object.entries(inherited)) env[key(name)] = value
  for (const name of config.excludeEnv ?? []) delete env[key(name)]
  for (const [name, value] of Object.entries(config.env ?? {})) env[key(name)] = value

  if (config.path) env.PATH = env.PATH ? [env.PATH, config.path].join(windows ? ";" : ":") : config.path
  return env
}

/**
 * Represents a task runner that executes tasks as regular processes.
 * Extends the BaseRunner class.
 */
class Runner extends BaseRunner {
  private process?: CommandChild
  private killSignal?: Deno.Signal

  constructor(pup: Pup, processConfig: ProcessConfiguration) {
    super(pup, processConfig)
  }

  /**
   * Executes the command specified in the process configuration.
   *
   * @param runningCallback The callback to be called once the process starts running.
   * @returns The result of the running process.
   */
  public async run(runningCallback: RunnerCallback): Promise<RunnerResult> {
    if (!this.processConfig.cmd) {
      throw new Error("No command specified")
    }

    const env = await this.createEnvironmentConfig()

    // A kill may have been requested while preparing, before there was anything to signal
    if (this.killSignal) {
      return { code: 124, signal: this.killSignal, success: false }
    }

    const child = this.prepareCommand(env)

    this.process = child.spawn()

    runningCallback()

    this.pipeToLogger("stdout", this.process.stdout() as ReadableStream<Uint8Array>)
    this.pipeToLogger("stderr", this.process.stderr() as ReadableStream<Uint8Array>)

    const result = await this.waitForProcessEnd()

    this.process = undefined

    // Create a RunnerResult
    const runnerResult: RunnerResult = {
      code: result?.code,
      signal: null, // Signal not available in the dax CommandChild
      success: result?.code === 0 ? true : false,
    }

    return runnerResult
  }

  /**
   * Aborts the running process.
   *
   * @param signal The signal to use when killing the process.
   */
  public kill(signal: Deno.Signal = "SIGTERM") {
    this.killSignal = signal
    try {
      // @ts-ignore Wierd complaint about "SIGPOLL"
      this.process?.kill(signal)
    } catch (_e) {
      // Ignore
    }
  }

  /**
   * Pipes the output of the running process to the logger.
   *
   * @param category The category of the output (stdout/stderr).
   * @param reader The stream to read the output from.
   */
  private async pipeToLogger(category: string, reader: ReadableStream<Uint8Array>) {
    const logger = this.pup.logger

    try {
      const lineStream = reader
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new TextLineStream())

      for await (const line of lineStream) {
        if (category === "stderr") {
          await logger.error(category, line, this.processConfig)
        } else {
          await logger.log(category, line, this.processConfig)
        }
      }
    } catch (_e) {
      /* Ignore, error message will be caught by the master process */
    }
  }

  /**
   * Creates the environment configuration for the process.
   *
   * @returns The environment configuration.
   */
  private async createEnvironmentConfig(): Promise<Record<string, string | undefined>> {
    const env = buildProcessEnv(getAllEnv(), this.processConfig)

    // Append/overwrite
    // - PUP_PROCESS_ID
    env.PUP_PROCESS_ID = this.processConfig.id
    // - PUP_TEMP_STORAGE
    if (this.pup.temporaryStoragePath) env.PUP_TEMP_STORAGE = this.pup.temporaryStoragePath
    // - PUP_DATA_STORAGE
    if (this.pup.persistentStoragePath) env.PUP_DATA_STORAGE = this.pup.persistentStoragePath
    // - PUP_API_HOSTNAME
    env.PUP_API_HOSTNAME = this.pup.configuration.api?.hostname || DEFAULT_REST_API_HOSTNAME
    // - PUP_API_PORT
    if (this.pup.port?.load()) env.PUP_API_PORT = this.pup.port.fromCache()!
    // - PUP_API_TOKEN
    if (this.pup.secret?.load()) {
      env.PUP_API_TOKEN = await GenerateToken(await this.pup.secret?.load(), { consumer: "telemetry-" + this.processConfig.id }, new Date().getTime() + (365 * 24 * 60 * 60 * 1000))
    }

    return env
  }

  /**
   * Prepares the command to be executed based on the process configuration.
   *
   * @param env The environment configuration for the command.
   * @returns The command to be executed.
   */
  private prepareCommand(env?: Record<string, string | undefined>) {
    // noThrow: report the real exit code instead of throwing "Exited with code: N"
    let child = $.raw`${this.processConfig.cmd!}`.stdout("piped").stderr("piped").noThrow()

    if (this.processConfig.cwd) child = child.cwd(this.processConfig.cwd)
    // Otherwise Dax would re-inherit excluded variables, possibly with different casing.
    if (this.processConfig.excludeEnv?.length) child = child.clearEnv()
    if (env) child = child.env(env)

    return child
  }

  /**
   * Waits for the process to end and catches any errors that might occur.
   *
   * @returns The result of the process.
   */
  private async waitForProcessEnd() {
    let result
    try {
      result = await this.process
      // A stop/kill was requested by pup: whatever exit code the signal produced (124, 143, 137 ...), treat it as a manual stop
      if (this.killSignal && result?.code !== 0) {
        result = { code: 124, signal: null, success: false }
      }
    } catch (e) {
      // A stop/kill was requested by pup: whatever exit code the signal produced (124, 143, 137 ...), treat it as a manual stop
      if (this.killSignal || (e instanceof Error && e.message.includes("124"))) {
        result = {
          code: 124,
          signal: null,
          success: false,
        }
      } else {
        throw e
      }
    }

    return result
  }
}

export { buildProcessEnv, Runner }
