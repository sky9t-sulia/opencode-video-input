// opencode-video-input: lets video attachments reach Chat Completions / Responses models that declare video input.
// See README.md.  The logic is in src/core.ts; this file wires it to OpenCode V2's plugin hooks.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Plugin } from "@opencode/plugin"
import { hideVideos, MARK_OPEN, restoreVideos, VideoStore } from "./src/core.ts"
import { recordPage, toUrl } from "./src/recorder.ts"
import { recordScreen } from "./src/screen.ts"

type Options = {
  /** Limit to these providers (provider IDs). Default: every provider. */
  providers?: string[]
  /** Never touch these providers. Default: none beyond the ones whose package is Google's (their APIs carry video natively). */
  excludeProviders?: string[]
  /** Apply even when the model does not list "video" in its input capabilities. Default false. */
  force?: boolean
  /** Largest inline video, in base64 characters. Default 200 MiB. */
  maxBytes?: number
  /** Log what the plugin does to a file (OpenCode runs plugins in its background server, whose stderr is not shown). */
  debug?: boolean
  /** With debug: the log file. Default: opencode-video-input.log in the system temp folder. */
  logFile?: string
  /** Add the record_page tool (a web page recorded in a headless browser). Default true. */
  recordPage?: boolean
  /** Add the record_screen tool (the real screen or a region of it). Default false: it records whatever is on screen. */
  recordScreen?: boolean
  /** Longest recording a tool call may ask for, in seconds. Default 15. */
  maxSeconds?: number
  /** Chrome / Chromium / Edge executable for record_page. Default: found on PATH or in the usual install folders. */
  browser?: string
  /** Extra command-line switches for that browser (for example GPU flags). */
  browserArgs?: string[]
  /** ffmpeg executable. Default: found on PATH. */
  ffmpeg?: string
}

/** Provider packages whose APIs already carry video (OpenCode lets video through on them). */
const NATIVE_PACKAGE = /google|vertex|gemini/i

type ModelInfo = { providerID: string; id: string; modelID?: string; package?: string; capabilities?: { input?: string[] } }

