/**
 * Ported round-3 slice: chat voice/translation + AI job helper.
 * Mirrors Artiva backend/test/chatVoiceTranslation.test.js +
 * aiJobHelper.test.js key assertions against the Verifix adapter.
 * No live provider calls: translation/AI providers are injected seams.
 */
process.env.NODE_ENV = 'test';
for (const key of Object.keys(process.env)) {
  if (key.startsWith('TRANSLATION_') || key.startsWith('AI_JOB_HELPER_')) {
    delete process.env[key];
  }
}

// In-memory Firebase Storage stand-in (voice objects only).
jest.mock('firebase-admin/storage', () => {
  const objects = new Map<string, Buffer>();
  const file = (path: string): any => ({
    save: async (buffer: Buffer) => { objects.set(path, Buffer.from(buffer)); },
    exists: async () => [objects.has(path)],
    delete: async () => { objects.delete(path); },
    getMetadata: async () => [{ size: String(objects.get(path)?.length || 0) }],
    createReadStream: (opts?: { start: number; end: number }) => {
      const { Readable } = require('stream');
      const buf = objects.get(path) || Buffer.alloc(0);
      return Readable.from([opts ? buf.subarray(opts.start, opts.end + 1) : buf]);
    },
  });
  return {
    getStorage: () => ({ bucket: () => ({ file }) }),
    __objects: objects,
  };
});

import express from 'express';
import { fb } from '../db';
import { FakeDb, FakeFieldValue, makeFakeAuth } from './fakeFirestore';
import { artivaErrorHandler } from '../errors';
import chatVoiceRoutes, { audioContainerMatches } from '../routes/chatVoice';
import jobHelperRoutes from '../routes/jobHelper';
import * as Translation from '../services/translation';
import * as AiJobHelper from '../services/aiJobHelper';

const storageObjects: Map<string, Buffer> =
  (require('firebase-admin/storage') as any).__objects;

const USERS: Record<string, any> = {
  'tok-client': { uid: 'client1' },
  'tok-artisan': { uid: 'artisan1' },
  'tok-stranger': { uid: 'stranger1' },
};

let db: any;
let server: any;
let base = '';

function seed(): void {
  db = new FakeDb();
  fb._setForTests({ db, auth: makeFakeAuth(USERS), FieldValue: FakeFieldValue });
  storageObjects.clear();
  Translation._resetForTests();
  AiJobHelper._resetForTests();
  db.seed('users/client1', { uid: 'client1', role: 'client', language: 'en' });
  db.seed('users/artisan1', { uid: 'artisan1', role: 'artisan', language: 'ha' });
  db.seed('users/stranger1', { uid: 'stranger1', role: 'client' });
  db.seed('jobs/job1', {
    clientId: 'client1', artisanId: 'artisan1', status: 'matched', trade: 'Plumbers',
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/chat', chatVoiceRoutes);
  app.use('/api/job-helper', jobHelperRoutes);
  app.use(artivaErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(seed);

async function call(
  method: string, path: string, token?: string, body?: any, headers: any = {},
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

const webmBytes = (): Buffer => Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64, 7),
]);

async function postVoice(
  token: string, bytes: Buffer, type: string, duration = '12',
): Promise<{ status: number; json: any }> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type }), 'note.webm');
  form.append('duration_seconds', duration);
  const res = await fetch(`${base}/api/chat/job/job1/voice`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

describe('chat voice notes', () => {
  test('container sniff matches declared type only', () => {
    expect(audioContainerMatches(webmBytes(), 'audio/webm;codecs=opus')).toBe(true);
    expect(audioContainerMatches(webmBytes(), 'audio/ogg')).toBe(false);
    expect(audioContainerMatches(Buffer.from('OggSxxxx'), 'audio/ogg')).toBe(true);
    expect(audioContainerMatches(Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]), 'audio/mp4')).toBe(true);
    expect(audioContainerMatches(Buffer.from('not audio'), 'audio/webm')).toBe(false);
  });

  test('voice upload, signed playback, participant-only, delete tombstone', async () => {
    const sent = await postVoice('tok-artisan', webmBytes(), 'audio/webm;codecs=opus');
    expect(sent.status).toBe(201);
    const msg = sent.json.data.message;
    expect(msg.type).toBe('voice');
    expect(msg.voice.duration_seconds).toBe(12);
    expect(msg.voice.url).toContain('/api/chat/job/job1/messages/');
    expect(storageObjects.size).toBe(1);

    // Signed link plays without auth; anon without signature 401; stranger 403.
    const played = await fetch(`${base}${msg.voice.url}`);
    expect(played.status).toBe(200);
    expect(Buffer.from(await played.arrayBuffer()).equals(webmBytes())).toBe(true);
    const anon = await fetch(`${base}/api/chat/job/job1/messages/${msg.id}/voice`);
    expect(anon.status).toBe(401);
    const stranger = await call('GET', `/api/chat/job/job1/messages/${msg.id}/voice`, 'tok-stranger');
    expect(stranger.status).toBe(403);

    // Only the sender deletes; tombstone removes the object, idempotent.
    const notMine = await call('DELETE', `/api/chat/job/job1/messages/${msg.id}`, 'tok-client');
    expect(notMine.status).toBe(403);
    const deleted = await call('DELETE', `/api/chat/job/job1/messages/${msg.id}`, 'tok-artisan');
    expect(deleted.status).toBe(200);
    expect(deleted.json.data.message.deleted).toBe(true);
    expect(deleted.json.data.message.voice.url).toBeNull();
    expect(storageObjects.size).toBe(0);
    const again = await call('DELETE', `/api/chat/job/job1/messages/${msg.id}`, 'tok-artisan');
    expect(again.json.data.already_deleted).toBe(true);
    const deadLink = await fetch(`${base}${msg.voice.url}`);
    expect(deadLink.status).toBe(404);
  });

  test('voice validation: mime, sniff, duration; nothing stored on rejection', async () => {
    expect((await postVoice('tok-client', webmBytes(), 'audio/mpeg')).status).toBe(400);
    const sniff = await postVoice('tok-client', Buffer.from('plain text bytes'), 'audio/webm');
    expect(sniff.status).toBe(400);
    expect(sniff.json.code).toBe('INVALID_AUDIO');
    const duration = await postVoice('tok-client', webmBytes(), 'audio/webm', '121');
    expect(duration.status).toBe(400);
    expect(duration.json.code).toBe('INVALID_DURATION');
    expect(storageObjects.size).toBe(0);
  });
});

