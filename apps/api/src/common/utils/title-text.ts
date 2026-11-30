/**
 * Texto do campo-titulo de um registro. Relacao e lista gravam {value, label}: mostra o
 * nome (antes saia "[object Object]" no aviso e no historico).
 */
export function titleText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map(titleText).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    const v = value as { label?: unknown; value?: unknown };
    return String(v.label ?? v.value ?? '');
  }
  return String(value);
}
