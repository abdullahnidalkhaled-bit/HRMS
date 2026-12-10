const { AsyncLocalStorage } = require("node:async_hooks");

// Per-request data that many layers need without passing it through every function: the request id (logs, audit
// trail, response header) and the authenticated actor. The store lives exactly as long as one request, so anything
// cached in it (see orgTree.js) can never leak from one request, and therefore one user, to another.
const storage = new AsyncLocalStorage();

module.exports = {
  run: (store, callback) => storage.run(store, callback),
  store: () => storage.getStore(),
  requestId: () => storage.getStore()?.requestId ?? null,
  actorId: () => storage.getStore()?.actorId ?? null,
  // The address of the connection of this request (middlewares/observability.js), or null: what no request caused (the cleanup job, the bootstrap) has none.
  ip: () => storage.getStore()?.ip ?? null,
  setActor: (actorId) => {
    const store = storage.getStore();
    if (store) store.actorId = actorId;
  },
};
