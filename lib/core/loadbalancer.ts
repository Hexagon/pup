/**
 * Classes and interfaces related to the load balancing feature of the application. Intended to be run through a worker.
 *
 * @file      lib/core/loadbalancer.ts
 * @license   MIT
 */

import { CurrentRuntime, Runtime } from "@cross/runtime"
import { LOAD_BALANCER_DEFAULT_VALIDATION_INTERVAL_S } from "./configuration.ts"

export enum BalancingStrategy {
  ROUND_ROBIN,
  IP_HASH,
  LEAST_CONNECTIONS,
}

export enum LoadBalancerType {
  TCP,
  HTTP,
}

export interface Backend {
  host: string
  port: number
}

export interface InternalBackend extends Backend {
  connections: number
  up: boolean
  failedTransmissions: number
}

export interface LoadBalancerStartOperation {
  operation: "start"
  backends: Backend[]
  strategy: BalancingStrategy
  validationInterval: number
  commonPort: number
  type?: LoadBalancerType
}

export class LoadBalancer {
  //public readonly pup: Pup

  private listener: Deno.Listener | null = null
  private httpServer: Deno.HttpServer | null = null

  public backends: InternalBackend[]
  private strategy: BalancingStrategy
  private currentIndex: number
  private validationInterval: number
  private validationTimer: ReturnType<typeof setInterval>
  private type: LoadBalancerType

  private loggerCallback: (severity: string, category: string, text: string) => void

  constructor(
    backends: Backend[],
    strategy: BalancingStrategy = BalancingStrategy.ROUND_ROBIN,
    validationInterval: number = LOAD_BALANCER_DEFAULT_VALIDATION_INTERVAL_S,
    loggerCallback: (severity: string, category: string, text: string) => void,
    type: LoadBalancerType = LoadBalancerType.TCP,
  ) {
    // Deep copy of incoming backend object, with additional properties
    this.backends = this.initializeBackends(backends)
    if (this.backends.length < 1) {
      throw new Error("No backends supplied")
    }
    this.strategy = strategy
    this.currentIndex = 0
    this.validationInterval = validationInterval
    this.type = type
    // Validate backends every 120 seconds
    this.validationTimer = this.setupValidationTimer() // Continuously validate

    this.loggerCallback = loggerCallback
  }

  private initializeBackends(backends: Backend[]): InternalBackend[] {
    return backends.map((backend) => ({
      ...backend,
      connections: 0, // Initialize connections to 0
      up: true,
      failedTransmissions: 0,
    }))
  }

  private setupValidationTimer(): ReturnType<typeof setInterval> {
    const timer = setInterval(() => this.validateBackends(), this.validationInterval * 1000)
    // Make the timer non-blocking
    if (CurrentRuntime === Runtime.Deno) {
      Deno.unrefTimer(timer)
      // @ts-ignore unref exists in node and bun
    } else if (timer.unref) {
      // @ts-ignore unref exists in node and bun
      timer.unref()
    }
    return timer
  }

  private async proxy(client: Deno.Conn): Promise<void> {
    for (const backend of this.backendCandidates(client)) {
      let targetConn
      try {
        targetConn = await Deno.connect(backend)
      } catch (_e) {
        this.handleConnectionFailure(backend)
        continue
      }
      this.markBackendAsUp(backend)
      this.updateBackendConnectionStatus(backend, true)
      await this.handleProxyCommunication(client, targetConn, backend)
      return
    }

    // Nothing to connect to, do not leave the client waiting
    this.loggerCallback("warn", "loadbalancer", "No available backend for client")
    try {
      client.close()
    } catch (_e) { /* Ignore, already closed */ }
  }

  /**
   * Backends in the order they should be tried: the one selected by the strategy, then the others that are up. Backends
   * marked as down come last, as they may be back before the next validation.
   */
  private backendCandidates(client: Deno.Conn): InternalBackend[] {
    const selected = this.selectBackend(client)
    const start = selected ? this.backends.indexOf(selected) : 0
    const ordered = [...this.backends.slice(start), ...this.backends.slice(0, start)]
    return [...ordered.filter((b) => b.up), ...ordered.filter((b) => !b.up)]
  }

  public updateBackendConnectionStatus(backend: InternalBackend, isConnected: boolean): void {
    // Increment connections when connected
    // Decrement connections when closed
    if (isConnected) {
      backend.connections++
      backend.failedTransmissions = 0 // Reset failed transmissions
    } else {
      backend.connections--
    }
  }

