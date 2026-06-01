import 'dotenv/config';
import { chromium } from 'playwright';
import { createWriteStream, mkdirSync } from 'node:fs';
import { access, rm } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import readline from 'node:readline';

const LOGIN_URL =
  'https://sso.apps.openu.ac.il/login?T_PLACE=https://sheilta.apps.openu.ac.il/pls/dmyopt2/sheilta.main';

const env = {
  username: process.env.OPENU_USERNAME,
  password: process.env.OPENU_PASSWORD,
  studentId: process.env.OPENU_STUDENT_ID,
  videoPage:
    process.env.OPENU_VIDEO_PAGE ??
    'https://opal.openu.ac.il/mod/ouilvideocollection/view.php?id=6932663&quicklinks=1',
  playlistTitle: repairMojibake(
    process.env.OPENU_PLAYLIST_TITLE ?? '\u05de\u05e4\u05d2\u05e9 \u05de\u05e1\u05e4\u05e8 2'
  ),
  outputDir: process.env.OUTPUT_DIR ?? 'downloads',
  outputFile: getArgValue('output-file') ?? process.env.OUTPUT_FILE ?? 'openu-video.mp4',
  headless: parseBoolean(process.env.HEADLESS, true),
  slowMo: Number(process.env.SLOW_MO_MS ?? 0),
  captureTimeoutMs: Number(process.env.MEDIA_CAPTURE_TIMEOUT_MS ?? 45_000),
  ffmpegPath: process.env.FFMPEG_PATH ?? 'ffmpeg',
  ffprobePath: process.env.FFPROBE_PATH ?? 'ffprobe',
  whisperPath: process.env.WHISPER_PATH ?? 'whisper',
  transcribe: hasArg('transcribe') || parseBoolean(process.env.TRANSCRIBE_AFTER_DOWNLOAD, false),
  skipDownload: hasArg('skip-download'),
  whisperModel: getArgValue('whisper-model') ?? process.env.WHISPER_MODEL ?? 'medium',
  whisperLanguage: getArgValue('whisper-language') ?? process.env.WHISPER_LANGUAGE ?? 'auto',
  whisperClipTimestamps:
    getArgValue('clip-timestamps') ?? process.env.WHISPER_CLIP_TIMESTAMPS ?? '',
  testSegments: getArgValue('test-segments') ?? process.env.TEST_SEGMENTS
};

const MEDIA_EXTENSIONS = [
  '.m3u8',
  '.mp4',
  '.mpd',
  '.ism/manifest',
  'manifest(format=mpd',
  'manifest(format=m3u8'
];

main().catch((error) => {
  console.error(`\nFailed: ${error.message}`);
  process.exitCode = 1;
});

async function main() {
  validateEnv();

  mkdirSync(env.outputDir, { recursive: true });
  const outputPath = path.resolve(env.outputDir, env.outputFile);

  if (!env.skipDownload) {
    const browser = await chromium.launch({
      headless: env.headless,
      slowMo: env.slowMo
    });

    try {
      const context = await browser.newContext({
        acceptDownloads: true,
        locale: 'he-IL'
      });
      const page = await context.newPage();

      const mediaCandidates = [];
      attachMediaCapture(page, mediaCandidates);

      await login(page);
      await page.goto(env.videoPage, { waitUntil: 'domcontentloaded' });
      await clickPlaylistItem(page, env.playlistTitle);

      const media = await findPlayableMedia(page, mediaCandidates);
      console.log(`Selected media URL: ${media.url}`);
      console.log(`Detected media type: ${media.type}`);

      const cookies = await context.cookies(media.url);
      const userAgent = await page.evaluate(() => navigator.userAgent);
      const referer = page.url();

      if (media.type === 'mp4') {
        await downloadDirectMp4({
          url: media.url,
          outputPath,
          cookies,
          userAgent,
          referer
        });
      } else if (media.type === 'hls') {
        await downloadHlsNatively({
          url: media.url,
          outputPath,
          cookies,
          userAgent,
          referer
        });
      } else if (media.type === 'dash') {
        await downloadWithFfmpeg({
          url: media.url,
          outputPath,
          cookies,
          userAgent,
          referer,
          mediaType: media.type
        });
      } else {
        throw new Error(`Unsupported media URL type for ${media.url}`);
      }

      console.log(`Saved video to: ${outputPath}`);
    } finally {
      await browser.close();
    }
  }

  if (env.transcribe) {
    await transcribeWithWhisper(outputPath);
  }
}

