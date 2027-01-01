import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Context, Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { generateMeetingExcel } from './services/excel.js';
import { generateMeetingWord } from './services/word.js';
import { compressAudio } from './services/audio.js';
import { analyzeRecording } from './services/long-audio.js';
import { JobManager, type JobOptions, type RecapJob } from './services/jobs.js';
import {
  pushMeetingToOdoo,
  signSessionToken,
  verifySessionToken,
} from './services/odoo.js';
import {
  completeOdooTotp,
  openTrustedDevice,
  sealTrustedDevice,
  startOdooLogin,
  type OdooLoginResult,
} from './services/odoo-login.js';
import {
  deleteMeeting,
  getMeeting,
  getUserDirs,
  initStorage,
  listMeetings,
  migrateLegacyMeetings,
  saveMeeting,
  toggleActionItem,
} from './services/storage.js';
import type { UserSession } from './types.js';
import { formatMeetingToMarkdown } from './utils/formatters.js';

const app = new Hono();

// Middlewares
app.use('*', logger());
app.use('*', cors({ origin: (origin) => origin, credentials: true }));

// Initialize local storage directories & legacy migration to UID 145
await initStorage();
await migrateLegacyMeetings(145);

const jobs = new JobManager({
  usersDir: config.usersDir,
  compress: compressAudio,
  analyze: (options) => analyzeRecording(options),
  save: saveMeeting,
});
await jobs.resume();

/**
 * Helper to retrieve authenticated user session from cookie.
 */
function getSession(c: Context): UserSession | null {
  const token = getCookie(c, 'bon_session');
  return verifySessionToken(token);
}

// -------------------------------------------------------------
// Auth API Routes
// -------------------------------------------------------------

/**
 * Check current authentication status
 */
app.get('/api/auth/me', (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ authenticated: false });
  }
  return c.json({
    authenticated: true,
    user: {
      uid: session.uid,
      name: session.name,
      email: session.email,
    },
  });
});

const TRUSTED_DEVICE_COOKIE = 'bon_td';

/**
 * Issues the app session cookie once Odoo has confirmed the user.
 */
async function completeLogin(c: Context, result: OdooLoginResult) {
  if (result.status === 'mfa') {
    return c.json({ success: false, requires2fa: true, challengeId: result.challengeId });
  }
  if (result.status === 'expired') {
    return c.json({ error: 'Phiên xác thực 2 lớp đã hết hạn. Vui lòng đăng nhập lại.', restart: true }, 410);
  }
  if (result.status === 'invalid') {
    return c.json({ error: result.message ?? 'Email hoặc mật khẩu Odoo không chính xác. Vui lòng thử lại.' }, 401);
  }
  if (result.status === 'error') {
    return c.json({ error: result.message }, 503);
  }

  const odooUser = result.user;
  const session: UserSession = {
    uid: odooUser.id,
    name: odooUser.name,
    email: odooUser.email,
    issuedAt: Date.now(),
  };

  // Set 30-day session cookie
  setCookie(c, 'bon_session', signSessionToken(session), {
    path: '/',
    httpOnly: true,
    secure: false, // works over http / tunnel https
    sameSite: 'Lax',
    maxAge: 30 * 24 * 60 * 60,
  });

  // Odoo trusts a remembered device for 90 days
  if (result.trustedDeviceKey) {
    setCookie(c, TRUSTED_DEVICE_COOKIE, sealTrustedDevice(odooUser.login, result.trustedDeviceKey), {
      path: '/api/auth',
      httpOnly: true,
      secure: false,
      sameSite: 'Lax',
      maxAge: 90 * 24 * 60 * 60,
    });
  }

  // Ensure user directory exists
  await initStorage(odooUser.id);

  console.log(`[Auth] Login successful: ${odooUser.name} (UID: ${odooUser.id})`);
  return c.json({
    success: true,
    user: {
      uid: odooUser.id,
      name: odooUser.name,
      email: odooUser.email,
      companyName: odooUser.companyName,
    },
  });
}

