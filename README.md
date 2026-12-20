# opencode-video-input

An OpenCode V2 plugin that lets **video attachments reach models served over Chat Completions or Responses**, such as a local
vLLM, SGLang or other OpenAI-compatible server running a video-capable model (Qwen-VL, Qwen4, …).

OpenCode 2.x replaces every video with this note unless the model is served over Google's APIs:

```text
ERROR: Cannot read "clip.mp4" (this model does not support video input). Inform the user.
```

That happens even when the model lists `video` as an input, although OpenCode's own Chat and Responses encoders can carry
video ([anomalyco/opencode#69773](https://github.com/anomalyco/opencode/issues/69773); fix PRs are open). This plugin works
around that gate until OpenCode lifts it. Once it does, remove the plugin and nothing else changes.

The model gets the real video in the conversation, not a text description written by a second model and not a pile of
screenshots. This covers videos you attach and videos the agent opens itself with the `read` tool.

## How it works

1. Session `context` hook (runs before OpenCode's media gate): each video part becomes a short text marker. The video is kept
   in memory. The stored conversation is not changed.
2. Session `http.request` hook (runs after OpenCode builds the provider request): each marker becomes a native video part
   again: `{"type":"video_url","video_url":{"url":"data:video/mp4;base64,…"}}` on Chat Completions,
   `{"type":"input_video","video_url":…}` on Responses. A video returned by a tool goes into a user message right after the
   tool results, because tool messages cannot hold media on Chat Completions.

The swap runs again on every request, so a session never stores a part the provider might reject later.

## Requirements

- OpenCode 2.6 or later (V2 plugins).
- A server that accepts `video_url` parts in `/v1/chat/completions` (or `input_video` on `/v1/responses`). Most servers
  that accept only images reject video with a 400.
- The model must declare video input in your config. In OpenCode V2 that is `capabilities.input`. The V1 key `modalities` is
  not read for this.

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

## Tested

All tests were on OpenCode 2.6.6 (Linux), with a local OpenAI-compatible server (Strata) serving Qwen4-35B-A3B with video
input. The server cut each video into frame pairs itself.

- Attached video (`opencode run -f clip.mp4 …`): the video reached the model as native video in 4 of 4 runs.
- Video opened by the agent with `read`: the video reached the model and it answered from it.
- Chat Completions only. The Responses path is covered by unit tests, not by a live run.

What the model makes of a video is up to the model and the server's sampling. For example, a 6-spoke wheel turning backwards
was caught in one direct API test and missed in two OpenCode runs, while a bird flying backwards was caught every time.

## Limits

- The video travels base64-encoded in each request, so long or high-resolution videos make large requests. Trim or downscale
  them first, or let the server sample frames.
- OpenCode still counts the marker as text, so its token estimate for the request is low by the size of the video.
- This works around a deliberate OpenCode check. If a provider rejects the video, that request fails with the provider's
  error, but the stored session stays as it was.

## Development

```sh
npm test        # node --test: the marker / restore logic in src/core.ts
```

## License

MIT
