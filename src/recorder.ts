// Opens a web page in headless Chrome / Chromium / Edge, driven over the DevTools protocol (no npm dependencies), and records it
// to an mp4 (frames from Page.startScreencast, encoded with ffmpeg) or takes one screenshot of it.  Used by the record_page and
// screenshot_page tools (index.ts).
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export type PageOptions = {
  url: string
  width: number
  height: number
  /** Wait after the page's load event before recording or taking the screenshot, in ms. */
  waitMs: number
  /** JavaScript evaluated in the page right before that (a promise is awaited). */
  script?: string
  browser?: string
  extraArgs?: string[]
  signal?: AbortSignal
}

export type RecordOptions = PageOptions & {
  seconds: number
  /** Output frame rate of the mp4. */
  fps: number
  ffmpeg?: string
}

export type Recording = {
  mp4: Buffer
  frames: number
  seconds: number
  /** Console errors, warnings and uncaught exceptions of the page, oldest first. */
  console: string[]
}

/** The first existing file among names looked up on PATH (and absolute candidates as given). */
export const findProgram = (names: string[]): string | undefined => {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE").split(";") : [""]
  for (const name of names) {
    if (isAbsolute(name)) {
      if (existsSync(name)) return name
      continue
    }
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!dir) continue
      for (const ext of exts) {
        const p = join(dir, name + ext)
        if (existsSync(p)) return p
      }
    }
  }
  return undefined
}

export const findBrowser = (explicit?: string) =>
  explicit && existsSync(explicit)
    ? explicit
    : findProgram([
        ...(process.env.CHROME_PATH ? [process.env.CHROME_PATH] : []),
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "chrome",
        "microsoft-edge",
        "msedge",
        "brave-browser",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      ])

export const findFfmpeg = (explicit?: string) => (explicit && existsSync(explicit) ? explicit : findProgram(["ffmpeg"]))

/** A URL, a file:// URL, or a path (relative to `cwd`) -> a URL Chrome can open. */
export const toUrl = (target: string, cwd: string) => {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target) || /^(about|data):/i.test(target)) return target
  return pathToFileURL(resolve(cwd, target)).href
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void }

/** A minimal DevTools protocol client over one browser WebSocket (flattened target sessions). */
class Cdp {
  private id = 0
  private readonly pending = new Map<number, Pending>()
  private readonly listeners: Array<(method: string, params: any, sessionId?: string) => void> = []
  private readonly ws: WebSocket
  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String((ev as MessageEvent).data))
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code})`))
        else p.resolve(msg.result)
      } else if (msg.method) for (const l of this.listeners) l(msg.method, msg.params, msg.sessionId)
    })
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("the browser connection closed"))
      this.pending.clear()
    })
  }
  static open(url: string): Promise<Cdp> {
    return new Promise((ok, fail) => {
      const ws = new WebSocket(url)
      ws.addEventListener("open", () => ok(new Cdp(ws)), { once: true })
      ws.addEventListener("error", () => fail(new Error(`cannot connect to the browser at ${url}`)), { once: true })
    })
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.id
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
  }
  on(listener: (method: string, params: any, sessionId?: string) => void) {
    this.listeners.push(listener)
  }
  close() {
    try {
      this.ws.close()
    } catch {}
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((ok, fail) => {
    if (signal?.aborted) return fail(new Error("stopped"))
    const t = setTimeout(ok, ms)
    signal?.addEventListener("abort", () => (clearTimeout(t), fail(new Error("stopped"))), { once: true })
  })

const withTimeout = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<T>((_, fail) => setTimeout(() => fail(new Error(`${what} timed out after ${ms / 1000} s`)), ms))])

/** Starts the browser headless with a DevTools port; resolves with its WebSocket URL. */
const launch = (browser: string, profile: string, o: PageOptions): Promise<{ proc: ChildProcess; ws: string }> =>
  new Promise((ok, fail) => {
    const args = [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-extensions",
      "--hide-scrollbars",
      "--mute-audio",
      "--autoplay-policy=no-user-gesture-required",
      "--enable-unsafe-swiftshader",           // WebGL also where there is no GPU for the headless browser
      "--allow-file-access-from-files",        // local pages that load their own modules / textures
      `--window-size=${o.width},${o.height}`,
      ...(o.extraArgs ?? []),
      "about:blank",
    ]
    const proc = spawn(browser, args, { stdio: ["ignore", "ignore", "pipe"] })
    let err = ""
    const timer = setTimeout(() => (proc.kill("SIGKILL"), fail(new Error(`the browser did not start within 30 s (${browser})`))), 30_000)
    proc.stderr!.on("data", (d) => {
      err += String(d)
      const m = err.match(/DevTools listening on (ws:\/\/\S+)/)
      if (m) {
        clearTimeout(timer)
        ok({ proc, ws: m[1] })
      }
    })
    proc.on("error", (e) => (clearTimeout(timer), fail(e)))
    proc.on("exit", (code) => (clearTimeout(timer), fail(new Error(`the browser exited (${code}): ${err.trim().split("\n").slice(-3).join(" | ")}`))))
  })

const run = (cmd: string, args: string[]) =>
  new Promise<void>((ok, fail) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] })
    let err = ""
    p.stderr!.on("data", (d) => (err += String(d)))
    p.on("error", fail)
    p.on("exit", (code) => (code === 0 ? ok() : fail(new Error(`ffmpeg failed (${code}): ${err.trim().split("\n").slice(-3).join(" | ")}`))))
  })

/**
 * Timed frames (base64 images, `t` in seconds) -> an H.264 mp4 at a constant `fps`: each frame is held until the next one
 * arrived (the last until `end`), through an ffmpeg concat list.  Used by record_page and record_tab.
 */
export const encodeFrames = async (frames: Array<{ data: string; t: number }>, end: number, fps: number, ffmpeg: string, work: string, ext = "jpg") => {
  frames.sort((a, b) => a.t - b.t)
  const lines: string[] = []
  for (let i = 0; i < frames.length; i++) {
    const name = `f${String(i).padStart(5, "0")}.${ext}`
    await writeFile(join(work, name), Buffer.from(frames[i].data, "base64"))
    const next = i + 1 < frames.length ? frames[i + 1].t : end
    lines.push(`file '${name}'`, `duration ${Math.max(0.001, next - frames[i].t).toFixed(4)}`)
  }
  lines.push(`file 'f${String(frames.length - 1).padStart(5, "0")}.${ext}'`)
  await writeFile(join(work, "frames.txt"), lines.join("\n") + "\n")
  const out = join(work, "recording.mp4")
  await run(ffmpeg, [
    "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", join(work, "frames.txt"),
    "-vf", `fps=${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-movflags", "+faststart", out,
  ])
  return readFile(out)
}