/**
 * Log in using Odoo credentials (Email + Password/API Key).
 * Accounts with 2FA get a challenge id and continue at /api/auth/login/2fa.
 */
app.post('/api/auth/login', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { login, password } = body;

    if (!login || !password) {
      return c.json({ error: 'Vui lòng nhập Email và Mật khẩu Odoo.' }, 400);
    }

    console.log(`[Auth] Attempting login for: ${login}`);
    const trustedDevice = openTrustedDevice(getCookie(c, TRUSTED_DEVICE_COOKIE), login);
    const result = await startOdooLogin(login, password, c.req.header('user-agent') || undefined, trustedDevice);
    return await completeLogin(c, result);
  } catch (err) {
    console.error('[Auth] Login exception:', err);
    return c.json({ error: 'Không thể kết nối đến máy chủ Odoo để xác thực.' }, 500);
  }
});

/**
 * Second step for 2FA accounts: 6-digit code from the authenticator app or Odoo email.
 */
app.post('/api/auth/login/2fa', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { challengeId, code, remember } = body;

    if (!challengeId || !code || !/^\d{6}$/.test(String(code).replace(/\s/g, ''))) {
      return c.json({ error: 'Vui lòng nhập mã xác thực gồm 6 chữ số.' }, 400);
    }

    const result = await completeOdooTotp(String(challengeId), String(code), Boolean(remember));
    return await completeLogin(c, result);
  } catch (err) {
    console.error('[Auth] 2FA exception:', err);
    return c.json({ error: 'Không thể kết nối đến máy chủ Odoo để xác thực.' }, 500);
  }
});

/**
 * Log out
 */
app.post('/api/auth/logout', (c) => {
  deleteCookie(c, 'bon_session', { path: '/' });
  return c.json({ success: true });
});

// -------------------------------------------------------------
// System & Public Routes
// -------------------------------------------------------------

/**
 * Health check & AI provider status
 */
app.get('/api/health', (c) => c.json({ status: 'ok' }));

app.get('/api/config', (c) => {
  const session = getSession(c);
  return c.json({
    status: 'ok',
    aiProvider: 'agy',
    model: config.agyModel,
    authenticated: Boolean(session),
    user: session ? { uid: session.uid, name: session.name, email: session.email } : null,
  });
});

/**
 * Download feature summary Word document
 */
app.get('/api/features/word', async (c) => {
  try {
    const filePath = path.resolve(process.cwd(), 'Tinh-nang-Bon-Meeting-Recap.docx');
    const buffer = await fs.readFile(filePath);
    return new Response(buffer, {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': 'attachment; filename="Tinh-nang-Bon-Meeting-Recap.docx"',
      },
    });
  } catch (err) {
    console.error('[API] Failed to serve feature docx:', err);
    return c.json({ error: 'Feature document not found' }, 404);
  }
});

// -------------------------------------------------------------
// Protected Meeting API Routes (Isolated by User UID)
// -------------------------------------------------------------

/**
 * List all processed meetings belonging to the authenticated user
 */
app.get('/api/meetings', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Vui lòng đăng nhập tài khoản Odoo để xem dữ liệu.', needLogin: true }, 401);
  }

  try {
    const meetings = await listMeetings(session.uid);
    return c.json({ meetings });
  } catch (err) {
    console.error('[API] Failed to fetch meetings:', err);
    return c.json({ error: 'Failed to retrieve meetings' }, 500);
  }
});

/**
 * Get single meeting detail
 */
