/**
 * Règles pures de la synchro agenda : invitation refusée, heures ouvrées écoulées.
 */

/** La personne dont on lit l'agenda a refusé l'invitation. */
export function selfDeclined(item: any, userEmail?: string | null): boolean {
  const email = (userEmail || '').toLowerCase();
  return (item?.attendees || []).some(
    (a: any) => (a?.self || (email && String(a?.email || '').toLowerCase() === email)) && a?.responseStatus === 'declined',
  );
}

/** Jour de la semaine à Paris (0 = dimanche, 6 = samedi). */
function jourParis(d: Date): number {
  const nom = d.toLocaleDateString('en-US', { timeZone: 'Europe/Paris', weekday: 'short' });
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(nom);
}

/**
 * Heures écoulées entre deux dates en ne comptant que du lundi au vendredi
 * (heure de Paris, jours fériés non exclus). Calcul par pas de 15 minutes.
 */
export function workingHoursBetween(from: Date, to: Date): number {
  if (to <= from) return 0;
  const pas = 15 * 60_000;
  let minutes = 0;
  for (let t = from.getTime(); t < to.getTime(); t += pas) {
    const j = jourParis(new Date(t));
    if (j >= 1 && j <= 5) minutes += Math.min(pas, to.getTime() - t) / 60_000;
  }
  return minutes / 60;
}

export const CALENDAR_SILENCE_HOURS = 24;
