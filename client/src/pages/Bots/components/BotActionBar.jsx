import { ReasonedAction } from '../../../components/shared/ReasonedAction';
import { activateBlock, archiveBlock } from '../botView';
import styles from './BotActionBar.module.css';

const START_LABEL = { paused: 'Reanudar', error: 'Reintentar' };

/** Acciones sobre un bot guardado. Las que no se pueden usar dicen por qué. */
export function BotActionBar({ bot, account, isActing = false, onAction }) {
  const isActive = bot.status === 'active';
  return (
    <div className={styles.bar}>
      {isActive ? (
        <>
          <ReasonedAction className={styles.pause} disabled={isActing} onClick={() => onAction('pause')}>Pausar</ReasonedAction>
          <ReasonedAction className="btn-secondary" disabled={isActing} onClick={() => onAction('stop')}>Detener</ReasonedAction>
        </>
      ) : (
        <ReasonedAction className={styles.activate} reason={activateBlock(bot, account)} disabled={isActing} onClick={() => onAction('activate')}>
          {START_LABEL[bot.status] || 'Activar'}
        </ReasonedAction>
      )}
      <ReasonedAction className="btn-secondary" disabled={isActing} onClick={() => onAction('duplicate')}>Duplicar</ReasonedAction>
      <ReasonedAction className="btn-secondary" reason={archiveBlock(bot)} disabled={isActing} onClick={() => onAction('archive')}>Archivar</ReasonedAction>
    </div>
  );
}