function validateEnv() {
  env.whisperModel = normalizeWhisperModel(env.whisperModel);
  env.whisperLanguage = normalizeWhisperLanguage(env.whisperLanguage);
  env.testSegments = parseOptionalPositiveInteger(env.testSegments);

  const missing = [
    ['OPENU_USERNAME', env.username],
    ['OPENU_PASSWORD', env.password],
    ['OPENU_STUDENT_ID', env.studentId]
  ].filter(([, value]) => !value && !env.skipDownload);

  if (missing.length > 0) {
    throw new Error(
      `Missing required .env values: ${missing.map(([name]) => name).join(', ')}`
    );
  }

  if (!env.skipDownload && !/^\d{9}$/.test(env.studentId)) {
    throw new Error('OPENU_STUDENT_ID must be exactly 9 digits.');
  }

  if (env.testSegments) {
    console.log(`Test mode enabled: downloading first ${env.testSegments} HLS segments only.`);
  }

  if (env.skipDownload && !env.transcribe) {
    throw new Error('--skip-download only makes sense with --transcribe.');
  }
}

async function login(page) {
  console.log('Opening OpenU SSO login...');
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded' });

  await page.locator('#p_user').fill(env.username);
  await page.locator('#p_sisma').fill(env.password);
  await page.locator('#p_mis_student').fill(env.studentId);

  const loginPageUrl = page.url();
  await page.locator('input[type="submit"]').click();
  await page
    .waitForURL((url) => url.href !== loginPageUrl, { timeout: 30_000 })
    .catch(() => undefined);

  await page.waitForLoadState('networkidle').catch(() => undefined);
  console.log('Login submitted.');
}

async function clickPlaylistItem(page, title) {
  console.log(`Opening playlist item: ${title}`);
  const item = page
    .locator('.ovc_playlist_title, .pl_title, [title]')
    .filter({ hasText: title })
    .first();

  try {
  await item.waitFor({ state: 'visible', timeout: 30_000 });
  } catch (error) {
    await writePageDiagnostics(page, 'playlist-not-found');
    throw error;
  }
  await item.click();

  await page
    .locator('video.jw-video, video')
    .first()
    .waitFor({ state: 'attached', timeout: 10_000 })
    .catch(() => undefined);

  await page.evaluate(() => {
    const video = document.querySelector('video');
    if (video) void video.play().catch(() => undefined);
  });
}

function attachMediaCapture(page, mediaCandidates) {
  page.on('request', (req) => {
    collectMediaCandidate(mediaCandidates, req.url(), 'request');
  });

  page.on('response', (res) => {
    const contentType = (res.headers()['content-type'] ?? '').toLowerCase();
    collectMediaCandidate(mediaCandidates, res.url(), `response:${contentType}`);
  });
}

async function findPlayableMedia(page, mediaCandidates) {
  const deadline = Date.now() + env.captureTimeoutMs;

  while (Date.now() < deadline) {
    const fromJwPlayer = await extractFromJwPlayer(page);
    for (const url of fromJwPlayer) {
      collectMediaCandidate(mediaCandidates, url, 'jwplayer');
    }

    const selected = selectBestMediaCandidate(mediaCandidates);
    if (selected) return selected;

    await page.waitForTimeout(1_000);
  }

  const seen = mediaCandidates.map((candidate) => `- ${candidate.url}`).join('\n');
  throw new Error(
    `Could not find an MP4/HLS/DASH media URL. Captured candidates:\n${seen || '(none)'}`
  );
}

