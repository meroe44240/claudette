import { afterEach, describe, expect, it, vi } from 'vitest';
import { contactsFromActivities, getMandatBlueActivity, pushContacts } from './blue.service.js';

const total = { found: 5, viewed: 3, shortlisted: 2, contacted: 2, replied: 1, interested: 1, inPropium: 0 };

describe('activité Blue d’un mandat', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lit les compteurs sur le port interne', async () => {
    const f = vi.fn(async (_url: string) => new Response(JSON.stringify({ mandateId: 'm1', total, people: [] })));
    vi.stubGlobal('fetch', f);
    expect(await getMandatBlueActivity('m1')).toEqual({ total, people: [] });
    expect(f.mock.calls[0]![0]).toBe('http://humanup-harvest:4101/stats/mandates/m1');
  });

  it('dit clairement que Blue ne répond pas', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    await expect(getMandatBlueActivity('m1')).rejects.toThrow('Blue ne répond pas');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    await expect(getMandatBlueActivity('m1')).rejects.toThrow('Blue ne répond pas');
  });
});

describe('prises de contact pour Blue', () => {
  afterEach(() => vi.unstubAllGlobals());
  const user = { email: 'lea@humanup.io' };
  const createdAt = new Date('2026-12-22T10:00:00Z');
  const at = createdAt.toISOString();
  const fiche = { id: 'c1', email: 'Ana@Mail.com', telephone: '06 12 34 56 78' };

  it('garde le destinataire des mails et le numéro des appels et SMS', () => {
    const r = contactsFromActivities([
      { type: 'EMAIL', entiteId: 'c1', createdAt, user, metadata: { to: ['ana@mail.com'] } },
      { type: 'EMAIL', entiteId: null, createdAt, user, metadata: { to: 'Bob <bob@x.io>, eve@x.io' } },
      { type: 'APPEL', entiteId: 'c1', createdAt, user, metadata: { to: '+33612345678' } },
      { type: 'NOTE', entiteId: 'c1', createdAt, user, metadata: { channel: 'SMS', to: '+33612345678' } },
    ], [fiche]);
    expect(r).toEqual([
      { userEmail: user.email, at, emails: ['ana@mail.com'], candidateId: 'c1' },
      { userEmail: user.email, at, emails: ['bob@x.io', 'eve@x.io'] },
      { userEmail: user.email, at, phones: ['+33612345678', fiche.telephone], candidateId: 'c1' },
      { userEmail: user.email, at, phones: ['+33612345678', fiche.telephone], candidateId: 'c1' },
    ]);
  });

  it("n'y met ni le CV envoyé au client, ni une note, ni une activité sans auteur", () => {
    expect(contactsFromActivities([
      { type: 'EMAIL', entiteId: 'c1', createdAt, user, metadata: { push: true, cvSend: {} } },
      { type: 'NOTE', entiteId: 'c1', createdAt, user, metadata: {} },
      { type: 'APPEL', entiteId: 'c1', createdAt, user: null, metadata: {} },
    ], [fiche])).toEqual([]);
    const [mail] = contactsFromActivities([{ type: 'EMAIL', entiteId: 'c1', createdAt, user, metadata: { to: ['client@corp.com'] } }], [fiche]);
    expect(mail!.candidateId).toBeUndefined();
  });

  it('envoie à Blue, et rien si la liste est vide', async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => new Response(JSON.stringify({ updated: 1 })));
    vi.stubGlobal('fetch', f);
    expect(await pushContacts([])).toEqual({ updated: 0 });
    expect(f).not.toHaveBeenCalled();
    expect(await pushContacts([{ userEmail: user.email, at, linkedinIds: ['ana'] }])).toEqual({ updated: 1 });
    expect(f.mock.calls[0]![0]).toBe('http://humanup-harvest:4101/contacts');
  });
});
