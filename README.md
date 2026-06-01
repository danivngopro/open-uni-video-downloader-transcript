# OpenU Video Downloader

Automates OpenU SSO login, opens an Opal video collection item, captures the real JW Player media URL behind the browser `blob:` URL, and downloads it.

## Setup

```powershell
npm install
Copy-Item .env.example .env
```

Edit `.env`:

```dotenv
OPENU_USERNAME=your_username
OPENU_PASSWORD=your_password
OPENU_STUDENT_ID=123456789
OPENU_VIDEO_PAGE=<link to your course's videos page>
OPENU_PLAYLIST_TITLE=<title of your video - מפגש 1 לדוגמה>
```

Install `ffmpeg` if the captured video is HLS/DASH instead of a direct MP4. For HLS, the script downloads the playlist and segments with Node, then uses `ffmpeg` only to convert the local `.ts` file to `.mp4`. The script uses `ffmpeg` from `PATH`, or `FFMPEG_PATH` from `.env`.

## Run

Start the browser UI:

```powershell
npm run ui
```

Then open:

```text
http://localhost:5174
```

Keep the terminal running while you use the UI. If the browser says `Local UI server is not running`, start `npm run ui` again and refresh the page.

The UI lets you enter and save OpenU credentials, the Opal videos page, the playlist title, output filename, transcript language/model, and optional transcript start/end times. Values are saved into `.env`.

CLI download still works:

```powershell
npm run download
```

The browser is headless by default. If SSO requires manual verification, temporarily set:

```dotenv
HEADLESS=false
```

Downloaded files are saved under `downloads/` by default.

To download and then create a Whisper text transcript:

```powershell
npm run download-transcribe
```

## Test A Small Piece

For a quick verification run, download only the first 5 HLS segments:

```powershell
npm run test-download
```

This writes `downloads/openu-video-sample.mp4`. You can also choose a different count:

```powershell
node src/download-openu-video.js --test-segments=10 --output-file=sample.mp4
```

## Transcript

The script can run Whisper after the MP4 is downloaded. Configure it in `.env`:

```dotenv
TRANSCRIBE_AFTER_DOWNLOAD=true
WHISPER_PATH=whisper
WHISPER_MODEL=medium
WHISPER_LANGUAGE=he
WHISPER_CLIP_TIMESTAMPS=
```

Language options:

- `he` or `hebrew`
- `en` or `english`
- `auto`

Model options:

- `tiny`
- `base`
- `small`
- `medium`
- `large`, `large-v1`, `large-v2`, `large-v3`
- `turbo`

You can override these from the command line:

```powershell
node src/download-openu-video.js --transcribe --whisper-language=auto --whisper-model=small
```

To transcribe only part of a video, pass clip timestamps in seconds:

```powershell
node src/download-openu-video.js --skip-download --transcribe --clip-timestamps=6000,999999
```

In the UI you can type either seconds or `HH:MM:SS`, so `1:40:00` becomes `6000`.

To transcribe an already downloaded file without logging in or downloading again:

```powershell
npm run transcribe
```

That command uses `OUTPUT_DIR` and `OUTPUT_FILE` from `.env`, so with the default settings it transcribes `downloads/openu-video.mp4` and writes a `.txt` file next to it.

The first Whisper run for a model may download that model. For quick checks, use `--whisper-model=tiny` or `WHISPER_MODEL=tiny`.

## How Download Detection Works

The `<video>` element usually has a `blob:` URL, which is not directly downloadable. The script listens to browser network requests/responses while the JW Player video starts, and also asks the in-page JW Player instance for configured sources. It then chooses a captured media URL in this order:

1. Direct `.mp4`
2. HLS `.m3u8`
3. DASH `.mpd`

Direct MP4 is streamed to disk with the authenticated browser cookies. HLS is downloaded segment-by-segment with the same browser headers, then converted locally to MP4. DASH still uses `ffmpeg` directly.
