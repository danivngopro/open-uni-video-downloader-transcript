import 'dotenv/config';
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const envPath = path.join(rootDir, '.env');
const port = Number(process.env.UI_PORT ?? 5174);

const jobs = new Map();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === '/api/config') {
      return sendJson(res, await readPublicConfig());
    }

    if (req.method === 'POST' && url.pathname === '/api/config') {
      const body = await readJson(req);
      await saveConfig(body, { preservePassword: true });
      return sendJson(res, await readPublicConfig());
    }

    if (req.method === 'POST' && url.pathname === '/api/download') {
      const body = await readJson(req);
      await saveConfig(body, { preservePassword: true });
      const job = startJob('download', ['src/download-openu-video.js'], body);
      return sendJson(res, { jobId: job.id });
    }

    if (req.method === 'POST' && url.pathname === '/api/download-transcribe') {
      const body = await readJson(req);
      await saveConfig(body, { preservePassword: true });
      const job = startJob('download-transcribe', ['src/download-openu-video.js', '--transcribe'], body);
      return sendJson(res, { jobId: job.id });
    }

    if (req.method === 'POST' && url.pathname === '/api/transcribe') {
      const body = await readJson(req);
      await saveConfig(body, { preservePassword: true });
      const job = startJob(
        'transcribe',
        ['src/download-openu-video.js', '--skip-download', '--transcribe'],
        body
      );
      return sendJson(res, { jobId: job.id });
    }

    const eventMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/events$/);
    if (req.method === 'GET' && eventMatch) {
      return streamJobEvents(req, res, eventMatch[1]);
    }

    const cancelMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      return cancelJob(res, cancelMatch[1]);
    }

    return serveStatic(res, url.pathname);
  } catch (error) {
    sendJson(res, { error: error.message }, 500);
  }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Close the existing UI server or set UI_PORT.`);
    process.exit(1);
  }

  throw error;
});

server.listen(port, () => {
  console.log(`OpenU downloader UI: http://localhost:${port}`);
});

async function readPublicConfig() {
  const env = await readEnvFile();
  return {
    username: env.OPENU_USERNAME ?? '',
    hasPassword: Boolean(env.OPENU_PASSWORD),
    studentId: env.OPENU_STUDENT_ID ?? '',
    videoPage: env.OPENU_VIDEO_PAGE ?? '',
    playlistTitle: repairMojibake(env.OPENU_PLAYLIST_TITLE ?? ''),
    outputDir: env.OUTPUT_DIR ?? 'downloads',
    outputFile: env.OUTPUT_FILE ?? 'openu-video.mp4',
    headless: parseBoolean(env.HEADLESS, true),
    whisperModel: env.WHISPER_MODEL ?? 'medium',
    whisperLanguage: env.WHISPER_LANGUAGE ?? 'he',
    clipStart: env.TRANSCRIPT_START ?? '',
    clipEnd: env.TRANSCRIPT_END ?? '',
    testSegments: env.TEST_SEGMENTS ?? ''
  };
}

async function saveConfig(input, { preservePassword }) {
  const current = await readEnvFile();
  const next = {
    ...current,
    OPENU_USERNAME: stringValue(input.username),
    OPENU_PASSWORD:
      stringValue(input.password) || (preservePassword ? current.OPENU_PASSWORD ?? '' : ''),
    OPENU_STUDENT_ID: stringValue(input.studentId),
    OPENU_VIDEO_PAGE: stringValue(input.videoPage),
    OPENU_PLAYLIST_TITLE: repairMojibake(stringValue(input.playlistTitle)),
    OUTPUT_DIR: stringValue(input.outputDir) || 'downloads',
    OUTPUT_FILE: stringValue(input.outputFile) || 'openu-video.mp4',
    HEADLESS: String(Boolean(input.headless)),
    WHISPER_MODEL: stringValue(input.whisperModel) || 'medium',
    WHISPER_LANGUAGE: stringValue(input.whisperLanguage) || 'he',
    TRANSCRIPT_START: stringValue(input.clipStart),
    TRANSCRIPT_END: stringValue(input.clipEnd),
    WHISPER_CLIP_TIMESTAMPS: buildClipTimestamps(input.clipStart, input.clipEnd),
    TEST_SEGMENTS: stringValue(input.testSegments),
    TRANSCRIBE_AFTER_DOWNLOAD: 'false',
    WHISPER_PATH: current.WHISPER_PATH ?? 'whisper',
    FFMPEG_PATH: current.FFMPEG_PATH ?? 'ffmpeg'
  };

  await writeEnvFile(next);
  Object.assign(process.env, next);
}

