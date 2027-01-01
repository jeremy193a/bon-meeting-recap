import fs from 'node:fs/promises';
import path from 'node:path';
import type { MeetingRecapData, MeetingRecord } from '../types.js';
import type { CompressResult } from './audio.js';
import type { AnalyzeRecordingOptions } from './long-audio.js';

/**
 * Hàng đợi tạo biên bản chạy ngầm.
 *
 * Họp dài cần 4–13 phút để AI xử lý, trong khi Cloudflare cắt request sau khoảng 100 giây, nên
 * request tải lên chỉ nhận file rồi trả lời ngay. Mỗi việc được ghi ra đĩa: server khởi động lại
 * thì làm tiếp, AI lỗi thì thử lại được mà không phải tải file lên lần nữa.
 */
export type JobStatus = 'queued' | 'processing' | 'done' | 'error' | 'dismissed';

export interface JobOptions {
  title?: string;
  customPrompt?: string;
  attendees?: string;
  meetingGoal?: string;
  languagePreference: 'auto' | 'en' | 'vi' | 'bilingual';
}

export interface RecapJob {
  /** Trùng với id của biên bản sẽ tạo ra. */
  id: string;
  uploadId?: string;
  ownerId: number;
  ownerEmail: string;
  fileName: string;
  audioFileName: string;
  audioMimeType?: string;
  compressed: boolean;
  options: JobOptions;
  status: JobStatus;
  error?: string;
  runs: number;
  createdAt: string;
  updatedAt: string;
}

export type NewJob = Pick<
  RecapJob,
  'id' | 'uploadId' | 'ownerId' | 'ownerEmail' | 'fileName' | 'audioFileName' | 'options'
>;

export interface JobDeps {
  usersDir: string;
  compress: (inputPath: string) => Promise<CompressResult>;
  analyze: (options: AnalyzeRecordingOptions) => Promise<MeetingRecapData>;
  save: (record: MeetingRecord, userId: number) => Promise<void>;
  concurrency?: number;
}

const MAX_RUNS = 3;
const KEEP_FINISHED_MS = 7 * 24 * 60 * 60 * 1000;

function isFinished(status: JobStatus): boolean {
  return status === 'done' || status === 'error' || status === 'dismissed';
}

export class JobManager {
  private readonly jobs = new Map<string, RecapJob>();
  private readonly waiting: string[] = [];
  private readonly listeners = new Map<string, Array<(job: RecapJob) => void>>();
  private running = 0;

  constructor(private readonly deps: JobDeps) {}

