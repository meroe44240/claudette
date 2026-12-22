import { FastifyInstance } from 'fastify';
import type { MeetingKind } from '../meetings/meeting-kind.js';
import { z } from 'zod';
import prisma from '../../lib/db.js';
import { authenticate } from '../../middleware/auth.js';
import { AppError, ValidationError } from '../../lib/errors.js';
import type { Prisma } from '@prisma/client';
import * as alloService from './allo.service.js';
import * as gmailService from './gmail.service.js';
import * as calendarService from './calendar.service.js';
import * as emailAutoCreateService from './email-auto-create.service.js';
import * as pappersService from './pappers.service.js';
import * as blueService from './blue.service.js';

// ─── ZOD SCHEMAS ────────────────────────────────────

const updateConfigSchema = z.object({
  accessToken: z.string().optional(),
  refreshToken: z.string().optional(),
  tokenExpiry: z.string().datetime().optional(),
  config: z.record(z.string(), z.any()).optional(),
  enabled: z.boolean().optional(),
});

const providerParamSchema = z.object({
  provider: z.enum(['allo', 'gmail', 'calendar']),
});

const sendEmailSchema = z.object({
  to: z.string().email(),
  subject: z.string().min(1),
  body: z.string().min(1),
  htmlBody: z.string().optional(),
  cc: z.string().optional(),
  bcc: z.string().optional(),
  inReplyTo: z.string().optional(),
  entiteType: z.string().optional(),
  entiteId: z.string().optional(),
});

// Accept both API format and frontend ScheduleMeeting format
const createCalendarEventSchema = z.object({
  summary: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  notes: z.string().optional(),
  location: z.string().optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  date: z.string().optional(),
  duration: z.number().optional(),
  meetingType: z.string().optional(),
  sendEmail: z.boolean().optional(),
  attendees: z.array(z.string().email()).optional(),
  participants: z.array(z.string()).optional(),
  entiteType: z.string().optional(),
  entiteId: z.string().optional(),
});

// ─── ROUTER ─────────────────────────────────────────

