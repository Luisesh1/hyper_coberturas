import { Notice } from '../../../components/shared/Notice';
import { ReasonedAction } from '../../../components/shared/ReasonedAction';
import { describeError, describeMixedAccount, describePendingStop, updateBlock, versionLabel } from '../botView';

/** Lo que el usuario debe saber de su bot antes de tocarlo. `account`: la del bot, con su uso. */
export function BotNotices({ bot, account, error = '', isActing = false, onUpdate, onRecheck, onOpenAccounts }) {
  const mixed = describeMixedAccount(bot, account);
  const botError = describeError(bot, account);
  const pendingStop = describePendingStop(bot);
  return (
    <>
      {error && <Notice tone="error" role="alert">{error}</Notice>}
      {mixed && (
        <Notice tone="warn" actions={<button type="button" className="btn btn-secondary" onClick={onOpenAccounts}>Ver la cuenta</button>}>
          {mixed}
        </Notice>
      )}
      {botError && <Notice tone="error" role="alert"><strong>El bot tiene un problema</strong><div>{botError}</div></Notice>}
      {pendingStop && <Notice tone="warn">{pendingStop}</Notice>}
      {!mixed && bot.hasPendingChanges === true && (
        <Notice
          tone="info"
          actions={(
            <ReasonedAction className="btn-primary" reason={updateBlock(bot)} disabled={isActing} onClick={onUpdate}>
              Actualizar bot
            </ReasonedAction>
          )}
        >
          <strong>Hay cambios sin aplicar</strong>
          <div>
            {bot.version
              ? `La estrategia ha cambiado desde la ${versionLabel(bot)}, que es la que usa este bot.`
              : 'Este bot aún no tiene una versión de su estrategia y no puede operar.'}
          </div>
        </Notice>
      )}
      {!mixed && bot.hasPendingChanges === null && (
        <Notice tone="warn" actions={<button type="button" className="btn btn-secondary" onClick={onRecheck}>Volver a comprobar</button>}>
          No se ha podido comprobar si la estrategia tiene cambios sin aplicar en este bot.
        </Notice>
      )}
    </>
  );
}
