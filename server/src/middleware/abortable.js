const asyncHandler = require('./async-handler');

/**
 * `run(req, res, signal)` responde por su cuenta. La señal se aborta si el cliente se
 * va antes de tenerlo todo: nadie espera ya la respuesta, y el error de abortar no se envía.
 */
module.exports = (run) => asyncHandler(async (req, res) => {
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableFinished) controller.abort(); });
  if (res.destroyed) controller.abort();
  try {
    await run(req, res, controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  }
});
