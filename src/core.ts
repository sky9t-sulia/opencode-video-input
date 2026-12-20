// Core of opencode-video-input: pure functions, no OpenCode imports (unit-tested with node --test).
//
// OpenCode V2 replaces video attachments with "ERROR: Cannot read ... (this model does not support video input)" on every
// API except Gemini's (anomalyco/opencode#69773), although its Chat and Responses encoders can carry video.  The plugin works
// around that gate in two steps:
//   1. hideVideos (session "context" hook, before the gate): each video part becomes a text marker; the video is kept in a store.
//   2. restoreVideos (session "http.request" hook, after the request is built): each marker in the JSON body becomes a native
//      video part again: {"type":"video_url","video_url":{"url":...}} on Chat Completions, {"type":"input_video","video_url":...}
//      on Responses.  A video a tool returned goes into a user message right after the tool results, as OpenCode does on Responses.

import { createHash } from "node:crypto"

export const MARK_OPEN = "⟦opencode-video-input:"
export const MARK_CLOSE = "⟧"
const MARK_RE = /⟦opencode-video-input:([0-9a-f]{24})⟧/g

export const isVideoMime = (mime: unknown): boolean => typeof mime === "string" && /^video\//i.test(mime.trim())

/** Video file extensions and their mime types (for files OpenCode attaches as application/octet-stream or by path only). */
const VIDEO_EXT: Record<string, string> = {
  mp4: "video/mp4", m4v: "video/x-m4v", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska",
  avi: "video/x-msvideo", ogv: "video/ogg", mpg: "video/mpeg", mpeg: "video/mpeg", "3gp": "video/3gpp", wmv: "video/x-ms-wmv", flv: "video/x-flv",
}

/** The video mime type a file name implies, from its extension; undefined for anything else. */
export const videoMimeOf = (name: unknown): string | undefined => {
  if (typeof name !== "string") return undefined
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(name.trim())
  return m ? VIDEO_EXT[m[1].toLowerCase()] : undefined
}

// OpenCode Desktop on Linux attaches a video as application/octet-stream and sends only its path, as a line in the user's
// text: "Attached file: `/home/me/clip.mp4`" (or "Attached file (@clip.mp4): ...", or the name without backticks).
const ATTACHED_RE = /Attached file(?: \([^)\n]*\))?: (?:`([^`\n]+)`|([^\n`]+))/g

/** The video paths a user's text names as attachments, in order. */
export const attachedVideoPaths = (text: string): string[] => {
  const out: string[] = []
  for (const m of text.matchAll(ATTACHED_RE)) {
    const path = (m[1] ?? m[2] ?? "").trim()
    if (path && videoMimeOf(path) && !out.includes(path)) out.push(path)
  }
  return out
}

/** Reads a video file named by path -> a data: URL, or undefined when it cannot or should not be read. */
export type VideoLoader = (path: string, mime: string) => string | undefined

export const marker = (token: string) => `${MARK_OPEN}${token}${MARK_CLOSE}`

type AnyRecord = Record<string, any>

/**
 * A hidden video: its URL, and extra fields for the server's video part, such as `mode` ("motion" or "detail") for Strata,
 * which reads them next to `url` in a Chat video_url object or on a Responses input_video part.
 */
export type VideoEntry = { url: string; extra?: AnyRecord }

/** A short stable key for a video URL (sha256 prefix). */
export const videoKey = (url: string) => createHash("sha256").update(url).digest("hex").slice(0, 24)

/** The videos hidden behind markers, newest last; the oldest go first past `limit` entries. */
export class VideoStore {
  private readonly items = new Map<string, VideoEntry>()
  readonly limit: number
  constructor(limit = 64) {
    this.limit = limit
  }
  get size() {
    return this.items.size
  }
  put(url: string, extra?: AnyRecord): string {
    const hasExtra = extra && Object.keys(extra).length > 0
    const token = videoKey(hasExtra ? `${url}\0${JSON.stringify(extra)}` : url)
    this.items.delete(token)
    this.items.set(token, hasExtra ? { url, extra } : { url })
    while (this.items.size > this.limit) this.items.delete(this.items.keys().next().value as string)
    return token
  }
  get(token: string): VideoEntry | undefined {
    return this.items.get(token)
  }
}

