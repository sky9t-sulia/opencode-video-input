// Records a tab of OpenCode Desktop's built-in browser to an mp4, for record_tab (index.ts).  The plugin cannot reach that
// browser itself; it calls OpenCode's own browser tools (tabs.list, evaluate, screenshot) the way the agent would, through
// `call`, and builds the video from back-to-back screenshots of the tab, each stamped with the time it was taken.  The frame
// rate is whatever the desktop app's screenshots allow.
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { encodeFrames, findFfmpeg } from "./recorder.ts"

/** Runs one browser tool (its name in OpenCode's browser namespace, e.g. "tabs.list") with its input. */
export type BrowserCall = (name: string, input: Record<string, unknown>) => Promise<unknown>

export type TabOptions = {
  call: BrowserCall
  /** The tab to record; default: the agent's active tab, else the one the person has selected. */
  tabID?: string
  seconds: number
  /** Output frame rate of the mp4 (frames are held until the next screenshot). */
  fps: number
  /** Longest side of each screenshot, in pixels. */
  maxWidth: number
  /** JavaScript run in the tab right before recording. */
  script?: string
  ffmpeg?: string
  signal?: AbortSignal
  log?: (...args: unknown[]) => void
}

export type TabRecording = { mp4: Buffer; frames: number; seconds: number; tabID: string; url?: string; title?: string; scriptResult?: unknown }

type AnyRecord = Record<string, any>

/** The first image in a tool result, as base64 and a file extension: a data: URL, an { data, mime } item, or an image file path. */
export const findImage = (value: unknown, depth = 0): { data: string; ext: string } | undefined => {
  if (depth > 8 || value == null) return undefined
  const ext = (mime: string) => (/png/i.test(mime) ? "png" : /webp/i.test(mime) ? "webp" : "jpg")
  if (typeof value === "string") {
    const m = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(value)
    if (m) return { data: m[2], ext: ext(m[1]) }
    if (/\.(png|jpe?g|webp)$/i.test(value) && existsSync(value)) return { data: readFileSync(value).toString("base64"), ext: ext(value) }
    return undefined
  }
  if (Array.isArray(value)) {
    for (const v of value) {
      const r = findImage(v, depth + 1)
      if (r) return r
    }
    return undefined
  }
  if (typeof value === "object") {
    const o = value as AnyRecord
    const mime = String(o.mime ?? o.mimeType ?? o.mediaType ?? "")
    const data = o.data ?? o.base64
    if (/^image\//i.test(mime) && typeof data === "string" && data.length > 32 && !data.startsWith("data:")) return { data, ext: ext(mime) }
    // the inline image before any path: the path is server-local and may not exist yet
    for (const k of ["uri", "url", "data", "image", "content", "output", "value", "result", "media", "source"]) {
      const r = k in o ? findImage(o[k], depth + 1) : undefined
      if (r) return r
    }
    for (const [k, v] of Object.entries(o)) {
      if (["uri", "url", "data", "image", "content", "output", "value", "result", "media", "source"].includes(k)) continue
      const r = findImage(v, depth + 1)
      if (r) return r
    }
  }
  return undefined
}

/** A short description of a value's shape, for the debug log (no image data). */
export const shapeOf = (value: unknown, depth = 0): unknown => {
  if (typeof value === "string") return value.length > 80 ? `<string ${value.length}: ${value.slice(0, 40)}…>` : value
  if (depth > 4 || value == null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.slice(0, 4).map((v) => shapeOf(v, depth + 1))
  return Object.fromEntries(Object.entries(value as AnyRecord).slice(0, 16).map(([k, v]) => [k, shapeOf(v, depth + 1)]))
}

const unwrap = (r: unknown): AnyRecord => {
  const o = (r ?? {}) as AnyRecord
  return (o.output && typeof o.output === "object" ? o.output : o.data && typeof o.data === "object" && !Array.isArray(o.data) ? o.data : o) as AnyRecord
}

export const recordTab = async (o: TabOptions): Promise<TabRecording> => {
  const ffmpeg = findFfmpeg(o.ffmpeg)
  if (!ffmpeg) throw new Error("ffmpeg was not found on PATH (set the plugin's ffmpeg option)")
  const log = o.log ?? (() => {})

  const listed = await o.call("tabs.list", {})
  const list = unwrap(listed)
  log("record_tab tabs.list", shapeOf(listed))
  const tabs: AnyRecord[] = Array.isArray(list.tabs) ? list.tabs : []
  if (list.connected === false || (!tabs.length && typeof list.message === "string"))
    throw new Error(`the built-in browser is not available: ${list.message ?? "no desktop app is attached to this session"}`)
  const tabID = o.tabID ?? list.activeTabID ?? list.agentTabID ?? list.focusedTabID ?? (tabs.length === 1 ? tabs[0].id : undefined)
  if (!tabID) throw new Error(`no tab to record; pass tab_id. Open tabs: ${tabs.map((t) => `${t.id} ${t.url ?? ""}`).join(", ") || "none"}`)
  const tab = tabs.find((t) => t.id === tabID)

  let scriptResult: unknown
  if (o.script) scriptResult = unwrap(await o.call("evaluate", { tabID, script: o.script })).value

  const shot = async () => {
    const r = await o.call("screenshot", { tabID, format: "jpeg", quality: 80, maxWidth: o.maxWidth })
    const img = findImage(r)
    if (!img) throw new Error(`the screenshot returned no image (${JSON.stringify(shapeOf(r)).slice(0, 400)})`)
    return img
  }

  const work = await mkdtemp(join(tmpdir(), "opencode-tab-"))
  try {
    const frames: Array<{ data: string; t: number }> = []
    let ext = "jpg"
    const now = () => performance.now() / 1000
    const start = now()
    const until = start + o.seconds
    // back to back: each frame is stamped with the middle of its round trip, the closest guess at when it was taken
    while (now() < until) {
      if (o.signal?.aborted) throw new Error("stopped")
      const sent = now()
      const img = await shot()
      const got = now()
      ext = img.ext
      frames.push({ data: img.data, t: (sent + got) / 2 - start })
      if (frames.length === 1) log("record_tab first frame", `${((got - sent) * 1000).toFixed(0)} ms`, img.ext, `${img.data.length} base64 chars`)
    }
    const end = now() - start
    if (frames.length) frames[0].t = 0
    const mp4 = await encodeFrames(frames, end, o.fps, ffmpeg, work, ext)
    return { mp4, frames: frames.length, seconds: end, tabID, url: tab?.url, title: tab?.title, scriptResult }
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}
