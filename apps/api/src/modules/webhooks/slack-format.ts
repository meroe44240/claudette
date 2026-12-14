/**
 * Webhooks vers Slack : une URL de webhook entrant Slack (https://hooks.slack.com/services/...) ne lit pas le JSON
 * Propium, elle attend { text }. Pour ces abonnements, les annonces sont mises en forme ici, en français,
 * et tout autre événement est ignoré (Slack ne reçoit que des annonces lisibles par l'équipe).
 */

export function isSlackWebhookUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'hooks.slack.com';
  } catch {
    return false;
  }
}

const TZ = 'Europe/Paris';
const clean = (s: unknown) => (s === null || s === undefined || s === '' ? null : String(s).replace(/[*_~`]/g, ''));
const bold = (s: unknown) => (clean(s) ? `*${clean(s)}*` : null);

const day = (iso: unknown) => {
  if (!iso) return null;
  const d = new Date(String(iso));
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' }).format(d);
};
const dayTime = (iso: unknown) => {
  if (!iso) return null;
  const d = new Date(String(iso));
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(d);
};
const euros = (n: unknown) => {
  const v = Number(n);
  return n === null || n === undefined || Number.isNaN(v) ? null : `${new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 }).format(v)} €`;
};
const link = (url: unknown) => (url ? `<${String(url)}|Voir dans Propium>` : null);
const lines = (parts: (string | null | false | undefined)[]) => parts.filter(Boolean).join('\n');

/** Texte Slack d'une annonce Propium, ou null si l'événement n'est pas une annonce. */
export function slackText(payload: Record<string, any>): string | null {
  const type = String(payload.type ?? '');
  const d: Record<string, any> = payload.details ?? {};
  const by = clean(d.by) ?? clean(payload.by?.name);

  if (type === 'announcement.closed_won') {
    const recruiter = clean(d.recruiter) ?? by;
    const sales = clean(d.sales);
    return lines([
      ':trophy: *CLOSE WON* :tada:',
      '',
      `:bust_in_silhouette: Candidat : ${bold(d.candidate) ?? '?'}`,
      `:office: Client : ${bold(d.company) ?? '?'}${clean(d.contact) ? ` (${clean(d.contact)})` : ''}`,
      clean(d.mandate) && `:briefcase: Poste : ${clean(d.mandate)}`,
      euros(d.fee) && `:moneybag: Fee : *${euros(d.fee)}*${d.fee_percent ? ` (${d.fee_percent} %)` : ''}`,
      day(d.start_date) && `:rocket: Démarrage : ${day(d.start_date)}`,
      clean(d.lead_source) && `:inbox_tray: Source lead : ${clean(d.lead_source)}`,
      recruiter && `:mag: Recruteur : *${recruiter}*`,
      sales && `:handshake: Sales : *${sales}*`,
      '',
      link(d.url) && `:link: ${link(d.url)}`,
      'Bravo la team ! :clap:',
    ].map((l) => (l === '' ? ' ' : l)));
  }
  if (type === 'announcement.presentation') {
    return lines([
      '*PRÉSENTATION CLIENT*',
      `${bold(d.candidate) ?? '?'} présenté(e) à ${bold(d.company) ?? '?'}${clean(d.contact) ? ` (${clean(d.contact)})` : ''}`,
      clean(d.mandate) && `Poste : ${clean(d.mandate)}`,
      dayTime(d.date) && `Date : ${dayTime(d.date)}`,
      by && `Recruteur : ${by}`,
      link(d.url),
    ]);
  }
  if (type === 'announcement.client_meeting') {
    const who = clean(d.contact) ? `${bold(d.contact)}${clean(d.company) ? ` (${clean(d.company)})` : ''}` : bold(d.company) ?? bold(d.title) ?? '?';
    return lines([
      `*RDV ${d.relationship === 'prospect' ? 'PROSPECT' : 'CLIENT'}*`,
      `${by ?? "Quelqu'un"} a calé un RDV avec ${who}`,
      dayTime(d.date) && `Date : ${dayTime(d.date)}`,
      clean(d.location) && `Lieu : ${clean(d.location)}`,
      link(d.url),
    ]);
  }
  return null;
}