  /** Nạp lại các việc từ đĩa và làm tiếp việc còn dở khi server vừa khởi động. */
  async resume(): Promise<void> {
    const users = await fs.readdir(this.deps.usersDir).catch(() => [] as string[]);
    for (const user of users) {
      const dir = path.join(this.deps.usersDir, user, 'jobs');
      const files = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.json'));
      for (const file of files) {
        try {
          const job = JSON.parse(await fs.readFile(path.join(dir, file), 'utf-8')) as RecapJob;
          const age = Date.now() - new Date(job.updatedAt).getTime();
          if ((job.status === 'done' || job.status === 'dismissed') && age > KEEP_FINISHED_MS) {
            await fs.unlink(path.join(dir, file));
            continue;
          }
          this.jobs.set(job.id, job);
        } catch (err) {
          console.error(`[Jobs] Cannot read job file ${user}/${file}:`, err);
        }
      }
    }

    const pending = [...this.jobs.values()]
      .filter((job) => !isFinished(job.status))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const job of pending) {
      const saved = await fs.stat(this.userPath(job, 'meetings', `${job.id}.json`)).catch(() => null);
      if (saved) {
        await this.update(job, { status: 'done' });
      } else if (job.runs >= MAX_RUNS) {
        await this.update(job, { status: 'error', error: 'Xử lý bị gián đoạn nhiều lần. Bấm "Thử lại" để làm lại.' });
      } else {
        console.log(`[Jobs] Resuming ${job.id} (run ${job.runs + 1})`);
        await this.enqueue(job);
      }
    }
  }

  async create(input: NewJob): Promise<RecapJob> {
    const now = new Date().toISOString();
    const job: RecapJob = { ...input, compressed: false, status: 'queued', runs: 0, createdAt: now, updatedAt: now };
    await this.persist(job); // ghi được ra đĩa rồi mới báo đã nhận
    this.jobs.set(job.id, job);
    await this.enqueue(job);
    return job;
  }

  get(id: string, ownerId: number): RecapJob | null {
    const job = this.jobs.get(id);
    return job && job.ownerId === ownerId ? job : null;
  }

  findByUpload(uploadId: string, ownerId: number): RecapJob | null {
    for (const job of this.jobs.values()) {
      if (job.uploadId === uploadId && job.ownerId === ownerId) return job;
    }
    return null;
  }

  /** Việc người dùng cần thấy: đang chờ, đang làm hoặc bị lỗi. */
  listOpen(ownerId: number): RecapJob[] {
    return [...this.jobs.values()]
      .filter((job) => job.ownerId === ownerId && job.status !== 'done' && job.status !== 'dismissed')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async retry(id: string, ownerId: number): Promise<RecapJob | null> {
    const job = this.get(id, ownerId);
    if (!job) return null;
    if (job.status === 'error') {
      job.runs = 0;
      await this.enqueue(job);
    }
    return job;
  }

  /** Ẩn một việc lỗi khỏi màn hình. File âm thanh vẫn giữ trên server. */
  async dismiss(id: string, ownerId: number): Promise<RecapJob | null> {
    const job = this.get(id, ownerId);
    if (job?.status === 'error') {
      await this.update(job, { status: 'dismissed' });
      await this.removeWorkDir(job);
    }
    return job;
  }

  /** Đợi tới khi việc kết thúc, dành cho trang bản cũ còn mở chưa biết hỏi tiến độ. */
  waitFor(job: RecapJob): Promise<RecapJob> {
    if (isFinished(job.status)) return Promise.resolve(job);
    return new Promise((resolve) => {
      this.listeners.set(job.id, [...(this.listeners.get(job.id) ?? []), resolve]);
    });
  }

  private userPath(job: RecapJob, ...parts: string[]): string {
    return path.join(this.deps.usersDir, String(job.ownerId), ...parts);
  }

  /** Nơi giữ các đoạn đã nghe xong; việc lỗi vẫn giữ lại để "Thử lại" không phải nghe từ đầu. */
  private workDir(job: RecapJob): string {
    return this.userPath(job, 'segments', job.id);
  }

  private async removeWorkDir(job: RecapJob): Promise<void> {
    await fs.rm(this.workDir(job), { recursive: true, force: true })
      .catch((err) => console.warn(`[Jobs] Cannot clean segments of ${job.id}:`, err));
  }

  private async persist(job: RecapJob): Promise<void> {
    const file = this.userPath(job, 'jobs', `${job.id}.json`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(`${file}.tmp`, JSON.stringify(job, null, 2), 'utf-8');
    await fs.rename(`${file}.tmp`, file);
  }

  private async update(job: RecapJob, patch: Partial<RecapJob>): Promise<void> {
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    await this.persist(job).catch((err) => console.error(`[Jobs] Cannot persist ${job.id}:`, err));
    if (isFinished(job.status)) {
      const listeners = this.listeners.get(job.id) ?? [];
      this.listeners.delete(job.id);
      for (const listener of listeners) listener(job);
    }
  }

  private async enqueue(job: RecapJob): Promise<void> {
    job.error = undefined;
    // Đổi trạng thái trước khi chờ ghi đĩa để hai lần bấm "Thử lại" không xếp hàng hai lần.
    job.status = 'queued';
    this.waiting.push(job.id);
    await this.update(job, {});
    this.pump();
  }

  private pump(): void {
    while (this.running < (this.deps.concurrency ?? 3)) {
      const id = this.waiting.shift();
      const job = id ? this.jobs.get(id) : undefined;
      if (!id) return;
      if (!job) continue;
      this.running += 1;
      void this.run(job).finally(() => {
        this.running -= 1;
        this.pump();
      });
    }
  }

  private async run(job: RecapJob): Promise<void> {
    try {
      await this.update(job, { status: 'processing', runs: job.runs + 1 });

      if (!job.compressed) {
        const result = await this.deps.compress(await this.locateAudio(job));
        await this.update(job, {
          audioFileName: path.basename(result.audioPath),
          audioMimeType: result.mimeType,
          compressed: true,
        });
      }
      const audioPath = await this.locateAudio(job);

      const { title, customPrompt, attendees, meetingGoal, languagePreference } = job.options;
      const recap = await this.deps.analyze({
        filePath: audioPath,
        mimeType: job.audioMimeType ?? 'audio/mp3',
        displayName: job.fileName,
        customPrompt,
        attendees,
        meetingGoal,
        languagePreference,
        workDir: this.workDir(job),
      });

      await this.deps.save(
        {
          id: job.id,
          title: title || recap.title || job.fileName,
          createdAt: new Date().toISOString(),
          ownerId: job.ownerId,
          ownerEmail: job.ownerEmail,
          audioFileName: job.audioFileName,
          audioMimeType: job.audioMimeType,
          recap,
        },
        job.ownerId,
      );
      await this.update(job, { status: 'done' });
      await this.removeWorkDir(job);
      console.log(`[Jobs] ${job.id} done`);
    } catch (err) {
      console.error(`[Jobs] ${job.id} failed:`, err);
      await this.update(job, { status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Server có thể chết giữa lúc nén: file gốc đã bị xoá nhưng tên mới chưa kịp ghi lại,
   * nên không thấy tên đã lưu thì tìm theo id của việc.
   */
  private async locateAudio(job: RecapJob): Promise<string> {
    const known = this.userPath(job, 'uploads', job.audioFileName);
    if (await fs.stat(known).catch(() => null)) return known;
    const files = await fs.readdir(this.userPath(job, 'uploads')).catch(() => [] as string[]);
    const match = files.find((file) => file.startsWith(`${job.id}-`));
    if (!match) throw new Error('Không tìm thấy file âm thanh trên máy chủ.');
    return this.userPath(job, 'uploads', match);
  }
}