export default async function integrationRouter(fastify: FastifyInstance) {
  // ═══════════════════════════════════════════════════
  // STATUS ROUTE
  // ═══════════════════════════════════════════════════

  // GET /status - Get integration connection status
  fastify.get('/status', {
    schema: {
      description: 'Obtenir le statut de connexion des intégrations',
      tags: ['Integrations'],
    },
    preHandler: [authenticate],
    handler: async (request) => {
      const configs = await prisma.integrationConfig.findMany({
        where: { userId: request.userId },
      });
      const gmail = configs.find(c => c.provider === 'gmail');
      const calendar = configs.find(c => c.provider === 'calendar');
      const allo = configs.find(c => c.provider === 'allo');
      // Check Pappers status (server-side API key, not per-user)
      const pappersStatus = await pappersService.checkStatus();

      const { getGoogleAuthError } = await import('./google-auth.service.js');
      const googleError = await getGoogleAuthError(request.userId);
      const scopes = String((gmail?.config as any)?.scopes || (calendar?.config as any)?.scopes || '');

      return {
        // Connexion Google cassée (bandeau « reconnecter ») et accès Meet manquant.
        google: {
          broken: !!googleError,
          brokenSince: googleError?.at ?? null,
          // null : lecture de la présence Meet pas encore activée côté serveur (pas de bandeau).
          meetAccess: gmailService.meetScopeEnabled() ? scopes.includes('meetings.space.readonly') : null,
        },
        gmail: { connected: !!gmail?.enabled, email: (gmail?.config as any)?.email || null },
        calendar: { connected: !!calendar?.enabled },
        allo: { connected: !!allo?.enabled, apiKeyConfigured: !!allo?.accessToken },
        pappers: pappersStatus,
      };
    },
  });

  // ═══════════════════════════════════════════════════
  // CONFIG ROUTES
  // ═══════════════════════════════════════════════════

  // GET /config - List user's integration configs
  fastify.get('/config', {
    schema: {
      description: "Lister les configurations d'intégration de l'utilisateur",
      tags: ['Integrations'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const configs = await prisma.integrationConfig.findMany({
        where: { userId: request.userId },
        select: {
          id: true,
          provider: true,
          enabled: true,
          tokenExpiry: true,
          config: true,
          createdAt: true,
          updatedAt: true,
          // Exclude accessToken and refreshToken for security
        },
      });

      return configs;
    },
  });

  // PUT /config/:provider - Update config for a provider
  fastify.put('/config/:provider', {
    schema: {
      description: "Mettre à jour la configuration d'une intégration",
      tags: ['Integrations'],
      params: {
        type: 'object',
        required: ['provider'],
        properties: {
          provider: { type: 'string', enum: ['allo', 'gmail', 'calendar'] },
        },
      },
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const { provider } = providerParamSchema.parse(request.params);
      const input = updateConfigSchema.parse(request.body);

      // La config envoyée complète l'existante au lieu de l'écraser (ex. enregistrer
      // la clé Allo depuis l'écran ne doit pas effacer les lignes alloNumber / alloNumbers).
      const existing = input.config !== undefined
        ? await prisma.integrationConfig.findUnique({
            where: { userId_provider: { userId: request.userId, provider } },
            select: { config: true },
          })
        : null;
      const configValue = input.config !== undefined
        ? ({ ...((existing?.config as Record<string, unknown>) ?? {}), ...(input.config as Record<string, unknown>) } as Prisma.InputJsonValue)
        : undefined;

      const config = await prisma.integrationConfig.upsert({
        where: {
          userId_provider: { userId: request.userId, provider },
        },
        update: {
          ...(input.accessToken !== undefined && { accessToken: input.accessToken }),
          ...(input.refreshToken !== undefined && { refreshToken: input.refreshToken }),
          ...(input.tokenExpiry !== undefined && { tokenExpiry: new Date(input.tokenExpiry) }),
          ...(configValue !== undefined && { config: configValue }),
          ...(input.enabled !== undefined && { enabled: input.enabled }),
        },
        create: {
          userId: request.userId,
          provider,
          accessToken: input.accessToken,
          refreshToken: input.refreshToken,
          tokenExpiry: input.tokenExpiry ? new Date(input.tokenExpiry) : undefined,
          config: (configValue ?? {}) as Prisma.InputJsonValue,
          enabled: input.enabled ?? true,
        },
        select: {
          id: true,
          provider: true,
          enabled: true,
          tokenExpiry: true,
          config: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      return config;
    },
  });

  // ═══════════════════════════════════════════════════
  // ALLO ROUTES
  // ═══════════════════════════════════════════════════

  // POST /allo/webhook - Receive Allo webhook (no auth)
  fastify.post('/allo/webhook', {
    schema: {
      description: 'Recevoir un webhook Allo (appel terminé)',
      tags: ['Integrations - Allo'],
    },
    handler: async (request, reply) => {
      // Validate webhook signature
      const signature = request.headers['x-allo-signature'] as string | undefined;
      const rawBody = JSON.stringify(request.body);

      if (!alloService.validateWebhookSignature(rawBody, signature)) {
        throw new AppError(401, 'Signature webhook Allo invalide');
      }

      const payload = request.body as any;

      // Normalize Allo payload field names
      const event = payload.event || payload.type || payload.eventType;
      const callId = payload.callId || payload.call_id || payload.id;

      if (!event) {
        throw new ValidationError('Payload webhook invalide: event requis');
      }

      const normalizedPayload = {
        ...payload,
        event,
        callId: callId || 'unknown',
        from: payload.from || payload.caller || payload.fromNumber || '',
        to: payload.to || payload.callee || payload.toNumber || '',
        direction: payload.direction || (payload.type === 'inbound' ? 'inbound' : 'outbound'),
        duration: payload.duration || payload.call_duration || 0,
      };

      console.log('[Allo Webhook] Received:', JSON.stringify(normalizedPayload).substring(0, 500));

      const result = await alloService.processAlloWebhook(normalizedPayload);
      return result;
    },
  });

  // POST /allo/sync - Trigger Allo sync job (authenticated)
  fastify.post('/allo/sync', {
    schema: {
      description: 'Déclencher la synchronisation des appels Allo',
      tags: ['Integrations - Allo'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const result = await alloService.syncCalls(request.userId);
      return result;
    },
  });

  // POST /allo/push-contact - Push a single contact to Allo phonebook
  fastify.post('/allo/push-contact', {
    schema: {
      description: 'Envoyer un contact vers Allo pour le caller-ID',
      tags: ['Integrations - Allo'],
      body: {
        type: 'object',
        required: ['phone'],
        properties: {
          phone: { type: 'string' },
          name: { type: 'string' },
          lastName: { type: 'string' },
          jobTitle: { type: 'string' },
          email: { type: 'string' },
        },
      },
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const { phone, name, lastName, jobTitle, email } = request.body as any;
      const result = await alloService.pushContactToAllo(phone, { name, lastName, jobTitle, email });
      return result;
    },
  });

  // POST /allo/sms - Envoyer un SMS à un candidat/client via Allo
  fastify.post('/allo/sms', {
    schema: {
      description: 'Envoyer un SMS via Allo depuis le numéro du recruteur',
      tags: ['Integrations - Allo'],
      body: {
        type: 'object',
        required: ['to', 'message'],
        properties: {
          to: { type: 'string' },
          message: { type: 'string' },
          entiteType: { type: 'string' },
          entiteId: { type: 'string' },
        },
      },
    },
    preHandler: [authenticate],
    handler: async (request) => {
      const { to, message, entiteType, entiteId } = request.body as any;
      const result = await alloService.sendSms(request.userId, to, message, { entiteType, entiteId });
      if (!result.success) throw new ValidationError(result.error || "Échec de l'envoi du SMS");
      return result;
    },
  });

  // POST /allo/process-transcripts - AI-analyze all unprocessed Allo calls
  fastify.post('/allo/process-transcripts', {
    schema: {
      description: 'Analyser les transcripts Allo par IA (extraction noms, infos, création tâches)',
      tags: ['Integrations - Allo'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const result = await alloService.autoProcessTranscripts(request.userId);
      return result;
    },
  });

  // ═══════════════════════════════════════════════════
  // GMAIL ROUTES
  // ═══════════════════════════════════════════════════

  // GET /gmail/auth-url - Get OAuth URL (authenticated)
  fastify.get('/gmail/auth-url', {
    schema: {
      description: "Obtenir l'URL OAuth Google pour Gmail",
      tags: ['Integrations - Gmail'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const url = gmailService.getOAuthUrl(request.userId);
      return { url };
    },
  });

  // GET /gmail/callback - OAuth callback (special handling)
  fastify.get('/gmail/callback', {
    schema: {
      description: 'Callback OAuth Google pour Gmail',
      tags: ['Integrations - Gmail'],
      querystring: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          state: { type: 'string' },
          error: { type: 'string' },
        },
      },
    },
    handler: async (request, reply) => {
      const query = request.query as { code?: string; state?: string; error?: string };

      if (query.error) {
        // Redirect to frontend with error
        const frontendUrl = process.env.APP_URL || 'http://localhost:5173';
        reply.redirect(`${frontendUrl}/settings/integrations?error=${encodeURIComponent(query.error)}`);
        return;
      }

      if (!query.code || !query.state) {
        throw new ValidationError('Paramètres OAuth manquants: code et state requis');
      }

      const userId = query.state; // userId was passed as state parameter
      const result = await gmailService.handleOAuthCallback(userId, query.code);

      // Redirect to frontend settings page on success
      const frontendUrl = process.env.APP_URL || 'http://localhost:5173';
      reply.redirect(`${frontendUrl}/settings/integrations?provider=gmail&status=connected`);
    },
  });

  // POST /gmail/send - Send email via Gmail (authenticated)
  fastify.post('/gmail/send', {
    schema: {
      description: 'Envoyer un email via Gmail',
      tags: ['Integrations - Gmail'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const input = sendEmailSchema.parse(request.body);
      const result = await gmailService.sendEmail(request.userId, input);
      reply.status(201);
      return result;
    },
  });

  // GET /gmail/messages - List Gmail messages with pagination (authenticated)
  fastify.get('/gmail/messages', {
    schema: {
      description: 'Lister les emails Gmail avec pagination et filtres',
      tags: ['Integrations - Gmail'],
    },
    preHandler: [authenticate],
    handler: async (request) => {
      const query = request.query as {
        maxResults?: string;
        filter?: string; // 'all' | 'inbox' | 'sent'
        q?: string; // search query
        pageToken?: string;
      };

      const maxResults = Math.min(parseInt(query.maxResults || '20', 10), 50);
      const filter = query.filter || 'all';
      const searchQuery = query.q || '';
      const pageToken = query.pageToken || undefined;

      // Build Gmail label filter
      let labelIds: string[] = [];
      if (filter === 'inbox') labelIds = ['INBOX'];
      else if (filter === 'sent') labelIds = ['SENT'];
      // 'all' = no label filter

      const result = await gmailService.listMessages(request.userId, {
        maxResults,
        labelIds,
        q: searchQuery,
        pageToken,
      });

      return result;
    },
  });

  // POST /gmail/disconnect - Disconnect Gmail (authenticated)
  fastify.post('/gmail/disconnect', {
    schema: {
      description: 'Déconnecter Gmail',
      tags: ['Integrations - Gmail'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      await prisma.integrationConfig.deleteMany({
        where: { userId: request.userId, provider: 'gmail' },
      });
      return { success: true };
    },
  });

  // POST /gmail/webhook - Receive Gmail push notification (no auth)
  fastify.post('/gmail/webhook', {
    schema: {
      description: 'Recevoir une notification push Gmail (Pub/Sub)',
      tags: ['Integrations - Gmail'],
    },
    handler: async (request, reply) => {
      const payload = request.body as any;

      if (!payload.message?.data) {
        throw new ValidationError('Payload webhook Gmail invalide: message.data requis');
      }

      const result = await gmailService.processGmailWebhook(payload);
      // Google Pub/Sub expects 200 to acknowledge
      return result;
    },
  });

  // ═══════════════════════════════════════════════════
  // CALENDAR ROUTES
  // ═══════════════════════════════════════════════════

  // POST /calendar/disconnect - Disconnect Calendar (authenticated)
  fastify.post('/calendar/disconnect', {
    schema: {
      description: 'Déconnecter Google Calendar',
      tags: ['Integrations - Calendar'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      await prisma.integrationConfig.deleteMany({
        where: { userId: request.userId, provider: 'calendar' },
      });
      return { success: true };
    },
  });

  // GET /calendar/auth-url - Get OAuth URL for Calendar (reuses Gmail OAuth with calendar scopes)
  fastify.get('/calendar/auth-url', {
    schema: {
      description: "Obtenir l'URL OAuth Google pour Calendar",
      tags: ['Integrations - Calendar'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      // Reuse Gmail OAuth URL since it includes calendar scopes
      const url = gmailService.getOAuthUrl(request.userId);
      return { url };
    },
  });

  // POST /calendar/events - Create a calendar event (authenticated)
  fastify.post('/calendar/events', {
    schema: {
      description: 'Créer un événement Google Calendar',
      tags: ['Integrations - Calendar'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const input = createCalendarEventSchema.parse(request.body);

      // Normalize: transform frontend format to service format
      const meetingTypeLabels: Record<string, string> = {
        entretien_candidat: '👤 Entretien candidat',
        entretien_client: '🏢 Entretien client',
        rdv_client: '📅 RDV client',
        call_interne: '📞 Call interne',
        suivi: '🔄 Suivi',
        debrief: '📋 Debrief',
      };
      const typePrefix = input.meetingType && meetingTypeLabels[input.meetingType]
        ? `[${meetingTypeLabels[input.meetingType]}] `
        : '';

      const eventSummary = input.summary || input.title || 'Événement';
      const eventDescription = input.description || input.notes || undefined;
      const eventAttendees = input.attendees || (input.participants || []).filter(p => p.includes('@'));

      // Normalize entiteType to uppercase
      const entiteType = input.entiteType?.toUpperCase() as 'CANDIDAT' | 'CLIENT' | 'ENTREPRISE' | 'MANDAT' | undefined;

      // Nature du meeting. Un RDV client exige une date et des interlocuteurs.
      const kindByType: Record<string, MeetingKind> = {
        rdv_client: 'RDV_CLIENT',
        entretien_candidat: 'INTERVIEW',
        call_interne: 'AUTRE',
        suivi: 'AUTRE',
        debrief: 'AUTRE',
        autre: 'AUTRE',
      };
      const kind = input.meetingType ? kindByType[input.meetingType] : undefined;
      if (kind === 'RDV_CLIENT') {
        const aUneDate = !!input.date || !!(input.startTime && input.startTime.includes('T'));
        const aDesInterlocuteurs = eventAttendees.length > 0 || (entiteType === 'CLIENT' && !!input.entiteId);
        if (!aUneDate || !aDesInterlocuteurs) {
          reply.status(400);
          return {
            success: false,
            message: 'Un RDV client doit avoir une date et au moins un interlocuteur (email du participant).',
          };
        }
      }

      // Build ISO start/end times
      let startTimeISO: string;
      let endTimeISO: string;
      const startTimeStr = input.startTime || '09:00';

      if (input.date && startTimeStr.length <= 5) {
        // Frontend format: date="2026-03-03", startTime="09:00", duration=60
        startTimeISO = `${input.date}T${startTimeStr}:00`;
        const durationMs = (input.duration || 60) * 60 * 1000;
        endTimeISO = new Date(new Date(startTimeISO).getTime() + durationMs).toISOString();
        startTimeISO = new Date(startTimeISO).toISOString();
      } else if (input.endTime) {
        // API format: ISO datetimes
        startTimeISO = startTimeStr;
        endTimeISO = input.endTime;
      } else {
        // Fallback: 1 hour duration
        startTimeISO = startTimeStr.includes('T') ? startTimeStr : new Date(startTimeStr).toISOString();
        endTimeISO = new Date(new Date(startTimeISO).getTime() + 60 * 60 * 1000).toISOString();
      }

      const result = await calendarService.createEvent(request.userId, {
        summary: eventSummary,
        description: eventDescription,
        location: input.location,
        startTime: startTimeISO,
        endTime: endTimeISO,
        attendees: eventAttendees.length > 0 ? eventAttendees : undefined,
        entiteType,
        entiteId: input.entiteId,
        kind,
      }, input.sendEmail !== false);

      reply.status(201);
      return result;
    },
  });

  // GET /calendar/events - List upcoming events (authenticated)
  fastify.get('/calendar/events', {
    schema: {
      description: 'Lister les événements à venir',
      tags: ['Integrations - Calendar'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const result = await calendarService.getUpcomingEvents(request.userId);
      // Normalize response to match frontend AgendaWidget expected format
      const normalizedEvents = (result.events || []).map((e: any) => ({
        id: e.id || e.googleEventId || Math.random().toString(36),
        title: e.titre || e.summary || e.title || '(Sans titre)',
        startTime: e.startTime || e.start?.dateTime || (e.metadata as any)?.startTime || e.createdAt,
        endTime: e.endTime || e.end?.dateTime || (e.metadata as any)?.endTime || null,
        participants: e.attendees || (e.metadata as any)?.attendees || [],
        date: e.startTime || e.start?.dateTime || (e.metadata as any)?.startTime || e.createdAt,
        location: e.location || null,
        htmlLink: e.htmlLink || null,
        description: e.description || e.contenu || null,
        status: e.status || 'confirmed',
        attendeeAnalysis: e.attendeeAnalysis || null,
      }));
      return { data: normalizedEvents, source: result.source };
    },
  });

  // POST /calendar/sync-calendly - Sync and enrich from Calendly events (authenticated)
  fastify.post('/calendar/sync-calendly', {
    schema: {
      description: 'Synchroniser et enrichir les candidats depuis les événements Calendly',
      tags: ['Integrations - Calendar'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const result = await calendarService.syncCalendlyEvents(request.userId);
      return result;
    },
  });

  // POST /calendar/webhook - Receive Calendar webhook (no auth)
  fastify.post('/calendar/webhook', {
    schema: {
      description: 'Recevoir une notification webhook Google Calendar',
      tags: ['Integrations - Calendar'],
    },
    handler: async (request, reply) => {
      // Google Calendar sends specific headers for webhooks
      const channelId = request.headers['x-goog-channel-id'] as string | undefined;
      const resourceState = request.headers['x-goog-resource-state'] as string | undefined;

      if (!calendarService.validateWebhookHeaders(channelId, resourceState)) {
        throw new ValidationError('Headers webhook Calendar invalides');
      }

      // For 'sync' state, just acknowledge
      if (resourceState === 'sync') {
        return { status: 'sync_acknowledged' };
      }

      const payload = {
        kind: 'calendar#notification',
        id: channelId!,
        resourceId: (request.headers['x-goog-resource-id'] as string) ?? '',
        resourceUri: (request.headers['x-goog-resource-uri'] as string) ?? '',
        token: (request.headers['x-goog-channel-token'] as string) ?? undefined,
        ...(typeof request.body === 'object' && request.body !== null ? request.body as object : {}),
      };

      const result = await calendarService.processCalendarWebhook(payload);
      return result;
    },
  });

  // ═══════════════════════════════════════════════════
  // EMAIL AUTO-CREATE ROUTES
  // ═══════════════════════════════════════════════════

  // POST /email/sync - Manually trigger email auto-create (authenticated)
  fastify.post('/email/sync', {
    schema: {
      description: 'Déclencher la création automatique depuis les emails Gmail',
      tags: ['Integrations - Email'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const result = await emailAutoCreateService.processIncomingEmailsForUser(request.userId);
      return {
        status: 'completed',
        ...result,
        message: `${result.candidats} candidats, ${result.clients} clients, ${result.entreprises} entreprises créés. ${result.activities} activités loggées.`,
      };
    },
  });

  // ═══════════════════════════════════════════════════
  // PAPPERS ROUTES (données légales entreprises)
  // ═══════════════════════════════════════════════════

  // GET /pappers/status - Check Pappers API key & token usage
  fastify.get('/pappers/status', {
    schema: {
      description: 'Vérifier le statut de connexion Pappers et la consommation de jetons',
      tags: ['Integrations - Pappers'],
    },
    preHandler: [authenticate],
    handler: async () => {
      return pappersService.checkStatus();
    },
  });

  // GET /pappers/suggestions - Autocomplete company name
  fastify.get('/pappers/suggestions', {
    schema: {
      description: 'Autocomplétion de nom d\'entreprise via Pappers',
      tags: ['Integrations - Pappers'],
    },
    preHandler: [authenticate],
    handler: async (request) => {
      const { q } = request.query as { q?: string };
      if (!q || q.length < 2) return { results: [] };
      const results = await pappersService.suggestions(q);
      return { results };
    },
  });

  // GET /pappers/search - Search companies by name
  fastify.get('/pappers/search', {
    schema: {
      description: 'Rechercher des entreprises par nom via Pappers',
      tags: ['Integrations - Pappers'],
    },
    preHandler: [authenticate],
    handler: async (request) => {
      const { q, page } = request.query as { q?: string; page?: string };
      if (!q) throw new AppError(400, 'Paramètre q requis');
      return pappersService.searchByName(q, parseInt(page || '1', 10));
    },
  });

  // GET /pappers/entreprise - Get company by SIREN or SIRET
  fastify.get('/pappers/entreprise', {
    schema: {
      description: 'Obtenir la fiche complète d\'une entreprise par SIREN ou SIRET',
      tags: ['Integrations - Pappers'],
    },
    preHandler: [authenticate],
    handler: async (request) => {
      const { siren, siret } = request.query as { siren?: string; siret?: string };
      if (siren) return pappersService.getBySiren(siren);
      if (siret) return pappersService.getBySiret(siret);
      throw new AppError(400, 'Paramètre siren ou siret requis');
    },
  });

  // POST /blue/contact - Invitation ou message LinkedIn envoyé, ou réponse reçue, vus par l'extension Chrome
  fastify.post('/blue/contact', {
    schema: { description: 'Signaler à Blue une prise de contact ou une réponse LinkedIn', tags: ['Integrations - Blue'] },
    preHandler: [authenticate],
    handler: async (request) => {
      const { kind, linkedinIds, at } = z.object({ kind: z.literal('replied').optional(), linkedinIds: z.array(z.string().trim().min(2).max(300)).min(1).max(5), at: z.coerce.date().optional() }).parse(request.body);
      const now = new Date();
      const user = await prisma.user.findUniqueOrThrow({ where: { id: request.userId }, select: { email: true } });
      return blueService.pushContacts([{ ...(kind ? { kind } : {}), userEmail: user.email, at: (at && at < now ? at : now).toISOString(), linkedinIds }]);
    },
  });

  // POST /pappers/enrich/:entrepriseId - Enrich an existing company
  fastify.post('/pappers/enrich/:entrepriseId', {
    schema: {
      description: 'Enrichir une entreprise existante avec les données Pappers',
      tags: ['Integrations - Pappers'],
    },
    preHandler: [authenticate],
    handler: async (request) => {
      const { entrepriseId } = request.params as { entrepriseId: string };
      return pappersService.enrichEntreprise(entrepriseId);
    },
  });
}
