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

export const marker = (token: string) => `${MARK_OPEN}${token}${MARK_CLOSE}`

/** The videos hidden behind markers, newest last; the oldest go first past `limit` entries. */
export class VideoStore {
  private readonly items = new Map<string, string>()
  readonly limit: number
  constructor(limit = 64) {
    this.limit = limit
  }
  get size() {
    return this.items.size
  }
  put(url: string): string {
    const token = createHash("sha256").update(url).digest("hex").slice(0, 24)
    this.items.delete(token)
    this.items.set(token, url)
    while (this.items.size > this.limit) this.items.delete(this.items.keys().next().value as string)
    return token
  }
  get(token: string): string | undefined {
    return this.items.get(token)
  }
}

type AnyRecord = Record<string, any>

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
const hidePart = (part: AnyRecord, store: VideoStore, maxBytes: number): AnyRecord => {
  if (part?.type === "media") {
    const mime = String(part.media?.mediaType ?? part.media?.source?.mediaType ?? "")
    if (!isVideoMime(mime)) return part
    const url = assetUrl(part.media, mime)
    if (!url || (url.startsWith("data:") && url.length > maxBytes)) return part
    return textPart(marker(store.put(url)))
  }
  if (part?.type === "tool-result" && part.result?.type === "content" && Array.isArray(part.result.value)) {
    let changed = false
    const value = part.result.value.map((item: AnyRecord) => {
      if (item?.type !== "file" || !isVideoMime(item.mime) || typeof item.uri !== "string") return item
      if (item.uri.startsWith("data:") && item.uri.length > maxBytes) return item
      if (!/^(data:|https?:)/i.test(item.uri)) return item
      changed = true
      return { type: "text", text: marker(store.put(item.uri)) }
    })
    return changed ? { ...part, result: { ...part.result, value } } : part
  }
  return part
}

/** The session "context" hook's messages: every video part -> a marker.  Returns how many were hidden; edits `messages` in place. */
export const hideVideos = (messages: AnyRecord[], store: VideoStore, maxBytes = 200 * 1024 * 1024): number => {
  let count = 0
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (!message || !Array.isArray(message.content)) continue
    let changed = false
    const content = message.content.map((part: AnyRecord) => {
      const out = hidePart(part, store, maxBytes)
      if (out !== part) {
        changed = true
        count += countMarkers(out)
      }
      return out
    })
    if (changed) messages[i] = { ...message, content }
  }
  return count
}

const countMarkers = (value: unknown): number => {
  const text = JSON.stringify(value) ?? ""
  return (text.match(MARK_RE) ?? []).length
}

/** Text with markers -> its pieces in order: strings and video URLs ({ url }).  Unknown tokens stay as text. */
export const splitMarkers = (text: string, store: VideoStore): Array<string | { url: string }> => {
  const out: Array<string | { url: string }> = []
  let at = 0
  for (const m of text.matchAll(MARK_RE)) {
    const url = store.get(m[1])
    if (!url) continue
    if (m.index! > at) out.push(text.slice(at, m.index))
    out.push({ url })
    at = m.index! + m[0].length
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

const NOTE = "[video attached in the next user message]"

type Dialect = {
  text: string                                                 // the text part type of a user message
  video: (url: string) => AnyRecord
}
const CHAT: Dialect = { text: "text", video: (url) => ({ type: "video_url", video_url: { url } }) }
const RESPONSES: Dialect = { text: "input_text", video: (url) => ({ type: "input_video", video_url: url }) }

/** User content with markers -> parts: text pieces and video parts, in order. */
const userParts = (content: unknown, store: VideoStore, d: Dialect): { parts: AnyRecord[]; videos: number } | undefined => {
  const parts: AnyRecord[] = []
  let videos = 0
  const pushText = (text: string, type: string) => {
    for (const piece of splitMarkers(text, store)) {
      if (typeof piece === "string") {
        if (piece) parts.push({ type, text: piece })
      } else {
        parts.push(d.video(piece.url))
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
const pullOut = (value: unknown, store: VideoStore, found: string[]): unknown => {
  const swap = (text: string) =>
    text.replace(MARK_RE, (whole, token) => {
      const url = store.get(token)
      if (!url) return whole
      found.push(url)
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
  let pending: string[] = []
  const flush = () => {
    if (!pending.length) return
    const intro = key === "messages" ? { type: "text", text: "Video returned by the tool call above:" } : { type: "input_text", text: "Video returned by the tool call above:" }
    out.push({ role: "user", content: [intro, ...pending.map((url) => d.video(url))] })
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
      const found: string[] = []
      const value = pullOut(item[field], store, found)
      pending.push(...found)
      out.push(found.length ? { ...item, [field]: value } : item)
      continue
    }
    // assistant / system / other items: a marker there (the model echoed one) becomes plain text without the video
    const found: string[] = []
    const content = pullOut(item?.content, store, found)
    out.push(found.length ? { ...item, content: typeof content === "string" ? content.split(NOTE).join("[video]") : content } : item)
  }
  flush()
  body[key] = out
  return restored
}
