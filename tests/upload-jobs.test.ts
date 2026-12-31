import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Chạy server thật trong thư mục tạm, chỉ thay AI bằng một bridge giả.
process.env.SESSION_SECRET = 'test-secret';
const { signSessionToken } = await import('../src/services/odoo.js');

const repo = path.resolve(import.meta.dirname, '..');
const cookie = (uid: number) =>
  `bon_session=${signSessionToken({ uid, name: 'Test', email: `u${uid}@test`, issuedAt: Date.now() })}`;

let dir = '';
let base = '';
let server: ChildProcess;
let bridge: http.Server;
let bridgePort = 0;
let bridgeCalls = 0;
let answer: 'ok' | 'fail' | 'hang' = 'ok';

const recap = {
  title: 'Họp thử', language: 'vi', executiveSummary: 'Tóm tắt', decisions: [], actionItems: [], topics: [],
};

async function startServer(): Promise<void> {
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  server = spawn(
    process.execPath,
    ['--import', pathToFileURL(path.join(repo, 'node_modules/tsx/dist/loader.mjs')).href, path.join(repo, 'src/index.ts')],
    {
      cwd: dir,
      stdio: 'ignore',
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        SESSION_SECRET: 'test-secret',
        AGY_BRIDGE_URL: `http://127.0.0.1:${bridgePort}/v1/agy`,
        AGY_BRIDGE_TOKEN: 'x'.repeat(40),
        AGY_HOST_DATA_DIR: path.join(dir, 'data'),
        AGY_MAX_ATTEMPTS: '1',
      },
    },
  );
  await until(async () => (await fetch(`${base}/api/health`).catch(() => null))?.ok ?? false);
}

async function stopServer(): Promise<void> {
  const closed = new Promise((resolve) => server.once('exit', resolve));
  server.kill('SIGKILL');
  await closed;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Quá thời gian chờ');
}

function sendChunk(uploadId: string, index: number, parts: string[], extra: Record<string, string> = { async: '1' }) {
  const form = new FormData();
  form.append('uploadId', uploadId);
  form.append('chunkIndex', String(index));
  form.append('totalChunks', String(parts.length));
  form.append('fileName', 'hop.webm');
  for (const [key, value] of Object.entries(extra)) form.append(key, value);
  form.append('chunk', new Blob([parts[index]!]), 'hop.webm');
  return fetch(`${base}/api/meetings/upload-chunk`, { method: 'POST', body: form, headers: { cookie: cookie(7) } });
}

async function api(url: string, init: RequestInit = {}, uid = 7) {
  const res = await fetch(base + url, { ...init, headers: { cookie: cookie(uid) } });
  return { status: res.status, body: (await res.json()) as any };
}

const jobStatus = async (id: string) => (await api(`/api/jobs/${id}`)).body.job?.status;
const meetingCount = async () => (await api('/api/meetings')).body.meetings.length as number;

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recap-test-'));
  bridge = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      bridgeCalls += 1;
      if (answer === 'hang') return;
      res.statusCode = answer === 'ok' ? 200 : 502;
      res.end(JSON.stringify(answer === 'ok'
        ? { output: JSON.stringify({ status: 'SUCCESS', structured_output: recap }) }
        : { error: 'AI hỏng' }));
    });
  });
  await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  bridgePort = (bridge.address() as AddressInfo).port;
  await startServer();
});

