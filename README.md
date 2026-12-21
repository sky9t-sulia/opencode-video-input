# opencode-video-input

An OpenCode V2 plugin that lets **video attachments reach models served over Chat Completions or Responses**, such as a local
vLLM, SGLang or other OpenAI-compatible server running a video-capable model (Qwen-VL, Qwen4, …). It also gives the agent
tools to **record a web page or the screen and watch the video**.

OpenCode 2.x replaces every video with this note unless the model is served over Google's APIs:

```text
ERROR: Cannot read "clip.mp4" (this model does not support video input). Inform the user.
```

That happens even when the model lists `video` as an input, although OpenCode's own Chat and Responses encoders can carry
video ([anomalyco/opencode#69773](https://github.com/anomalyco/opencode/issues/69773); fix PRs are open). This plugin works
around that gate until OpenCode lifts it. Once it does, remove the plugin and nothing else changes.

The model gets the real video in the conversation, not a text description written by a second model and not a pile of
screenshots. This covers videos you attach and videos the agent opens itself with the `read` tool.

## Tools: record motion, then watch it

The plugin also gives the agent tools that record video. Each returns an mp4 that goes straight to the model, so the agent can
judge motion: direction, speed, timing, smoothness, physics, how an animation or transition plays.

They are for motion only. To check how something looks (a scene, layout, colors, text, whether a page loaded), the agent should
take a screenshot, and the tool descriptions say so. Every `record_*` tool also requires `motion`, the movement the agent wants
to judge; if it cannot name one, it is told to take a screenshot instead. For that the plugin adds `screenshot_page` and
`screenshot_screen`, as easy for the agent to reach as the recorders.

`screenshot_page` uses a headless browser: one call, the same size every time, and it works in the terminal too. OpenCode's own
browser screenshot (`tools.browser.screenshot`) exists only in OpenCode Desktop. The agent is told to use that one when the page
is already open in the built-in browser, or needs its login or state.

| Tool | Records | Needs |
|---|---|---|
| `record_page` (on by default) | A web page (URL or local `.html` file) in a headless browser. Returns the page's console errors and uncaught exceptions too. `script` runs JavaScript in the page before recording, for example to click or move the camera. | Chrome, Chromium or Edge, plus ffmpeg |
| `record_tab` (on by default) | A tab of OpenCode Desktop's built-in browser, as it is now, with whatever the agent or the person clicked or typed in it. It calls OpenCode's own browser tools, so the browser permissions you set apply. Fewer frames per second than `record_page` (see Limits). | OpenCode Desktop, ffmpeg |
| `record_screen` (opt-in: `"recordScreen": true`) | The real screen, or a region of it in screen pixels: desktop apps, games, native windows. | ffmpeg; on GNOME Wayland also `python3-gi` |
| `screenshot_page` (on when `recordPage` is) | Not a video: one still image of a web page (URL or local `.html` file) in a headless browser, the viewport or the full page. Returns the console errors too, and takes `script` like `record_page`. | Chrome, Chromium or Edge |
| `screenshot_screen` (on when `recordScreen` is) | Not a video: one still image of the real screen, or a region of it. The default way to check how a game, an editor or a desktop app looks. | ffmpeg; on Wayland see below |
| `watch_video` (on by default) | Not a recorder: watches a video file on disk, whole or from `start` to `end` seconds. For a video the person attached, a game's or engine's own recording, a render. | ffmpeg only to cut a part |

`record_screen` and `screenshot_screen` capture whatever is on screen at that moment, so they are off unless you turn them on.
`recordScreen` turns on both; `screenshotScreen` sets the screenshot alone.

### The model chooses how to watch

Every video tool above takes `mode`, which the agent picks for what it needs to see:

- `motion` (the default): many frames at a lower resolution, for direction, speed, timing and smoothness.
- `detail`: fewer frames at a higher resolution, for small moving things and for text inside the video.

The plugin puts the mode next to the video's URL (`{"type": "video_url", "video_url": {"url": …, "mode": "detail"}}`, or on
the `input_video` part). Strata reads it: motion is 12 frames a second at up to 640×360, detail is 4 frames a second at up
to 1280×720. A server that does not know the field may ignore it. A video the person attaches goes with the server's
default; the agent can watch it again in the other mode, or only a part of it, with `watch_video`.

Screen capture backends:

| System | Backend | Tested |
|---|---|---|
| Linux, GNOME on Wayland | GNOME Shell's screencast service | yes (GNOME 51) |
| Linux, X11 | ffmpeg `x11grab` | not yet |
| Linux, other Wayland desktops | `wf-recorder` | not yet |
| macOS | ffmpeg `avfoundation` (grant Screen Recording to the app running OpenCode) | not yet |
| Windows | ffmpeg `gdigrab` | yes — full screen and a region (Windows 11, ffmpeg 9.1) |

`screenshot_screen` takes one frame from the same ffmpeg grabber (X11, macOS, Windows). On Wayland it uses `grim` (Sway,
Hyprland and other wlroots desktops) or `spectacle` (KDE); on GNOME it takes the last frame of a one-second screencast.

Game engines: any game window works with `record_screen`. Godot can also record a scene itself without dropping frames
(`godot --write-movie clip.avi --fixed-fps 30 --quit-after 120`). The agent can run that and open the file with
`watch_video` (or `read`); the plugin passes the video on.

In a test, the agent got a 2D page where a ball rolled right but spun backwards, with only the prompt "check that the
animation looks right and fix anything that's wrong". It called `record_page` by itself, found the backwards spin in the
video, fixed it, and recorded again to confirm the fix (Qwen4-35B-A3B through a local server).

## How it works

1. Session `context` hook (runs before OpenCode's media gate): each video part becomes a short text marker. The video is kept
   in memory. The stored conversation is not changed. OpenCode Desktop on Linux attaches an `.mp4` as
   `application/octet-stream` and sends only its path (``Attached file: `/home/me/clip.mp4` ``). The plugin reads such a
   file from disk and carries it like an attached video. Only absolute paths are read: a path on the desktop machine that
   the OpenCode server cannot reach is skipped.
2. Session `http.request` hook (runs after OpenCode builds the provider request): each marker becomes a native video part
   again: `{"type":"video_url","video_url":{"url":"data:video/mp4;base64,…"}}` on Chat Completions,
   `{"type":"input_video","video_url":…}` on Responses. A video returned by a tool goes into a user message right after the
   tool results, because tool messages cannot hold media on Chat Completions.

The swap runs again on every request, so a session never stores a part the provider might reject later.

## Requirements

- OpenCode 2.6 or later (V2 plugins).
- A server that accepts `video_url` parts in `/v1/chat/completions` (or `input_video` on `/v1/responses`). Most servers
  that accept only images reject video with a 400.
- The model must declare video input in your config. In OpenCode V2 that is `capabilities.input`. The V1 key `modalities`
  is not read for this.

## Install

Add the plugin and declare video on the model in `opencode.json(c)`:

```jsonc
{
  "plugins": ["opencode-video-input"],
  "provider": {
    "local": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "http://127.0.0.1:8000/v1" },
      "models": {
        "my-video-model": {
          "attachment": true,
          "capabilities": { "input": ["text", "image", "video"] }
        }
      }
    }
  }
}
```

OpenCode installs npm plugins itself at startup. For a local checkout, use
`{ "package": "file:///absolute/path/to/opencode-video-input" }`.

## Options

```jsonc
"plugins": [{ "package": "opencode-video-input", "options": { "providers": ["local"], "debug": true } }]
```

| Option | Default | Meaning |
|---|---|---|
| `providers` | every provider | Only touch these provider IDs. |
| `excludeProviders` | none | Never touch these provider IDs. Providers whose package is Google's are always skipped, because their APIs carry video already. |
| `force` | `false` | Also apply when the model does not declare video input. |
| `maxBytes` | 200 MiB | Largest inline video, in base64 characters. Larger videos are left to OpenCode. |
| `debug` | `false` | Write a log of what the plugin does. OpenCode runs plugins in its background server, whose output you do not see. |
| `logFile` | `opencode-video-input.log` in the temp folder | Where `debug` writes. |
| `recordPage` | `true` | Add the `record_page` tool. |
| `recordScreen` | `false` | Add the `record_screen` tool. |
| `screenshotPage` | same as `recordPage` | Add the `screenshot_page` tool. |
| `screenshotScreen` | same as `recordScreen` | Add the `screenshot_screen` tool. |
| `recordTab` | `true` | Add the `record_tab` tool. |
| `watchVideo` | `true` | Add the `watch_video` tool. |
| `maxSeconds` | `15` | Longest recording one tool call may ask for. |
| `browser` | found on PATH or in the usual install folders (also `CHROME_PATH`) | Browser for `record_page`. |
| `browserArgs` | none | Extra browser switches, for example GPU flags. |
| `ffmpeg` | found on PATH | ffmpeg executable. |

On Windows, installing ffmpeg after OpenCode started leaves the background service's PATH stale, so automatic ffmpeg
discovery misses it until the service restarts. Pass `ffmpeg` explicitly, or restart, in that case.

## Tested

All tests were on OpenCode 2.6.6 (Linux), with a local OpenAI-compatible server (Strata) serving Qwen4-35B-A3B with video
input. The server cut each video into frame pairs itself.

- Attached video (`opencode run -f clip.mp4 …`): the video reached the model as native video in 4 of 4 runs.
- Video opened by the agent with `read`: the video reached the model and it answered from it.
- `record_page` with Chrome 159: the agent used it unprompted on a buggy 2D canvas animation, found the bug in the video,
  fixed it, and recorded again to confirm the fix. A 3-second recording took about 4 seconds.
- `record_screen` on GNOME 51 (Wayland): full screen and a region, recorded and encoded.
- OpenCode Desktop 2.6.6: an `.mp4` attached in the app (which sends only its path) reached the model, which described it
  with no tools allowed. `record_tab` recorded the built-in browser's tab (3 s, 40 screenshots, 13 per second), and the
  model found from the video that a rolling ball spun the wrong way.
- Modes: a 6 s 1080p clip with a box moving left and a 16 px code in a corner, asked with no word about modes. The agent
  watched it with `watch_video` in `motion`, then again in `detail`, then recorded a 4× zoom of the corner in `detail`,
  and gave both the code and the motion right. On Strata the same clip is 8,232 prompt tokens in motion (72 frames at
  640×360) and 10,680 in detail (24 frames at 1280×720).
- Chat Completions only. The Responses path is covered by unit tests, not by a live run.

Windows 11, OpenCode 2.6.4 (x64), ffmpeg 9.1 from winget, model served by Strata on a separate Linux host:

- `record_page` end to end: Chrome found in `Program Files` without a PATH entry, headless recording, h264 1280×720 at
  30 fps, and the mp4 reaching the model as real video (verified by watching it) in 3 of 3 runs, twice deterministic.
- `record_screen` backend: full-screen `gdigrab` recorded and encoded (2560×1600 at 30 fps), frames verified as real
  desktop content.
- `screenshot_screen` and `record_screen`, full screen and a region, called directly rather than by a model in OpenCode. A
  screenshot took about 0.3 s.

Tool choice, Windows 11, OpenCode 2.6.6 in the terminal, Qwen4-35B-A3B on Strata, prompts that name no tool: asked how a page or
the screen looks, the agent recorded a video in 4 of 4 runs on 0.2.4 and took only screenshots in 7 of 7 on 0.2.5. Asked whether
a ball rolls the right way, it recorded and found the backwards spin in every run on both. Not yet tried in OpenCode Desktop,
where the built-in browser is available.

`screenshot_screen` on Linux: only the choice of program and its arguments was checked (X11, GNOME, KDE and wlroots, with
stand-in capture programs), not yet a capture on a real desktop.

What the model makes of a video is up to the model and the server's sampling. For example, a 6-spoke wheel turning backwards
was caught in one direct API test and missed in two OpenCode runs, while a bird flying backwards was caught every time.

## Limits

- The video travels base64-encoded in each request, so long or high-resolution videos make large requests. Trim or downscale
  them first, or let the server sample frames.
- OpenCode still counts the marker as text, so its token estimate for the request is low by the size of the video.
- This works around a deliberate OpenCode check. If a provider rejects the video, that request fails with the provider's
  error, but the stored session stays as it was.
- `record_tab` works only in a session that is open in OpenCode Desktop; elsewhere it says the browser is not attached.
  OpenCode's browser tools offer screenshots but no `Page.startScreencast`, so its video is screenshots taken back to back:
  about 13 per second on the PC it was tested on (one screenshot about 80 ms). Fast motion looks choppier than in
  `record_page`.

## Development

```sh
npm test        # node --test: the marker / restore logic (src/core.ts) and URL handling (src/recorder.ts)
```

`npm test` needs a Node with built-in TypeScript support: official builds >= 23.6 (or >= 22.6 with
`--experimental-strip-types`); Node 24 is verified on both Windows and Linux. Some distro builds — e.g.
Ubuntu's apt `nodejs` — are compiled without it and fail with `ERR_NO_TYPESCRIPT`.

## License

MIT
