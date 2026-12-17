/**
 * El bloque real de deploy.yml ("Deploy por SSH") con ssh, docker y git
 * sustituidos: comprueba que la puerta de base de datos aborta antes de
 * cualquier `up` y que el salto manual solo funciona con `true`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github/workflows/deploy.yml'), 'utf8');

function deployBlock() {
  const lines = WORKFLOW.split('\n');
  const start = lines.findIndex((l) => l.includes('- name: Deploy por SSH'));
  const run = lines.findIndex((l, i) => i > start && /^\s+run: \|\s*$/.test(l));
  const indent = lines[run + 1].match(/^\s*/)[0].length;
  const body = [];
  for (let i = run + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '' && lines[i].match(/^\s*/)[0].length < indent) break;
    body.push(lines[i].slice(indent));
  }
  return body.join('\n').replace(/\$\{\{[^}]*\}\}/g, 'x');
}

function runDeploy({ gateRc = 0, gateOut = '', skip }) {
  // El temporal va a un TMPDIR propio para poder ver si queda algo.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const bin = path.join(dir, 'bin');
  const deploy = path.join(dir, 'deploy');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(deploy, 'server/src/scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'server/src/scripts/predeploy-db-check.js'), path.join(deploy, 'server/src/scripts/predeploy-db-check.js'));
  const log = path.join(dir, 'docker.log');
  const write = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  write('ssh', 'for last; do :; done; exec bash -c "$last"');
  write('git', 'exit 0');
  write('docker', `echo "$*" >> "${log}"
case "$*" in
  *"exec -T server node -"|*"-e PREDEPLOY_ONLY_BOTS=true server node -") cat > /dev/null; printf '%s' "$GATE_OUT"; exit "$GATE_RC";;
esac
exit 0`);
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  const env = {
    TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}`, DEPLOY_PATH: deploy, TARGET_SHA: 'abc123', GATE_RC: String(gateRc), GATE_OUT: gateOut,
  };
  if (skip !== undefined) env.SKIP_DB_GATE = skip;
  const result = spawnSync('bash', ['-e', '-c', deployBlock()], { env, encoding: 'utf8' });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  const leftovers = fs.readdirSync(tmp);
  fs.rmSync(dir, { recursive: true, force: true });
  return { code: result.status, out: `${result.stdout}${result.stderr}`, calls, leftovers };
}

const PASS = 'predeploy_bots_check=pass\npredeploy_db_check=pass\n';
const BOTS_PASS = 'predeploy_bots_check=pass\n';
const ups = (calls) => calls.filter((c) => / up /.test(` ${c} `));

test('con la puerta libre el despliegue sigue y la salida de la comprobacion queda en el log', () => {
  const r = runDeploy({ gateRc: 0, gateOut: PASS });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /predeploy_db_check=pass/);
  assert.ok(ups(r.calls).length > 0);
});

test('stdin vacio (salida 0 sin marcador) no da luz verde', () => {
  const r = runDeploy({ gateRc: 0, gateOut: '' });
  assert.notEqual(r.code, 0, r.out);
  assert.deepEqual(ups(r.calls), []);
  assert.match(r.out, /sin la confirmacion/i);
});

for (const rc of [1, 2, 10, 11, 137, 255]) {
  test(`la comprobacion con salida ${rc} aborta sin ningun up, aunque imprima el marcador`, () => {
    const r = runDeploy({ gateRc: rc, gateOut: `salida del script\n${PASS}` });
    assert.notEqual(r.code, 0, r.out);
    assert.deepEqual(ups(r.calls), []);
    assert.match(r.out, /salida del script/, 'se ve lo que dijo la comprobacion');
    assert.match(r.out, /sigue en marcha/);
  });
}

test('la base caida no se atribuye al volcado', () => {
  const r = runDeploy({ gateRc: 2, gateOut: '::error::no se pudo comprobar la base (ECONNREFUSED)\n' });
  const message = r.out.split('\n').filter((l) => l.startsWith('::error::') && !l.includes('no se pudo comprobar la base (')).join('\n');
  assert.match(message, /base de datos no responde/i);
  assert.match(message, /DEPLOYMENT\.md/);
  assert.doesNotMatch(message, /pg_dump|volcado/i);
});

test('con la base ocupada (salida 10) el mensaje habla del volcado o la transaccion larga', () => {
  const r = runDeploy({ gateRc: 10, gateOut: 'ocupada\n' });
  assert.match(r.out, /pg_dump|volcado/i);
});

test('salida 1 (p. ej. docker compose exec con el servicio parado) no se atribuye a la base ocupada', () => {
  const r = runDeploy({ gateRc: 1, gateOut: 'service "server" is not running\n' });
  const message = r.out.split('\n').filter((l) => l.startsWith('::error::')).join('\n');
  assert.match(message, /no se pudo ejecutar la comprobacion/i);
  assert.match(message, /salida de arriba/i);
  assert.doesNotMatch(message, /pg_dump|volcado|ocupada/i);
  assert.match(r.out, /service "server" is not running/, 'la salida sigue visible');
});

test('el temporal de la salida se borra en todos los caminos y no pisa un trap existente', () => {
  assert.doesNotMatch(deployBlock(), /\btrap\b/);
  for (const opts of [{ gateRc: 0, gateOut: PASS }, { gateRc: 0, gateOut: '' }, { gateRc: 10, gateOut: 'x' }, { gateRc: 137, gateOut: 'x' }]) {
    const r = runDeploy({ ...opts, tmpdir: true });
    assert.deepEqual(r.leftovers, [], `quedan temporales con ${JSON.stringify(opts)}`);
  }
});

test('saltar la puerta solo funciona con el valor exacto true y se avisa en el log', () => {
  const skipped = runDeploy({ gateRc: 0, gateOut: BOTS_PASS, skip: 'true' });
  assert.equal(skipped.code, 0, skipped.out);
  assert.match(skipped.out, /::warning::.*OMITIDA/);
  assert.ok(!skipped.calls.some((c) => c.includes('exec -T server node -')), 'no ejecuta la comprobacion de la base');
  assert.ok(ups(skipped.calls).length > 0);
  for (const value of ['false', '', 'TRUE', '1', "true'; exit 0; '", undefined]) {
    const r = runDeploy({ gateRc: 0, gateOut: BOTS_PASS, skip: value });
    assert.notEqual(r.code, 0, `skip=${JSON.stringify(value)}: ${r.out}`);
    assert.deepEqual(ups(r.calls), []);
  }
});

test('al saltar la puerta la comprobacion de bots corre igual, con la imagen nueva', () => {
  const r = runDeploy({ gateRc: 0, gateOut: 'predeploy_bots_check=skipped\n', skip: 'true' });
  assert.equal(r.code, 0, r.out);
  // `run`, no `exec`: el salto existe para cuando el servidor en marcha no sirve.
  const check = r.calls.findIndex((c) => c.includes('run --rm --no-deps -T -e PREDEPLOY_ONLY_BOTS=true server node -'));
  assert.ok(check >= 0 && check < r.calls.findIndex((c) => / up /.test(c)), r.calls.join('\n'));
  for (const [gateRc, gateOut] of [[0, ''], [0, 'predeploy_bots_check=pas\n'], [1, BOTS_PASS], [2, ''], [11, '']]) {
    const bad = runDeploy({ gateRc, gateOut, skip: 'true' });
    assert.notEqual(bad.code, 0, `${gateRc} ${gateOut}: ${bad.out}`);
    assert.deepEqual(ups(bad.calls), []);
    assert.match(bad.out, /sigue en marcha/);
  }
});

test('con bots (salida 11) el mensaje manda revisar los bots y el informe, con o sin salto', () => {
  for (const skip of [undefined, 'true']) {
    const r = runDeploy({ gateRc: 11, gateOut: 'hay bots\n', skip });
    assert.notEqual(r.code, 0);
    assert.deepEqual(ups(r.calls), []);
    const message = r.out.split('\n').filter((l) => l.startsWith('::error::')).join('\n');
    assert.match(message, /administrador.*bots.*informe de cuentas mixtas.*DEPLOYMENT\.md/);
    assert.match(message, /no se ha tocado y sigue en marcha/);
    assert.doesNotMatch(message, /pg_dump|volcado|codigo/i);
  }
});

test('el input del workflow es booleano, apagado por defecto, y llega por env', () => {
  assert.match(WORKFLOW, /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+skip_db_gate:\s*\n(?:\s+.*\n)*?\s+type: boolean\s*\n\s+default: false/);
  assert.match(WORKFLOW, /SKIP_DB_GATE: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.skip_db_gate == true \}\}/);
  assert.doesNotMatch(deployBlock(), /inputs\./);
  const block = WORKFLOW.slice(WORKFLOW.indexOf('- name: Deploy por SSH'));
  assert.ok(block.indexOf('skip_db_gate') === -1 || !/run: \|[\s\S]*\$\{\{\s*inputs/.test(block.split('- name: Verificar release')[0]));
});

test('el servidor anterior tiene 60 s para parar: Docker usaría los que guarda su contenedor', () => {
  const { calls } = runDeploy({ gateRc: 0, gateOut: PASS });
  const [runners, server, rest] = ups(calls);
  assert.match(runners, / strategy-runner strategy-runner-live$/);
  assert.match(server, / up -d --timeout 60 server$/, 'antes que el resto, que no debe heredar esa espera');
  assert.match(rest, / up -d$/);
});
