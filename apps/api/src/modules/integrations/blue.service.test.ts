import { afterEach, describe, expect, it, vi } from 'vitest';
import { getMandatBlueActivity } from './blue.service.js';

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
