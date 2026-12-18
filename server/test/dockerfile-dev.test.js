/**
 * El servidor de desarrollo (docker-compose.yml, target development) arranca con
 * el CMD de su etapa. Si ese CMD llama a un binario de node_modules que ya no está
 * en package.json, `docker compose up` deja el servidor sin arrancar.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SERVER_DIR = path.resolve(__dirname, '..');
const stage = (name) => fs.readFileSync(path.join(SERVER_DIR, 'Dockerfile'), 'utf8')
  .split(/^FROM /m).find((text) => new RegExp(`AS ${name}$`, 'm').test(text.split('\n')[0]));

test('el arranque de desarrollo no usa paquetes que no se instalan', () => {
  const cmd = JSON.parse(stage('development').match(/^CMD (\[.*\])$/m)[1]);
  const pkg = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'package.json'), 'utf8'));
  const installed = new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }));
  const bins = cmd.map((arg) => arg.match(/^node_modules\/\.bin\/(.+)$/)?.[1]).filter(Boolean);
  for (const bin of bins) assert.ok(installed.has(bin), `${bin} no está en package.json`);
  // Recarga al cambiar el código, como `npm run dev`.
  assert.deepEqual(cmd, ['node', '--watch', 'index.js']);
  assert.equal(pkg.scripts.dev, 'node --watch index.js');
});