function startJob(type, args, input) {
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const env = {
    ...process.env,
    OPENU_USERNAME: stringValue(input.username),
    OPENU_PASSWORD: stringValue(input.password) || process.env.OPENU_PASSWORD || '',
    OPENU_STUDENT_ID: stringValue(input.studentId),
    OPENU_VIDEO_PAGE: stringValue(input.videoPage),
    OPENU_PLAYLIST_TITLE: repairMojibake(stringValue(input.playlistTitle)),
    OUTPUT_DIR: stringValue(input.outputDir) || 'downloads',
    OUTPUT_FILE: stringValue(input.outputFile) || 'openu-video.mp4',
    HEADLESS: String(Boolean(input.headless)),
    WHISPER_MODEL: stringValue(input.whisperModel) || 'medium',
    WHISPER_LANGUAGE: stringValue(input.whisperLanguage) || 'he',
    WHISPER_CLIP_TIMESTAMPS: buildClipTimestamps(input.clipStart, input.clipEnd),
    TEST_SEGMENTS: stringValue(input.testSegments),
    PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
    PYTHONUNBUFFERED: process.env.PYTHONUNBUFFERED ?? '1'
  };

  const job = {
    id,
    type,
    status: 'running',
    startedAt: new Date().toISOString(),
    logs: [],
    clients: new Set(),
    code: null,
    child: null
  };
  jobs.set(id, job);

  emitJob(job, { type: 'status', status: job.status, jobType: type });

  const child = spawn(process.execPath, args, {
    cwd: rootDir,
    env,
    shell: false
  });
  job.child = child;

  child.stdout.on('data', (chunk) => emitText(job, chunk));
  child.stderr.on('data', (chunk) => emitText(job, chunk));
  child.on('error', (error) => {
    job.status = 'failed';
    emitJob(job, { type: 'log', text: `${error.message}\n` });
    emitJob(job, { type: 'status', status: job.status });
  });
  child.on('exit', (code) => {
    job.code = code;
    if (job.status === 'cancelled') {
      emitJob(job, { type: 'status', status: job.status, code });
      return;
    }

    job.status = code === 0 ? 'completed' : 'failed';
    emitJob(job, { type: 'status', status: job.status, code });
  });

  return job;
}

function cancelJob(res, jobId) {
  const job = jobs.get(jobId);
  if (!job) return sendJson(res, { error: 'Job not found' }, 404);

  if (job.status !== 'running') {
    return sendJson(res, { status: job.status });
  }

  job.status = 'cancelled';
  emitJob(job, { type: 'log', text: 'Cancellation requested.\n' });
  killProcessTree(job.child?.pid);
  emitJob(job, { type: 'status', status: job.status });
  return sendJson(res, { status: job.status });
}

function killProcessTree(pid) {
  if (!pid) return;
  const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true
  });
  child.on('error', () => undefined);
}

function emitText(job, chunk) {
  const text = chunk.toString();
  job.logs.push(text);
  emitJob(job, { type: 'log', text });
}

function emitJob(job, event) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of job.clients) client.write(payload);
}

function streamJobEvents(req, res, jobId) {
  const job = jobs.get(jobId);
  if (!job) return sendJson(res, { error: 'Job not found' }, 404);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });

  job.clients.add(res);
  res.write(`data: ${JSON.stringify({ type: 'status', status: job.status, jobType: job.type })}\n\n`);
  for (const text of job.logs) {
    res.write(`data: ${JSON.stringify({ type: 'log', text })}\n\n`);
  }

  req.on('close', () => job.clients.delete(res));
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

async function readEnvFile() {
  const result = {};
  let text = '';
  try {
    text = await readFile(envPath, 'utf8');
  } catch {
    return result;
  }

  for (const line of text.split(/\r?\n/)) {
    if (!line || line.trimStart().startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index === -1) continue;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    result[key] = value;
  }

  return result;
}

async function writeEnvFile(values) {
  const orderedKeys = [
    'OPENU_USERNAME',
    'OPENU_PASSWORD',
    'OPENU_STUDENT_ID',
    'OPENU_VIDEO_PAGE',
    'OPENU_PLAYLIST_TITLE',
    'OUTPUT_DIR',
    'OUTPUT_FILE',
    'HEADLESS',
    'SLOW_MO_MS',
    'MEDIA_CAPTURE_TIMEOUT_MS',
    'FFMPEG_PATH',
    'TRANSCRIBE_AFTER_DOWNLOAD',
    'WHISPER_PATH',
    'WHISPER_MODEL',
    'WHISPER_LANGUAGE',
    'WHISPER_CLIP_TIMESTAMPS',
    'TRANSCRIPT_START',
    'TRANSCRIPT_END',
    'TEST_SEGMENTS'
  ];

  const lines = [];
  for (const key of orderedKeys) {
    if (values[key] == null) continue;
    lines.push(`${key}=${values[key]}`);
  }

  await writeFile(envPath, `${lines.join('\n')}\n`, 'utf8');
}

async function serveStatic(res, pathname) {
  const requested = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(publicDir, requested));

  if (!filePath.startsWith(publicDir)) {
    return sendText(res, 'Not found', 404);
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) return sendText(res, 'Not found', 404);
  } catch {
    return sendText(res, 'Not found', 404);
  }

  const type = contentType(filePath);
  const stream = createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) sendText(res, 'File read error', 500);
    else res.destroy();
  });
  res.writeHead(200, { 'Content-Type': type });
  stream.pipe(res);
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function sendText(res, text, status = 200) {
  res.writeHead(status, { 'Content-Type': 'text/plain' });
  res.end(text);
}

function contentType(filePath) {
  const ext = path.extname(filePath);
  if (ext === '.html') return 'text/html; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.js') return 'application/javascript; charset=utf-8';
  return 'application/octet-stream';
}

function buildClipTimestamps(start, end) {
  const startSeconds = parseTimestamp(start);
  const endSeconds = parseTimestamp(end);

  if (startSeconds == null && endSeconds == null) return '';
  return `${startSeconds ?? 0},${endSeconds ?? 999999}`;
}

function parseTimestamp(value) {
  const raw = stringValue(value);
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);

  const parts = raw.split(':').map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part) || part < 0)) {
    throw new Error(`Invalid timestamp: ${value}`);
  }

  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  throw new Error(`Invalid timestamp: ${value}`);
}

function parseBoolean(value, fallback) {
  if (value == null || value === '') return fallback;
  return ['1', 'true', 'yes', 'y'].includes(value.toLowerCase());
}

function stringValue(value) {
  return value == null ? '' : String(value).trim();
}

function repairMojibake(value) {
  if (!/[\u00d7\u00e2]/.test(value)) return value;
  try {
    return Buffer.from(value, 'latin1').toString('utf8');
  } catch {
    return value;
  }
}
