// worker.js
import { LoadBalancer } from "../core/loadbalancer.ts"

/** @type {LoadBalancer | undefined} */
let loadBalancer = undefined

/**
 * @typedef LogMessage
 * @property {string} severity
 * @property {string} category
 * @property {string} text
 */

/**
 * Callback for logging.
 * @param {string} severity
 * @param {string} category
 * @param {string} text
 */
const loggerCallback = (severity, category, text) => {
  const logMessage = { severity, category, text }
  globalThis.postMessage({ operation: "log", ...logMessage })
}

const RETRY_INTERVAL_MS = 5000

/**
 * Run the load balancer, and try again if it stops, for example because the port is in use.
 * @param {LoadBalancer} balancer
 * @param {number} port
 */
const run = async (balancer, port) => {
  while (true) {
    try {
      await balancer.start(port)
    } catch (e) {
      loggerCallback("error", "loadbalancer", `Could not listen on port ${port}, retrying in ${RETRY_INTERVAL_MS / 1000} s: ${e instanceof Error ? e.message : e}`)
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS))
  }
}

/**
 * @typedef LoadBalancerStartOperation
 * @property {"start"} operation
 * @property {any[]} backends
 * @property {any} strategy
 * @property {number} validationInterval
 * @property {number} commonPort
 * @property {any} type
 */

/**
 * @param {Object} event
 * @param {LoadBalancerStartOperation} event.data
 */
self.onmessage = (event) => {
  if (event && event.data && event.data.operation === "start") {
    if (!loadBalancer) {
      loadBalancer = new LoadBalancer(event.data.backends, event.data.strategy, event.data.validationInterval, loggerCallback, event.data.type)
      run(loadBalancer, event.data.commonPort)
    }
  }
}

self.postMessage({ operation: "ready" })
