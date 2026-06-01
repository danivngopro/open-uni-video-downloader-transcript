const form = document.querySelector('#settingsForm');
const logOutput = document.querySelector('#logOutput');
const jobStatus = document.querySelector('#jobStatus');
const commandPreview = document.querySelector('#commandPreview');
const progressText = document.querySelector('#progressText');
const progressFill = document.querySelector('#progressFill');

const buttons = {
  save: document.querySelector('#saveButton'),
  download: document.querySelector('#downloadButton'),
  downloadTranscribe: document.querySelector('#downloadTranscribeButton'),
  transcribe: document.querySelector('#transcribeButton'),
  toggleLog: document.querySelector('#toggleLog'),
  cancel: document.querySelector('#cancelJob'),
  clear: document.querySelector('#clearLog')
};

let activeEvents = null;
let activeJobId = null;

loadConfig();

buttons.save.addEventListener('click', async () => {
  await api('/api/config', getPayload());
  appendLog('Settings saved to .env\n');
});

buttons.download.addEventListener('click', () => startJob('/api/download'));
buttons.downloadTranscribe.addEventListener('click', () => startJob('/api/download-transcribe'));
buttons.transcribe.addEventListener('click', () => startJob('/api/transcribe'));
buttons.clear.addEventListener('click', () => {
  logOutput.textContent = '';
});
buttons.toggleLog.addEventListener('click', () => {
  const isHidden = logOutput.hasAttribute('hidden');
  if (isHidden) {
    logOutput.removeAttribute('hidden');
    buttons.toggleLog.textContent = 'Hide command output';
    logOutput.scrollTop = logOutput.scrollHeight;
  } else {
    logOutput.setAttribute('hidden', '');
    buttons.toggleLog.textContent = 'Show command output';
  }
});
buttons.cancel.addEventListener('click', async () => {
  if (!activeJobId) return;
  await api(`/api/jobs/${activeJobId}/cancel`, {});
});

form.addEventListener('input', updateCommandPreview);
form.addEventListener('change', updateCommandPreview);

async function loadConfig() {
  let config;
  try {
    config = await api('/api/config');
  } catch (error) {
    setStatus('Offline');
    appendLog(`${error.message}\n`);
    return;
  }
  setValue('username', config.username);
  setValue('studentId', config.studentId);
  setValue('videoPage', config.videoPage);
  setValue('playlistTitle', config.playlistTitle);
  setValue('outputDir', config.outputDir);
  setValue('outputFile', config.outputFile);
  setValue('testSegments', config.testSegments);
  setValue('whisperModel', config.whisperModel);
  setValue('whisperLanguage', config.whisperLanguage);
  setValue('clipStart', config.clipStart);
  setValue('clipEnd', config.clipEnd);
  getField('headless').checked = Boolean(config.headless);

  const password = getField('password');
  password.placeholder = config.hasPassword ? 'Stored in .env' : '';
  updateCommandPreview();
}

async function startJob(endpoint) {
  setBusy(true);
  logOutput.textContent = '';
  setProgress(0, 'Starting job...');

  try {
    const { jobId } = await api(endpoint, getPayload());
    activeJobId = jobId;
    connectEvents(jobId);
  } catch (error) {
    appendLog(`Failed to start job: ${error.message}\n`);
    setBusy(false, 'Failed');
  }
}

function connectEvents(jobId) {
  if (activeEvents) activeEvents.close();
  activeEvents = new EventSource(`/api/jobs/${jobId}/events`);

  activeEvents.onmessage = (message) => {
    const event = JSON.parse(message.data);
    if (event.type === 'log') {
      updateProgressFromLog(event.text);
      appendLog(event.text);
    }
    if (event.type === 'status') {
      setStatus(event.status);
      if (event.status === 'completed' || event.status === 'failed') {
        if (event.status === 'completed') {
          setProgress(100, progressText.textContent === 'Starting job...' ? 'Completed' : null);
        } else {
          setProgress(null, 'Failed');
        }
        setBusy(false, event.status === 'completed' ? 'Completed' : 'Failed');
        activeEvents.close();
        activeJobId = null;
      }
      if (event.status === 'cancelled') {
        setProgress(null, 'Cancelled');
        setBusy(false, 'Cancelled');
        activeEvents.close();
        activeJobId = null;
      }
    }
  };

  activeEvents.onerror = () => {
    appendLog('Lost connection to job events.\n');
    setBusy(false, 'Disconnected');
    activeEvents.close();
  };
}

function getPayload() {
  return {
    username: getField('username').value,
    password: getField('password').value,
    studentId: getField('studentId').value,
    videoPage: getField('videoPage').value,
    playlistTitle: getField('playlistTitle').value,
    outputDir: getField('outputDir').value,
    outputFile: getField('outputFile').value,
    headless: getField('headless').checked,
    testSegments: getField('testSegments').value,
    whisperLanguage: getField('whisperLanguage').value,
    whisperModel: getField('whisperModel').value,
    clipStart: getField('clipStart').value,
    clipEnd: getField('clipEnd').value
  };
}

async function api(endpoint, body) {
  let response;
  try {
    response = await fetch(endpoint, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    });
  } catch {
    throw new Error('Local UI server is not running. Start it with: npm run ui');
  }

  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'Request failed');
  return data;
}