after(async () => {
  await stopServer();
  bridge.closeAllConnections();
  bridge.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('trả lời ngay khi nhận đủ file, gửi trùng mảnh cuối không tạo hai biên bản', async () => {
  answer = 'hang';
  const parts = ['một-', 'hai-', 'ba'];
  for (const i of [0, 1]) assert.equal((await sendChunk('upload-aaaa', i, parts)).status, 200);
  const replies = await Promise.all([sendChunk('upload-aaaa', 2, parts), sendChunk('upload-aaaa', 2, parts)]);
  assert.deepEqual(replies.map((r) => r.status), [202, 202]);
  const ids = await Promise.all(replies.map(async (r) => ((await r.json()) as any).job.id as string));
  const again = ((await (await sendChunk('upload-aaaa', 2, parts)).json()) as any).job.id;
  assert.equal(new Set([...ids, again]).size, 1);

  const uploads = await fs.readdir(path.join(dir, 'data/users/7/uploads'));
  assert.equal(uploads.length, 1);
  assert.equal(await fs.readFile(path.join(dir, 'data/users/7/uploads', uploads[0]!), 'utf-8'), 'một-hai-ba');
  assert.deepEqual(await fs.readdir(path.join(dir, 'data/users/7/chunks')), []);

  // Server chết lúc AI đang làm: bật lại thì tự làm tiếp tới khi có biên bản.
  await until(async () => (await jobStatus(ids[0]!)) === 'processing');
  await stopServer();
  answer = 'ok';
  await startServer();
  await until(async () => (await jobStatus(ids[0]!)) === 'done');
  assert.equal((await api(`/api/meetings/${ids[0]}`)).body.meeting.title, 'Họp thử');
  assert.equal(await meetingCount(), 1);
  assert.deepEqual((await api('/api/jobs')).body.jobs, []);
});

test('AI lỗi: giữ file, thử lại được mà không gửi lại, người khác không thấy', async () => {
  answer = 'fail';
  const { job } = (await (await sendChunk('upload-bbbb', 0, ['x'], { async: '1', title: 'Tên riêng' })).json()) as any;
  await until(async () => (await jobStatus(job.id)) === 'error');
  assert.equal((await api('/api/jobs')).body.jobs[0].title, 'Tên riêng');

  assert.equal((await api(`/api/jobs/${job.id}`, {}, 8)).status, 404);
  assert.equal((await api(`/api/jobs/${job.id}/retry`, { method: 'POST' }, 8)).status, 404);
  assert.deepEqual((await api('/api/jobs', {}, 8)).body.jobs, []);

  answer = 'ok';
  const calls = bridgeCalls;
  await Promise.all([1, 2].map(() => api(`/api/jobs/${job.id}/retry`, { method: 'POST' })));
  await until(async () => (await jobStatus(job.id)) === 'done');
  assert.equal(bridgeCalls - calls, 1, 'bấm hai lần chỉ chạy một lần');
  assert.equal((await api(`/api/meetings/${job.id}`)).body.meeting.title, 'Tên riêng');
});

test('ẩn việc lỗi thì không hiện nữa nhưng vẫn giữ file âm thanh', async () => {
  answer = 'fail';
  const { job } = (await (await sendChunk('upload-cccc', 0, ['y'])).json()) as any;
  await until(async () => (await jobStatus(job.id)) === 'error');
  await api(`/api/jobs/${job.id}/dismiss`, { method: 'POST' });
  assert.deepEqual((await api('/api/jobs')).body.jobs, []);
  const uploads = await fs.readdir(path.join(dir, 'data/users/7/uploads'));
  assert.ok(uploads.some((file) => file.startsWith(job.id)));
});

test('trang bản cũ (không gửi async) vẫn nhận biên bản như trước', async () => {
  answer = 'ok';
  const chunked = await sendChunk('upload-dddd', 0, ['z'], {});
  assert.equal(chunked.status, 200);
  assert.equal(((await chunked.json()) as any).meeting.title, 'Họp thử');

  const form = new FormData();
  form.append('audio', new Blob(['abc']), 'ghi.webm');
  const whole = await fetch(`${base}/api/meetings/process`, { method: 'POST', body: form, headers: { cookie: cookie(7) } });
  assert.equal(((await whole.json()) as any).meeting.title, 'Họp thử');
});

test('từ chối uploadId lạ, thiếu mảnh, file không phải âm thanh, chưa đăng nhập', async () => {
  assert.equal((await sendChunk('../../../evil', 0, ['x'])).status, 400);
  assert.equal((await sendChunk('upload-eeee', 1, ['x', 'y'])).status, 400);
  assert.equal((await sendChunk('upload-ffff', 0, ['x'], { async: '1', fileName: 'x.exe' })).status, 400);
  assert.equal((await fetch(`${base}/api/jobs`)).status, 401);
});
