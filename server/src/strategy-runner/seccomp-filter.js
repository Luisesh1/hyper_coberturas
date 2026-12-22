/**
 * Filtro seccomp del proceso de la estrategia. Con `network_mode: none` queda el
 * loopback, que comparten todos los trabajos de un contenedor, y --permission no
 * cubre los sockets: por ahí un trabajo podía dar a otro las velas futuras. También
 * niega lo demás con lo que dos trabajos podrían hablarse o matarse.
 *
 * No sustituye al filtro de Docker, que va debajo: este solo añade negativas. Vale
 * para x86_64 y aarch64. Cualquier otra forma de entrar al kernel, incluidas las
 * llamadas de 32 bits (`socketcall`), mata el proceso; las de x32 se niegan todas.
 *
 * Se escribe al construir la imagen: node seccomp-filter.js <fichero>. Lo instala
 * `setpriv` (ver run-job.js).
 */
const fs = require('node:fs');

const ARCHITECTURES = { x86_64: 0xc000003e, aarch64: 0xc00000b7 };
const X32_BIT = 0x40000000;

// Nombre: [número en x86_64, número en aarch64].
const DENIED = {
  // Sockets. La estrategia usa read y write sobre el que hereda.
  socket: [41, 198],
  socketpair: [53, 199],
  bind: [49, 200],
  listen: [50, 201],
  accept: [43, 202],
  accept4: [288, 242],
  connect: [42, 203],
  sendto: [44, 206],
  sendmsg: [46, 211],
  sendmmsg: [307, 269],
  recvmsg: [47, 212], // recibe descriptores
  recvmmsg: [299, 243],
  // Haría todo lo anterior sin pasar por aquí.
  io_uring_setup: [425, 425],
  io_uring_enter: [426, 426],
  io_uring_register: [427, 427],
  // Señales y otros procesos. Tampoco a sí mismo: un SIGKILL parecería del kernel.
  kill: [62, 129],
  rt_sigqueueinfo: [129, 138],
  rt_tgsigqueueinfo: [297, 240],
  pidfd_send_signal: [424, 424],
  pidfd_open: [434, 434],
  pidfd_getfd: [438, 438],
  ptrace: [101, 117],
  process_vm_readv: [310, 270],
  process_vm_writev: [311, 271],
  kcmp: [312, 272],
  perf_event_open: [298, 241],
  bpf: [321, 280],
  // Memoria compartida, semáforos y colas de System V y POSIX.
  shmget: [29, 194],
  shmctl: [31, 195],
  shmat: [30, 196],
  semget: [64, 190],
  semctl: [66, 191],
  semop: [65, 193],
  semtimedop: [220, 192],
  msgget: [68, 186],
  msgctl: [71, 187],
  msgrcv: [70, 188],
  msgsnd: [69, 189],
  mq_open: [240, 180],
  mq_unlink: [241, 181],
  mq_timedsend: [242, 182],
  mq_timedreceive: [243, 183],
  mq_notify: [244, 184],
  mq_getsetattr: [245, 185],
  // Llaves del kernel y bloqueos sobre ficheros que todos pueden leer.
  add_key: [248, 217],
  request_key: [249, 218],
  keyctl: [250, 219],
  flock: [73, 32],
};

// Instrucciones BPF (linux/bpf_common.h) y respuestas (linux/seccomp.h).
const LOAD = 0x20;
const JUMP_IF_EQUAL = 0x15;
const JUMP_IF_GREATER_OR_EQUAL = 0x35;
const RETURN = 0x06;
const ALLOW = 0x7fff0000;
const DENY = 0x00050001; // EPERM
const KILL = 0x80000000;
// Posición en struct seccomp_data.
const NUMBER = 0;
const ARCHITECTURE = 4;

function buildFilter() {
  const program = [];
  const add = (code, value, ifTrue = 0, ifFalse = 0) => program.push({ code, ifTrue, ifFalse, value });
  add(LOAD, ARCHITECTURE);
  Object.values(ARCHITECTURES).forEach((architecture, index) => {
    const numbers = Object.values(DENIED).map((entry) => entry[index]);
    // El bloque: cargar el número, x32, una comparación por llamada, permitir y negar.
    const length = numbers.length + 4;
    add(JUMP_IF_EQUAL, architecture, 0, length);
    add(LOAD, NUMBER);
    add(JUMP_IF_GREATER_OR_EQUAL, X32_BIT, numbers.length + 1, 0);
    numbers.forEach((number, i) => add(JUMP_IF_EQUAL, number, numbers.length - i, 0));
    add(RETURN, ALLOW);
    add(RETURN, DENY);
  });
  add(RETURN, KILL);

  const bytes = Buffer.alloc(program.length * 8);
  program.forEach(({ code, ifTrue, ifFalse, value }, i) => {
    bytes.writeUInt16LE(code, i * 8);
    bytes.writeUInt8(ifTrue, (i * 8) + 2);
    bytes.writeUInt8(ifFalse, (i * 8) + 3);
    bytes.writeUInt32LE(value, (i * 8) + 4);
  });
  return bytes;
}

if (require.main === module) fs.writeFileSync(process.argv[2], buildFilter(), { mode: 0o444 });

module.exports = { ALLOW, ARCHITECTURES, DENIED, DENY, KILL, buildFilter };