async function extractFromJwPlayer(page) {
  return page.evaluate(() => {
    const urls = [];
    const add = (value) => {
      if (typeof value === 'string' && !value.startsWith('blob:')) urls.push(value);
    };

    const readSources = (item) => {
      if (!item) return;
      add(item.file);
      for (const source of item.sources ?? []) add(source.file);
    };

    const jw = window.jwplayer;
    if (typeof jw === 'function') {
      try {
        const player = jw();
        for (const item of player.getPlaylist?.() ?? []) readSources(item);
        readSources(player.getConfig?.()?.playlist?.[0]);
      } catch {
        // The network capture path below still handles the normal JW Player case.
      }
    }

    for (const script of document.querySelectorAll('script')) {
      const text = script.textContent ?? '';
      for (const match of text.matchAll(/https?:\\?\/\\?\/[^"'\\\s]+?(?:m3u8|mp4|mpd)[^"'\\\s]*/gi)) {
        add(match[0].replaceAll('\\/', '/'));
      }
    }

    return [...new Set(urls)];
  });
}

function collectMediaCandidate(mediaCandidates, rawUrl, source) {
  if (!rawUrl || rawUrl.startsWith('blob:')) return;

  const url = normalizeEscapedUrl(rawUrl);
  const type = classifyMediaUrl(url);
  if (type === 'unknown') return;

  if (mediaCandidates.some((candidate) => candidate.url === url)) return;

  mediaCandidates.push({ url, type, source, createdAt: Date.now() });
  console.log(`Captured ${type} candidate from ${source}: ${url}`);
}

function selectBestMediaCandidate(mediaCandidates) {
  const usable = mediaCandidates.filter((candidate) =>
    ['mp4', 'hls', 'dash'].includes(candidate.type)
  );

  return (
    usable.find((candidate) => candidate.type === 'mp4') ??
    usable.find((candidate) => candidate.type === 'hls') ??
    usable.find((candidate) => candidate.type === 'dash') ??
    null
  );
}

function classifyMediaUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'unknown';
  }

  const pathAndSearch = `${parsed.pathname}${parsed.search}`.toLowerCase();
  const pathOnly = parsed.pathname.toLowerCase();

  if (pathOnly.endsWith('.mp4') || pathOnly.includes('.mp4/')) return 'mp4';
  if (
    pathOnly.endsWith('.m3u8') ||
    pathOnly.includes('.m3u8/') ||
    pathAndSearch.includes('manifest(format=m3u8')
  ) {
    return 'hls';
  }
  if (
    pathOnly.endsWith('.mpd') ||
    pathOnly.includes('.mpd/') ||
    pathAndSearch.includes('manifest(format=mpd')
  ) {
    return 'dash';
  }
  return 'unknown';
}

async function downloadDirectMp4({ url, outputPath, cookies, userAgent, referer }) {
  console.log('Downloading direct MP4...');
  const response = await fetch(url, {
    headers: buildRequestHeaders({ cookies, userAgent, referer })
  });

  if (!response.ok) {
    throw new Error(`MP4 request failed: HTTP ${response.status} ${response.statusText}`);
  }

  await new Promise((resolve, reject) => {
    const file = createWriteStream(outputPath);
    const body = Readable.fromWeb(response.body);
    file.on('error', reject);
    file.on('finish', resolve);
    body.on('error', reject);
    body.pipe(file);
  });
}

async function writePageDiagnostics(page, name) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const basePath = path.resolve(env.outputDir, `${stamp}-${name}`);

  await page.screenshot({ path: `${basePath}.png`, fullPage: true }).catch(() => undefined);
  console.error(`Current URL: ${page.url()}`);
  console.error(`Page title: ${await page.title().catch(() => '(unknown)')}`);
  console.error(`Saved diagnostic screenshot: ${basePath}.png`);
}

async function downloadWithFfmpeg({
  url,
  outputPath,
  cookies,
  userAgent,
  referer,
  mediaType
}) {
  await assertCommandAvailable(env.ffmpegPath);
  console.log(`Downloading ${mediaType.toUpperCase()} stream with ffmpeg...`);

  const headerLines = Object.entries(
    buildRequestHeaders({ cookies, userAgent, referer, forFfmpeg: true })
  )
    .map(([key, value]) => `${key}: ${value}`)
    .join('\r\n');

  const args = [
    '-loglevel',
    'info',
    '-y',
    '-headers',
    `${headerLines}\r\n`,
    '-i',
    url,
    '-c',
    'copy',
    outputPath
  ];

  await run(env.ffmpegPath, args);
}

async function downloadHlsNatively({ url, outputPath, cookies, userAgent, referer }) {
  console.log('Downloading HLS playlist and segments with Node...');
  const headers = buildRequestHeaders({ cookies, userAgent, referer });
  const variant = await resolveHlsVariant(url, headers);
  const playlistText = await fetchText(variant.url, headers);
  let segmentUrls = parseHlsMediaPlaylist(playlistText, variant.url);

  if (segmentUrls.length === 0) {
    throw new Error('HLS media playlist did not contain any downloadable segments.');
  }

  if (env.testSegments) {
    segmentUrls = segmentUrls.slice(0, env.testSegments);
  }

  const tempTsPath = `${outputPath}.part.ts`;
  await downloadSegmentsToTs(segmentUrls, tempTsPath, headers);
  await convertTsToMp4(tempTsPath, outputPath);
  await rm(tempTsPath, { force: true }).catch(() => undefined);
}