  private handleConnectionFailure(backend: InternalBackend): void {
    backend.failedTransmissions++ // Increment failed transmissions
    if (backend.up && backend.failedTransmissions >= 5) { // Check if backend should be marked as down
      backend.up = false
      this.loggerCallback("warn", "loadbalancer", `Backend ${backend.host}:${backend.port} marked as down`)
    }
    this.loggerCallback("warn", "loadbalancer", `Could not connect to backend ${backend.host}:${backend.port}`)
  }

  private async handleProxyCommunication(client: Deno.Conn, targetConn: Deno.Conn, backend: InternalBackend): Promise<void> {
    try {
      const clientReadable = client.readable
      const targetWritable = targetConn.writable

      // Pipe data from client to backend
      const clientPipe = clientReadable.pipeTo(targetWritable)

      // Pipe data from backend to client (assuming bidirectional communication)
      const backendReadable = targetConn.readable
      const clientWritable = client.writable
      const backendPipe = backendReadable.pipeTo(clientWritable)

      await Promise.all([clientPipe, backendPipe])
    } catch (_err) {
      // Handle transport error if needed
      // logger("warn", "loadbalancer", "Proxy error:", err)
    } finally {
      this.updateBackendConnectionStatus(backend, false)
      try {
        client.close()
      } catch (_clientCloseErr) { /* Ignore */ }
      try {
        targetConn.close()
      } catch (_targetCloseErr) { /* Ignore */ }
    }
  }

  private async validateBackends(): Promise<void> {
    for (const backend of this.backends) {
      try {
        const connection = await Deno.connect(backend)
        connection.close()
        this.markBackendAsUp(backend)
      } catch (_err) {
        this.markBackendAsDown(backend)
      }
    }
  }

  private markBackendAsUp(backend: InternalBackend): void {
    if (!backend.up) {
      backend.up = true
      backend.failedTransmissions = 0
      this.loggerCallback("warn", "loadbalancer", `Backend ${backend.host}:${backend.port} marked as up`)
    }
  }

  private markBackendAsDown(backend: InternalBackend): void {
    if (backend.up) {
      backend.up = false
      this.loggerCallback("warn", "loadbalancer", `Backend ${backend.host}:${backend.port} marked as down`)
    }
  }

  public selectBackend(client: Deno.Conn): InternalBackend | null {
    switch (this.strategy) {
      case BalancingStrategy.IP_HASH:
        return this.selectIpHashBackend(client)
      case BalancingStrategy.LEAST_CONNECTIONS:
        return this.selectLeastConnectionsBackend()
      case BalancingStrategy.ROUND_ROBIN:
      default:
        return this.selectRoundRobinBackend()
    }
  }

  private selectIpHashBackend(client: Deno.Conn): InternalBackend | null {
    const { remoteAddr } = client
    const hash = remoteAddr ? remoteAddr.transport === "tcp" ? hashCode(remoteAddr.hostname) : 0 : 0
    const startIndex = hash % this.backends.length
    for (let i = 0; i < this.backends.length; i++) {
      const index = (startIndex + i) % this.backends.length
      if (this.backends[index].up) {
        return this.backends[index]
      }
    }
    return null
  }

  private selectLeastConnectionsBackend(): InternalBackend | null {
    let minConnection = Infinity
    let backend: InternalBackend | null = null
    for (let i = 0; i < this.backends.length; i++) {
      if (this.backends[i].up && this.backends[i].connections < minConnection) {
        minConnection = this.backends[i].connections
        backend = this.backends[i]
      }
    }
    return backend
  }

  private selectRoundRobinBackend(): InternalBackend | null {
    for (let i = 0; i < this.backends.length; i++) {
      const index = (this.currentIndex + i) % this.backends.length
      if (this.backends[index].up) {
        this.currentIndex = (this.currentIndex + 1) % this.backends.length
        return this.backends[index]
      }
    }
    return null
  }

  async start(port: number): Promise<void> {
    if (!this.backends || this.backends.length === 0) {
      throw new Error("No backends defined")
    }

    if (this.type === LoadBalancerType.HTTP) {
      await this.startHttpServer(port)
    } else {
      await this.startTcpServer(port)
    }
  }

  private async startTcpServer(port: number): Promise<void> {
    const listener = Deno.listen({ port })
    this.listener = listener
    try {
      for await (const client of listener) {
        this.proxy(client)
      }
    } finally {
      // Release the port if accepting connections failed, so that start() can be called again
      try {
        listener.close()
      } catch (_e) { /* Ignore, already closed by close() */ }
    }
  }

  private async startHttpServer(port: number): Promise<void> {
    this.httpServer = Deno.serve({
      port,
      onListen: () => {},
      handler: (req, info) => this.handleHttpRequest(req, info.remoteAddr as Deno.NetAddr),
    })
    await this.httpServer.finished
  }

