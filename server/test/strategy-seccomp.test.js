/** El filtro seccomp, interpretado aquí como lo hace el kernel: vale para las dos arquitecturas sin tenerlas. */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ALLOW, ARCHITECTURES, DENIED, DENY, KILL, buildFilter,
} = require('../src/strategy-runner/seccomp-filter');

/** Respuesta del filtro a una llamada. Admite solo las instrucciones que usa. */
function evaluate(filter, { architecture, number }) {
  let value = 0;
  for (let at = 0; ; at += 1) {
    const [code, ifTrue, ifFalse, operand] = [
      filter.readUInt16LE(at * 8), filter[(at * 8) + 2], filter[(at * 8) + 3], filter.readUInt32LE((at * 8) + 4),
    ];
    if (code === 0x06) return operand;
    if (code === 0x20) value = { 0: number, 4: architecture }[operand];
    else if (code === 0x15) at += value === operand ? ifTrue : ifFalse;
    else if (code === 0x35) at += value >= operand ? ifTrue : ifFalse;
    else assert.fail(`instrucción ${code}`);
  }
}

test('niega las llamadas de la lista y deja las demás, en x86_64 y aarch64', () => {
  const filter = buildFilter();
  Object.values(ARCHITECTURES).forEach((architecture, index) => {
    const denied = new Set(Object.values(DENIED).map((numbers) => numbers[index]));
    assert.equal(denied.size, Object.keys(DENIED).length, 'dos nombres con el mismo número');
    for (let number = 0; number < 600; number += 1) {
      assert.equal(evaluate(filter, { architecture, number }), denied.has(number) ? DENY : ALLOW, `${architecture.toString(16)} ${number}`);
    }
  });
});

test('no hay otra entrada: x32 se niega y una arquitectura desconocida o de 32 bits mata el proceso', () => {
  const filter = buildFilter();
  for (const architecture of Object.values(ARCHITECTURES)) {
    for (const number of [0x40000000, 0x40000029, 0xffffffff]) assert.equal(evaluate(filter, { architecture, number }), DENY);
  }
  // i386 (con socketcall, el 102), ARM de 32 bits, riscv64 y ninguna.
  for (const architecture of [0x40000003, 0x40000028, 0xc00000f3, 0]) {
    for (const number of [0, 102, 41, 198]) assert.equal(evaluate(filter, { architecture, number }), KILL);
  }
});
