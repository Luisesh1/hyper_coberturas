import { Link } from 'react-router-dom';
import ui from '../Lab.module.css';
import { GATE_TITLES, gateProgress, needsBotsPurpose, rerunNote } from '../lib/deploy';
import { Tag } from './Tag';
import styles from './GateList.module.css';

const ACCOUNTS = '/config?section=accounts';
const QUIET = 'Un mercado sin velas más de 6 h, o un periodo en que Hyperliquid no las tiene, no cuenta.';

/**
 * Los requisitos para operar en real: lo conseguido, lo que falta y por qué (el
 * texto del servidor, que dice qué prueba o sombra cuenta). `waived`: los que la
 * persona ha decidido saltarse con motivo (no el de cuenta, que nunca lo admite).
 */
export function GateList({ gates, waived = false, asset }) {
  return (
    <ul className={styles.list} aria-label="Requisitos para operar con dinero real">
      {gates.map((gate) => {
        const isWaived = waived && !gate.passed && gate.waivable;
        const title = gate.id === 'account' && asset ? `${GATE_TITLES.account} libre en ${asset}` : GATE_TITLES[gate.id] || gate.id;
        const rerun = rerunNote(gate);
        return (
          <li key={gate.id} className={styles.gate} data-gate={gate.id}>
            <span className={gate.passed ? styles.ok : styles.no} aria-hidden="true">{gate.passed ? '✓' : '!'}</span>
            <div className={styles.body}>
              <h3 className={styles.title}>{title}</h3>
              {gateProgress(gate).map(({ label, value, max, ok }) => (
                <div key={label} className={styles.line}>
                  <span>{label}</span>
                  {max > 0 && (
                    <span className={`${styles.bar} ${ok ? styles.barOk : ''}`} role="presentation">
                      <i style={{ width: `${Math.min(100, (Number(value) / max) * 100)}%` }} />
                    </span>
                  )}
                </div>
              ))}
              <p className={ui.muted}>{gate.detail}</p>
              {gate.id === 'shadow' && !gate.passed && <p className={ui.muted}>{QUIET}</p>}
              {rerun && <p className={styles.rerun}>{rerun}</p>}
              {gate.id === 'account' && (
                <p className={ui.muted}>
                  Este requisito no admite excepción.
                  {needsBotsPurpose(gate) && <> Marca la cuenta con el uso «Bots» en <Link to={ACCOUNTS}>Cuentas</Link>.</>}
                </p>
              )}
            </div>
            <span className={styles.state}>
              <Tag tone={gate.passed ? 'ok' : isWaived ? 'warn' : 'bad'}>{gate.passed ? 'Cumplido' : isWaived ? 'Con excepción' : 'Falta'}</Tag>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