  private async handleHttpRequest(req: Request, remoteAddr: Deno.NetAddr): Promise<Response> {
    // Select backend using round-robin or other strategy
    // For HTTP, we need to create a mock connection object for IP hash strategy
    const mockConn = this.createMockConn(remoteAddr)
    // Requests that may change something, or have a body, can not be sent twice. Check the backend before sending those.
    const canBeRepeated = !req.body && ["GET", "HEAD", "OPTIONS"].includes(req.method)

    for (const backend of this.backendCandidates(mockConn)) {
      if (!canBeRepeated && !await this.isReachable(backend)) {
        this.handleConnectionFailure(backend)
        continue
      }
      try {
        // Forward the request to the backend
        const response = await this.forwardHttpRequest(req, backend, remoteAddr)
        this.markBackendAsUp(backend)
        return response
      } catch (error) {
        // A request also fails when the client disconnects, only count it if the backend can not be reached
        const reachable = await this.isReachable(backend)
        if (!reachable) this.handleConnectionFailure(backend)
        if (!reachable && canBeRepeated) continue
        this.loggerCallback("error", "loadbalancer", `HTTP proxy error: ${error}`)
        return new Response("Bad Gateway", { status: 502 })
      }
    }

    this.loggerCallback("warn", "loadbalancer", "No available backend for HTTP request")
    return new Response("Service Unavailable", { status: 503 })
  }

  private async isReachable(backend: InternalBackend): Promise<boolean> {
    try {
      const connection = await Deno.connect(backend)
      connection.close()
      return true
    } catch (_e) {
      return false
    }
  }

  private createMockConn(remoteAddr: Deno.NetAddr): Deno.Conn {
    // Create a minimal mock connection object for strategy selection
    // Only remoteAddr is used by selectBackend() for IP hash strategy
    // Type assertion is safe here as we only access remoteAddr in the selection logic
    return {
      remoteAddr,
      localAddr: { transport: "tcp", hostname: "127.0.0.1", port: 0 },
    } as Deno.Conn
  }

  private async forwardHttpRequest(req: Request, backend: InternalBackend, clientAddr: Deno.NetAddr): Promise<Response> {
    // Not using updateBackendConnectionStatus, it resets failedTransmissions and nothing is connected yet
    backend.connections++

    try {
      // Build the backend URL
      const url = new URL(req.url)
      const backendUrl = `http://${backend.host}:${backend.port}${url.pathname}${url.search}`

      // Clone headers and add X-Forwarded-For
      const headers = new Headers(req.headers)

      // Get the client IP address
      const clientIp = clientAddr.transport === "tcp" || clientAddr.transport === "udp" ? clientAddr.hostname : "unknown"

      // Add or append to X-Forwarded-For header
      const existingForwarded = headers.get("X-Forwarded-For")
      if (existingForwarded) {
        headers.set("X-Forwarded-For", `${existingForwarded}, ${clientIp}`)
      } else {
        headers.set("X-Forwarded-For", clientIp)
      }

      // Add X-Real-IP header (commonly used)
      headers.set("X-Real-IP", clientIp)

      // Forward the request to the backend
      const backendReq = new Request(backendUrl, {
        method: req.method,
        headers: headers,
        body: req.body,
        // Pass redirects through to the client instead of following them here
        redirect: "manual",
        // @ts-expect-error - duplex is a valid Request option for streaming but not in TypeScript's lib.dom.d.ts yet
        duplex: req.body ? "half" : undefined,
      })

      const backendRes = await fetch(backendReq)

      // Reset failed transmissions on success
      backend.failedTransmissions = 0

      return backendRes
    } finally {
      this.updateBackendConnectionStatus(backend, false)
    }
  }

  close(): void {
    clearInterval(this.validationTimer)
    if (this.listener) {
      this.listener.close()
      this.listener = null
    }
    if (this.httpServer) {
      this.httpServer.shutdown()
      this.httpServer = null
    }
  }
}

/**
 * Generates a hash code for a given IP address string, based on a simple
 * hashing algorithm that distributes the values evenly across an array.
 *
 * @param {string} s - The IP address/hostname to generate a hash code for.
 * @returns {number} The hash code for the IP address.
 *
 * @example
 * // Returns 31679
 * const hash1 = ipHash("192.168.1.1");
 *
 * // Returns 48437
 * const hash2 = ipHash("10.0.0.1");
 */
export function hashCode(s: string): number {
  let hash = 0
  for (let i = 0; i < s.length; i++) {
    const character = s.charCodeAt(i)
    hash = (hash << 5) - hash + character
    hash |= 0 // Convert to 32bit integer
  }
  return Math.abs(hash)
}
