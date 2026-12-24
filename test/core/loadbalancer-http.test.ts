// Test HTTP load balancer with X-Forwarded-For forwarding
import { assertEquals } from "@std/assert"
import { type Backend, BalancingStrategy, LoadBalancer, LoadBalancerType } from "../../lib/core/loadbalancer.ts"
import { test } from "@cross/test"

const loggerCallback = (severity: string, category: string, text: string) => {
  console.log(`[${severity.toUpperCase()}][${category}] ${text}`)
}

test("LoadBalancer HTTP - X-Forwarded-For header is added", async () => {
  // Create a simple backend HTTP server that echoes headers
  const backendPort = 8095

  const backendServer = Deno.serve({
    port: backendPort,
    hostname: "127.0.0.1",
    handler: (req) => {
      return new Response(
        JSON.stringify({
          forwardedFor: req.headers.get("X-Forwarded-For"),
          realIp: req.headers.get("X-Real-IP"),
        }),
        {
          headers: { "Content-Type": "application/json" },
        },
      )
    },
  })

  // Give the backend server time to start
  await new Promise((resolve) => setTimeout(resolve, 100))

  // Create HTTP load balancer
  const lbPort = 8096
  const backends: Backend[] = [{ host: "127.0.0.1", port: backendPort }]
  const loadBalancer = new LoadBalancer(
    backends,
    BalancingStrategy.ROUND_ROBIN,
    120,
    loggerCallback,
    LoadBalancerType.HTTP,
  )

  // Start load balancer in background
  loadBalancer.start(lbPort)

  // Give the load balancer time to start
  await new Promise((resolve) => setTimeout(resolve, 100))

  try {
    // Make a request through the load balancer
    const response = await fetch(`http://127.0.0.1:${lbPort}/test`, {
      headers: {
        "User-Agent": "test-client",
      },
    })

    assertEquals(response.status, 200)

    const body = await response.json()

    // Verify X-Forwarded-For header was added
    assertEquals(typeof body.forwardedFor, "string")
    assertEquals(body.forwardedFor.includes("127.0.0.1"), true)

    // Verify X-Real-IP header was added
    assertEquals(typeof body.realIp, "string")
    assertEquals(body.realIp, "127.0.0.1")

    console.log("Headers received by backend:", {
      forwardedFor: body.forwardedFor,
      realIp: body.realIp,
    })
  } finally {
    // Cleanup
    loadBalancer.close()
    await backendServer.shutdown()
  }
})

test("LoadBalancer HTTP - X-Forwarded-For header is appended to existing header", async () => {
  // Create a simple backend HTTP server that echoes headers
  const backendPort = 8097

  const backendServer = Deno.serve({
    port: backendPort,
    hostname: "127.0.0.1",
    handler: (req) => {
      return new Response(
        JSON.stringify({
          forwardedFor: req.headers.get("X-Forwarded-For"),
        }),
        {
          headers: { "Content-Type": "application/json" },
        },
      )
    },
  })

  // Give the backend server time to start
  await new Promise((resolve) => setTimeout(resolve, 100))

  // Create HTTP load balancer
  const lbPort = 8098
  const backends: Backend[] = [{ host: "127.0.0.1", port: backendPort }]
  const loadBalancer = new LoadBalancer(
    backends,
    BalancingStrategy.ROUND_ROBIN,
    120,
    loggerCallback,
    LoadBalancerType.HTTP,
  )

  // Start load balancer in background
  loadBalancer.start(lbPort)

  // Give the load balancer time to start
  await new Promise((resolve) => setTimeout(resolve, 100))

  try {
    // Make a request through the load balancer with an existing X-Forwarded-For header
    const response = await fetch(`http://127.0.0.1:${lbPort}/test`, {
      headers: {
        "X-Forwarded-For": "192.168.1.100",
      },
    })

    assertEquals(response.status, 200)

    const body = await response.json()

    // Verify X-Forwarded-For header contains both the original and the new IP
    assertEquals(typeof body.forwardedFor, "string")
    assertEquals(body.forwardedFor.includes("192.168.1.100"), true)
    assertEquals(body.forwardedFor.includes("127.0.0.1"), true)
    assertEquals(body.forwardedFor.includes(","), true) // Should have comma separator

    console.log("Appended X-Forwarded-For:", body.forwardedFor)
  } finally {
    // Cleanup
    loadBalancer.close()
    await backendServer.shutdown()
  }
})

