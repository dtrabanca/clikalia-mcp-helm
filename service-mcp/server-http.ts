import { createHttpApp } from "./src/httpApp.js";
import { createLogger } from "./src/logger.js";
import { loadHttpConfig } from "./src/httpConfig.js";

const config = loadHttpConfig();
const logger = createLogger({ component: "http-server" });

const app = await createHttpApp({ config, logger });
const server = app.listen(config.port, config.host, () => {
  logger.info("server_started", {
    host: config.host,
    port: config.port,
    authMode: config.authMode,
  });
});

process.on("SIGTERM", () => {
  logger.info("sigterm_received");
  server.close(() => {
    logger.info("server_closed");
    process.exit(0);
  });
});
