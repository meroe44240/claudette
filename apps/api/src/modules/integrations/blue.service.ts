import { AppError } from '../../lib/errors.js';

/**
 * Blue (appli de sourcing, dossier /opt/humanup-harvest) : compteurs par sourceur sur un mandat.
 * Lu sur son port interne, joignable seulement depuis le réseau Docker du serveur.
 */
const blueUrl = () => (process.env.BLUE_INTERNAL_URL || 'http://humanup-harvest:4101').replace(/\/$/, '');

export interface BlueCounts {
  found: number;
  viewed: number;
  shortlisted: number;
  contacted: number;
  replied: number;
  interested: number;
  inPropium: number;
}
export interface BlueActivity {
  total: BlueCounts;
  people: Array<BlueCounts & { name: string; email: string | null; lastActivityAt: string | null }>;
}

export async function getMandatBlueActivity(mandatId: string): Promise<BlueActivity> {
  let res: Response;
  try {
    res = await fetch(`${blueUrl()}/stats/mandates/${encodeURIComponent(mandatId)}`, { signal: AbortSignal.timeout(8_000) });
  } catch {
    throw new AppError(502, 'Blue ne répond pas');
  }
  if (!res.ok) throw new AppError(502, 'Blue ne répond pas');
  const body = (await res.json()) as BlueActivity;
  return { total: body.total, people: body.people };
}
