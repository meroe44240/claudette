import { describe, it, expect } from 'vitest';
import { isSlackWebhookUrl, slackText } from './slack-format.js';

describe('Slack webhooks', () => {
  it('recognises Slack incoming webhook URLs only', () => {
    expect(isSlackWebhookUrl('https://hooks.slack.com/services/T000/B000/XXXX')).toBe(true);
    expect(isSlackWebhookUrl('http://hooks.slack.com/services/T000/B000/XXXX')).toBe(false);
    expect(isSlackWebhookUrl('http://humanup-chat-hub:3100/v1/propium/events')).toBe(false);
    expect(isSlackWebhookUrl('not a url')).toBe(false);
  });

  it('formats a closed won in French', () => {
    const text = slackText({
      type: 'announcement.closed_won',
      details: {
        candidate: 'Bob Sullivan', company: 'Tenacy', contact: 'Richard Yarsley', mandate: 'Senior Account Manager',
        by: 'Vicky', recruiter: 'Vicky', sales: 'Méroë', fee: 12000, start_date: '2027-01-01T00:00:00.000Z', lead_source: 'Inbound', url: 'https://ats.propium.co/mandats/x',
      },
    })!;
    expect(text).toContain('*CLOSE WON*');
    expect(text).toContain('Sales : *Méroë*');
    expect(text).toContain('Candidat : *Bob Sullivan*');
    expect(text).toContain('Client : *Tenacy* (Richard Yarsley)');
    expect(text).toMatch(/Fee : \*12\s000 €\*/);
    expect(text).toContain('Démarrage : 1 janvier 2027');
    expect(text).toContain('Source lead : Inbound');
    expect(text).toContain('Recruteur : *Vicky*');
    expect(text).toContain('<https://ats.propium.co/mandats/x|Voir dans Propium>');
  });

  it('skips missing fields and ignores non-announcement events', () => {
    const text = slackText({ type: 'announcement.closed_won', details: { candidate: 'A', company: 'B' } })!;
    expect(text).not.toContain('Fee');
    expect(text).not.toContain('Démarrage');
    expect(slackText({ type: 'stage.changed', details: {} })).toBeNull();
  });
});