function updateCommandPreview() {
  const output = `${getField('outputDir').value || 'downloads'}\\${
    getField('outputFile').value || 'openu-video.mp4'
  }`;
  const model = getField('whisperModel').value || 'medium';
  const language = getField('whisperLanguage').value;
  const clip = buildClipTimestamps(getField('clipStart').value, getField('clipEnd').value);
  const languageArg = language === 'auto' ? '' : ` --language ${language}`;
  const clipArg = clip ? ` --clip_timestamps ${clip}` : '';

  commandPreview.value = `whisper ".\\${output}" --model ${model}${languageArg} --output_format txt${clipArg}`;
}

function buildClipTimestamps(start, end) {
  const startSeconds = parseTimestamp(start);
  const endSeconds = parseTimestamp(end);
  if (startSeconds == null && endSeconds == null) return '';
  return `${startSeconds ?? 0},${endSeconds ?? 999999}`;
}

function parseTimestamp(value) {
  const raw = value.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);

  const parts = raw.split(':').map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part) || part < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function setValue(name, value) {
  getField(name).value = value ?? '';
}

function getField(name) {
  return form.elements.namedItem(name);
}

function setBusy(isBusy, label) {
  for (const button of Object.values(buttons)) button.disabled = isBusy;
  buttons.clear.disabled = false;
  buttons.toggleLog.disabled = false;
  buttons.cancel.disabled = !isBusy;
  setStatus(label ?? (isBusy ? 'Running' : 'Idle'));
}

function setStatus(status) {
  jobStatus.textContent = capitalize(status);
  jobStatus.className = `status ${String(status).toLowerCase()}`;
}

function appendLog(text) {
  logOutput.textContent += text;
  logOutput.scrollTop = logOutput.scrollHeight;
}

function updateProgressFromLog(text) {
  const downloadMatch = text.match(/Download \[[^\]]+\]\s+(\d+)%\s+\((\d+)\/(\d+)\)/);
  if (downloadMatch) {
    setProgress(Number(downloadMatch[1]), `Downloading segments ${downloadMatch[2]}/${downloadMatch[3]}`);
    return;
  }

  const durationMatch = text.match(/Duration:\s+(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (durationMatch) {
    updateProgressFromLog.duration = toSeconds(durationMatch.slice(1));
    setProgress(0, `Converting to MP4: 0%`);
    return;
  }

  const timeMatches = [...text.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  const latestTime = timeMatches.at(-1);
  if (latestTime && updateProgressFromLog.duration) {
    const current = toSeconds(latestTime.slice(1));
    const percent = Math.min(100, Math.floor((current / updateProgressFromLog.duration) * 100));
    setProgress(percent, `Converting to MP4: ${percent}% (${latestTime[1]}:${latestTime[2]}:${latestTime[3]})`);
    return;
  }

  if (text.includes('Transcribing with Whisper')) {
    setProgress(0, 'Preparing Whisper model/audio...');
    return;
  }

  const whisperMatch = text.match(/Whisper progress\s+(\d+)%\s+\(([^)]+)\)/);
  if (whisperMatch) {
    setProgress(Number(whisperMatch[1]), `Transcribing with Whisper: ${whisperMatch[1]}% (${whisperMatch[2]})`);
    return;
  }

  const whisperBounds = text.match(/Whisper progress bounds start=(\d+(?:\.\d+)?) total=(\d+(?:\.\d+)?)/);
  if (whisperBounds) {
    updateProgressFromLog.whisperStart = Number(whisperBounds[1]);
    updateProgressFromLog.whisperTotal = Number(whisperBounds[2]);
    setProgress(0, 'Transcribing with Whisper: 0%');
    return;
  }

  const whisperTimestamp =
    text.match(/\[(\d+):(\d+)(?:\.(\d+))?\s+-->\s+(\d+):(\d+)(?:\.(\d+))?\]/) ??
    text.match(/\[(\d+):(\d+):(\d+(?:\.\d+)?)\s+-->\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/);
  if (whisperTimestamp && updateProgressFromLog.whisperTotal) {
    const endSeconds =
      whisperTimestamp[6] == null
        ? toSeconds(['0', whisperTimestamp[4], whisperTimestamp[5]])
        : whisperTimestamp[3]?.includes?.('.')
          ? toSeconds([whisperTimestamp[4], whisperTimestamp[5], whisperTimestamp[6]])
          : toSeconds(['0', whisperTimestamp[4], `${whisperTimestamp[5]}.${whisperTimestamp[6] ?? 0}`]);
    const relative = Math.max(0, endSeconds - (updateProgressFromLog.whisperStart ?? 0));
    const percent = Math.min(99, Math.floor((relative / updateProgressFromLog.whisperTotal) * 100));
    setProgress(percent, `Transcribing with Whisper: ${percent}% (${formatDuration(relative)}/${formatDuration(updateProgressFromLog.whisperTotal)})`);
    return;
  }

  if (text.includes('Saved video to:')) {
    setProgress(100, text.trim());
    return;
  }

  if (text.includes('Transcript saved next to:')) {
    setProgress(100, text.trim());
  }
}

function setProgress(percent, text) {
  if (text) progressText.textContent = capitalize(text);
  if (percent == null) return;
  progressFill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
}

function toSeconds(parts) {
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

function capitalize(value) {
  const text = String(value ?? 'Idle');
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}