test("LoadBalancer HTTP - passes redirects and compressed bodies through unchanged", async () => {
  const backendPort = 8097
  const lbPort = 8098
  const backendServer = Deno.serve({
    port: backendPort,
    hostname: "127.0.0.1",
    onListen: () => {},
    handler: (req) => {
      const url = new URL(req.url)
      if (url.pathname === "/redirect") return new Response(null, { status: 302, headers: { Location: "/target" } })
      return new Response("x".repeat(2000))
    },
  })
  const loadBalancer = new LoadBalancer(
    [{ host: "127.0.0.1", port: backendPort }],
    BalancingStrategy.ROUND_ROBIN,
    120,
    loggerCallback,
    LoadBalancerType.HTTP,
  )
  loadBalancer.start(lbPort)
  await new Promise((resolve) => setTimeout(resolve, 100))
  try {
    const redirected = await fetch(`http://127.0.0.1:${lbPort}/redirect`, { redirect: "manual" })
    await redirected.body?.cancel()
    assertEquals(redirected.status, 302)
    assertEquals(redirected.headers.get("Location"), "/target")

    const plain = await fetch(`http://127.0.0.1:${lbPort}/`)
    assertEquals((await plain.text()).length, 2000)
  } finally {
    loadBalancer.close()
    await backendServer.shutdown()
  }
})

test("LoadBalancer HTTP - marks an unreachable backend as down, but not when clients disconnect", async () => {
  const backendPort = 8097
  const unreachablePort = 8099
  const lbPort = 8098
  const backendServer = Deno.serve({
    port: backendPort,
    hostname: "127.0.0.1",
    onListen: () => {},
    handler: async (req) => {
      await req.body?.pipeTo(new WritableStream()).catch(() => {})
      return new Response("ok")
    },
  })
  const loadBalancer = new LoadBalancer(
    [{ host: "127.0.0.1", port: backendPort }, { host: "127.0.0.1", port: unreachablePort }],
    BalancingStrategy.ROUND_ROBIN,
    120,
    loggerCallback,
    LoadBalancerType.HTTP,
  )
  loadBalancer.start(lbPort)
  await new Promise((resolve) => setTimeout(resolve, 100))
  try {
    const statuses: number[] = []
    for (let i = 0; i < 20; i++) {
      const response = await fetch(`http://127.0.0.1:${lbPort}/`)
      await response.body?.cancel()
      statuses.push(response.status)
    }
    // Requests for the unreachable backend are sent to the other one, until it is marked as down after five failures
    assertEquals(statuses.filter((status) => status !== 200).length, 0)
    assertEquals(loadBalancer.backends.map((backend) => backend.up), [true, false])

    // Disconnect in the middle of a request body, more times than it takes to mark a backend as down
    for (let i = 0; i < 7; i++) {
      const connection = await Deno.connect({ hostname: "127.0.0.1", port: lbPort })
      await connection.write(new TextEncoder().encode("POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\nabc"))
      await new Promise((resolve) => setTimeout(resolve, 50))
      connection.close()
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
    assertEquals(loadBalancer.backends.map((backend) => backend.up), [true, false])
  } finally {
    loadBalancer.close()
    await backendServer.shutdown()
  }
})

test("LoadBalancer HTTP - sends requests with a body to a reachable backend, and only once", async () => {
  const backendPort = 8097
  const lbPort = 8098
  const received: string[] = []
  const backendServer = Deno.serve({
    port: backendPort,
    hostname: "127.0.0.1",
    onListen: () => {},
    handler: async (req) => {
      received.push(await req.text())
      return new Response("ok")
    },
  })
  const loadBalancer = new LoadBalancer(
    [{ host: "127.0.0.1", port: 8099 }, { host: "127.0.0.1", port: backendPort }],
    BalancingStrategy.ROUND_ROBIN,
    120,
    loggerCallback,
    LoadBalancerType.HTTP,
  )
  loadBalancer.start(lbPort)
  await new Promise((resolve) => setTimeout(resolve, 100))
  try {
    for (const body of ["a", "b", "c"]) {
      const response = await fetch(`http://127.0.0.1:${lbPort}/`, { method: "POST", body })
      await response.body?.cancel()
      assertEquals(response.status, 200)
    }
    assertEquals(received, ["a", "b", "c"])
  } finally {
    loadBalancer.close()
    await backendServer.shutdown()
  }
})

test("LoadBalancer HTTP - answers 503 when no backend is reachable", async () => {
  const lbPort = 8098
  const loadBalancer = new LoadBalancer([{ host: "127.0.0.1", port: 8099 }], BalancingStrategy.ROUND_ROBIN, 120, loggerCallback, LoadBalancerType.HTTP)
  loadBalancer.start(lbPort)
  await new Promise((resolve) => setTimeout(resolve, 100))
  try {
    const response = await fetch(`http://127.0.0.1:${lbPort}/`)
    await response.body?.cancel()
    assertEquals(response.status, 503)
  } finally {
    loadBalancer.close()
  }
})