app.get('/api/meetings/:id', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Vui lòng đăng nhập tài khoản Odoo.', needLogin: true }, 401);
  }

  const id = c.req.param('id');
  try {
    const meeting = await getMeeting(id, session.uid);
    if (!meeting) {
      return c.json({ error: 'Không tìm thấy cuộc họp hoặc bạn không có quyền truy cập.' }, 404);
    }
    return c.json({ meeting });
  } catch (err) {
    console.error(`[API] Failed to get meeting ${id}:`, err);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

/**
 * Get markdown text for download or view
 */
app.get('/api/meetings/:id/markdown', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const id = c.req.param('id');
  try {
    const meeting = await getMeeting(id, session.uid);
    if (!meeting) {
      return c.json({ error: 'Meeting not found' }, 404);
    }

    const markdown = formatMeetingToMarkdown(meeting);
    c.header('Content-Type', 'text/markdown; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${id}-recap.md"`);
    return c.text(markdown);
  } catch (err) {
    console.error(`[API] Failed to get markdown for ${id}:`, err);
    return c.json({ error: 'Failed to generate markdown' }, 500);
  }
});

/**
 * Export meeting recap to standardized Excel workbook (.xlsx)
 */
app.get('/api/meetings/:id/excel', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const id = c.req.param('id');
  try {
    const meeting = await getMeeting(id, session.uid);
    if (!meeting) {
      return c.json({ error: 'Meeting not found' }, 404);
    }

    const buffer = await generateMeetingExcel(meeting);
    const safeTitle = (meeting.title || 'Meeting-Recap')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 50);
    const fileName = `${safeTitle}-WBS-Tasks.xlsx`;

    return new Response(new Uint8Array(buffer), {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${fileName}"`,
      },
    });
  } catch (err) {
    console.error(`[API] Failed to export excel for ${id}:`, err);
    return c.json({ error: 'Failed to generate Excel file' }, 500);
  }
});

/**
 * Export meeting recap to Microsoft Word document (.docx)
 */
app.get('/api/meetings/:id/word', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const id = c.req.param('id');
  try {
    const meeting = await getMeeting(id, session.uid);
    if (!meeting) {
      return c.json({ error: 'Meeting not found' }, 404);
    }

    const buffer = await generateMeetingWord(meeting);
    const safeTitle = (meeting.title || 'Meeting-Recap')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 50);
    const fileName = `Bien-ban-${safeTitle}.docx`;

    return new Response(new Uint8Array(buffer), {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${fileName}"`,
      },
    });
  } catch (err) {
    console.error(`[API] Failed to export word for ${id}:`, err);
    return c.json({ error: 'Failed to generate Word document' }, 500);
  }
});

/**
 * Stream meeting audio file (protected by user session)
 */
app.get('/api/meetings/:id/audio', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const id = c.req.param('id');
  try {
    const meeting = await getMeeting(id, session.uid);
    if (!meeting || !meeting.audioFileName) {
      return c.json({ error: 'Audio file not found' }, 404);
    }

    const dirs = getUserDirs(session.uid);
    let audioPath = path.join(dirs.uploadsDir, meeting.audioFileName);

    let stat = await fs.stat(audioPath).catch(() => null);
    if (!stat) {
      // Fallback to legacy uploads dir for existing files
      audioPath = path.join(config.uploadsDir, meeting.audioFileName);
      stat = await fs.stat(audioPath).catch(() => null);
    }

    if (!stat) {
      return c.json({ error: 'Audio file does not exist on disk' }, 404);
    }

    const fileBuffer = await fs.readFile(audioPath);
    return new Response(fileBuffer, {
      headers: {
        'Content-Type': meeting.audioMimeType || 'audio/webm',
        'Content-Length': String(stat.size),
        'Accept-Ranges': 'bytes',
      },
    });
  } catch (err) {
    console.error(`[API] Error streaming audio for meeting ${id}:`, err);
    return c.json({ error: 'Failed to stream audio file' }, 500);
  }
});

function textField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === 'string' ? value.trim() : '';
}

