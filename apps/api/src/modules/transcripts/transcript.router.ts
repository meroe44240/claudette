import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { ValidationError } from '../../lib/errors.js';
import * as transcriptService from './transcript.service.js';

// ─── ZOD SCHEMAS ────────────────────────────────────

const processTranscriptSchema = z.object({
  googleDocId: z.string().min(1, 'googleDocId est requis'),
  title: z.string().min(1, 'title est requis'),
  content: z.string().min(1, 'content est requis'),
});

const processDocSchema = z.object({
  url: z.string().min(1, 'URL du Google Doc requise'),
});

const watchFolderSchema = z.object({
  folderId: z.string().min(1, 'folderId est requis'),
});

const meetSyncSchema = z.object({
  since: z.string().datetime({ offset: true }).optional(),
  until: z.string().datetime({ offset: true }).optional(),
  dryRun: z.boolean().default(true),
  retryNone: z.boolean().default(false),
});

// ─── ROUTER ─────────────────────────────────────────

export default async function transcriptRouter(fastify: FastifyInstance) {
  // POST /process - Manually process a transcript (raw content)
  fastify.post('/process', {
    schema: {
      description: 'Traiter manuellement un transcript (contenu brut)',
      tags: ['Transcripts'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const input = processTranscriptSchema.parse(request.body);
      const result = await transcriptService.processTranscript(request.userId, input);
      reply.status(201);
      return result;
    },
  });

  // POST /process-doc - Process a Google Doc by URL/ID (fetches + parses with Gemini)
  fastify.post('/process-doc', {
    schema: {
      description: 'Analyser un transcript Google Docs par URL (fetch + parsing Gemini)',
      tags: ['Transcripts'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const input = processDocSchema.parse(request.body);
      const result = await transcriptService.processGoogleDoc(request.userId, input.url);
      reply.status(201);
      return result;
    },
  });

  // POST /scan-folder - Scan configured Drive folder for new transcripts
  fastify.post('/scan-folder', {
    schema: {
      description: 'Scanner le dossier Drive configuré pour de nouveaux transcripts/CR',
      tags: ['Transcripts'],
    },
    preHandler: [authenticate],
    handler: async (request, reply) => {
      const result = await transcriptService.scanDriveFolder(request.userId);
      return result;
    },
  });

  // POST /drive-webhook - Receive Google Drive push notification (no auth)
  fastify.post('/drive-webhook', {
    schema: {
      description: 'Recevoir une notification push Google Drive',
      tags: ['Transcripts'],
    },
    handler: async (request, reply) => {
      const payload = request.body as Record<string, unknown>;

      if (!payload || typeof payload !== 'object') {
        throw new ValidationError('Payload webhook invalide');
      }

      const result = await transcriptService.handleDriveWebhook(payload);
      return result;
    },
  });

  // POST /meet-sync - Transcriptions Meet des RDV (rattrapage, essai à blanc avec dryRun)
  fastify.post('/meet-sync', {
    schema: {
      description: 'Rattacher les transcriptions Google Meet aux RDV synchronisés (admin)',
      tags: ['Transcripts'],
    },
    preHandler: [authenticate, requireRole('ADMIN')],
    handler: async (request) => {
      const input = meetSyncSchema.parse(request.body ?? {});
      const { syncMeetTranscripts } = await import('./meet-transcripts.service.js');
      return syncMeetTranscripts({
        since: input.since ? new Date(input.since) : undefined,
        until: input.until ? new Date(input.until) : undefined,
        dryRun: input.dryRun,
        retryNone: input.retryNone,
      });
    },
  });

  // PUT /watch - Configure drive folder to watch
  fastify.put('/watch', {
    schema: {
      description: 'Configurer un dossier Google Drive à surveiller (transcripts uniquement)',
      tags: ['Transcripts'],
    },
    preHandler: [authenticate, requireRole('ADMIN')],
    handler: async (request, reply) => {
      const input = watchFolderSchema.parse(request.body);
      const result = await transcriptService.watchDriveFolder(request.userId, input.folderId);
      return result;
    },
  });
}
