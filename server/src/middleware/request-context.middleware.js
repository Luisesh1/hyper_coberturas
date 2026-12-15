const { randomUUID } = require('crypto');
const rpcUsage = require('../utils/rpc-usage');

function requestContext(req, res, next) {
  const requestId = req.headers['x-request-id'] || randomUUID();
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);
  // Todo lo que esta peticion haga contra un nodo RPC se atribuye a su ruta.
  rpcUsage.runWithOrigin(`${req.method} ${rpcUsage.normalizePath(req.originalUrl || req.url)}`, next);
}

module.exports = { requestContext };
