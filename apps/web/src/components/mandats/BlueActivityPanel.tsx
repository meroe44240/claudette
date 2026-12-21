import { Fragment } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api-client';
import { t, LOCALE } from '../../lib/i18n';

interface Counts { found: number; viewed: number; shortlisted: number; contacted: number; replied: number; interested: number; inPropium: number }
interface Activity { total: Counts; people: Array<Counts & { name: string; email: string | null; lastActivityAt: string | null }> }

const day = (iso: string) => new Date(iso).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' });

/** Onglet « Sourcing » de la fiche mandat (admins) : ce que chaque sourceur a fait dans Blue. */
export default function BlueActivityPanel({ mandatId }: { mandatId: string }) {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['mandat-blue-activity', mandatId],
    queryFn: () => api.get<Activity>(`/mandats/${mandatId}/blue-activity`),
    refetchOnMount: 'always',
    retry: false,
  });

  if (isLoading) return <div className="text-[13px] text-neutral-500">{t('Chargement…')}</div>;
  if (isError || !data) {
    return (
      <div className="text-[13px] text-neutral-600">
        {t('Blue ne répond pas pour le moment.')}{' '}
        <button onClick={() => refetch()} className="font-semibold text-[#22177A] underline">{t('Réessayer')}</button>
      </div>
    );
  }
  if (!data.people.length) {
    return <div className="text-[13px] text-neutral-600">{t('Aucune recherche Blue sur ce mandat.')}</div>;
  }

  const cell = (n: number, strong = false) => <td className={`pl-2 pt-3 text-right align-top tabular-nums ${n ? 'text-neutral-900' : 'text-neutral-400'} ${strong ? 'font-bold' : ''}`}>{n}</td>;
  const details = (p: Activity['people'][number]) => [
    p.found ? t('{n} profils trouvés', { n: p.found }) : null,
    p.interested ? t('{n} intéressés', { n: p.interested }) : null,
    p.inPropium ? t('{n} envoyés dans Propium', { n: p.inPropium }) : null,
    p.lastActivityAt ? t('Actif le {date}', { date: day(p.lastActivityAt) }) : null,
  ].filter(Boolean).join(' · ');

  return (
    <div className="text-[13px]">
      <table className="w-full">
        <thead>
          <tr className="border-b border-neutral-200 text-[12px] text-neutral-500">
            <th className="pb-2 text-left font-medium">{t('Sourceur')}</th>
            <th className="pb-2 pl-2 text-right font-medium">{t('Vus')}</th>
            <th className="pb-2 pl-2 text-right font-medium">{t('Shortlist')}</th>
            <th className="pb-2 pl-2 text-right font-medium">{t('Contactés')}</th>
            <th className="pb-2 pl-2 text-right font-medium">{t('Réponses')}</th>
          </tr>
        </thead>
        <tbody>
          {data.people.map((p) => (
            <Fragment key={p.email ?? p.name}>
              <tr>
                <td className="pt-3 align-top font-semibold text-neutral-900">{p.name}</td>
                {cell(p.viewed)}
                {cell(p.shortlisted)}
                {cell(p.contacted, true)}
                {cell(p.replied)}
              </tr>
              <tr className="border-b border-neutral-100">
                <td colSpan={5} className="pb-3 pt-0.5 text-[12px] leading-relaxed text-neutral-500">{details(p)}</td>
              </tr>
            </Fragment>
          ))}
          {data.people.length > 1 && (
            <tr className="font-semibold">
              <td className="py-3 text-neutral-900">{t('Total')}</td>
              {cell(data.total.viewed)}
              {cell(data.total.shortlisted)}
              {cell(data.total.contacted, true)}
              {cell(data.total.replied)}
            </tr>
          )}
        </tbody>
      </table>
      <p className="mt-4 text-[12px] leading-relaxed text-neutral-500">{t('Un profil est compté comme contacté quand son statut est changé dans la shortlist de Blue.')}</p>
    </div>
  );
}
