import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { z } from 'zod';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  createServerBackup,
  fetchUserWorkspace,
  getOrCreateUser,
  listServerBackups,
  syncFullWorkspace,
} from './src/db/users.ts';
import { getAIProvider } from './src/server/ai/provider.ts';
import type { StudyWorkspace } from './src/types/study.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env['PORT'] || 3000);

app.set('trust proxy', true);
app.use(express.json({ limit: '10mb' }));

// Security headers
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Simple per-user AI rate limiter (20 requests per minute)
const aiRateLimit = new Map<string, { count: number; resetAt: number }>();
function checkAiRateLimit(key: string): boolean {
  const now = Date.now();
  const entry = aiRateLimit.get(key);
  if (!entry || now > entry.resetAt) {
    aiRateLimit.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= 20) return false;
  entry.count += 1;
  return true;
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'study-os' });
});

app.get('/api/workspace', requireAuth, async (req: AuthRequest, res) => {
  try {
    const uid = req.user!.uid;
    const email = req.user!.email ?? '';
    const name = req.user!.name as string | undefined;
    const user = await getOrCreateUser(uid, email, name);
    const workspace = await fetchUserWorkspace(user.id);
    res.json({ workspace });
  } catch (error: unknown) {
    console.error('GET /api/workspace failed:', error);
    const message = error instanceof Error ? error.message : 'Failed to fetch workspace';
    res.status(500).json({ error: message });
  }
});

const syncBodySchema = z.object({
  workspace: z.record(z.string(), z.unknown()),
});

app.post('/api/sync', requireAuth, async (req: AuthRequest, res) => {
  try {
    const parsed = syncBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid workspace payload.' });
      return;
    }
    const uid = req.user!.uid;
    const email = req.user!.email ?? '';
    const user = await getOrCreateUser(uid, email);
    await syncFullWorkspace(user.id, parsed.data.workspace as unknown as StudyWorkspace);
    res.json({ ok: true, syncedAt: new Date().toISOString() });
  } catch (error: unknown) {
    console.error('POST /api/sync failed:', error);
    const message = error instanceof Error ? error.message : 'Failed to sync workspace';
    res.status(500).json({ error: message });
  }
});

const backupSchema = z.object({
  label: z.string().min(1).max(120),
  snapshotJson: z.record(z.string(), z.unknown()),
});

app.get('/api/backups', requireAuth, async (req: AuthRequest, res) => {
  try {
    const user = await getOrCreateUser(req.user!.uid, req.user!.email ?? '');
    const rows = await listServerBackups(user.id);
    res.json({ backups: rows });
  } catch (error: unknown) {
    console.error('GET /api/backups failed:', error);
    res.status(500).json({ error: 'Failed to load backups.' });
  }
});

app.post('/api/backups', requireAuth, async (req: AuthRequest, res) => {
  try {
    const parsed = backupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid backup data.' });
      return;
    }
    const user = await getOrCreateUser(req.user!.uid, req.user!.email ?? '');
    const created = await createServerBackup(user.id, parsed.data.label, parsed.data.snapshotJson);
    res.json({ backup: created });
  } catch (error: unknown) {
    console.error('POST /api/backups failed:', error);
    res.status(500).json({ error: 'Failed to create backup.' });
  }
});

const aiScheduleSchema = z.object({
  command: z.string().min(2).max(800),
  todayDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  currentSchedules: z.array(z.any()),
  subjects: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      nameAr: z.string(),
      weeklyTargetHours: z.number(),
    })
  ),
  provider: z.string().optional(),
});

app.post('/api/ai/schedule-command', async (req: AuthRequest, res) => {
  try {
    const clientIp = req.ip || 'anon';
    if (!checkAiRateLimit(clientIp)) {
      res.status(429).json({ error: 'Too many AI requests. Please wait a minute.' });
      return;
    }
    const parsed = aiScheduleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid schedule command request.' });
      return;
    }
    const provider = getAIProvider(parsed.data.provider);
    const proposal = await provider.proposeScheduleModification({
      command: parsed.data.command,
      currentSchedules: parsed.data.currentSchedules as StudyWorkspace['schedules'],
      subjects: parsed.data.subjects,
      todayDate: parsed.data.todayDate,
    });
    res.json({ proposal });
  } catch (error: unknown) {
    console.error('POST /api/ai/schedule-command failed:', error);
    const message = error instanceof Error ? error.message : 'AI schedule proposal failed';
    res.status(500).json({ error: message });
  }
});

const aiAssistantSchema = z.object({
  prompt: z.string().min(1).max(1500),
  language: z.enum(['ar', 'fr', 'en']).default('ar'),
  contextSummary: z.record(z.string(), z.unknown()),
  provider: z.string().optional(),
});

app.post('/api/ai/assistant', async (req, res) => {
  try {
    const clientIp = req.ip || 'anon';
    if (!checkAiRateLimit(clientIp)) {
      res.status(429).json({ error: 'Too many AI requests. Please wait a minute.' });
      return;
    }
    const parsed = aiAssistantSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid AI assistant request.' });
      return;
    }
    const provider = getAIProvider(parsed.data.provider);
    const result = await provider.answerStudyQuery(parsed.data);
    res.json(result);
  } catch (error: unknown) {
    console.error('POST /api/ai/assistant failed:', error);
    const message = error instanceof Error ? error.message : 'AI assistant failed';
    res.status(500).json({ error: message });
  }
});

async function startServer() {
  if (process.env['NODE_ENV'] !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Study OS server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
