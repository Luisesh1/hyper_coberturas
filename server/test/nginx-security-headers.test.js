/**
 * En nginx, un add_header dentro de una location anula los heredados: asi se
 * sirvio la app sin CSP ni X-Frame-Options. Este test lee la configuracion de
 * produccion (bloque HTTP activo y bloque HTTPS comentado) y comprueba que
 * ninguna location pierde las cabeceras y que la CSP cubre los RPC del cliente.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const HTTP_SNIPPET = '/etc/nginx/snippets/security-headers.conf';
const HTTPS_SNIPPET = '/etc/nginx/snippets/security-headers-https.conf';

/** Directivas `{ text, children }`; respeta comillas y comentarios. */
function parse(source) {
  const root = { text: '', children: [] };
  const stack = [root];
  let text = '';
  const tokens = source.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|#[^\n]*|[{};]|\s+|[^\s"'#{};]+/g);
  for (const [token] of tokens) {
    if (token[0] === '#') continue;
    if (token === ';' || token === '{') {
      const node = { text: text.trim(), children: [] };
      stack.at(-1).children.push(node);
      if (token === '{') stack.push(node);
      text = '';
    } else if (token === '}') {
      stack.pop();
      assert.ok(stack.length, 'llave de cierre sin abrir');
    } else text += /^\s+$/.test(token) ? ' ' : token;
  }
  assert.equal(stack.length, 1, 'falta una llave de cierre');
  return root.children;
}

/** El archivo con el bloque HTTPS descomentado, como lo dejaria el operador. */
function withHttps(source) {
  const start = source.indexOf('\n# server {') + 1;
  assert.ok(start > 0, 'no esta el bloque HTTPS comentado');
  return source.slice(0, start) + source.slice(start).replace(/^# ?/gm, '');
}

/** Bloques que no envian las cabeceras: con add_header propio y sin el include. */
function blocksWithoutHeaders(server, snippet) {
  const include = `include ${snippet}`;
  const missing = [];
  const visit = (node, isServer) => {
    const has = (re) => node.children.some((c) => re.test(c.text));
    if ((isServer || has(/^(add_header|include) /)) && !node.children.some((c) => c.text === include)) missing.push(node.text);
    node.children.filter((c) => c.children.length).forEach((c) => visit(c, false));
  };
  visit(server, true);
  return missing;
}

const servers = (source) => parse(source).filter((node) => node.text === 'server');
const headersOf = (file) => parse(read(file))
  .filter((node) => node.text.startsWith('add_header '))
  .map((node) => {
    const [, name, value, always] = node.text.match(/^add_header (\S+) "([^"]*)"( always)?$/) || assert.fail(node.text);
    return { name, value, always: Boolean(always) };
  });
const csp = () => Object.fromEntries(headersOf('nginx/security-headers.conf')
  .find((h) => h.name === 'Content-Security-Policy').value.split(';')
  .map((part) => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));

test('todas las locations con cabeceras propias incluyen las de seguridad', () => {
  const [http, https, ...rest] = servers(withHttps(read('nginx/nginx.prod.conf')));
  assert.equal(rest.length, 0);
  assert.ok(http.children.some((c) => c.text === 'listen 80'));
  assert.ok(https.children.some((c) => c.text.startsWith('listen 443')));
  for (const [server, snippet] of [[http, HTTP_SNIPPET], [https, HTTPS_SNIPPET]]) {
    const own = server.children.filter((c) => c.children.some((d) => d.text.startsWith('add_header ')));
    assert.ok(own.some((c) => c.text === 'location = /index.html'), 'el analisis no ve las locations');
    assert.deepEqual(blocksWithoutHeaders(server, snippet), []);
  }
});

test('la comprobacion detecta una location sin el include', () => {
  const broken = read('nginx/nginx.prod.conf')
    .replace(/(location = \/index\.html \{\n)\s+include [^\n]+\n/, '$1');
  assert.deepEqual(blocksWithoutHeaders(servers(broken)[0], HTTP_SNIPPET), ['location = /index.html']);
});

test('las cabeceras de seguridad solo se escriben en los snippets', () => {
  const names = new Set(headersOf('nginx/security-headers-https.conf').concat(headersOf('nginx/security-headers.conf')).map((h) => h.name));
  for (const name of names) {
    assert.ok(!new RegExp(`add_header\\s+${name}\\b`, 'i').test(read('nginx/nginx.prod.conf')), `${name} repetida en nginx.prod.conf`);
  }
});

test('los snippets llevan todas las cabeceras, tambien en respuestas de error', () => {
  const base = headersOf('nginx/security-headers.conf');
  assert.deepEqual(base.map((h) => h.name).sort(), [
    'Content-Security-Policy', 'Permissions-Policy', 'Referrer-Policy',
    'X-Content-Type-Options', 'X-Frame-Options', 'X-XSS-Protection',
  ]);
  const https = headersOf('nginx/security-headers-https.conf');
  assert.ok(https.some((h) => h.name === 'Strict-Transport-Security'));
  assert.ok([...base, ...https].every((h) => h.always), 'falta always');
  assert.ok(parse(read('nginx/security-headers-https.conf')).some((n) => n.text === `include ${HTTP_SNIPPET}`));
  // Las dos protecciones contra marcos tienen que decir lo mismo.
  assert.equal(base.find((h) => h.name === 'X-Frame-Options').value, 'DENY');
  assert.deepEqual(csp()['frame-ancestors'], ["'none'"]);
});

test('la imagen de nginx lleva los snippets', () => {
  assert.match(read('nginx/Dockerfile.prod'), /^COPY nginx\/security-headers\*\.conf\s+\/etc\/nginx\/snippets\/$/m);
});

test('connect-src: hosts exactos, y estan todos los RPC del cliente', () => {
  const allowed = csp()['connect-src'];
  for (const source of allowed) {
    assert.match(source, /^('self'|(https|wss):\/\/[a-z0-9-]+(\.[a-z0-9-]+)+)$/, `no es un host exacto: ${source}`);
  }
  const clients = read('client/src/lib/wallet/clients.js');
  const block = clients.match(/const DEFAULT_RPC_URLS = \{[\s\S]*?\n\};/)[0];
  const rpc = [...block.matchAll(/'(https?:\/\/[^']+)'/g)].map((m) => new URL(m[1]).origin);
  assert.ok(rpc.length >= 10, 'no se leyeron los RPC del cliente');
  assert.deepEqual(rpc.filter((origin) => !allowed.includes(origin)), []);
});

test('connect-src nombra el WebSocket de produccion: un WebKit antiguo no lo cubre con self', () => {
  const allowed = csp()['connect-src'];
  const domain = read('.github/workflows/deploy.yml').match(/PROD_DOMAIN: (\S+)/)[1];
  assert.ok(allowed.includes(`wss://${domain}`), `falta wss://${domain}`);
  // La CSP de HTTPS se suma a esta: un connect-src alli dejaria fuera todo lo demas.
  assert.ok(!headersOf('nginx/security-headers-https.conf').some((h) => /connect-src/.test(h.value)));
});