/** The part of a video file from `start` to `end` seconds (either may be left out), re-encoded to an H.264 mp4 without audio. */
export const trimVideo = async (file: string, start: number | undefined, end: number | undefined, ffmpeg: string) => {
  const work = await mkdtemp(join(tmpdir(), "opencode-trim-"))
  try {
    const out = join(work, "part.mp4")
    await run(ffmpeg, [
      "-v", "error", "-y",
      ...(start !== undefined ? ["-ss", String(start)] : []),
      "-i", file,
      ...(end !== undefined ? ["-t", String(Math.max(0.1, end - (start ?? 0)))] : []),
      "-an", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-movflags", "+faststart", out,
    ])
    return readFile(out)
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

const consoleText = (args: any[] | undefined) =>
  (args ?? []).map((a) => (a?.value !== undefined ? String(a.value) : a?.description ?? a?.type ?? "")).join(" ").slice(0, 500)

type OpenPage = {
  /** Sends a DevTools command to the page. */
  send: (method: string, params?: object) => Promise<any>
  /** Listens to the page's DevTools events. */
  on: (listener: (method: string, params: any) => void) => void
  /** Console errors, warnings and uncaught exceptions so far, oldest first. */
  logs: string[]
  /** A temporary folder, removed afterwards. */
  work: string
}

/** Opens `o.url` in a headless browser, waits, runs `o.script`, hands the page to `use`, and closes everything. */
const withPage = async <T>(o: PageOptions, use: (page: OpenPage) => Promise<T>): Promise<T> => {
  const browser = findBrowser(o.browser)
  if (!browser) throw new Error("no Chrome, Chromium or Edge found (set the plugin's browser option or CHROME_PATH)")
  const work = await mkdtemp(join(tmpdir(), "opencode-video-"))
  const profile = join(work, "profile")
  let proc: ChildProcess | undefined
  let cdp: Cdp | undefined
  const logs: string[] = []
  try {
    const started = await launch(browser, profile, o)
    proc = started.proc
    cdp = await Cdp.open(started.ws)
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" })
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true })
    const s = (method: string, params: object = {}) => cdp!.send(method, params, sessionId)

    let loaded: () => void = () => {}
    const load = new Promise<void>((r) => (loaded = r))
    cdp.on((method, params, sid) => {
      if (sid !== sessionId) return
      if (method === "Page.loadEventFired") loaded()
      else if (method === "Runtime.consoleAPICalled" && (params.type === "error" || params.type === "warning" || params.type === "assert"))
        logs.push(`console.${params.type}: ${consoleText(params.args)}`)
      else if (method === "Runtime.exceptionThrown") {
        const d = params.exceptionDetails
        logs.push(`uncaught: ${d?.exception?.description?.split("\n")[0] ?? d?.text ?? "exception"}${d?.url ? ` (${d.url}:${d.lineNumber + 1})` : ""}`)
      } else if (method === "Log.entryAdded" && params.entry?.level === "error") logs.push(`browser: ${params.entry.text?.slice(0, 300)}`)
    })
    await s("Page.enable")
    await s("Runtime.enable")
    await s("Log.enable")
    await s("Emulation.setDeviceMetricsOverride", { width: o.width, height: o.height, deviceScaleFactor: 1, mobile: false })
    const nav = await s("Page.navigate", { url: o.url })
    if (nav.errorText) throw new Error(`the page could not be opened: ${nav.errorText} (${o.url})`)
    await withTimeout(load, 30_000, "loading the page").catch((e) => logs.push(String(e.message)))
    await sleep(o.waitMs, o.signal)
    if (o.script) {
      const r = await s("Runtime.evaluate", { expression: o.script, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) logs.push(`script: ${r.exceptionDetails.exception?.description?.split("\n")[0] ?? r.exceptionDetails.text}`)
    }
    return await use({ send: s, on: (l) => cdp!.on((method, params, sid) => sid === sessionId && l(method, params)), logs, work })
  } finally {
    if (cdp) {
      await cdp.send("Browser.close").catch(() => {})
      cdp.close()
    }
    if (proc && proc.exitCode === null) {
      await sleep(300).catch(() => {})
      if (proc.exitCode === null) proc.kill("SIGKILL")
    }
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

/** Opens `o.url`, records `o.seconds` of it and returns the mp4. */
export const recordPage = async (o: RecordOptions): Promise<Recording> => {
  const ffmpeg = findFfmpeg(o.ffmpeg)
  if (!ffmpeg) throw new Error("ffmpeg was not found on PATH (set the plugin's ffmpeg option)")
  return withPage(o, async ({ send, on, logs, work }) => {
    const frames: Array<{ data: string; t: number }> = []
    let recording = false
    on((method, params) => {
      if (method !== "Page.screencastFrame") return
      void send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {})
      if (recording) frames.push({ data: params.data, t: params.metadata?.timestamp ?? Date.now() / 1000 })
    })
    // frames arrive when the page paints; a still page sends few or none, so a first screenshot marks the start
    const start = Date.now() / 1000
    const first = await send("Page.captureScreenshot", { format: "jpeg", quality: 85 })
    frames.push({ data: first.data, t: start })
    recording = true
    await send("Page.startScreencast", { format: "jpeg", quality: 85, maxWidth: o.width, maxHeight: o.height, everyNthFrame: 1 })
    await sleep(o.seconds * 1000, o.signal)
    recording = false
    const end = Date.now() / 1000
    await send("Page.stopScreencast").catch(() => {})

    const mp4 = await encodeFrames(frames, end, o.fps, ffmpeg, work)
    return { mp4, frames: frames.length, seconds: end - start, console: logs }
  })
}

/** The tallest full-page screenshot, in pixels: taller ones get too small to read once a model scales them down. */
export const MAX_PAGE_HEIGHT = 6000

export type PageScreenshot = { jpeg: Buffer; width: number; height: number; pageHeight: number; console: string[] }

/** Opens `o.url` and returns one JPEG of the viewport, or of the page from its top down to MAX_PAGE_HEIGHT with `fullPage`. */
export const screenshotPage = (o: PageOptions & { fullPage?: boolean }): Promise<PageScreenshot> =>
  withPage(o, async ({ send, logs }) => {
    const size = (await send("Page.getLayoutMetrics")).cssContentSize
    const pageHeight = Math.max(o.height, Math.ceil(size?.height ?? o.height))
    const height = o.fullPage ? Math.max(o.height, Math.min(pageHeight, MAX_PAGE_HEIGHT)) : o.height
    const shot = await send("Page.captureScreenshot", {
      format: "jpeg",
      quality: 90,
      ...(height > o.height ? { captureBeyondViewport: true, clip: { x: 0, y: 0, width: o.width, height, scale: 1 } } : {}),
    })
    return { jpeg: Buffer.from(shot.data, "base64"), width: o.width, height, pageHeight, console: logs }
  })
