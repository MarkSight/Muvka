/**
 * Next.js instrumentation hook — registers process-level global error handlers.
 *
 * Next.js 15+ automatically invokes `register()` at server startup before any
 * route handler runs.  Without these handlers, Node.js terminates the process
 * on unhandled rejections and uncaught exceptions, taking down the entire
 * Next.js server.
 */

export function register() {
  process.on("unhandledRejection", (reason) => {
    console.error("[FATAL] Unhandled rejection:", reason);
  });

  process.on("uncaughtException", (err) => {
    console.error("[FATAL] Uncaught exception:", err);
  });
}
