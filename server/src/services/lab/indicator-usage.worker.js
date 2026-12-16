const { parentPort } = require('node:worker_threads');
const { readUsedSlugs } = require('./indicator-usage');

// Lee un único código y lo analiza; nunca lo ejecuta. Lo lanza collect-indicators.js.
parentPort.once('message', (source) => parentPort.postMessage({ slugs: readUsedSlugs(source) }));
parentPort.postMessage('ready');