describe('chat translation (fail-closed)', () => {
  async function seedText(): Promise<string> {
    const sent = await call('POST', '/api/chat/job/job1', 'tok-artisan', {
      content: 'Ruwa yana zuba daga bututu', language: 'ha',
    });
    expect(sent.status).toBe(201);
    return sent.json.data.message.id;
  }

  test('unconfigured: honest 503, original untouched; status says so', async () => {
    const id = await seedText();
    const status = await call('GET', '/api/chat/translation/status', 'tok-client');
    expect(status.json.data.translation.configured).toBe(false);
    const res = await call('POST', `/api/chat/job/job1/messages/${id}/translate`, 'tok-client', {
      target_language: 'en',
    });
    expect(res.status).toBe(503);
    expect(res.json.code).toBe('TRANSLATION_UNAVAILABLE');
    const stored = db.get(`jobs/job1/messages/${id}`);
    expect(stored.content).toBe('Ruwa yana zuba daga bututu');
    expect(stored.translations).toBeUndefined();
  });

  test('injected provider: translate + cache + original; pcm unsupported honestly', async () => {
    const id = await seedText();
    let calls = 0;
    Translation._setProviderForTests({
      name: 'fake',
      supportedLanguages: ['en', 'ha', 'yo', 'ig'],
      translate: async ({ text }) => { calls += 1; return { text: `EN: ${text}` }; },
    });
    const first = await call('POST', `/api/chat/job/job1/messages/${id}/translate`, 'tok-client', {
      target_language: 'en',
    });
    expect(first.status).toBe(200);
    expect(first.json.data.translation.text).toContain('EN: Ruwa');
    expect(first.json.data.translation.original_text).toBe('Ruwa yana zuba daga bututu');
    expect(first.json.data.translation.cached).toBe(false);

    const second = await call('POST', `/api/chat/job/job1/messages/${id}/translate`, 'tok-client', {
      target_language: 'en',
    });
    expect(second.json.data.translation.cached).toBe(true);
    expect(calls).toBe(1);

    const pcm = await call('POST', `/api/chat/job/job1/messages/${id}/translate`, 'tok-client', {
      target_language: 'pcm',
    });
    expect(pcm.status).toBe(503);
    expect(pcm.json.code).toBe('TRANSLATION_LANGUAGE_UNSUPPORTED');

    // Same declared language is identity, no provider call.
    const same = await call('POST', `/api/chat/job/job1/messages/${id}/translate`, 'tok-client', {
      target_language: 'ha',
    });
    expect(same.json.data.translation.same_language).toBe(true);
    expect(calls).toBe(1);
  });

  test('auto-translate preference persists per user+chat and fills cache on list', async () => {
    const id = await seedText();
    Translation._setProviderForTests({
      name: 'fake',
      supportedLanguages: ['en'],
      translate: async ({ text }) => ({ text: `EN: ${text}` }),
    });
    const put = await call('PUT', '/api/chat/job/job1/preferences', 'tok-client', {
      auto_translate_enabled: true, target_language: 'en',
    });
    expect(put.json.data.preference.auto_translate_enabled).toBe(true);
    expect(db.get('chatPreferences/job1_client1')).toBeTruthy();

    const list = await call('GET', '/api/chat/job/job1', 'tok-client');
    const msg = list.json.data.messages.find((m: any) => m.id === id);
    expect(msg.content).toBe('Ruwa yana zuba daga bututu'); // original preserved
    expect(msg.translations.en.text).toContain('EN: Ruwa');
    expect(list.json.data.preference.auto_translate_enabled).toBe(true);
  });
});

