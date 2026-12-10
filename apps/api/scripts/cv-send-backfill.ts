/**
 * Rattrapage des envois de CV d'une personne sur une période, en mode test par défaut.
 *
 *   npx tsx scripts/cv-send-backfill.ts --user=valentin@humanup.io --from=2026-11-30 --to=2026-12-07 [--apply]
 *
 * Sans --apply rien n'est écrit dans Propium : le script lit les e-mails envoyés (CV joints et
 * liens Mini-Clay) et affiche, e-mail par e-mail, ce qui serait enregistré, puis le total par jour.
 * Les e-mails déjà enregistrés avec la nouvelle règle sont ignorés (pas de doublon).
 */
import prisma from '../src/lib/db.js';
import { fetchSent, sentQuery, analyseMail, applySend } from '../src/modules/integrations/cv-send.service.js';
import { getGoogleAccessToken } from '../src/modules/integrations/google-auth.service.js';

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const APPLY = process.argv.includes('--apply');
const jour = (d: Date) => d.toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });

async function main() {
  const email = arg('user');
  const from = new Date(`${arg('from')}T00:00:00+01:00`);
  const to = new Date(new Date(`${arg('to')}T00:00:00+01:00`).getTime() + 86400000);
  const user = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } }, select: { id: true, prenom: true } });
  if (!user) throw new Error(`personne inconnue : ${email}`);
  const token = await getGoogleAccessToken(user.id);
  if (!token) throw new Error('pas de connexion Google valide');

  console.log(`Mode : ${APPLY ? 'ÉCRITURE' : 'test (rien n’est écrit)'} ; ${user.prenom} du ${arg('from')} au ${arg('to')}`);
  const mails = await fetchSent(token, sentQuery(from, to), 1000);
  const seen = new Set<string>();
  const parJour = new Map<string, Record<string, number>>();
  let total = 0;

  for (const m of mails) {
    const plans = await analyseMail(m, seen);
    for (const p of plans) {
      total++;
      const d = parJour.get(jour(m.date)) ?? { CLIENT_SUBMISSION: 0, PUSH: 0, TO_CONFIRM: 0, deja: 0 };
      if (p.counted) d[p.result]++; else d.deja++;
      parJour.set(jour(m.date), d);
      const qui = p.candidat ? `${p.candidat.prenom ?? ''} ${p.candidat.nom}`.trim() : p.createCandidat ? `${p.candidateName} (fiche à créer depuis le CV)` : p.cvLink ? 'profil anonyme' : p.candidateName || '?';
      console.log([
        m.date.toLocaleString('fr-FR', { timeZone: 'Europe/Paris' }).slice(0, 16),
        p.result, p.counted ? 'compté' : 'déjà compté',
        qui,
        `${p.recipient.entrepriseNom || p.recipient.domain} (${p.recipient.statut ?? 'contact inconnu'})`,
        p.fileName || p.cvLink || '',
        p.reason || '',
      ].join(' | '));
      if (APPLY) await applySend(user.id, p);
    }
  }

  console.log(`\n${mails.length} e-mails lus, ${total} envois de CV`);
  console.log('jour;soumissions_client;push;a_confirmer;deja_comptes');
  for (const [j, d] of Array.from(parJour.entries()).sort()) console.log(`${j};${d.CLIENT_SUBMISSION};${d.PUSH};${d.TO_CONFIRM};${d.deja}`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
