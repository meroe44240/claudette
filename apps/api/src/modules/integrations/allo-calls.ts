/**
 * Règles pures autour des appels Allo : format des numéros, lignes d'un
 * utilisateur, et issue d'un appel sortant telle qu'Allo la donne.
 */

/** Numéro au format E.164 (+33612345678). Un numéro français en 0X est converti en +33. */
export function toE164(phone: string | null | undefined): string {
  if (!phone) return '';
  let e164 = String(phone).replace(/[\s.\-()]/g, '');
  if (e164.startsWith('00')) e164 = '+' + e164.slice(2);
  if (!e164.startsWith('+')) {
    if (e164.startsWith('0') && e164.length === 10) e164 = '+33' + e164.slice(1);
    else e164 = '+' + e164;
  }
  return e164;
}

/** Lignes Allo d'un utilisateur : config.alloNumber et config.alloNumbers[], en E.164, sans doublon. */
export function userLines(config: unknown): string[] {
  const c = (config ?? {}) as { alloNumber?: unknown; alloNumbers?: unknown };
  const raw: unknown[] = [c.alloNumber, ...(Array.isArray(c.alloNumbers) ? c.alloNumbers : [])];
  const lines = raw.filter((n): n is string => typeof n === 'string' && n.trim() !== '').map(toE164);
  return Array.from(new Set(lines));
}

export type AnsweredBy = 'human' | 'voicemail' | 'no_answer' | 'unknown';

/**
 * Issue d'un appel sortant d'après le champ `result` d'Allo :
 * ANSWERED = décroché par une personne, VOICEMAIL = messagerie détectée par Allo,
 * CLOSED = pas de réponse. Aucun seuil de durée. Les appels entrants n'ont pas d'issue.
 */
export function answeredByFromAllo(direction: 'inbound' | 'outbound', result: string | null | undefined): AnsweredBy | null {
  if (direction !== 'outbound') return null;
  switch ((result || '').toUpperCase()) {
    case 'ANSWERED':
      return 'human';
    case 'VOICEMAIL':
      return 'voicemail';
    case 'CLOSED':
      return 'no_answer';
    default:
      return 'unknown';
  }
}

interface LineOwner {
  userId: string;
  config: unknown;
}

/** Utilisateur à qui appartient une ligne Allo (comparaison en E.164). */
export function ownerOfLine(line: string | null | undefined, owners: LineOwner[]): string | null {
  const target = toE164(line);
  if (!target) return null;
  const found = owners.find((o) => userLines(o.config).includes(target));
  return found ? found.userId : null;
}