describe('AI job helper', () => {
  test('rule fallback labelled no-AI, scrubs contact details, never posts', async () => {
    const res = await call('POST', '/api/job-helper/draft', 'tok-client', {
      description: 'My kitchen pipe is leaking badly, call me on 08031234567 please',
      city: 'Abuja',
    });
    expect(res.status).toBe(200);
    expect(res.json.data.source).toBe('rule_based');
    expect(res.json.data.source_label).toContain('no AI');
    expect(res.json.data.draft.trade).toBe('Plumbers');
    expect(res.json.data.draft.description).not.toContain('08031234567');
    expect(res.json.data.warnings.some((w: any) => w.code === 'CONTACT_DETAILS_REMOVED')).toBe(true);
    expect(res.json.data.never_auto_posts).toBe(true);
    // No job created: only the seeded job1 exists.
    const jobKeys = [...db.store.keys()].filter((k: string) => /^jobs\/[^/]+$/.test(k));
    expect(jobKeys).toEqual(['jobs/job1']);
  });

  test('price guidance: settled-only, sample >= 5, exclusions honoured', () => {
    const settled = (budget: number): any => ({
      status: 'completed', escrowStatus: 'RELEASED', trade: 'Plumbers',
      budget, mode: 'match', completedAt: new Date('2026-01-01'),
    });
    const four = AiJobHelper.priceGuidanceFromJobs(
      [10000, 12000, 14000, 16000].map(settled), { trade: 'Plumbers' },
    );
    expect(four.available).toBe(false);
    expect(four.reason).toBe('insufficient_data');
    expect(four.sample_size).toBe(4);

    const jobs = [10000, 12000, 14000, 16000, 20000].map(settled);
    jobs.push({ ...settled(999999), escrowStatus: 'REFUNDED' });
    jobs.push({ ...settled(999999), status: 'cancelled' });
    jobs.push({ ...settled(999999), openDisputeId: 'd1' });
    const five = AiJobHelper.priceGuidanceFromJobs(jobs, { trade: 'Plumbers' });
    expect(five.available).toBe(true);
    expect(five.sample_size).toBe(5);
    expect(five.median.naira).toBe(14000);
  });

  test('BYOK key is used for the provider call only, never returned', async () => {
    const seen: any[] = [];
    AiJobHelper._setFetchForTests(async (url: string, options: any) => {
      seen.push({ url, options });
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                trade: 'Plumbers', title: 'Fix leaking pipe',
                description: 'Kitchen pipe leaking, needs repair.',
                urgency: 'Today', language: 'en', clarifying_questions: [],
                price: 50000,
              }),
            },
          }],
        }),
      };
    });
    const res = await call('POST', '/api/job-helper/draft', 'tok-client', {
      description: 'Kitchen pipe is leaking under the sink since yesterday',
    }, {
      'x-artiva-ai-provider': 'openai',
      'x-artiva-ai-key': 'sk-byok-test-key-123456',
      'x-artiva-ai-model': 'test-model',
    });
    expect(res.status).toBe(200);
    expect(res.json.data.source).toBe('ai');
    expect(res.json.data.ai.byok_used).toBe(true);
    expect(JSON.stringify(res.json)).not.toContain('sk-byok-test-key-123456');
    expect(JSON.stringify(res.json)).not.toContain('50000'); // price field dropped
    expect(seen[0].options.headers.Authorization).toBe('Bearer sk-byok-test-key-123456');
    // Nothing persisted anywhere in the fake DB.
    expect(JSON.stringify([...db.store.values()])).not.toContain('sk-byok-test-key-123456');
  });

  test('status exposes no key and reports fallback honestly', async () => {
    const res = await call('GET', '/api/job-helper/status', 'tok-client');
    expect(res.status).toBe(200);
    expect(res.json.data.ai_configured).toBe(false);
    expect(res.json.data.fallback_available).toBe(true);
    expect(JSON.stringify(res.json)).not.toMatch(/api[_-]?key/i);
  });
});
