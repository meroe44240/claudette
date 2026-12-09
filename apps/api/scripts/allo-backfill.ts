/**
 * Rattrapage des appels Allo depuis une date, en mode test par défaut.
 *
 *   npx tsx scripts/allo-backfill.ts --since=2026-11-01 \
 *     --add-line=max@humanup.io:+19176727912 [--apply] [--reattribute]
 *
 * Sans --apply rien n'est écrit : le script affiche ce qu'il ferait.
 *  - --add-line=email:+E164 ajoute une ligne Allo à la configuration de la personne
 *    (config.alloNumbers) et pose la date plancher alloSyncSince si elle est absente ;
 *  - les appels absents de Propium sont importés en mode silencieux (pas de fiche créée,
 *    pas de tâche ni de notification), dédoublonnés sur l'identifiant d'appel Allo ;
 *  - les appels déjà présents reçoivent alloResult / answeredBy / alloUserEmail ;
 *  - --reattribute rattache à la bonne personne un appel enregistré chez quelqu'un
 *    d'autre que celle qui l'a passé selon Allo (user_email).
 * À la fin : appels sortants par personne et par jour (Europe/Paris), Allo et Propium.
 */
import prisma from '../src/lib/db.js';
import { processAlloWebhook, payloadFromAlloCall } from '../src/modules/integrations/allo.service.js';
import { toE164, userLines, answeredByFromAllo } from '../src/modules/integrations/allo-calls.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const values = (name: string) => args.filter((a) => a.startsWith(`--${name}=`)).map((a) => a.slice(name.length + 3));

const APPLY = flag('apply');
const REATTRIBUTE = flag('reattribute');
const SINCE = new Date(`${values('since')[0] || '2026-11-01'}T00:00:00+01:00`);
const BASE = process.env.ALLO_BASE_URL || 'https://api.withallo.com';
const jourParis = (d: Date) => d.toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });

async function main() {
  console.log(`Mode : ${APPLY ? 'ÉCRITURE' : 'test (rien n’est écrit)'} ; depuis le ${SINCE.toISOString()}`);

  const users = await prisma.user.findMany({ select: { id: true, email: true, prenom: true, nom: true } });
  const byEmail = new Map(users.map((u) => [u.email.toLowerCase(), u]));
  const nom = (id: string | null) => {
    const u = users.find((x) => x.id === id);
    return u ? `${u.prenom ?? ''} ${u.nom}`.trim() : '(personne)';
  };

  const configs = await prisma.integrationConfig.findMany({ where: { provider: 'allo', enabled: true } });

  // 1. Lignes à ajouter
  for (const spec of values('add-line')) {
    const [email, rawLine] = spec.split(':');
    const user = byEmail.get(email.toLowerCase());
    const cfg = user && configs.find((c) => c.userId === user.id);
    if (!user || !cfg) {
      console.log(`! ${email} : pas d'intégration Allo active, ligne ${rawLine} non ajoutée`);
      continue;
    }
    const line = toE164(rawLine);
    const current = (cfg.config ?? {}) as Record<string, any>;
    if (userLines(current).includes(line)) {
      console.log(`= ${email} : ligne ${line} déjà configurée`);
      continue;
    }
    const next = {
      ...current,
      alloNumbers: [...(Array.isArray(current.alloNumbers) ? current.alloNumbers : []), line],
      alloSyncSince: current.alloSyncSince ?? SINCE.toISOString(),
    };
    console.log(`+ ${email} : ajout de la ligne ${line} (lignes actuelles : ${userLines(current).join(', ') || 'aucune'})`);
    cfg.config = next; // pour la suite du script
    if (APPLY) await prisma.integrationConfig.update({ where: { id: cfg.id }, data: { config: next } });
  }

  // 2. Lecture d'Allo ligne par ligne
  const seen = new Set<string>();
  const alloParJour = new Map<string, number>(); // `${userId}|${jour}` → sortants Allo
  let importes = 0, misAJour = 0, rattaches = 0, sansPersonne = 0;
  const aRattacher: string[] = [];

  for (const cfg of configs) {
    if (!cfg.accessToken) continue;
    for (const line of userLines(cfg.config)) {
      let page = 0, totalPages = 1;
      while (page < totalPages) {
        const url = new URL(`${BASE}/v1/api/calls`);
        url.searchParams.set('allo_number', line);
        url.searchParams.set('size', '100');
        url.searchParams.set('page', String(page));
        const res = await fetch(url, { headers: { Authorization: cfg.accessToken } });
        if (!res.ok) { console.log(`! ligne ${line} : HTTP ${res.status}`); break; }
        const body = (await res.json()) as any;
        const calls: any[] = body.data?.results || [];
        totalPages = body.data?.metadata?.pagination?.total_pages || 1;
        let recent = false;

        for (const call of calls) {
          const debut = new Date(call.start_date);
          if (debut < SINCE) continue;
          recent = true;
          if (seen.has(call.id)) continue;
          seen.add(call.id);

          const auteur = call.user_email ? byEmail.get(String(call.user_email).toLowerCase()) : undefined;
          const userId = auteur?.id ?? cfg.userId;
          if (!auteur) sansPersonne++;
          const direction = call.type === 'INBOUND' ? 'inbound' : 'outbound';
          if (direction === 'outbound') {
            const k = `${userId}|${jourParis(debut)}`;
            alloParJour.set(k, (alloParJour.get(k) ?? 0) + 1);
          }

          const existing = await prisma.activite.findFirst({
            where: { source: 'ALLO', type: 'APPEL', metadata: { path: ['callId'], equals: call.id } },
            select: { id: true, userId: true, metadata: true },
          });

          if (!existing) {
            importes++;
            if (APPLY) await processAlloWebhook(payloadFromAlloCall(call), undefined, cfg.userId, { quiet: true });
            continue;
          }

          const meta = (existing.metadata ?? {}) as Record<string, unknown>;
          const answeredBy = answeredByFromAllo(direction, call.result);
          const patch: Record<string, unknown> = {};
          if (call.result && meta.alloResult !== call.result) patch.alloResult = call.result;
          if (answeredBy && meta.answeredBy !== answeredBy) patch.answeredBy = answeredBy;
          if (call.user_email && !meta.alloUserEmail) patch.alloUserEmail = String(call.user_email).toLowerCase();
          const changeUser = !!auteur && existing.userId !== auteur.id;
          if (changeUser) {
            aRattacher.push(`${call.id} ${jourParis(debut)} : ${nom(existing.userId)} → ${nom(auteur!.id)}`);
          }
          if (Object.keys(patch).length || (changeUser && REATTRIBUTE)) {
            if (Object.keys(patch).length) misAJour++;
            if (changeUser && REATTRIBUTE) rattaches++;
            if (APPLY) {
              await prisma.activite.update({
                where: { id: existing.id },
                data: {
                  metadata: { ...meta, ...patch } as any,
                  ...(changeUser && REATTRIBUTE ? { userId: auteur!.id } : {}),
                },
              });
            }
          }
        }
        page++;
        if (!recent) break; // pages suivantes plus anciennes que la date plancher
      }
    }
  }

  console.log(`\nAppels lus dans Allo depuis la date : ${seen.size}`);
  console.log(`À importer : ${importes} ; issue à renseigner : ${misAJour} ; sans personne Propium (rattachés au titulaire de la ligne) : ${sansPersonne}`);
  console.log(`Enregistrés chez une autre personne que l'appelant Allo : ${aRattacher.length}${REATTRIBUTE ? ` (rattachés : ${rattaches})` : ' (non modifiés sans --reattribute)'}`);
  for (const l of aRattacher.slice(0, 50)) console.log(`  ${l}`);

  // 3. Comparaison des sortants par personne et par jour
  const rows = await prisma.$queryRaw<Array<{ user_id: string; jour: string; n: bigint }>>`
    SELECT "userId"::text AS user_id, to_char(("createdAt" AT TIME ZONE 'Europe/Paris')::date, 'YYYY-MM-DD') AS jour, count(*) AS n
    FROM activites WHERE type = 'APPEL' AND source = 'ALLO' AND direction = 'SORTANT' AND "createdAt" >= ${SINCE}
    GROUP BY 1, 2`;
  const propium = new Map(rows.map((r) => [`${r.user_id}|${r.jour}`, Number(r.n)]));
  const cles = Array.from(new Set([...alloParJour.keys(), ...propium.keys()])).sort();
  console.log(`\nSortants par personne et par jour (Paris)${APPLY ? '' : ', Propium avant rattrapage'} :`);
  console.log('personne;jour;allo;propium;ecart');
  for (const k of cles) {
    const [uid, jour] = k.split('|');
    const a = alloParJour.get(k) ?? 0, p = propium.get(k) ?? 0;
    if (a !== p) console.log(`${nom(uid)};${jour};${a};${p};${p - a}`);
  }
  console.log('(seules les lignes avec un écart sont affichées)');
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
