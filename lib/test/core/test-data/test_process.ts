/**
 * Simple test process that runs indefinitely
 * Used for testing process and cluster management
 */

// Keep the event loop alive until killed
// (an unresolved top-level await makes Deno exit with "Top-level await promise never resolved")
setInterval(() => {}, 1000)
