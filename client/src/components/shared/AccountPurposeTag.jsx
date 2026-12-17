import { purposeLabel } from '../../utils/accountPurpose';
import styles from './AccountPurposeTag.module.css';

export function AccountPurposeTag({ purpose }) {
  return <span className={`${styles.tag} ${styles[purpose] || ''}`}>{purposeLabel(purpose)}</span>;
}