function readJobOptions(body: Record<string, unknown>): JobOptions {
  const rawLang = textField(body, 'languagePreference') || textField(body, 'language');
  return {
    title: textField(body, 'title') || undefined,
    customPrompt: textField(body, 'customPrompt') || undefined,
    attendees: textField(body, 'attendees') || undefined,
    meetingGoal: textField(body, 'meetingGoal') || undefined,
    languagePreference: (['auto', 'en', 'vi', 'bilingual'].includes(rawLang)
      ? rawLang
      : 'auto') as JobOptions['languagePreference'],
  };
}

function publicJob(job: RecapJob) {
  const { id, status, error, fileName, options, createdAt, updatedAt } = job;
  return { id, status, error, title: options.title || fileName, createdAt, updatedAt };
}

/**
 * Trang bản mới gửi async=1: trả lời ngay rồi trang tự hỏi tiến độ.
 * Trang bản cũ còn mở chưa biết cách đó nên vẫn được đợi tới khi có biên bản.
 */
async function respondWithJob(c: Context, job: RecapJob, isAsync: boolean) {
  if (isAsync) return c.json({ success: true, job: publicJob(job) }, 202);
  const finished = await jobs.waitFor(job);
  if (finished.status !== 'done') {
    return c.json({ error: finished.error ?? 'Xử lý thất bại' }, 500);
  }
  return c.json({ success: true, meeting: await getMeeting(finished.id, finished.ownerId) });
}

/**
 * Upload a whole audio file in one request -> isolated to authenticated user
 */
app.post('/api/meetings/process', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Vui lòng đăng nhập Odoo để thực hiện ghi âm/xử lý cuộc họp.', needLogin: true }, 401);
  }

  try {
    const body = await c.req.parseBody();
    const file = body['audio'];
    if (!file || !(file instanceof File)) {
      return c.json({ error: 'No audio file provided or invalid file format' }, 400);
    }

    const ext = path.extname(file.name) || '.webm';
    if (!ALLOWED_AUDIO_EXTS.includes(ext.toLowerCase())) {
      return c.json({ error: `Unsupported audio extension: ${ext}` }, 400);
    }

    const meetingId = crypto.randomUUID();
    const audioFileName = buildAudioFileName(meetingId, file.name, ext);
    await initStorage(session.uid);
    await fs.writeFile(
      path.join(getUserDirs(session.uid).uploadsDir, audioFileName),
      Buffer.from(await file.arrayBuffer()),
    );

    const job = await jobs.create({
      id: meetingId,
      ownerId: session.uid,
      ownerEmail: session.email,
      fileName: file.name,
      audioFileName,
      options: readJobOptions(body),
    });
    return respondWithJob(c, job, body['async'] === '1');
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown processing error';
    console.error('[API] Processing error:', err);
    return c.json({ error: message }, 500);
  }
});

const ALLOWED_AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.webm', '.ogg', '.flac', '.aac', '.weba'];

