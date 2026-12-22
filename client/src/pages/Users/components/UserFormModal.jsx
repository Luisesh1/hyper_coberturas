import { useState, useEffect, useId, useRef } from 'react';
import styles from './UserFormModal.module.css';

const EMPTY = { username: '', password: '', currentPassword: '', name: '', role: 'user' };
const CURRENT_REQUIRED = 'Escribe tu contraseña actual para cambiarla';

/**
 * `askCurrentPassword`: es tu propia cuenta. Para cambiar tu contraseña hace falta la
 * actual (el servidor la comprueba); restablecer la de otra persona no la pide.
 */
export default function UserFormModal({ user, onSave, onClose, askCurrentPassword = false }) {
  const isEdit = Boolean(user?.id);
  const ids = useId();
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const needsCurrent = isEdit && askCurrentPassword && Boolean(form.password);
  const errorRef = useRef(null);

  // En un móvil el error queda al final de la hoja, a menudo bajo el teclado: se trae a la vista.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);

  useEffect(() => {
    if (isEdit) {
      setForm({ username: user.username, password: '', currentPassword: '', name: user.name, role: user.role });
    } else {
      setForm(EMPTY);
    }
  }, [user, isEdit]);

  useEffect(() => {
    const handler = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose]);

  const handleChange = (e) => {
    setForm((f) => ({ ...f, [e.target.name]: e.target.value }));
    setError('');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.name.trim()) { setError('El nombre es obligatorio'); return; }
    if (!isEdit && !form.username.trim()) { setError('El usuario es obligatorio'); return; }
    if (!isEdit && !form.password) { setError('La contraseña es obligatoria'); return; }
    if (needsCurrent && !form.currentPassword) { setError(CURRENT_REQUIRED); return; }

    setSaving(true);
    try {
      await onSave(needsCurrent ? form : { ...form, currentPassword: '' }, user);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={styles.backdrop} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className={styles.modal} role="dialog" aria-modal="true" aria-labelledby={`${ids}-title`}>
        <div className={styles.header}>
          <span id={`${ids}-title`} className={styles.headerTitle}>{isEdit ? 'Editar usuario' : 'Nuevo usuario'}</span>
          <button type="button" className={styles.closeBtn} onClick={onClose} aria-label="Cerrar">&times;</button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className={styles.body}>
            <div className={styles.field}>
              <label className={styles.label} htmlFor={`${ids}-name`}>Nombre completo</label>
              <input
                id={`${ids}-name`}
                className={styles.input}
                name="name"
                value={form.name}
                onChange={handleChange}
                placeholder="Juan Perez"
                disabled={saving}
                autoFocus
              />
            </div>

            <div className={styles.field}>
              <label className={styles.label} htmlFor={`${ids}-username`}>Usuario</label>
              <input
                id={`${ids}-username`}
                className={styles.input}
                name="username"
                value={form.username}
                onChange={handleChange}
                placeholder="jperez"
                disabled={saving || isEdit}
                autoComplete="off"
              />
              {isEdit && <span className={styles.hint}>El nombre de usuario no se puede cambiar</span>}
            </div>

            <div className={styles.field}>
              <label className={styles.label} htmlFor={`${ids}-password`}>{isEdit ? 'Nueva contraseña' : 'Contraseña'}</label>
              <input
                id={`${ids}-password`}
                className={styles.input}
                name="password"
                type="password"
                value={form.password}
                onChange={handleChange}
                placeholder={isEdit ? 'Dejar vacio para no cambiar' : '••••••••'}
                disabled={saving}
                autoComplete="new-password"
              />
            </div>

            {needsCurrent && (
              <div className={styles.field}>
                <label className={styles.label} htmlFor={`${ids}-current`}>Contraseña actual</label>
                <input
                  id={`${ids}-current`}
                  className={styles.input}
                  name="currentPassword"
                  type="password"
                  value={form.currentPassword}
                  onChange={handleChange}
                  disabled={saving}
                  autoComplete="current-password"
                  aria-describedby={`${ids}-current-hint`}
                />
                <span id={`${ids}-current-hint`} className={styles.hint}>Para confirmar que eres tú. No se guarda.</span>
              </div>
            )}

            {!isEdit && (
              <div className={styles.field}>
                <label className={styles.label} htmlFor={`${ids}-role`}>Rol</label>
                <select id={`${ids}-role`} className={styles.input} name="role" value={form.role} onChange={handleChange} disabled={saving}>
                  <option value="user">Usuario</option>
                  <option value="superuser">Superusuario</option>
                </select>
              </div>
            )}

            {error && <p ref={errorRef} className={styles.error} role="alert">{error}</p>}
          </div>

          <div className={styles.footer}>
            <button type="button" className={styles.cancelBtn} onClick={onClose}>Cancelar</button>
            <button type="submit" className={styles.saveBtn} disabled={saving}>
              {saving ? 'Guardando...' : isEdit ? 'Guardar cambios' : 'Crear usuario'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
