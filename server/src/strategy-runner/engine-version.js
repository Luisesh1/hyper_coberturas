/**
 * Motor con el que se hizo un resultado. Cambiarla si strategy-engine.core.js o
 * indicator-library.js pasan a dar otros números con las mismas velas. El ejecutor
 * devuelve la suya: se despliega aparte y puede no ser la del servidor.
 */
const ENGINE_VERSION = 'legacy-1';

module.exports = { ENGINE_VERSION };
