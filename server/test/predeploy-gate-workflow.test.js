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

// Lo que contesta el docker de mentira a las puertas del ejecutor (strategy-runner-preflight.sh).
const HOST_OK = {
  security: '[name=seccomp,profile=builtin]', probeRc: { '0:1000': 0, '20000:20000': 0 }, health: 'healthy', runningParity: 'false', newParity: 'false', newAck: '', arch: 'x86_64',
};

function runDeploy({ gateRc = 0, gateOut = '', skip, host = {}, risksRc = 0, risksOut = '', risksHang = false, risksTimeout }) {
  const h = { ...HOST_OK, ...host, probeRc: { ...HOST_OK.probeRc, ...host.probeRc } };
  // El temporal va a un TMPDIR propio para poder ver si queda algo.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const bin = path.join(dir, 'bin');
  const deploy = path.join(dir, 'deploy');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(deploy, 'server/src/scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'server/src/scripts/predeploy-db-check.js'), path.join(deploy, 'server/src/scripts/predeploy-db-check.js'));
  fs.mkdirSync(path.join(deploy, 'scripts/deploy'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/deploy/strategy-runner-preflight.sh'), path.join(deploy, 'scripts/deploy/strategy-runner-preflight.sh'));
  fs.copyFileSync(path.join(ROOT, 'scripts/deploy/hedge-deploy-risks.sh'), path.join(deploy, 'scripts/deploy/hedge-deploy-risks.sh'));
  fs.copyFileSync(path.join(ROOT, 'server/src/scripts/list-hedge-deploy-risks.js'), path.join(deploy, 'server/src/scripts/list-hedge-deploy-risks.js'));
  const log = path.join(dir, 'docker.log');
  const write = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  write('ssh', 'for last; do :; done; exec bash -c "$last"');
  write('git', 'exit 0');
  write('uname', `echo ${h.arch}`);
  write('sleep', 'exit 0');
  write('docker', `echo "$*" >> "${log}"
case "$*" in
  *"exec -T server node -"|*"-e PREDEPLOY_ONLY_BOTS=true server node -") cat > /dev/null; printf '%s' "$GATE_OUT"; exit "$GATE_RC";;
  *"exec -T -e HEDGE_RISKS_SUMMARY=true server node -") cat > /dev/null; [ -n "$RISKS_HANG" ] && exec /bin/sleep 30; printf '%s' "$RISKS_OUT"; exit "$RISKS_RC";;
  "info --format"*) echo '${h.security}';;
  *"exec -T server printenv BOTS_PARITY_ENABLED") echo '${h.runningParity}';;
  *"exec -T server printenv BOTS_LIVE_ACTIVATION_ENABLED") echo 'false';;
  *" config") printf '    environment:\n      BOTS_LIVE_ACTIVATION_ENABLED: "false"\n      BOTS_PARITY_ACK: "${h.newAck}"\n      BOTS_PARITY_ENABLED: "${h.newParity}"\n      DATABASE_URL: secreto\n';;
  *"--user 0:1000 strategy-runner sh -c"*) exit ${h.probeRc['0:1000']};;
  *"--user 20000:20000 strategy-runner sh -c"*) exit ${h.probeRc['20000:20000']};;
  *" ps -q "*) echo "id-\${@: -1}";;
  "inspect -f"*) echo '${h.health}';;
esac
exit 0`);
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  const env = {
    TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}`, DEPLOY_PATH: deploy, TARGET_SHA: 'abc123', GATE_RC: String(gateRc), GATE_OUT: gateOut,
    RISKS_RC: String(risksRc), RISKS_OUT: risksOut,
  };
  if (risksHang) env.RISKS_HANG = '1';
  if (risksTimeout !== undefined) env.HEDGE_RISKS_TIMEOUT_SEC = String(risksTimeout);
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

// ── Puertas del ejecutor de estrategias (docs/runbooks/strategy-lab-4-predeploy.md, 1-3) ──

const runs = (calls) => calls.filter((c) => c.includes('strategy-runner sh -c'));
const firstUp = (calls) => calls.findIndex((c) => / up /.test(` ${c} `));

test('el ejecutor nuevo se prueba en este host antes de sustituir nada, como el de compose y como un script', () => {
  const r = runDeploy({ gateRc: 0, gateOut: PASS });
  assert.equal(r.code, 0, r.out);
  const probes = runs(r.calls);
  assert.deepEqual(probes.map((c) => c.match(/--user (\S+)/)[1]), ['0:1000', '20000:20000']);
  // `compose run` del servicio: los mismos ajustes de aislamiento que docker-compose.prod.yml.
  for (const probe of probes) assert.match(probe, /^compose -f docker-compose\.prod\.yml run --rm --no-deps -T --user \S+ strategy-runner sh -c .*seccomp-filter \/app\/strategy\.seccomp node src\/strategy-runner\/strategy-probe\.js/);
  const build = r.calls.findIndex((c) => / build/.test(c));
  const probe = r.calls.indexOf(probes[0]);
  assert.ok(build < probe && probe < firstUp(r.calls), r.calls.join('\n'));
  assert.ok(r.calls.findIndex((c) => c.startsWith('info --format')) < firstUp(r.calls));
  assert.match(r.out, /arquitectura=x86_64/);
  assert.match(r.out, /BOTS_PARITY_ENABLED en marcha=false nuevo=false/);
  assert.match(r.out, /BOTS_LIVE_ACTIVATION_ENABLED en marcha=false nuevo=false/);
  assert.doesNotMatch(r.out, /secreto/, 'de la configuracion solo sale el valor de los interruptores');
});

const BAD_HOSTS = {
  'arquitectura no admitida': [{ arch: 'armv7l' }, /Arquitectura armv7l/],
  'Docker sin seccomp': [{ security: '[name=apparmor]' }, /no anuncia seccomp/],
  'la prueba falla como el ejecutor': [{ probeRc: { '0:1000': 1 } }, /usuario 0:1000, rc=1/],
  'la prueba falla como un script': [{ probeRc: { '20000:20000': 126 } }, /usuario 20000:20000, rc=126/],
  'paridad encendida en el servidor en marcha': [{ runningParity: 'true' }, /BOTS_PARITY_ENABLED vale true/],
  'paridad encendida para el servidor nuevo': [{ newParity: 'true' }, /BOTS_PARITY_ENABLED vale true/],
};
for (const [label, [host, reason]] of Object.entries(BAD_HOSTS)) {
  test(`${label}: el despliegue se para sin ningun up y lo dice`, () => {
    const r = runDeploy({ gateRc: 0, gateOut: PASS, host });
    assert.notEqual(r.code, 0, r.out);
    assert.deepEqual(ups(r.calls), []);
    assert.match(r.out, reason);
    assert.match(r.out, /no se han tocado y siguen en marcha/);
    assert.ok(!r.calls.some((c) => c.includes('exec -T server node -')), 'ni siquiera la puerta de la base');
  });
}

test('solo el valor exacto true de BOTS_PARITY_ENABLED para el despliegue', () => {
  for (const value of ['', 'TRUE', '1', 'false']) {
    const r = runDeploy({ gateRc: 0, gateOut: PASS, host: { runningParity: value, newParity: value } });
    assert.equal(r.code, 0, `${JSON.stringify(value)}: ${r.out}`);
  }
});

test('con la paridad encendida, el despliegue sigue solo con el acuse de las comprobaciones de testnet', () => {
  const on = [{ runningParity: 'true' }, { newParity: 'true' }, { runningParity: 'true', newParity: 'true' }];
  for (const parity of on) {
    const r = runDeploy({ gateRc: 0, gateOut: PASS, host: { ...parity, newAck: 'testnet-ok-2027-01-15' } });
    assert.equal(r.code, 0, `${JSON.stringify(parity)}: ${r.out}`);
    assert.match(r.out, /BOTS_PARITY_ACK=testnet-ok-2027-01-15: comprobaciones de testnet acusadas/);
    assert.ok(ups(r.calls).length > 0);
  }
  // Sin acuse, o con uno que no es el literal con su fecha, se para como siempre.
  for (const newAck of ['', 'true', 'yes', 'testnet-ok', 'testnet-ok-ayer', 'testnet-ok-2027-1-5', ' testnet-ok-2027-01-15x']) {
    const r = runDeploy({ gateRc: 0, gateOut: PASS, host: { newParity: 'true', newAck } });
    assert.notEqual(r.code, 0, `${JSON.stringify(newAck)}: ${r.out}`);
    assert.deepEqual(ups(r.calls), []);
    assert.match(r.out, /BOTS_PARITY_ENABLED vale true/);
    assert.match(r.out, /BOTS_PARITY_ACK/);
  }
  // Con la paridad apagada, el acuse no hace falta ni cambia nada.
  const off = runDeploy({ gateRc: 0, gateOut: PASS, host: { newAck: 'testnet-ok-2027-01-15' } });
  assert.equal(off.code, 0, off.out);
});

test('el acuse llega al servidor desde el .env de la raiz, vacio por defecto', () => {
  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.prod.yml'), 'utf8');
  assert.match(compose, /^ {6}BOTS_PARITY_ACK: \$\{BOTS_PARITY_ACK:-\}$/m);
});

test('con un ejecutor nuevo que no queda sano, el servidor no se toca y se avisa alto', () => {
  const r = runDeploy({ gateRc: 0, gateOut: PASS, host: { health: 'unhealthy' } });
  assert.notEqual(r.code, 0, r.out);
  const [runners, ...rest] = ups(r.calls);
  assert.match(runners, / strategy-runner strategy-runner-live$/);
  assert.deepEqual(rest, [], 'ni el servidor ni el resto');
  assert.match(r.out, /EL EJECUTOR strategy-runner NO ESTA SANO \(unhealthy\)/);
  assert.match(r.out, /SIN VUELTA ATRAS AUTOMATICA/);
  assert.match(r.out, /servidor anterior sigue en marcha sin tocar/);
});

test('los dos ejecutores se miran sanos antes de levantar el servidor', () => {
  const r = runDeploy({ gateRc: 0, gateOut: PASS });
  const inspected = r.calls.map((c, i) => [c, i]).filter(([c]) => c.startsWith('inspect -f')).map(([, i]) => i);
  const server = r.calls.findIndex((c) => / up -d --timeout 60 server$/.test(c));
  assert.equal(inspected.length, 2);
  assert.ok(inspected.every((i) => i > firstUp(r.calls) && i < server), r.calls.join('\n'));
  assert.ok(r.calls.some((c) => / ps -q strategy-runner-live$/.test(c)));
});

// ── Quien puede lanzar el deploy (job `if`) ──
// Evalua la condicion real del job como lo haria Actions, con el evento que
// recibiria el workflow. `==` de Actions compara cadenas sin mayusculas.

function jobCondition() {
  const lines = WORKFLOW.split('\n');
  const job = lines.findIndex((l) => /^ {2}deploy:\s*$/.test(l));
  const at = lines.findIndex((l, i) => i > job && /^ {4}if:/.test(l));
  const first = lines[at].replace(/^ {4}if:\s*/, '');
  if (!/^[>|]-?\s*$/.test(first)) return first;
  const body = [];
  for (let i = at + 1; i < lines.length && /^ {6}/.test(lines[i]); i += 1) body.push(lines[i].trim());
  return body.join(' ');
}

function evaluate(expr, ctx) {
  const tokens = expr.match(/'(?:[^']|'')*'|==|!=|&&|\|\||!|\(|\)|[A-Za-z_][\w.-]*/g);
  assert.equal(tokens.join(''), expr.replace(/\s+/g, ''), `expresion no reconocida: ${expr}`);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const lookup = (name) => name.split('.').reduce((o, k) => (o == null ? undefined : o[k]), ctx);
  const eq = (a, b) => (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b);
  function primary() {
    const t = next();
    if (t === '(') { const v = or(); assert.equal(next(), ')'); return v; }
    if (t === '!') return !primary();
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (t === 'true') return true;
    if (t === 'false') return false;
    return lookup(t);
  }
  function cmp() {
    let v = primary();
    while (peek() === '==' || peek() === '!=') { const op = next(); const r = primary(); v = op === '==' ? eq(v, r) : !eq(v, r); }
    return v;
  }
  function and() { let v = cmp(); while (peek() === '&&') { next(); const r = cmp(); v = v && r; } return v; }
  function or() { let v = and(); while (peek() === '||') { next(); const r = and(); v = v || r; } return v; }
  const value = or();
  assert.equal(pos, tokens.length, `sobra algo en: ${expr}`);
  return Boolean(value);
}

const REPO = 'Luisesh1/testbotCobertura';
const ciRun = (over = {}) => ({
  conclusion: 'success', event: 'push', head_branch: 'main', head_sha: 'abc123', head_repository: { full_name: REPO }, ...over,
});
const deploys = (workflowRun, eventName = 'workflow_run') => evaluate(jobCondition(), {
  github: { event_name: eventName, repository: REPO, event: { workflow_run: workflowRun } },
});

test('un CI verde de un push a main de este repo despliega, tambien si es una re-ejecucion', () => {
  assert.equal(deploys(ciRun()), true);
  // Una re-ejecucion conserva event, rama y repositorio del run original.
  assert.equal(deploys(ciRun({ run_attempt: 2 })), true);
});

test('el despliegue manual sigue disponible', () => {
  assert.equal(deploys(undefined, 'workflow_dispatch'), true);
});

test('un CI rojo o cancelado no despliega', () => {
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'timed_out', '']) {
    assert.equal(deploys(ciRun({ conclusion })), false, conclusion);
  }
});

test('un PR desde un fork nunca despliega, aunque su rama se llame main', () => {
  const fork = { full_name: 'atacante/testbotCobertura' };
  assert.equal(deploys(ciRun({ event: 'pull_request', head_repository: fork })), false);
  // Aunque el evento llegara como push, el repositorio de origen es otro.
  assert.equal(deploys(ciRun({ head_repository: fork })), false);
  assert.equal(deploys(ciRun({ head_repository: undefined })), false);
});

test('un PR o un push de otra rama de este repo no despliega', () => {
  assert.equal(deploys(ciRun({ event: 'pull_request' })), false, 'PR desde main de este repo');
  assert.equal(deploys(ciRun({ event: 'pull_request', head_branch: 'feature/x' })), false);
  for (const head_branch of ['develop', 'feature/main', 'main-old', '']) {
    assert.equal(deploys(ciRun({ head_branch })), false, head_branch);
  }
  for (const event of ['pull_request_target', 'workflow_dispatch', 'schedule', 'merge_group']) {
    assert.equal(deploys(ciRun({ event })), false, event);
  }
});

// --- Informe de coberturas de fix/hedge-audit (scripts/deploy/hedge-deploy-risks.sh) ---

const RISKS = [
  'hedge_deploy_risks_dynamic_token0_stable=2',
  'hedge_deploy_risks_static_token0_stable=1',
  'hedge_deploy_risks_inactive_with_armed_hedges=0',
  'hedge_deploy_risks_total=3',
].join('\n');

test('antes de sustituir nada, el log lleva solo las cuentas del informe de coberturas, sin detalle', () => {
  // Aunque el script devolviera lineas con detalle, al log publico solo llegan las cuentas.
  const risksOut = `legacy_orientation id=41 user=7 mode=dynamic asset=ETH pair=USDC/WETH phase=upper_regime_confirmed\n${RISKS}\n`;
  const r = runDeploy({ gateRc: 0, gateOut: PASS, risksOut });
  assert.equal(r.code, 0, r.out);
  const report = r.calls.findIndex((c) => c.includes('exec -T -e HEDGE_RISKS_SUMMARY=true server node -'));
  assert.ok(report >= 0 && report < firstUp(r.calls), r.calls.join('\n'));
  assert.match(r.out, /^hedge_deploy_risks_dynamic_token0_stable=2$/m);
  assert.match(r.out, /^hedge_deploy_risks_total=3$/m);
  assert.match(r.out, /::warning::Hay 3 protecciones/);
  for (const secret of ['id=41', 'user=7', 'ETH', 'USDC/WETH', 'upper_regime_confirmed', 'legacy_orientation']) {
    assert.ok(!r.out.includes(secret), `no sale en el log: ${secret}`);
  }
});

test('el informe de coberturas nunca para el despliegue: sin respuesta, avisa y sigue', () => {
  for (const [risksRc, risksOut] of [[2, 'hedge_deploy_risks=unavailable\n'], [1, 'Error: connect ECONNREFUSED 10.0.0.5:5432 db=prod\n'], [0, '']]) {
    const r = runDeploy({ gateRc: 0, gateOut: PASS, risksRc, risksOut });
    assert.equal(r.code, 0, r.out);
    assert.ok(ups(r.calls).length > 0, 'el despliegue sigue');
    assert.match(r.out, /^hedge_deploy_risks=unavailable$/m);
    assert.ok(!r.out.includes('10.0.0.5'), 'ni el texto del error');
  }
});

test('sin nada que revisar, cuentas a 0 y sin aviso', () => {
  const r = runDeploy({ gateRc: 0, gateOut: PASS, risksOut: 'hedge_deploy_risks_testnet_active=0\nhedge_deploy_risks_total=0\n' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^hedge_deploy_risks_total=0$/m);
  assert.doesNotMatch(r.out, /::warning::Hay/);
});

// Revision 2, m-15: un informe que se cuelga no puede retener el despliegue.
test('si el informe de coberturas se cuelga, se corta a tiempo y el despliegue sigue', () => {
  const started = Date.now();
  const r = runDeploy({ gateRc: 0, gateOut: PASS, risksHang: true, risksTimeout: 1 });
  assert.ok(Date.now() - started < 15_000, `tardo ${Date.now() - started} ms`);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^hedge_deploy_risks=unavailable$/m);
  assert.ok(ups(r.calls).length > 0, 'el despliegue sigue');
});