async function resolveHlsVariant(url, headers) {
  const playlistText = await fetchText(url, headers);
  const lines = playlistText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const variants = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;

    const nextLine = lines[index + 1];
    if (!nextLine || nextLine.startsWith('#')) continue;

    const bandwidth = Number(line.match(/BANDWIDTH=(\d+)/i)?.[1] ?? 0);
    variants.push({
      bandwidth,
      url: new URL(nextLine, url).href
    });
  }

  if (variants.length === 0) {
    return { url, bandwidth: 0 };
  }

  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  console.log(`Selected HLS variant: ${variants[0].url}`);
  return variants[0];
}

function parseHlsMediaPlaylist(playlistText, playlistUrl) {
  if (/#EXT-X-KEY/i.test(playlistText)) {
    throw new Error('Encrypted HLS playlists are not supported by this script.');
  }

  if (/#EXT-X-MAP/i.test(playlistText)) {
    throw new Error('Fragmented MP4 HLS playlists are not supported by the TS concat path.');
  }

  return playlistText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => new URL(line, playlistUrl).href);
}

async function downloadSegmentsToTs(segmentUrls, tempTsPath, headers) {
  console.log(`Downloading ${segmentUrls.length} HLS segments...`);
  const file = createWriteStream(tempTsPath);
  const progress = createProgressReporter(segmentUrls.length);

  try {
    for (let index = 0; index < segmentUrls.length; index += 1) {
      const segmentUrl = segmentUrls[index];
      const response = await fetch(segmentUrl, { headers });

      if (!response.ok) {
        throw new Error(
          `Segment ${index + 1}/${segmentUrls.length} failed: HTTP ${response.status} ${response.statusText}`
        );
      }

      const chunk = Buffer.from(await response.arrayBuffer());
      if (!file.write(chunk)) await once(file, 'drain');

      progress.update(index + 1);
    }
  } finally {
    progress.finish();
    file.end();
    await once(file, 'finish').catch(() => undefined);
  }
}

async function convertTsToMp4(tempTsPath, outputPath) {
  await assertCommandAvailable(env.ffmpegPath);
  console.log('Converting local TS file to MP4...');

  const argsWithBitstreamFilter = [
    '-loglevel',
    'info',
    '-y',
    '-i',
    tempTsPath,
    '-c',
    'copy',
    '-bsf:a',
    'aac_adtstoasc',
    outputPath
  ];

  try {
    await run(env.ffmpegPath, argsWithBitstreamFilter);
  } catch (error) {
    console.log('Retrying MP4 conversion without AAC bitstream filter...');
    await run(env.ffmpegPath, ['-loglevel', 'info', '-y', '-i', tempTsPath, '-c', 'copy', outputPath]);
  }
}

async function fetchText(url, headers) {
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`Playlist request failed: HTTP ${response.status} ${response.statusText}`);
  }

  return response.text();
}

async function transcribeWithWhisper(inputPath) {
  await access(inputPath).catch(() => {
    throw new Error(`Cannot find MP4 to transcribe: ${inputPath}`);
  });
  const mediaDuration = await getMediaDurationSeconds(inputPath).catch(() => null);
  const effectiveClipTimestamps = normalizeClipTimestamps(env.whisperClipTimestamps, mediaDuration);
  const progress = getWhisperProgressBounds(mediaDuration, effectiveClipTimestamps);
  console.log(
    `Transcribing with Whisper model=${env.whisperModel}, language=${env.whisperLanguage}...`
  );

  const args = [
    inputPath,
    '--model',
    env.whisperModel,
    '--output_format',
    'txt',
    '--output_dir',
    path.dirname(inputPath)
  ];

  if (env.whisperLanguage !== 'auto') {
    args.push('--language', env.whisperLanguage);
  }

  if (effectiveClipTimestamps) {
    console.log(`Using Whisper clip timestamps: ${effectiveClipTimestamps}`);
    args.push('--clip_timestamps', effectiveClipTimestamps);
  }

  if (progress.totalSeconds) {
    console.log(
      `Whisper progress bounds start=${progress.clipStart} total=${Math.ceil(progress.totalSeconds)}`
    );
  }

  await run(env.whisperPath, args);
  console.log(`Transcript saved next to: ${inputPath}`);
}