/** What hideVideos may use besides the message parts. */
export type HideOptions = {
  /** Largest inline video, in base64 characters. Default 200 MiB. */
  maxBytes?: number
  /** Reads a video a user message names only by path (OpenCode Desktop's "Attached file: `path`"). */
  load?: VideoLoader
  /** Extra fields for a video's part (by its URL), for example the mode a tool call asked for. */
  extraOf?: (url: string) => AnyRecord | undefined
}

/** A media asset's source as a URL the provider can read: a data: URL for inline bytes, the URL itself for a remote one. */
export const assetUrl = (media: AnyRecord | undefined, mime: string): string | undefined => {
  const source = media?.source
  if (!source || typeof source !== "object") return undefined
  if (source.type === "base64" && typeof source.data === "string") return `data:${mime};base64,${source.data}`
  if (source.type === "bytes" && source.data) return `data:${mime};base64,${Buffer.from(source.data).toString("base64")}`
  if (source.type === "url" && typeof source.url === "string") return source.url
  return undefined
}

const textPart = (text: string) => ({ type: "text", text })

/** One message part: a video part -> a text marker (stored), anything else unchanged. */
const hidePart = (part: AnyRecord, store: VideoStore, maxBytes: number, extraOf: HideOptions["extraOf"]): AnyRecord => {
  if (part?.type === "media") {
    let mime = String(part.media?.mediaType ?? part.media?.source?.mediaType ?? "")
    // a video attached as application/octet-stream (or with no type): its file name says what it is
    if (!isVideoMime(mime) && (!mime || /^application\/octet-stream$/i.test(mime))) mime = videoMimeOf(part.filename ?? part.media?.filename) ?? mime
    if (!isVideoMime(mime)) return part
    const url = assetUrl(part.media, mime)
    if (!url || (url.startsWith("data:") && url.length > maxBytes)) return part
    return textPart(marker(store.put(url, extraOf?.(url))))
  }
  if (part?.type === "tool-result" && part.result?.type === "content" && Array.isArray(part.result.value)) {
    let changed = false
    const value = part.result.value.map((item: AnyRecord) => {
      if (item?.type !== "file" || !isVideoMime(item.mime) || typeof item.uri !== "string") return item
      if (item.uri.startsWith("data:") && item.uri.length > maxBytes) return item
      if (!/^(data:|https?:)/i.test(item.uri)) return item
      changed = true
      return { type: "text", text: marker(store.put(item.uri, extraOf?.(item.uri))) }
    })
    return changed ? { ...part, result: { ...part.result, value } } : part
  }
  return part
}

/**
 * The session "context" hook's messages: every video part -> a marker.  With `load`, a video file a user message names only by
 * path ("Attached file: `/path/clip.mp4`") also gets a marker, right after that text.  Returns how many videos were hidden; edits
 * `messages` in place.
 */
export const hideVideos = (messages: AnyRecord[], store: VideoStore, o: HideOptions = {}): number => {
  const { load, extraOf } = o
  const maxBytes = o.maxBytes ?? 200 * 1024 * 1024
  let count = 0
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (!message || !Array.isArray(message.content)) continue
    let changed = false
    let content: AnyRecord[] = message.content.map((part: AnyRecord) => {
      const out = hidePart(part, store, maxBytes, extraOf)
      if (out !== part) {
        changed = true
        count += countMarkers(out)
      }
      return out
    })
    // a message that carries its video as a part already does not need its path read too
    if (load && message.role === "user" && !changed) {
      const expanded: AnyRecord[] = []
      for (const part of content) {
        expanded.push(part)
        if (part?.type !== "text" || typeof part.text !== "string") continue
        for (const path of attachedVideoPaths(part.text)) {
          const url = load(path, videoMimeOf(path)!)
          if (!url || (url.startsWith("data:") && url.length > maxBytes)) continue
          expanded.push(textPart(marker(store.put(url, extraOf?.(url)))))
          changed = true
          count++
        }
      }
      content = expanded
    }
    if (changed) messages[i] = { ...message, content }
  }
  return count
}

const countMarkers = (value: unknown): number => {
  const text = JSON.stringify(value) ?? ""
  return (text.match(MARK_RE) ?? []).length
}

