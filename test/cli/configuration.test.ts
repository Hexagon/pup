import { assertEquals } from "@std/assert"
import { generateConfiguration } from "../../lib/core/configuration.ts"
import { resolveProcessId } from "../../lib/cli/config.ts"
import { test } from "@cross/test"

test("Configuration - generateConfiguration creates a basic configuration", () => {
  const id = "task"
  const cmd = "npm start"
  const cwd = "/path/to/project"
  const cron = "* * * * *"
  const terminate = "*/5 * * * *"
  const autostart = true
  const watch = ". test"

  const config = generateConfiguration(id, cmd, cwd, cron, terminate, autostart, watch)

  assertEquals(config, {
    processes: [{
      id,
      cmd: "npm start",
      cwd,
      cron,
      terminate,
      autostart,
      watch: [". test"],
    }],
  })
})

test("Configuration - resolveProcessId returns the id as configured, ignoring case", () => {
  const processes = [{ id: "MyApp" }, { id: "MyCluster", cluster: { instances: 2 } }]
  assertEquals(resolveProcessId("myapp", processes), "MyApp")
  assertEquals(resolveProcessId("MYCLUSTER-2", processes), "MyCluster-2")
  assertEquals(resolveProcessId("myapp-2", processes), "myapp-2")
  assertEquals(resolveProcessId("core", processes), "core")
})