function getWhisperProgressBounds(duration, clipTimestamps) {
  const clip = parseClipTimestamps(clipTimestamps);
  const start = clip?.start ?? 0;
  const end = clip?.end && clip.end < 999999 ? clip.end : duration;
  const total = end ? Math.max(1, end - start) : duration;

  return {
    clipStart: start,
    totalSeconds: total
  };
}

function normalizeClipTimestamps(value, duration) {
  const clip = parseClipTimestamps(value);
  if (!clip) return '';

  const start = Math.max(0, clip.start ?? 0);
  let end = clip.end;
  if (!end || end >= 999999) end = duration;
  if (!end) return String(start);
  return `${formatClipSecond(start)},${formatClipSecond(Math.max(start + 1, end))}`;
}

function formatClipSecond(value) {
  return Number(value.toFixed(3)).toString();
}

function parseClipTimestamps(value) {
  if (!value) return null;
  const [start, end] = value.split(',').map((part) => Number(part.trim()));
  return {
    start: Number.isFinite(start) ? start : 0,
    end: Number.isFinite(end) ? end : null
  };
}

async function getMediaDurationSeconds(inputPath) {
  const ffprobeOutput = await runCapture(env.ffprobePath, [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    inputPath
  ], { timeoutMs: 10_000 }).catch(() => '');
  const ffprobeDuration = Number(ffprobeOutput.trim());
  if (Number.isFinite(ffprobeDuration) && ffprobeDuration > 0) return ffprobeDuration;

  const output = await runCapture(env.ffmpegPath, ['-i', inputPath], { timeoutMs: 10_000 });
  const match = output.match(/Duration:\s+(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return null;
  return timestampPartsToSeconds(match.slice(1));
}

function runWhisperWithProgress(command, args, progress) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
        PYTHONUNBUFFERED: process.env.PYTHONUNBUFFERED ?? '1'
      }
    });
    const reporter = createWhisperProgressReporter(progress);
    const cleanupSignals = ['SIGINT', 'SIGTERM'];
    const stopChild = () => {
      if (!child.killed) child.kill();
    };
    for (const signal of cleanupSignals) {
      process.once(signal, stopChild);
    }

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      process.stdout.write(text);
      reporter.ingest(text);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      process.stderr.write(text);
      reporter.ingest(text);
    });
    child.on('error', (error) => {
      reject(new Error(`${command} failed to start: ${error.message}`));
    });
    child.on('exit', (code) => {
      for (const signal of cleanupSignals) {
        process.removeListener(signal, stopChild);
      }
      if (code === 0) {
        reporter.finish();
        resolve();
      } else {
        reject(new Error(`${command} exited with code ${code}`));
      }
    });
  });
}

