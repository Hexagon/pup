// Test failover in the TCP load balancer
import { assertEquals } from "@std/assert"
import { BalancingStrategy, LoadBalancer } from "../../lib/core/loadbalancer.ts"
import { test } from "@cross/test"

// Starts a TCP server that answers every connection with its name and closes it
function startBackend(port: number, name: string): Deno.Listener {
  const listener = Deno.listen({ hostname: "127.0.0.1", port })
  ;(async () => {
    for await (const conn of listener) {
      await conn.write(new TextEncoder().encode(name))
      conn.close()
    }
  })()
  return listener
}

// Connects, and returns everything received until the connection is closed
async function request(port: number): Promise<string> {
  const conn = await Deno.connect({ hostname: "127.0.0.1", port })
  let timer
  const timeout = new Promise<string>((resolve) => timer = setTimeout(() => resolve("timeout"), 2000))
  const answer = new Response(conn.readable).text().catch(() => "reset")
  const result = await Promise.race([answer, timeout])
  clearTimeout(timer)
  if (result === "timeout") conn.close()
  return result
}

const strategies = [BalancingStrategy.ROUND_ROBIN, BalancingStrategy.IP_HASH, BalancingStrategy.LEAST_CONNECTIONS]
for (const strategy of strategies) {
  test(`LoadBalancer TCP - uses another backend when one is unreachable (${BalancingStrategy[strategy]})`, async () => {
    const backend = startBackend(8112, "b")
    const loadBalancer = new LoadBalancer([{ host: "127.0.0.1", port: 8111 }, { host: "127.0.0.1", port: 8112 }], strategy, 120, () => {})
    const started = loadBalancer.start(8110)
    try {
      const answers = []
      for (let i = 0; i < 4; i++) answers.push(await request(8110))
      assertEquals(answers, ["b", "b", "b", "b"])
    } finally {
      loadBalancer.close()
      await started
      backend.close()
    }
  })
}

test("LoadBalancer TCP - closes the client when no backend is reachable, and recovers without waiting for validation", async () => {
  const loadBalancer = new LoadBalancer([{ host: "127.0.0.1", port: 8111 }], BalancingStrategy.ROUND_ROBIN, 120, () => {})
  const started = loadBalancer.start(8110)
  let backend: Deno.Listener | undefined
  try {
    for (let i = 0; i < 6; i++) assertEquals(["", "reset"].includes(await request(8110)), true)
    assertEquals(loadBalancer.backends[0].up, false)

    backend = startBackend(8111, "a")
    assertEquals(await request(8110), "a")
    assertEquals(loadBalancer.backends[0].up, true)
  } finally {
    loadBalancer.close()
    await started
    backend?.close()
  }
})
