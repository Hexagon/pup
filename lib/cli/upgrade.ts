/**
 * Exports a function which tries to upgrade/downgrade the version of Pup,
 * then exit deno with the appropriate exit code
 *
 * Belongs to Pup cli entrypoint
 *
 * @file      lib/cli/upgrade.ts
 * @license   MIT
 */

import { Application } from "../../application.meta.ts"
import { greaterThan, lessThan, parse } from "@std/semver"
import { exit } from "@cross/utils"
import { mktempdir, readFile } from "@cross/fs"
import { join } from "@std/path/join"

// Version inventory sources, tried in order
// - Read the release inventory from main so changes on dev do not affect upgrades
// - deno.land/x is kept as a fallback, it only updates if tags are mirrored there
//   (jsr.io can not be used until https://github.com/jsr-io/jsr/issues/382 is resolved)
const VERSION_INVENTORY_URLS = [
  "https://raw.githubusercontent.com/Hexagon/pup/refs/heads/main/versions.json",
  "https://deno.land/x/pup/versions.json",
]
const LOCAL_VERSION_INVENTORY_FILE = "./versions.json"

type Versions = {
  canary_url: string
  stable: Version[]
  prerelease: Version[]
}

type Version = {
  version: string
  url: string
  deno: string | null
  deno_unstable: string
  default_permissions: string[]
}

function isVersions(data: unknown): data is Versions {
  const v = data as Versions
  return typeof v === "object" && v !== null && Array.isArray(v.stable) && Array.isArray(v.prerelease)
}

// Fetch and return application versions
export async function getVersions(local = false, urls: string[] = VERSION_INVENTORY_URLS): Promise<Versions> {
  if (local) {
    const data = await readFile(LOCAL_VERSION_INVENTORY_FILE)
    const dataText = new TextDecoder().decode(data)
    return JSON.parse(dataText)
  }
  const errors: string[] = []
  for (const url of urls) {
    try {
      const response = await fetch(url)
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`HTTP ${response.status}`)
      }
      const versions = await response.json()
      if (!isVersions(versions)) throw new Error("Invalid version inventory")
      return versions
    } catch (e) {
      errors.push(`${url}: ${e instanceof Error ? e.message : "Unknown"}`)
    }
  }
  throw new Error(`Could not fetch version inventory.\n${errors.join("\n")}`)
}

// Determine if the current Deno version meets the required version
function denoVersionCheck(requiredVersion: string | null): boolean {
  if (requiredVersion === null) return false
  const denoVersion = parse(Deno.version.deno)
  const required = parse(requiredVersion)
  if (denoVersion !== null && required !== null && !lessThan(denoVersion, required)) {
    return true
  } else {
    return false
  }
}

/** Command that runs the current Deno binary, so upgrades work when deno is not on PATH. */
export function denoInstallCommand(args: string[]): Deno.Command {
  return new Deno.Command(Deno.execPath(), { args })
}

/**
 * Path of the cmd shim that `deno install -g -n pup` writes on Windows, resolved like Deno does
 * (DENO_INSTALL_ROOT, else %USERPROFILE%\\.deno, with "bin" appended unless already there).
 */
export function windowsShimPath(env: (key: string) => string | undefined = (key) => Deno.env.get(key)): string | undefined {
  const root = env("DENO_INSTALL_ROOT") || (env("USERPROFILE") ? join(env("USERPROFILE")!, ".deno") : undefined)
  if (!root) return undefined
  const binDir = /[\\/]bin[\\/]?$/.test(root) ? root : join(root, "bin")
  return join(binDir, "pup.cmd")
}

/**
 * Makes a freshly written pup.cmd safe for the cmd.exe that is still running the old one.
 *
 * cmd.exe reads a batch file from disk one line at a time. When `pup upgrade` exits, cmd.exe resumes
 * reading pup.cmd at the byte offset after the line that started pup. `deno install -f` has rewritten
 * the file in place by then, so if the new file is longer, cmd.exe runs the rest of a line as a command
 * ('"--config"' is not recognized as an internal or external command, exit code 1).
 *
 * Returns the new shim with a jump in front of it, so that the offset where the old cmd.exe resumes holds
 * `@goto :eof`, which ends the script and keeps the exit code. Returns the new shim unchanged when it is
 * already safe, and undefined when it can not be made safe.
 */