/** Text with markers -> its pieces in order: strings and hidden videos ({ url, extra }).  Unknown tokens stay as text. */
export const splitMarkers = (text: string, store: VideoStore): Array<string | VideoEntry> => {
  const out: Array<string | VideoEntry> = []
  let at = 0
  for (const m of text.matchAll(MARK_RE)) {
    const entry = store.get(m[1])
    if (!entry) continue
    if (m.index! > at) out.push(text.slice(at, m.index))
    out.push(entry)
    at = m.index! + m[0].length
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

const NOTE = "[video attached in the next user message]"

type Dialect = {
  text: string                                                 // the text part type of a user message
  video: (v: VideoEntry) => AnyRecord
}
const CHAT: Dialect = { text: "text", video: (v) => ({ type: "video_url", video_url: { url: v.url, ...v.extra } }) }
const RESPONSES: Dialect = { text: "input_text", video: (v) => ({ type: "input_video", video_url: v.url, ...v.extra }) }

/** User content with markers -> parts: text pieces and video parts, in order. */
const userParts = (content: unknown, store: VideoStore, d: Dialect): { parts: AnyRecord[]; videos: number } | undefined => {
  const parts: AnyRecord[] = []
  let videos = 0
  const pushText = (text: string, type: string) => {
    for (const piece of splitMarkers(text, store)) {
      if (typeof piece === "string") {
        if (piece) parts.push({ type, text: piece })
      } else {
        parts.push(d.video(piece))
        videos++
      }
    }
  }
  if (typeof content === "string") pushText(content, d.text)
  else if (Array.isArray(content))
    for (const part of content) {
      if (part && typeof part.text === "string" && (part.type === "text" || part.type === "input_text")) pushText(part.text, part.type)
      else parts.push(part)
    }
  else return undefined
  return videos ? { parts, videos } : undefined
}

/** Markers in a non-user place (tool output, assistant text) -> a note there, and the videos for a following user message. */
const pullOut = (value: unknown, store: VideoStore, found: VideoEntry[]): unknown => {
  const swap = (text: string) =>
    text.replace(MARK_RE, (whole, token) => {
      const entry = store.get(token)
      if (!entry) return whole
      found.push(entry)
      return NOTE
    })
  if (typeof value === "string") return swap(value)
  if (Array.isArray(value)) return value.map((item) => (item && typeof item.text === "string" ? { ...item, text: swap(item.text) } : item))
  return value
}

/**
 * A provider request body (parsed JSON): every marker -> a native video part.  Chat Completions ({ messages }) and
 * Responses ({ input }) bodies are handled; anything else is left alone.  Returns the number of videos restored.
 */
export const restoreVideos = (body: AnyRecord, store: VideoStore): number => {
  if (Array.isArray(body?.messages)) return restoreList(body, "messages", store, CHAT)
  if (Array.isArray(body?.input)) return restoreList(body, "input", store, RESPONSES)
  return 0
}

const restoreList = (body: AnyRecord, key: "messages" | "input", store: VideoStore, d: Dialect): number => {
  const list: AnyRecord[] = body[key]
  const out: AnyRecord[] = []
  let restored = 0
  let pending: VideoEntry[] = []
  const flush = () => {
    if (!pending.length) return
    const intro = key === "messages" ? { type: "text", text: "Video returned by the tool call above:" } : { type: "input_text", text: "Video returned by the tool call above:" }
    out.push({ role: "user", content: [intro, ...pending.map((v) => d.video(v))] })
    restored += pending.length
    pending = []
  }
  for (const item of list) {
    const isToolOutput = key === "messages" ? item?.role === "tool" : item?.type === "function_call_output" || item?.type === "custom_tool_call_output"
    if (!isToolOutput) flush()
    if (key === "messages" ? item?.role === "user" : item?.role === "user" && (item.type === undefined || item.type === "message")) {
      const r = userParts(item.content, store, d)
      if (r) {
        out.push({ ...item, content: r.parts })
        restored += r.videos
        continue
      }
      out.push(item)
      continue
    }
    if (isToolOutput) {
      const field = key === "messages" ? "content" : "output"
      const found: VideoEntry[] = []
      const value = pullOut(item[field], store, found)
      pending.push(...found)
      out.push(found.length ? { ...item, [field]: value } : item)
      continue
    }
    // assistant / system / other items: a marker there (the model echoed one) becomes plain text without the video
    const found: VideoEntry[] = []
    const content = pullOut(item?.content, store, found)
    out.push(found.length ? { ...item, content: typeof content === "string" ? content.split(NOTE).join("[video]") : content } : item)
  }
  flush()
  body[key] = out
  return restored
}