function buildAudioFileName(meetingId: string, fileName: string, ext: string): string {
  const safeBaseName = path.basename(fileName, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${meetingId}-${safeBaseName}${ext}`;
}

/** Các lần ghép file đang chạy, để mảnh cuối gửi trùng không tạo ra hai biên bản. */
const assembling = new Map<string, Promise<RecapJob>>();

async function assembleUpload(
  session: UserSession,
  uploadId: string,
  totalChunks: number,
  fileName: string,
  options: JobOptions,
): Promise<RecapJob> {
  const dirs = getUserDirs(session.uid);
  const chunkDir = path.join(dirs.chunksDir, uploadId);
  const ext = path.extname(fileName) || '.mp3';
  const meetingId = crypto.randomUUID();
  const audioFileName = buildAudioFileName(meetingId, fileName, ext);

  console.log(`[UploadChunk] Assembling ${totalChunks} chunks into ${audioFileName}...`);
  const writeHandle = await fs.open(path.join(dirs.uploadsDir, audioFileName), 'w');
  try {
    for (let i = 0; i < totalChunks; i++) {
      await writeHandle.writeFile(await fs.readFile(path.join(chunkDir, `part_${i}`)));
    }
  } finally {
    await writeHandle.close();
  }

  const job = await jobs.create({
    id: meetingId,
    uploadId,
    ownerId: session.uid,
    ownerEmail: session.email,
    fileName,
    audioFileName,
    options,
  });
  // Chỉ xoá các mảnh khi việc đã được ghi nhận, để lỗi giữa chừng vẫn gửi lại được.
  await fs.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
  return job;
}

/**
 * Upload audio in chunks (bypassing Cloudflare 100MB body size limit).
 * Gửi lại cùng một mảnh bao nhiêu lần cũng an toàn: uploadId đã thành việc thì trả lại đúng việc đó.
 */
app.post('/api/meetings/upload-chunk', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Vui lòng đăng nhập Odoo để thực hiện ghi âm/xử lý cuộc họp.', needLogin: true }, 401);
  }

  try {
    const body = await c.req.parseBody();
    const uploadId = textField(body, 'uploadId');
    const chunkIndex = Number(body['chunkIndex']);
    const totalChunks = Number(body['totalChunks']);
    const fileName = textField(body, 'fileName') || 'meeting.mp3';
    const chunk = body['chunk'];
    const isAsync = body['async'] === '1';

    if (
      !/^[A-Za-z0-9-]{8,64}$/.test(uploadId) ||
      !Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks) ||
      totalChunks <= 0 || chunkIndex < 0 || chunkIndex >= totalChunks
    ) {
      return c.json({ error: 'Invalid chunk parameters' }, 400);
    }
    if (!ALLOWED_AUDIO_EXTS.includes((path.extname(fileName) || '.mp3').toLowerCase())) {
      return c.json({ error: `Unsupported audio extension: ${path.extname(fileName)}` }, 400);
    }

    const uploadKey = `${session.uid}/${uploadId}`;
    const existing = jobs.findByUpload(uploadId, session.uid) ?? (await assembling.get(uploadKey));
    if (existing) return respondWithJob(c, existing, isAsync);

    if (!chunk || !(chunk instanceof File)) {
      return c.json({ error: 'Missing or invalid audio chunk' }, 400);
    }

    await initStorage(session.uid);
    const chunkDir = path.join(getUserDirs(session.uid).chunksDir, uploadId);
    await fs.mkdir(chunkDir, { recursive: true });
    await fs.writeFile(path.join(chunkDir, `part_${chunkIndex}`), Buffer.from(await chunk.arrayBuffer()));

    // If more chunks are expected, respond with progress acknowledgment
    if (chunkIndex < totalChunks - 1) {
      return c.json({ success: true, uploadedChunk: chunkIndex, totalChunks, status: 'uploading' });
    }

    // All chunks received - verify every chunk exists
    for (let i = 0; i < totalChunks; i++) {
      const partStat = await fs.stat(path.join(chunkDir, `part_${i}`)).catch(() => null);
      if (!partStat || partStat.size === 0) {
        return c.json({ error: `Thiếu phân đoạn ${i + 1}/${totalChunks}. Vui lòng thử lại.` }, 400);
      }
    }

    let pending = assembling.get(uploadKey);
    if (!pending) {
      pending = assembleUpload(session, uploadId, totalChunks, fileName, readJobOptions(body));
      assembling.set(uploadKey, pending);
      pending.finally(() => assembling.delete(uploadKey)).catch(() => {});
    }
    return respondWithJob(c, await pending, isAsync);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown chunk upload error';
    console.error('[UploadChunk] Error:', err);
    return c.json({ error: message }, 500);
  }
});

/**
 * Tiến độ tạo biên bản
 */
app.get('/api/jobs', (c) => {
  const session = getSession(c);
  if (!session) return c.json({ error: 'Vui lòng đăng nhập tài khoản Odoo.', needLogin: true }, 401);
  return c.json({ jobs: jobs.listOpen(session.uid).map(publicJob) });
});

app.get('/api/jobs/:id', (c) => {
  const session = getSession(c);
  if (!session) return c.json({ error: 'Vui lòng đăng nhập tài khoản Odoo.', needLogin: true }, 401);
  const job = jobs.get(c.req.param('id'), session.uid);
  return job ? c.json({ job: publicJob(job) }) : c.json({ error: 'Không tìm thấy bản ghi đang xử lý.' }, 404);
});

app.post('/api/jobs/:id/:action{retry|dismiss}', async (c) => {
  const session = getSession(c);
  if (!session) return c.json({ error: 'Vui lòng đăng nhập tài khoản Odoo.', needLogin: true }, 401);
  const id = c.req.param('id');
  const job = c.req.param('action') === 'retry'
    ? await jobs.retry(id, session.uid)
    : await jobs.dismiss(id, session.uid);
  return job ? c.json({ job: publicJob(job) }) : c.json({ error: 'Không tìm thấy bản ghi đang xử lý.' }, 404);
});

/**
 * Toggle an action item checkbox
 */
app.post('/api/meetings/:id/action-items/:index/toggle', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const id = c.req.param('id');
  const index = Number(c.req.param('index'));

  if (Number.isNaN(index) || index < 0) {
    return c.json({ error: 'Invalid action item index' }, 400);
  }

  try {
    const updated = await toggleActionItem(id, index, session.uid);
    if (!updated) {
      return c.json({ error: 'Meeting or action item not found' }, 404);
    }
    return c.json({ success: true, meeting: updated });
  } catch (err) {
    console.error(`[API] Error toggling action item:`, err);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

/**
 * Push meeting action items directly to Odoo Project
 * Requires explicit human review disclaimer acceptance
 */
app.post('/api/meetings/:id/push-odoo', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Vui lòng đăng nhập Odoo để thực hiện.', needLogin: true }, 401);
  }

  const id = c.req.param('id');
  try {
    const body = await c.req.json().catch(() => ({}));
    const { disclaimerAccepted, projectName } = body;

    if (!disclaimerAccepted) {
      return c.json({
        error: 'Bạn phải xác nhận đã rà soát danh sách công việc và cam kết chịu trách nhiệm trước khi đẩy lên Odoo.',
      }, 400);
    }

    console.log(`[API] User ${session.name} (${session.email}) pushing meeting ${id} to Odoo...`);

    const projectRef = await pushMeetingToOdoo({
      meetingId: id,
      user: session,
      disclaimerAccepted: Boolean(disclaimerAccepted),
      projectName,
    });

    return c.json({
      success: true,
      project: projectRef,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Lỗi khởi tạo dự án Odoo';
    console.error('[API] Push Odoo error:', err);
    return c.json({ error: message }, 500);
  }
});

/**
 * Delete a meeting
 */
app.delete('/api/meetings/:id', async (c) => {
  const session = getSession(c);
  if (!session) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const id = c.req.param('id');
  try {
    const deleted = await deleteMeeting(id, session.uid);
    if (!deleted) {
      return c.json({ error: 'Meeting not found' }, 404);
    }
    return c.json({ success: true });
  } catch (err) {
    console.error(`[API] Failed to delete meeting ${id}:`, err);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// -------------------------------------------------------------
// Static Files & Web Interface
// -------------------------------------------------------------

app.use('/*', async (c, next) => {
  await next();
  const p = c.req.path;
  if (p === '/' || p.startsWith('/public') || p.endsWith('.html') || p.endsWith('.js')) {
    c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    c.header('Pragma', 'no-cache');
    c.header('Expires', '0');
  }
});

app.use('/public/*', serveStatic({ root: './' }));
app.use('/*', serveStatic({ root: './public', index: 'index.html' }));

// Start server
console.log(`🚀 Bon Meeting Recap Server starting on http://${config.host}:${config.port}`);

serve({
  fetch: app.fetch,
  port: config.port,
  hostname: config.host,
});
