import ui from '../Lab.module.css';

/**
 * Lo hizo una aplicación conectada (un agente), no la persona. El nombre lo eligió la
 * aplicación: va como texto y aislado, para que no gire ni se mezcle con lo de alrededor.
 */
export function ByApp({ verb, name }) {
  if (!name) return null;
  return <span className={ui.byApp}>{verb} por la aplicación «<bdi>{name}</bdi>»</span>;
}
