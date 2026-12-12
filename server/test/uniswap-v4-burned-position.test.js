'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isBurnedTokenError } = require('../src/services/uniswap.service');

test('solo NOT_MINTED cuenta como NFT quemado; un fallo de RPC no', () => {
  assert.equal(isBurnedTokenError({ code: 'CALL_EXCEPTION', reason: 'NOT_MINTED' }), true);
  assert.equal(isBurnedTokenError({ code: 'CALL_EXCEPTION', reason: null, message: 'missing revert data' }), false);
  assert.equal(isBurnedTokenError(new Error('HTTP 599')), false);
});