export function protectCmdShim(oldShim: string, newShim: string): string | undefined {
  const encoder = new TextEncoder()
  // cmd.exe resumes after the line that launched pup, the one forwarding the arguments (%*)
  const argsAt = oldShim.lastIndexOf("%*")
  if (argsAt < 0) return undefined
  const launchLineEnd = oldShim.indexOf("\n", argsAt)
  const resumeAt = encoder.encode(launchLineEnd < 0 ? oldShim : oldShim.slice(0, launchLineEnd + 1)).length

  if (encoder.encode(newShim).length <= resumeAt) return newShim

  const shim = newShim.replace(/\r?\n/g, "\r\n") // CRLF, cmd.exe can miss labels in LF-only files

  const jump = "@goto pup_run\r\n"
  const stop = "@goto :eof\r\n"
  const label = ":pup_run\r\n"
  const padding = resumeAt - jump.length - "@rem \r\n".length
  if (padding < 0 || padding > 4096) return undefined
  return jump + "@rem " + "-".repeat(padding) + "\r\n" + stop + label + shim
}

export async function upgrade(
  version: string | undefined,
  channelName: string | undefined,
  ignoreCertficateErrors: string | undefined,
  allPermissions = false,
  local = false,
  freshInstall = false,
): Promise<void> {
  const versions = await getVersions(local)

  // Determine the channel from the version if it's not specified
  if (version && !channelName) {
    const semver = parse(version)
    channelName = semver && semver.prerelease && semver.prerelease.length > 0 ? "prerelease" : "stable"
  }

  // Default channel to stable
  if (!channelName) {
    channelName = "stable"
  }

  let channel: Version[] | string = (versions as Record<string, string | Version[]>)[channelName]

  // Support for canary channel
  if (channelName === "canary") {
    if (!versions.canary_url) {
      throw new Error("Canary channel does not exist or is empty.")
    }
    channel = versions.canary_url
  }

  if (!channel || (Array.isArray(channel) && channel.length === 0)) {
    throw new Error(`Channel '${channelName}' does not exist or is empty.`)
  }

  // Select version to install
  let requestedVersion: Version | undefined
  if (channelName !== "canary") {
    if (version) {
      requestedVersion = (channel as Version[]).find((v) => v.version === version)
      if (!requestedVersion) {
        throw new Error(`Version '${version}' does not exist in channel '${channelName}'.`)
      }
    } else {
      // Select latest version from the channel if no version is specified
      requestedVersion = (channel as Version[])[0]

      // The latest prerelease can be older than the installed version, only downgrade to it when asked for by version
      if (channelName === "prerelease" && !freshInstall && lessThan(parse(requestedVersion.version), parse(Application.version))) {
        console.log(`\nThere is no newer prerelease. The latest is ${requestedVersion.version}, and ${Application.version} is installed.\n`)
        exit(0)
      }
    }
  }

  let isStableValid = true
  let isUnstableValid = true
  const canaryInstall = channelName === "canary"
  let unstableInstall = canaryInstall ? true : false

  if (!canaryInstall) {
    // Verify Deno version
    isStableValid = denoVersionCheck((requestedVersion as Version).deno)
    isUnstableValid = denoVersionCheck((requestedVersion as Version).deno_unstable)

    if (isStableValid !== true) {
      if (isUnstableValid === true) {
        console.warn(
          `\nWarning: Your current Deno version does not meet the stable requirement but it matches the unstable version. Proceeding with ${
            freshInstall ? "install" : "upgrade"
          } will require Deno to run with unstable features enabled.\n`,
        )

        const answer = confirm("Do you want to proceed?")

        if (!answer) {
          console.log(`\n${freshInstall ? "Installation" : "Upgrade"} cancelled by the user.\n`)
          exit(1)
        }

        unstableInstall = true
      } else {
        console.log(
          `\nError: Current Deno version does not meet the requirements of the requested version (${(requestedVersion as Version).version}).\n`,
        )
        exit(1)
      }
    }
  }

  // Determine version to install
  const upgradeOrDowngradingAction = freshInstall
    ? "Installing"
    : (canaryInstall ? "Upgrading" : greaterThan(parse(Application.version), parse((requestedVersion as Version).version)) ? "Downgrading" : "Upgrading")

  // If upgrading to a version that requires --unstable, alert the user
  if (unstableInstall) {
    console.warn(
      `\nWarning: Installing using Deno unstable features enabled due to version requirements.`,
    )
  }

  // Pass along --unsafely-ignore-certificate-errors when installing
  let ignoreCertificateErrorsString = ""
  if (ignoreCertficateErrors !== undefined) {
    ignoreCertificateErrorsString = "--unsafely-ignore-certificate-errors"
    if (ignoreCertficateErrors !== "") {
      ignoreCertificateErrorsString += "=" + ignoreCertficateErrors
    }
  }

  let temporaryDenoJsonFilePath = ""
  if (canaryInstall) {
    const canaryDenoJsonUrl = versions.canary_url.replace("pup.ts", "deno.json")

    // Create a temporary directory
    const canaryDenoJsonLocation = await mktempdir("pup")

    // Download the canary deno.json file to the temporary directory
    const response = await fetch(canaryDenoJsonUrl)
    const data = await response.text()
    temporaryDenoJsonFilePath = await join(canaryDenoJsonLocation, "deno.json")

    // Write the file to the temporary location
    await Deno.writeTextFile(temporaryDenoJsonFilePath, data)

    console.log(`Downloaded canary deno.json to ${temporaryDenoJsonFilePath}`)
  }

  // Install
  const installCmd = []

  installCmd.push("install")
  installCmd.push("-qfg") // Quiet, Force reinstall, Global
  // Only reload what is needed. A global `-r` also reloads the npm cache, which rewrites native addons
  // (cbor-extract, loaded by cbor-x via @cross/kv) in place while this process, or a running pup service,
  // has them loaded, causing a segfault (#113). Versioned jsr urls are immutable and need no reload.
  // Note: Deno matches --reload prefixes only without a trailing slash.
  if (canaryInstall) {
    installCmd.push(`--reload=${versions.canary_url.substring(0, versions.canary_url.lastIndexOf("/"))}`)
  }
  if (allPermissions || !requestedVersion?.default_permissions) {
    installCmd.push("-A") // All permissions
  } else {
    installCmd.push(...requestedVersion!.default_permissions)
  }
  if (ignoreCertificateErrorsString && ignoreCertificateErrorsString !== "") {
    installCmd.push(ignoreCertificateErrorsString)
  }
  if (canaryInstall) {
    installCmd.push("-c", temporaryDenoJsonFilePath)
    installCmd.push("--no-lock")
  }
  installCmd.push("-n", "pup") // Installed command name = pup
  installCmd.push(canaryInstall ? versions.canary_url : (requestedVersion as Version).url)

  console.info(`\nRunning: ${Deno.execPath()} ${installCmd.join(" ")}`)

  // On Windows, remember the shim that cmd.exe is running, see protectCmdShim
  const shimPath = Deno.build.os === "windows" ? windowsShimPath() : undefined
  let oldShim: string | undefined
  try {
    if (shimPath) oldShim = await Deno.readTextFile(shimPath)
  } catch (_e) {
    oldShim = undefined
  }

  const childProcess = denoInstallCommand(installCmd)

  const process = childProcess.spawn()
  process.ref()

  const status = await process.status
  if (status.success) {
    if (shimPath && oldShim !== undefined) {
      try {
        const newShim = await Deno.readTextFile(shimPath)
        const protectedShim = protectCmdShim(oldShim, newShim)
        if (protectedShim !== undefined && protectedShim !== newShim) await Deno.writeTextFile(shimPath, protectedShim)
      } catch (_e) {
        // Best effort, the upgrade itself succeeded
      }
    }
    console.log(`\nSuccess! Now using ${channelName !== "canary" ? (requestedVersion as Version).version : "canary"}.\n`)
    if (!freshInstall) {
      console.log(
        `\nFor any potential changes that might affect your setup in this new version, please review the changelog at ${Application.changelog}\n`,
      )
    }
    exit(0)
  } else {
    console.log(`\n${upgradeOrDowngradingAction} automatically failed! Try running the installation command manually: \n\n${Deno.execPath()} ${installCmd.join(" ")}\n`)
    exit(1)
  }
}
