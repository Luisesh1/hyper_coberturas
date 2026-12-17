/**
 * Reservar las wallets no cambió ni un byte de lo que envía una cobertura: abrir,
 * ajustar, cerrar, SL/TP, apalancamiento y margen, con su nonce y su firma. En su
 * propio archivo: los nonces son del proceso. Ver helpers/hedge-actions.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repository = require('../src/repositories/wallet-purposes.repository');
const { recordHedgeActions } = require('./helpers/hedge-actions');

test('las órdenes de una cobertura son las mismas que antes de reservar las wallets', async () => {
  repository.get = async () => 'hedge';
  const golden = fs.readFileSync(path.join(__dirname, 'fixtures/hedge-actions-golden.json'), 'utf8');
  const sent = await recordHedgeActions();
  assert.equal(sent.length, 21);
  assert.equal(JSON.stringify(sent, null, 1), golden.trim());
});
