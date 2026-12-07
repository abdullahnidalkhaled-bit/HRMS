const { port } = require("./config/env");
const { logger } = require("./config/logger");
const app = require("./app");

app.listen(port, () => logger.info({ port }, `Server running on port ${port}`));