export default Plugin.define({
  id: "opencode-video-input",
  setup: async (ctx) => {
    const opts = ((ctx as { options?: unknown }).options ?? {}) as Options
    const log = (...args: unknown[]) => {
      if (!opts.debug) return
      const line = `[opencode-video-input] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`
      try {
        appendFileSync(opts.logFile ?? join(tmpdir(), "opencode-video-input.log"), `${new Date().toISOString()} ${line}\n`)
      } catch {
        console.error(line)
      }
    }
    const store = new VideoStore()

    // The resolved model (provider defaults, config and models.dev merged), from OpenCode's model list; cached for a few seconds.
    let cache: { at: number; models: ModelInfo[] } | undefined
    const lookup = async (ref: { providerID: string; id: string }): Promise<ModelInfo | undefined> => {
      if (!cache || Date.now() - cache.at > 10_000) {
        const res = (await (ctx.model as unknown as { list: (q: object) => Promise<unknown> }).list({}).catch(() => undefined)) as
          | { data?: ModelInfo[] }
          | ModelInfo[]
          | undefined
        cache = { at: Date.now(), models: (Array.isArray(res) ? res : res?.data) ?? [] }
      }
      return cache.models.find((m) => m.providerID === ref.providerID && (m.id === ref.id || m.modelID === ref.id))
    }

    const applies = async (ref: { providerID: string; id: string }) => {
      if (opts.providers?.length && !opts.providers.includes(ref.providerID)) return false
      if (opts.excludeProviders?.includes(ref.providerID)) return false
      const info = await lookup(ref)
      if (NATIVE_PACKAGE.test(info?.package ?? "")) return false
      return opts.force === true || info?.capabilities?.input?.includes("video") === true
    }

    // ---- tools that record video for the model to watch ----
    const maxSeconds = Math.max(1, opts.maxSeconds ?? 15)
    const seconds = (v: unknown, d: number) => Math.min(maxSeconds, Math.max(0.5, typeof v === "number" && isFinite(v) ? v : d))
    const int = (v: unknown, d: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, typeof v === "number" && isFinite(v) ? Math.round(v) : d))
    // the Session's directory, for relative paths (a tool call carries only its sessionID)
    const sessionDir = async (sessionID: string): Promise<string> => {
      try {
        const r = (await (ctx.session as unknown as { get: (q: object) => Promise<any> }).get({ sessionID })) as any
        const info = r?.data ?? r
        log("session lookup", sessionID, info?.location?.directory ?? info?.directory ?? "no directory")
        const dir = info?.location?.directory ?? info?.directory      // 2.6: location.directory
        if (typeof dir === "string" && dir) return dir
      } catch (e) {
        log("session lookup failed", sessionID, String(e))
      }
      return process.cwd()
    }
    const result = (text: string, mp4: Buffer, name: string, saveTo: string | undefined, dir: string) => {
      let note = ""
      if (saveTo) {
        const path = resolve(dir, saveTo)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, mp4)
        note = ` Saved to ${path}.`
      }
      return {
        content: [
          { type: "text" as const, text: text + note },
          { type: "file" as const, uri: `data:video/mp4;base64,${mp4.toString("base64")}`, mime: "video/mp4", name },
        ],
      }
    }
    const tools: Array<Record<string, unknown>> = []
    if (opts.recordPage !== false)
      tools.push({
        name: "record_page",
        options: { codemode: false },
        description:
          "Record a short video of a web page (a URL or a local .html file) running in a headless browser, and watch it. " +
          "Use it whenever something moves or changes over time: animations, transitions, 2D or 3D scenes, games, physics, " +
          "charts, scrolling, loading states. A screenshot shows one moment; a video shows direction, timing and smoothness. " +
          "The page's console errors and uncaught exceptions are returned too. Optional `script` runs in the page right before " +
          "recording (for example to click a button, start an animation or move the camera).",
        input: {
          type: "object",
          properties: {
            url: { type: "string", description: "http(s) URL, file:// URL, or a path to an .html file (relative to the project)" },
            seconds: { type: "number", description: `How long to record, 0.5 to ${maxSeconds}. Default 3.` },
            width: { type: "number", description: "Viewport width in pixels. Default 1280." },
            height: { type: "number", description: "Viewport height in pixels. Default 720." },
            wait_ms: { type: "number", description: "Wait after the page has loaded before recording, in ms. Default 1000." },
            fps: { type: "number", description: "Frame rate of the video. Default 30." },
            script: { type: "string", description: "JavaScript run in the page right before recording; a returned promise is awaited." },
            save_to: { type: "string", description: "Also save the mp4 to this path (relative to the project)." },
          },
          required: ["url"],
          additionalProperties: false,
        },
        execute: async (input: any, tctx: { sessionID: string; signal?: AbortSignal }) => {
          const dir = await sessionDir(tctx.sessionID)
          const url = toUrl(String(input.url), dir)
          const r = await recordPage({
            url,
            seconds: seconds(input.seconds, 3),
            width: int(input.width, 1280, 160, 3840),
            height: int(input.height, 720, 120, 2160),
            waitMs: int(input.wait_ms, 1000, 0, 60_000),
            fps: int(input.fps, 30, 1, 60),
            script: typeof input.script === "string" ? input.script : undefined,
            browser: opts.browser,
            extraArgs: opts.browserArgs,
            ffmpeg: opts.ffmpeg,
            signal: tctx.signal,
          })
          log("record_page", url, `${r.seconds.toFixed(1)} s`, `${r.frames} frames`, `${r.mp4.length} bytes`)
          const logs = r.console.length ? `\nPage console (${r.console.length}):\n${r.console.slice(-20).join("\n")}` : "\nPage console: no errors or warnings."
          return result(`Recorded ${r.seconds.toFixed(1)} s of ${url} (${r.frames} frames captured). The video is attached.${logs}`, r.mp4, "page.mp4", input.save_to, dir)
        },
      })
    if (opts.recordScreen === true)
      tools.push({
        name: "record_screen",
        options: { codemode: false },
        description:
          "Record a short video of the real screen, all of it or a region, and watch it. Use it for anything that moves outside " +
          "a browser page: desktop apps, games, native windows, editors, emulators. Give x, y, width and height (screen pixels) to " +
          "record just one window or area. A screenshot shows one moment; a video shows direction, timing and smoothness.",
        input: {
          type: "object",
          properties: {
            seconds: { type: "number", description: `How long to record, 0.5 to ${maxSeconds}. Default 3.` },
            x: { type: "number", description: "Left edge of the region, in screen pixels (with y, width and height)." },
            y: { type: "number", description: "Top edge of the region." },
            width: { type: "number", description: "Region width." },
            height: { type: "number", description: "Region height." },
            fps: { type: "number", description: "Frame rate of the video. Default 15." },
            save_to: { type: "string", description: "Also save the mp4 to this path (relative to the project)." },
          },
          additionalProperties: false,
        },
        execute: async (input: any, tctx: { sessionID: string; signal?: AbortSignal }) => {
          const dir = await sessionDir(tctx.sessionID)
          const hasRegion = [input.x, input.y, input.width, input.height].every((v) => typeof v === "number")
          const region = hasRegion ? { x: Math.round(input.x), y: Math.round(input.y), width: Math.round(input.width), height: Math.round(input.height) } : undefined
          const secs = seconds(input.seconds, 3)
          const r = await recordScreen({ seconds: secs, region, fps: int(input.fps, 15, 1, 60), maxSide: 1920, ffmpeg: opts.ffmpeg, signal: tctx.signal })
          log("record_screen", r.backend, region ?? "full screen", `${r.mp4.length} bytes`)
          const what = region ? `the region ${region.width}x${region.height} at (${region.x}, ${region.y})` : "the whole screen"
          return result(`Recorded ${secs} s of ${what} (${r.backend}, video ${r.width}x${r.height}). The video is attached.`, r.mp4, "screen.mp4", input.save_to, dir)
        },
      })
    if (tools.length)
      await ctx.tool.transform((editor) => {
        for (const t of tools) editor.add(t as never)
      })

    await ctx.session.hook("context", async (event) => {
      const ok = await applies(event.model)
      log("context", `${event.model.providerID}/${event.model.id}`, "applies", ok)
      if (!ok) return
      const n = hideVideos(event.messages as unknown as Record<string, any>[], store, opts.maxBytes)
      if (n) log(`${n} video(s) carried past OpenCode's media gate`)
    })

    await ctx.session.hook("http.request", async (event) => {
      if (!store.size) return
      const req = event.request
      if (!/json/i.test(req.headers.get("content-type") ?? "")) return
      const text = await req.clone().text()
      if (!text.includes(MARK_OPEN)) return
      const body = JSON.parse(text)
      const n = restoreVideos(body, store)
      log("http.request", event.kind, req.url, `${n} video part(s) restored`)
      if (!n) return
      const headers = new Headers(req.headers)
      headers.delete("content-length")
      event.request = new Request(req.url, { method: req.method, headers, body: JSON.stringify(body), signal: req.signal })
    })
  },
})