function createWhisperProgressReporter({ clipStart, totalSeconds }) {
  let lastPercent = -1;

  return {
    ingest(text) {
      if (!totalSeconds) return;

      const matches = [
        ...text.matchAll(/\[(\d+):(\d+)(?:\.(\d+))?\s+-->\s+(\d+):(\d+)(?:\.(\d+))?\]/g),
        ...text.matchAll(/\[(\d+):(\d+):(\d+(?:\.\d+)?)\s+-->\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/g)
      ];
      const latest = matches.at(-1);
      if (!latest) return;

      const endSeconds =
        latest.length === 7 && latest[3]?.includes?.('.')
          ? timestampPartsToSeconds([latest[4], latest[5], latest[6]])
          : latest.length === 7
            ? timestampPartsToSeconds(['0', latest[4], `${latest[5]}.${latest[6] ?? 0}`])
            : 0;
      const relativeEnd = endSeconds > clipStart ? endSeconds - clipStart : endSeconds;
      const percent = Math.min(99, Math.max(0, Math.floor((relativeEnd / totalSeconds) * 100)));

      if (percent !== lastPercent) {
        lastPercent = percent;
        console.log(`Whisper progress ${percent}% (${formatDuration(relativeEnd)}/${formatDuration(totalSeconds)})`);
      }
    },
    finish() {
      if (totalSeconds) console.log(`Whisper progress 100% (${formatDuration(totalSeconds)}/${formatDuration(totalSeconds)})`);
    }
  };
}

function timestampPartsToSeconds(parts) {
  const [hours, minutes, seconds] = parts.map(Number);
  return hours * 3600 + minutes * 60 + seconds;
}

function formatDuration(totalSeconds) {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function normalizeWhisperModel(value) {
  const aliases = {
    meduim: 'medium',
    med: 'medium'
  };
  const model = aliases[value.toLowerCase()] ?? value.toLowerCase();
  const allowed = new Set([
    'tiny',
    'base',
    'small',
    'medium',
    'large',
    'large-v1',
    'large-v2',
    'large-v3',
    'turbo'
  ]);

  if (!allowed.has(model)) {
    throw new Error(
      `Invalid Whisper model "${value}". Use tiny, base, small, medium, large, large-v2, large-v3, or turbo.`
    );
  }

  return model;
}

function normalizeWhisperLanguage(value) {
  const language = value.toLowerCase();
  const aliases = {
    auto: 'auto',
    hebrew: 'he',
    he: 'he',
    english: 'en',
    en: 'en'
  };
  const normalized = aliases[language];

  if (!normalized) {
    throw new Error('Invalid Whisper language. Use auto, hebrew, he, english, or en.');
  }

  return normalized;
}

function buildRequestHeaders({ cookies, userAgent, referer }) {
  const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  const headers = {
    'User-Agent': userAgent,
    Referer: referer,
    Origin: new URL(referer).origin
  };

  if (cookieHeader) headers.Cookie = cookieHeader;
  return headers;
}

async function assertCommandAvailable(command, probeArgs = ['-version']) {
  try {
    await access(command);
    return;
  } catch {
    // Fall through. PATH-based commands such as "ffmpeg" are checked by spawning below.
  }

  await new Promise((resolve, reject) => {
    const child = spawn(command, probeArgs, { stdio: 'ignore' });
    child.on('error', () => reject(new Error(`${command} was not found.`)));
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exists but did not run successfully.`));
    });
  });
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: 'inherit',
      env: {
        ...process.env,
        PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
        PYTHONUNBUFFERED: process.env.PYTHONUNBUFFERED ?? '1'
      }
    });
    child.on('error', (error) => {
      reject(new Error(`${command} failed to start: ${error.message}`));
    });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with code ${code}`));
    });
  });
}

function runCapture(command, args, { timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
        PYTHONUNBUFFERED: process.env.PYTHONUNBUFFERED ?? '1'
      }
    });
    let output = '';
    const timer =
      timeoutMs == null
        ? null
        : setTimeout(() => {
            child.kill();
            reject(new Error(`${command} timed out after ${timeoutMs}ms`));
          }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      reject(new Error(`${command} failed to start: ${error.message}`));
    });
    child.on('exit', () => {
      if (timer) clearTimeout(timer);
      resolve(output);
    });
  });
}

function normalizeEscapedUrl(rawUrl) {
  return rawUrl.replaceAll('\\/', '/').replaceAll('&amp;', '&');
}

function parseBoolean(value, fallback) {
  if (value == null || value === '') return fallback;
  return ['1', 'true', 'yes', 'y'].includes(value.toLowerCase());
}

function repairMojibake(value) {
  if (!/[\u00d7\u00e2]/.test(value)) return value;
  try {
    return Buffer.from(value, 'latin1').toString('utf8');
  } catch {
    return value;
  }
}

function parseOptionalPositiveInteger(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, got: ${value}`);
  }
  return parsed;
}

function getArgValue(name) {
  const prefix = `--${name}=`;
  const value = process.argv.find((arg) => arg.startsWith(prefix));
  return value ? value.slice(prefix.length) : null;
}

function hasArg(name) {
  return process.argv.includes(`--${name}`);
}

function createProgressReporter(total) {
  let lastPercent = -1;

  return {
    update(completed) {
      const percent = Math.floor((completed / total) * 100);
      if (percent === lastPercent && completed !== total) return;

      lastPercent = percent;
      const barWidth = 28;
      const filled = Math.round((completed / total) * barWidth);
      const bar = `${'#'.repeat(filled)}${'.'.repeat(barWidth - filled)}`;
      const line = `Download [${bar}] ${String(percent).padStart(3)}% (${completed}/${total})`;

      if (process.stdout.isTTY) {
        readline.clearLine(process.stdout, 0);
        readline.cursorTo(process.stdout, 0);
        process.stdout.write(line);
      } else {
        console.log(line);
      }
    },
    finish() {
      if (process.stdout.isTTY) process.stdout.write('\n');
    }
  };
}
