import { settings } from "./config.js";
import { createGateway } from "./gateway.js";
import { describeError, error, info } from "./util.js";

const cfg = settings();
const app = await createGateway(cfg);
const port = await app.listen();
process.stdout.write(`VaniOps listening on port ${port}\n`);

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    info("[shutdown] signal received", {signal});
    // Cloud Run gives a container about ten seconds after SIGTERM. Finish cleanly inside that, then leave regardless.
    setTimeout(() => {
      error("[shutdown] deadline passed, exiting", {deadline_ms: cfg.shutdown_deadline_ms});
      process.exit(1);
    }, cfg.shutdown_deadline_ms).unref();
    void app.close().then(() => info("[shutdown] complete"), () => { process.exitCode = 1; });
  });
}

// A crash should be loud and visible to the platform, which then starts a fresh instance.
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (reason) => {
    error(`[process] ${event}`, describeError(reason));
    process.exit(1);
  });
}
