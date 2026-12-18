import { describe, expect, it } from 'vitest';
import { STRATEGY_TEMPLATES } from '../pages/Lab/lib/strategy-templates';
import { looksSecret } from './secrets';

const PHRASE = 'ladder merry oxygen velvet cabin lunar garden puzzle river sunset tomato zebra';

describe('lo que parece una clave', () => {
  it.each([
    `const k = '0x${'ab'.repeat(32)}'`, `clave ${'1f'.repeat(32)}`, 'const apiKey = "abcd"', "{ privateKey: 'x1' }", '{"secret": "x"}', 'password = `hola`',
    'cfg["privateKey"] = "zzz"', "cfg['api_key'] = 'zzz'", 'const privateKey =\n  "zzz"', '{"api-key": "zzz"}', '{ "API KEY": "zzz" }', 'const passwd = "zzz"', 'const passphrase = "zzz"',
    'const token = "zzz-clave"', 'accessToken: "zzz"', 'TOKEN_2 = "zzz"', 'const clientSecret = ("zzz")', 'const apiKey = params.apiKey || "zzz"', 'headers.set("x", "Bearer abc123def")',
    'const clave = "zzz"', 'const contraseña = "zzz"', 'const contrasena = "zzz"', 'const miLlave = "zzz"', '{"frase semilla": "zzz"}', 'const semilla = "zzz"', 'const secreto = "zzz"', 'credenciales: "zzz"',
    '-----BEGIN PRIVATE KEY-----', `const x = "${PHRASE}"`, `const x = [${PHRASE.split(' ').map((word) => `"${word}"`).join(', ')}]`, `// ${PHRASE}`, `const x = \`${PHRASE} ${PHRASE}\``,
  ])('en un código: %s', (text) => expect(looksSecret({ scriptSource: text })).toBe(true));

  it.each([
    [{ apiKey: 'zzz-clave' }], [{ exchange: { passphrase: 'zzz' } }], [{ note: PHRASE }], [{ words: PHRASE.split(' ') }], [[{ contraseña: 'zzz' }]], ['{\n  "apiKey": "zzz-clave"\n}'],
  ])('en unos parámetros: %j', (params) => expect(looksSecret(params)).toBe(true));
});

describe('lo que no lo parece', () => {
  it.each(STRATEGY_TEMPLATES.map((template) => [template.name, template]))('la plantilla «%s»', (_name, template) => expect(looksSecret(template)).toBe(false));

  it.each([
    'const key = candles.map((c) => c.close); // sin secretos: 0xabc', 'const tokenCount = 3; const tokenCountLabel = "tres";', 'let tokens = []; tokens.push("BTC");', "const token = 'BTC';", "if (token === 'btc') return null;",
    "const token = ctx.asset; const label = 'x';", 'const seed = 42;', "const password = '';", "const signal = { type: 'long', reason: 'cruce' };", 'const secretSauce = fast > slow;',
    "const tickers = ['BTC', 'ETH', 'SOL', 'ARB', 'AVAX', 'DOGE', 'LINK', 'NEAR', 'ATOM', 'AAVE', 'INJ', 'SUI'];",
    "const fields = ['open', 'high', 'low', 'close', 'volume', 'time', 'fast', 'slow', 'trend', 'signal', 'ema', 'rsi'];",
    '// compra cuando la media rápida cruza por encima de la lenta y vende cuando vuelve a cruzar por debajo',
    '// when the fast average crosses above the slow average then open long and wait for the next signal candle',
  ])('%s', (text) => expect(looksSecret({ scriptSource: text })).toBe(false));

  it('números, vacíos y parámetros corrientes', () => {
    expect(looksSecret({ fast: 9, slow: 21, tokenCount: 4, mode: 'cross', nothing: null, secret: '' })).toBe(false);
    expect(looksSecret(null)).toBe(false);
  });
});
