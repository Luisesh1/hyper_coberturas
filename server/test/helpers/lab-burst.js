/**
 * Proceso aparte para la prueba de ráfaga de lab-limits.test.js: dos usuarios piden a
 * la vez muchos resultados grandes. Escribe en la última línea lo que midió.
 */
const http = require('node:http');
const express = require('express');
const { setup, enqueue } = require('./experiments-lab');
const { createBlockMonitor } = require('./loop-block');
const authService = require('../../src/services/auth.service');
const repository = require('../../src/repositories/experiments.repository');
const { errorHandler } = require('../../src/middleware/errorHandler');

const READS = 12;
const COMPARISONS = 6;

async function main() {
  const cleanups = [];
  const pool = await setup({ after: (fn) => cleanups.push(fn) }, process.env.TEST_DATABASE_URL);
  authService.validateSessionToken = async (token) => ({ userId: Number(token), role: 'user', active: true });
  let reading = 0;
  let mostReads = 0;
  for (const name of ['getRun', 'getRuns']) {
    const original = repository[name];
    repository[name] = async (...args) => {
      reading += 1;
      mostReads = Math.max(mostReads, reading);
      try { return await original(...args); } finally { reading -= 1; }
    };
  }
  const ids = { 1: [], 2: [] };
  for (const userId of [1, 2]) {
    for (let i = 0; i < 5; i += 1) {
      const { id } = await enqueue(userId);
      const { rows } = await pool.query(`UPDATE experiment_runs SET status = 'completed', metrics_json = '{"netPnl":1}',
        operations_json = (SELECT jsonb_agg(jsonb_build_object('id', n, 'side', 'long', 'reason', repeat('x', 250), 'pnl', n)) FROM generate_series(1, 45000) n),
        equity_json = (SELECT jsonb_agg(jsonb_build_object('time', n, 'value', n)) FROM generate_series(1, 20000) n)
        WHERE experiment_id = $1 RETURNING id`, [id]);
      ids[userId].push(rows[0].id);
    }
  }

  const app = express();
  app.use(express.json());
  app.use('/lab', require('../../src/routes/lab.routes'));
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const send = (userId, method, path, body) => new Promise((resolve, reject) => {
    const req = http.request({ port: server.address().port, method, path: `/lab${path}`, agent: false, headers: { authorization: `Bearer ${userId}`, 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });

  await new Promise((resolve) => { setTimeout(resolve, 300); });
  let peak = 0;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
  const loop = createBlockMonitor().start();
  const requests = [1, 2].flatMap((userId) => [
    ...Array.from({ length: READS }, (_, i) => send(userId, 'GET', `/runs/${ids[userId][i % 5]}`)),
    ...Array.from({ length: COMPARISONS }, () => send(userId, 'POST', '/runs/compare', { runIds: ids[userId] })),
  ]);
  const statuses = {};
  for (const status of await Promise.all(requests)) statuses[status] = (statuses[status] ?? 0) + 1;
  const { blockMs, wallMs, measuredBy } = loop.stop();
  clearInterval(sampler);
  server.close();
  for (const cleanup of cleanups) await cleanup();
  process.stdout.write(`\n${JSON.stringify({ requests: requests.length, statuses, mostReads, peakMb: Math.round(peak / 1e6), stallMs: blockMs, stallWallMs: wallMs, measuredBy })}\n`);
  process.exit(0);
}

// `node --test` carga también los ayudantes: sin pedirlo, no hace nada.
if (process.argv[2] === 'run') main().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exit(1); });
