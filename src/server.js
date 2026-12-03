const { HEADER_TIMEOUT, REQUEST_TIMEOUT } = require("./config/env");
const { port } = require("./config/env");
const app = require("./app");

const server = app.listen(port, () =>
  console.log(`Server running on port ${port}`),
);
server.headersTimeout = HEADER_TIMEOUT;
server.requestTimeout = REQUEST_TIMEOUT;