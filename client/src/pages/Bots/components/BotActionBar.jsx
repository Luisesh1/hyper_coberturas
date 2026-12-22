import { ReasonedAction } from '../../../components/shared/ReasonedAction';
import { START_LABEL, activateBlock, archiveBlock } from '../botView';
import styles from './BotActionBar.module.css';

/** Acciones sobre un bot guardado. Las que no se pueden usar dicen por qué. */
export function BotActionBar({ bot, account, isDirty = false, isActing = false, onAction }) {
  const isActive = bot.status === 'active';
  return (
    <div className={styles.bar}>
      {isActive ? (
        <>
          <ReasonedAction className={styles.pause} disabled={isActing} onClick={() => onAction('pause')}>Pausar</ReasonedAction>
          <ReasonedAction className="btn-secondary" disabled={isActing} onClick={() => onAction('stop')}>Detener</ReasonedAction>
        </>
      ) : (
        <ReasonedAction className={styles.activate} reason={activateBlock(bot, account, isDirty)} disabled={isActing} onClick={() => onAction('activate')}>
          {START_LABEL[bot.status]}
        </ReasonedAction>
      )}
      {/* Con máximos aprobados (pasó a real desde el Laboratorio): subirlos es otra aprobación. */}
      {bot.maxSizeUsd != null && <ReasonedAction className="btn-secondary" disabled={isActing} onClick={() => onAction('raise')}>Pedir más</ReasonedAction>}
      <ReasonedAction className="btn-secondary" disabled={isActing} onClick={() => onAction('duplicate')}>Duplicar</ReasonedAction>
      <ReasonedAction className="btn-secondary" reason={archiveBlock(bot)} disabled={isActing} onClick={() => onAction('archive')}>Archivar</ReasonedAction>
    </div>
  );
}
