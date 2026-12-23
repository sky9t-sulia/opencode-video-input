// opencode-video-input: lets video attachments reach Chat Completions / Responses models that declare video input.
// See README.md.  The logic is in src/core.ts; this file wires it to OpenCode V2's plugin hooks.
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin"
import { hideVideos, MARK_OPEN, restoreVideos, videoKey, videoMimeOf, VideoStore, type VideoLoader } from "./src/core.ts"
import { findFfmpeg, recordPage, screenshotPage, toUrl, trimVideo } from "./src/recorder.ts"
import { recordScreen, screenshotScreen, type Region } from "./src/screen.ts"
import { recordTab, shapeOf } from "./src/tab.ts"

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
  /** Add the screenshot_page tool (one still image of a web page in a headless browser). Default: the same as recordPage. */
  screenshotPage?: boolean
  /** Add the screenshot_screen tool (one still image of the real screen or a region of it). Default: the same as recordScreen. */
  screenshotScreen?: boolean
  /** Add the record_tab tool (a tab of OpenCode Desktop's built-in browser, through OpenCode's browser tools). Default true. */
  recordTab?: boolean
  /** Add the watch_video tool (a video file, whole or a part, in a chosen mode). Default true. */
  watchVideo?: boolean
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
    const maxBytes = opts.maxBytes ?? 200 * 1024 * 1024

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

    // Only a model whose capabilities.input lists "video" can use the plugin (or any model, with the force option)
    const takesVideo = (info: ModelInfo | undefined) => opts.force === true || info?.capabilities?.input?.includes("video") === true

    const applies = async (ref: { providerID: string; id: string }) => {
      if (opts.providers?.length && !opts.providers.includes(ref.providerID)) return false
      if (opts.excludeProviders?.includes(ref.providerID)) return false
      const info = await lookup(ref)
      if (NATIVE_PACKAGE.test(info?.package ?? "")) return false
      return takesVideo(info)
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
    // The sampling mode a tool call asked for, by the video's key; the context hook puts it into that video's part.
    // Kept in memory only: after OpenCode restarts, an older video goes back to the server's default.
    const modes = new Map<string, string>()
    const modeOf = (v: unknown) => (v === "motion" || v === "detail" ? v : undefined)
    const result = (text: string, video: Buffer, name: string, saveTo: string | undefined, dir: string, mode?: string, mime = "video/mp4") => {
      let note = ""
      if (saveTo) {
        const path = resolve(dir, saveTo)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, video)
        note = ` Saved to ${path}.`
      }
      const uri = `data:${mime};base64,${video.toString("base64")}`
      if (mode) {
        modes.set(videoKey(uri), mode)
        while (modes.size > 256) modes.delete(modes.keys().next().value as string)
      }
      // said when the model reads the result: what it is looking at, and what the other mode is for
      const how =
        mode === "detail"
          ? ` Mode: detail (fewer frames, higher resolution). Mode "motion" shows more frames, if the movement is hard to follow.`
          : ` Mode: ${mode ?? "default"} (many frames, lower resolution). Mode "detail" is sharper, if what moves or changes is too small to make out.`
      return {
        content: [
          { type: "text" as const, text: text + note + how },
          { type: "file" as const, uri, mime, name },
        ],
      }
    }
    // How the server should sample a video: Strata reads `mode` next to the video's url; a server without it may ignore it
    const MODE_PROP = {
      type: "string",
      enum: ["motion", "detail"],
      description:
        "How the server samples the video. \"motion\" (the default): many frames at a lower resolution, for direction, speed, " +
        "timing and smoothness (animations, physics, anything moving fast). \"detail\": fewer frames at a higher resolution, " +
        "for small moving things and for text inside the video.",
    }
    // The record_* tools sit in the model's direct tool list, while OpenCode's own screenshot tool is reached through code mode
    // (tools.browser.screenshot) and exists only in OpenCode Desktop.  So without a clear limit, and a screenshot tool as easy to
    // reach (screenshot_page, screenshot_screen), models record a video for every visual check.
    const MOTION_ONLY =
      "Only for judging MOTION: direction, speed, timing, smoothness, flicker, physics, how an animation or transition plays. " +
      "Do NOT use it to see how something looks: a scene, layout, colors, lighting, models, text, UI, or whether a page or app " +
      "loaded or a change worked. For those take a screenshot, even when the thing is a game, a 3D scene or an animated page. " +
      "A screenshot is the default way to look; record only when a still image cannot answer the question. "
    const MOTION_PROP = {
      type: "string",
      description:
        "The movement to judge, as a question a still image cannot answer, for example \"does the wheel spin the way it rolls?\" " +
        "or \"does the menu slide in without a jump?\". If you cannot name one, do not record: take a screenshot.",
    }
    // said with every recording, so one recording does not lead to a second one for the still things
    const judge = (motion: unknown) =>
      `${typeof motion === "string" && motion.trim() ? ` To judge: ${motion.trim().slice(0, 300)}` : ""}` +
      "\nUse this video for the motion only. To check how things look, take a screenshot; do not record again for that."
    const REGION_PROPS = {
      x: { type: "number", description: "Left edge of the region, in screen pixels (with y, width and height)." },
      y: { type: "number", description: "Top edge of the region." },
      width: { type: "number", description: "Region width." },
      height: { type: "number", description: "Region height." },
    }
    const regionOf = (input: any): Region | undefined =>
      [input.x, input.y, input.width, input.height].every((v) => typeof v === "number")
        ? { x: Math.round(input.x), y: Math.round(input.y), width: Math.round(input.width), height: Math.round(input.height) }
        : undefined
    const regionText = (r: Region | undefined) => (r ? `the region ${r.width}x${r.height} at (${r.x}, ${r.y})` : "the whole screen")
    const pageShots = opts.screenshotPage ?? opts.recordPage !== false
    const screenshots = opts.screenshotScreen ?? opts.recordScreen === true
    // a screenshot tool's result, saved too when asked
    const still = async (text: string, jpeg: Buffer, name: string, saveTo: unknown, sessionID: string) => {
      let note = ""
      if (saveTo) {
        const path = resolve(await sessionDir(sessionID), String(saveTo))
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, jpeg)
        note = ` Saved to ${path}.`
      }
      return {
        content: [
          { type: "text" as const, text: text + note },
          { type: "file" as const, uri: `data:image/jpeg;base64,${jpeg.toString("base64")}`, mime: "image/jpeg", name },
        ],
      }
    }
    const consoleNote = (lines: string[]) =>
      lines.length ? `\nPage console (${lines.length}):\n${lines.slice(-20).join("\n")}` : "\nPage console: no errors or warnings."
    const tools: Array<Record<string, unknown>> = []
    if (pageShots)
      tools.push({
        name: "screenshot_page",
        options: { codemode: false },
        description:
          "Take a screenshot of a web page (a URL or a local .html file) in a headless browser, and look at it. This is the default " +
          "way to check how a page looks: layout, colors, text, UI, a chart, one moment of a game or 3D scene, or whether the page " +
          "loads. The page's console errors and uncaught exceptions are returned too. Optional `script` runs in the page right " +
          "before the screenshot (for example to click a button, scroll or move the camera). It opens the page fresh, " +
          "without anyone's login or clicks, and works everywhere. Only if you have OpenCode's built-in browser AND the page is " +
          "already open in it, or needs its login or state, capture that tab with the browser tools (tools.browser.screenshot) " +
          "instead. With no built-in browser, always use this tool; do not search for another one.",
        input: {
          type: "object",
          properties: {
            url: { type: "string", description: "http(s) URL, file:// URL, or a path to an .html file (relative to the project)" },
            width: { type: "number", description: "Viewport width in pixels. Default 1280." },
            height: { type: "number", description: "Viewport height in pixels. Default 720." },
            full_page: { type: "boolean", description: "The whole page from top to bottom, not only the viewport. Default false." },
            wait_ms: { type: "number", description: "Wait after the page has loaded before the screenshot, in ms. Default 1000." },
            script: { type: "string", description: "JavaScript run in the page right before the screenshot; a returned promise is awaited." },
            save_to: { type: "string", description: "Also save the image to this path, as a .jpg (relative to the project)." },
          },
          required: ["url"],
          additionalProperties: false,
        },
        execute: async (input: any, tctx: { sessionID: string; signal?: AbortSignal }) => {
          const url = toUrl(String(input.url), await sessionDir(tctx.sessionID))
          const r = await screenshotPage({
            url,
            width: int(input.width, 1280, 160, 3840),
            height: int(input.height, 720, 120, 2160),
            fullPage: input.full_page === true,
            waitMs: int(input.wait_ms, 1000, 0, 60_000),
            script: typeof input.script === "string" ? input.script : undefined,
            browser: opts.browser,
            extraArgs: opts.browserArgs,
            signal: tctx.signal,
          })
          log("screenshot_page", url, `${r.width}x${r.height}`, `${r.jpeg.length} bytes`)
          const more = r.pageHeight > r.height ? ` The page is ${r.pageHeight} pixels tall; this shows ${input.full_page === true ? `the first ${r.height}` : "the viewport only"}.` : ""
          return still(`Screenshot of ${url} (${r.width}x${r.height}).${more}${consoleNote(r.console)}`, r.jpeg, "page.jpg", input.save_to, tctx.sessionID)
        },
      })
    if (screenshots)
      tools.push({
        name: "screenshot_screen",
        options: { codemode: false },
        description:
          "Take a screenshot of the real screen, all of it or a region, and look at it. This is the default way to check how " +
          "something outside a browser page looks: a game or its scene, an editor (Unity, Godot, Blender), a desktop app, a native " +
          "window. Give x, y, width and height (screen pixels) for one window or area; a smaller region shows small text and " +
          "detail more sharply. It captures what is on screen now, so bring the window to the front first." +
          (pageShots ? " For a web page use screenshot_page." : ""),
        input: {
          type: "object",
          properties: {
            ...REGION_PROPS,
            save_to: { type: "string", description: "Also save the image to this path, as a .jpg (relative to the project)." },
          },
          additionalProperties: false,
        },
        execute: async (input: any, tctx: { sessionID: string }) => {
          const region = regionOf(input)
          const r = await screenshotScreen({ region, maxSide: 1920, ffmpeg: opts.ffmpeg })
          log("screenshot_screen", r.backend, region ?? "full screen", `${r.jpeg.length} bytes`)
          // a scaled image's pixels are not screen pixels: say so, since the next call's region is in screen pixels
          const scale = (region?.width ?? r.sourceWidth) / r.width
          const scaled =
            Math.abs(scale - 1) < 0.001
              ? ""
              : ` Scaled from ${region?.width ?? r.sourceWidth}x${region?.height ?? r.sourceHeight}: multiply positions in the image by ${scale.toFixed(3)} to get screen pixels${region ? " from the region's corner" : ""}.`
          return still(`Screenshot of ${regionText(region)} (image ${r.width}x${r.height}).${scaled}`, r.jpeg, "screen.jpg", input.save_to, tctx.sessionID)
        },
      })
    if (opts.recordPage !== false)
      tools.push({
        name: "record_page",
        options: { codemode: false },
        description:
          "Record a short video of a web page (a URL or a local .html file) running in a headless browser, and watch it. " +
          MOTION_ONLY +
          (pageShots
            ? "Take that screenshot with the screenshot_page tool. "
            : "Take that screenshot with a headless browser's --screenshot switch from the shell, and open the image with the read tool. ") +
          "It opens the page fresh; for the motion of a page already open in OpenCode's built-in browser, use record_tab if you " +
          "have it. The page's console errors and uncaught exceptions are returned too. Optional `script` runs in the page right before " +
          "recording (for example to click a button, start an animation or move the camera).",
        input: {
          type: "object",
          properties: {
            motion: MOTION_PROP,
            url: { type: "string", description: "http(s) URL, file:// URL, or a path to an .html file (relative to the project)" },
            seconds: { type: "number", description: `How long to record, 0.5 to ${maxSeconds}. Default 3.` },
            width: { type: "number", description: "Viewport width in pixels. Default 1280." },
            height: { type: "number", description: "Viewport height in pixels. Default 720." },
            wait_ms: { type: "number", description: "Wait after the page has loaded before recording, in ms. Default 1000." },
            fps: { type: "number", description: "Frame rate of the video. Default 30." },
            script: { type: "string", description: "JavaScript run in the page right before recording; a returned promise is awaited." },
            save_to: { type: "string", description: "Also save the mp4 to this path (relative to the project)." },
            mode: MODE_PROP,
          },
          required: ["url", "motion"],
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
          return result(`Recorded ${r.seconds.toFixed(1)} s of ${url} (${r.frames} frames captured). The video is attached.${judge(input.motion)}${consoleNote(r.console)}`, r.mp4, "page.mp4", input.save_to, dir, modeOf(input.mode))
        },
      })
    if (opts.recordScreen === true)
      tools.push({
        name: "record_screen",
        options: { codemode: false },
        description:
          "Record a short video of the real screen, all of it or a region, and watch it: for movement outside a browser page, in " +
          "desktop apps, games, native windows, editors, emulators. " +
          MOTION_ONLY +
          (screenshots
            ? "Take that screenshot with the screenshot_screen tool. "
            : "Take that screenshot with the app's or engine's own screenshot command, or a screen capture from the shell, and " +
              "open the image with the read tool. ") +
          "Give x, y, width and height (screen pixels) to record just one window or area.",
        input: {
          type: "object",
          properties: {
            motion: MOTION_PROP,
            seconds: { type: "number", description: `How long to record, 0.5 to ${maxSeconds}. Default 3.` },
            ...REGION_PROPS,
            fps: { type: "number", description: "Frame rate of the video. Default 15." },
            save_to: { type: "string", description: "Also save the mp4 to this path (relative to the project)." },
            mode: MODE_PROP,
          },
          required: ["motion"],
          additionalProperties: false,
        },
        execute: async (input: any, tctx: { sessionID: string; signal?: AbortSignal }) => {
          const dir = await sessionDir(tctx.sessionID)
          const region = regionOf(input)
          const secs = seconds(input.seconds, 3)
          const r = await recordScreen({ seconds: secs, region, fps: int(input.fps, 15, 1, 60), maxSide: 1920, ffmpeg: opts.ffmpeg, signal: tctx.signal })
          log("record_screen", r.backend, region ?? "full screen", `${r.mp4.length} bytes`)
          return result(`Recorded ${secs} s of ${regionText(region)} (${r.backend}, video ${r.width}x${r.height}). The video is attached.${judge(input.motion)}`, r.mp4, "screen.mp4", input.save_to, dir, modeOf(input.mode))
        },
      })
    // OpenCode's own browser tools ("screenshot" in namespace "browser", "list" in "browser.tabs", ...), run as part of this
    // tool call: same session, agent and permissions, so the person's browser rules apply to record_tab as to the agent.
    const browserCall = (tctx: Record<string, any>) => async (name: string, input: Record<string, unknown>) => {
      const dot = name.lastIndexOf(".")
      const short = name.slice(dot + 1)
      const ns = dot < 0 ? "browser" : `browser.${name.slice(0, dot)}`
      const all = (await (ctx.tool as unknown as { list: () => Promise<any[]> }).list()) ?? []
      const t = all.find((x) => x?.name === short && (x?.options?.namespace ?? x?.namespace) === ns) ?? all.find((x) => x?.name === `${ns}.${short}`)
      if (!t?.execute) {
        const seen = all.filter((x) => /browser/.test(String(x?.options?.namespace ?? x?.namespace ?? x?.name))).map((x) => `${x?.options?.namespace ?? x?.namespace}.${x?.name}`)
        log("browser tool missing", name, seen.length ? seen : all.slice(0, 40).map((x) => x?.name))
        throw new Error(`OpenCode's browser tool ${name} is not available to plugins here (OpenCode Desktop's built-in browser is needed)`)
      }
      return t.execute(input, { ...tctx, progress: typeof tctx.progress === "function" ? tctx.progress : () => {}, signal: tctx.signal })
    }
    if (opts.recordTab !== false)
      tools.push({
        name: "record_tab",
        options: { codemode: false },
        description:
          "Record a short video of a tab in OpenCode's built-in browser (the browser pane beside the conversation), exactly as it " +
          "is now, with whatever was clicked or typed in it, and watch it. " +
          MOTION_ONLY +
          "Screenshots of the tab come from OpenCode's browser tools (tools.browser.screenshot). The video is made of " +
          "back-to-back screenshots of the tab, so it has fewer frames per second than record_page; " +
          "use record_page for smooth motion of a page that does not need the tab's state. Optional `script` runs in the tab " +
          "right before recording (for example to start an animation).",
        input: {
          type: "object",
          properties: {
            motion: MOTION_PROP,
            tab_id: { type: "string", description: "The tab (an id from the browser's tabs.list). Default: your active tab, else the person's selected tab." },
            seconds: { type: "number", description: `How long to record, 0.5 to ${maxSeconds}. Default 3.` },
            max_width: { type: "number", description: "Largest screenshot width in pixels, 100 to 4000. Default 960; smaller is faster." },
            script: { type: "string", description: "JavaScript run in the tab right before recording." },
            save_to: { type: "string", description: "Also save the mp4 to this path (relative to the project)." },
            mode: MODE_PROP,
          },
          required: ["motion"],
          additionalProperties: false,
        },
        execute: async (input: any, tctx: { sessionID: string; signal?: AbortSignal }) => {
          const dir = await sessionDir(tctx.sessionID)
          log("record_tab context", shapeOf(Object.keys(tctx)))
          const r = await recordTab({
            call: browserCall(tctx),
            tabID: typeof input.tab_id === "string" ? input.tab_id : undefined,
            seconds: seconds(input.seconds, 3),
            fps: 30,
            maxWidth: int(input.max_width, 960, 100, 4000),
            script: typeof input.script === "string" ? input.script : undefined,
            ffmpeg: opts.ffmpeg,
            signal: tctx.signal,
            log,
          })
          const rate = r.frames / Math.max(0.001, r.seconds)
          log("record_tab", r.tabID, r.url ?? "", `${r.seconds.toFixed(1)} s`, `${r.frames} frames`, `${rate.toFixed(1)} fps`, `${r.mp4.length} bytes`)
          const what = r.url ? `${r.title ? `"${r.title}" ` : ""}${r.url}` : `tab ${r.tabID}`
          const script = r.scriptResult === undefined ? "" : `\nScript result: ${JSON.stringify(r.scriptResult).slice(0, 500)}`
          return result(`Recorded ${r.seconds.toFixed(1)} s of ${what} (${r.frames} screenshots, about ${rate.toFixed(1)} per second). The video is attached.${judge(input.motion)}${script}`, r.mp4, "tab.mp4", input.save_to, dir, modeOf(input.mode))
        },
      })
    if (opts.watchVideo !== false)
      tools.push({
        name: "watch_video",
        options: { codemode: false },
        description:
          "Watch a video file: one the person attached, one a program wrote (a game's or engine's own recording, a render, a " +
          "screen capture), or any other on disk. Choose `mode` for what you need to see, and `start` / `end` to watch only a " +
          "part of a long video. Use it again in the other mode, or on a shorter part, when one look was not enough. It is for " +
          "videos that already exist: do not record one just to check how something looks, take a screenshot.",
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "The video file (absolute, or relative to the project)." },
            mode: MODE_PROP,
            start: { type: "number", description: "Watch from this second. Default: the beginning." },
            end: { type: "number", description: "Watch up to this second. Default: the end." },
          },
          required: ["path"],
          additionalProperties: false,
        },
        execute: async (input: any, tctx: { sessionID: string; signal?: AbortSignal }) => {
          const dir = await sessionDir(tctx.sessionID)
          const raw = String(input.path)
          const file = raw.startsWith("file:") ? fileURLToPath(raw) : resolve(dir, raw)
          const st = statSync(file)
          if (!st.isFile()) throw new Error(`${file} is not a file`)
          const num = (v: unknown) => (typeof v === "number" && isFinite(v) && v >= 0 ? v : undefined)
          const start = num(input.start)
          const end = num(input.end)
          if (start !== undefined && end !== undefined && end <= start) throw new Error("end must be after start")
          let video: Buffer
          let mime = videoMimeOf(file) ?? "video/mp4"
          if (start !== undefined || end !== undefined) {
            const ffmpeg = findFfmpeg(opts.ffmpeg)
            if (!ffmpeg) throw new Error("cutting a part needs ffmpeg on PATH (set the plugin's ffmpeg option), or watch the whole video")
            video = await trimVideo(file, start, end, ffmpeg)
            mime = "video/mp4"
          } else {
            if (Math.ceil(st.size / 3) * 4 > maxBytes) throw new Error(`the video is ${(st.size / 1048576).toFixed(1)} MiB, over the plugin's maxBytes; watch a part of it with start and end`)
            video = readFileSync(file)
          }
          if (Math.ceil(video.length / 3) * 4 > maxBytes) throw new Error(`the part is ${(video.length / 1048576).toFixed(1)} MiB, over the plugin's maxBytes; watch a shorter part`)
          const mode = modeOf(input.mode)
          const part = start !== undefined || end !== undefined ? `, from ${start ?? 0} s to ${end ?? "the end"}${end !== undefined ? " s" : ""}` : ""
          log("watch_video", file, mode ?? "default mode", part, `${video.length} bytes`)
          return result(`Watching ${file}${part}. The video is attached.`, video, file.split(/[\\/]/).pop() || "video.mp4", undefined, dir, mode, mime)
        },
      })
    if (tools.length)
      await ctx.tool.transform((editor) => {
        for (const t of tools) editor.add(t as never)
      })

    // A video the user attached by path only (OpenCode Desktop does that for files it types as application/octet-stream):
    // read from disk once per file version, a few kept.  Absolute paths only; a path from another machine is skipped.
    const files = new Map<string, string>()
    const loadFile: VideoLoader = (path, mime) => {
      try {
        const file = path.startsWith("file:") ? fileURLToPath(path) : path
        if (!isAbsolute(file)) return undefined
        const st = statSync(file)
        if (!st.isFile() || Math.ceil(st.size / 3) * 4 > maxBytes) {
          log("attached video skipped", file, st.isFile() ? `${st.size} bytes is over maxBytes` : "not a file")
          return undefined
        }
        const key = `${file}|${st.size}|${st.mtimeMs}`
        let url = files.get(key)
        if (!url) {
          url = `data:${mime};base64,${readFileSync(file).toString("base64")}`
          files.set(key, url)
          while (files.size > 4) files.delete(files.keys().next().value as string)
          log("attached video read", file, `${st.size} bytes`)
        }
        return url
      } catch (e) {
        log("attached video not readable", path, String(e))
        return undefined
      }
    }

    // The tools are registered for every model, so they are taken out of each request to a model without video input
    const hideTools = async (event: { model: { providerID: string; id: string }; tools: Record<string, unknown> }) => {
      if (takesVideo(await lookup(event.model))) return
      for (const t of tools) delete event.tools[t.name as string]
    }
    await ctx.session.hook("compaction", hideTools)
    await ctx.session.hook("generate", hideTools)

    await ctx.session.hook("context", async (event) => {
      await hideTools(event)
      const ok = await applies(event.model)
      log("context", `${event.model.providerID}/${event.model.id}`, "applies", ok)
      if (!ok) return
      const n = hideVideos(event.messages as unknown as Record<string, any>[], store, {
        maxBytes,
        load: loadFile,
        extraOf: (url) => {
          const mode = modes.size ? modes.get(videoKey(url)) : undefined
          return mode ? { mode } : undefined
        },
      })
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
