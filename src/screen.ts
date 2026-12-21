// Records the screen (all of it or a region) to an mp4, for record_screen, and takes one still image of it, for
// screenshot_screen (index.ts).  One backend per system:
//   Linux, GNOME on Wayland: GNOME Shell's own screencast service (org.gnome.Shell.Screencast) through Python's gi, because
//                            the recording lives as long as the D-Bus connection that started it
//   Linux, X11:              ffmpeg x11grab
//   Linux, other Wayland:    wf-recorder (wlroots compositors), when installed
//   macOS:                   ffmpeg avfoundation (needs the Screen Recording permission for the app running OpenCode)
//   Windows:                 ffmpeg gdigrab
// The raw capture is then re-encoded to H.264 at a constant frame rate, at most `maxSide` pixels on its long side.
// A still is one frame from the same ffmpeg grabber.  On Wayland, where that grabber sees nothing: grim (wlroots compositors) or
// spectacle (KDE) when installed, else the last frame of a one-second recording (GNOME has no screenshot call open to us).
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findFfmpeg, findProgram } from "./recorder.ts"

export type Region = { x: number; y: number; width: number; height: number }

export type ScreenOptions = {
  seconds: number
  region?: Region
  fps: number
  maxSide: number
  ffmpeg?: string
  signal?: AbortSignal
}

export type ScreenRecording = { mp4: Buffer; backend: string; width: number; height: number }

const run = (cmd: string, args: string[], input?: string) =>
  new Promise<string>((ok, fail) => {
    const p = spawn(cmd, args, { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] })
    let out = ""
    let err = ""
    p.stdout!.on("data", (d) => (out += String(d)))
    p.stderr!.on("data", (d) => (err += String(d)))
    p.on("error", fail)
    p.on("exit", (code) => (code === 0 ? ok(out) : fail(new Error(`${cmd.split(/[\\/]/).pop()} failed (${code}): ${err.trim().split("\n").slice(-3).join(" | ")}`))))
    if (input !== undefined) p.stdin!.end(input)
  })

// Python helper for GNOME: start, wait, stop, all on one session-bus connection.  argv: out seconds fps [x y w h]
const GNOME_PY = String.raw`
import sys, time
from gi.repository import Gio, GLib
out, secs, fps = sys.argv[1], float(sys.argv[2]), int(sys.argv[3])
area = [int(v) for v in sys.argv[4:8]]
bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
def call(method, args, sig):
    return bus.call_sync("org.gnome.Shell.Screencast", "/org/gnome/Shell/Screencast", "org.gnome.Shell.Screencast",
                         method, GLib.Variant(sig, args) if sig else None, None, Gio.DBusCallFlags.NONE, 15000, None).unpack()
opts = {"framerate": GLib.Variant("i", fps), "draw-cursor": GLib.Variant("b", True)}
ok, path = call("ScreencastArea", (*area, out, opts), "(iiiisa{sv})") if area else call("Screencast", (out, opts), "(sa{sv})")
if not ok:
    sys.exit("GNOME refused to start the screencast")
time.sleep(secs)
call("StopScreencast", None, None)
print(path)
`

// a background service may lack XDG_SESSION_TYPE; WAYLAND_DISPLAY then tells
const isWayland = () =>
  process.platform === "linux" && (process.env.XDG_SESSION_TYPE ? process.env.XDG_SESSION_TYPE === "wayland" : !!process.env.WAYLAND_DISPLAY)

const isGnomeWayland = () =>
  isWayland() && /gnome/i.test(process.env.XDG_CURRENT_DESKTOP ?? "")

/** ffmpeg's own screen grabber on this system: its input arguments, and a filter when the region has to be cropped. */
const grabber = (r: Region | undefined, fps: number): { backend: string; input: string[]; filter: string[] } => {
  const rate = ["-framerate", String(fps)]
  const size = r ? ["-video_size", `${r.width}x${r.height}`] : []
  if (process.platform === "linux") {
    const display = process.env.DISPLAY ?? ":0"
    return { backend: "x11grab", input: [...rate, ...size, "-f", "x11grab", "-i", r ? `${display}+${r.x},${r.y}` : display], filter: [] }
  }
  if (process.platform === "win32") {
    const offset = r ? ["-offset_x", String(r.x), "-offset_y", String(r.y)] : []
    return { backend: "gdigrab", input: [...rate, ...offset, ...size, "-f", "gdigrab", "-i", "desktop"], filter: [] }
  }
  if (process.platform === "darwin") {
    // the first screen device; a region is cropped afterwards
    return {
      backend: "avfoundation",
      input: [...rate, "-f", "avfoundation", "-capture_cursor", "1", "-i", "Capture screen 0:none"],
      filter: r ? ["-vf", `crop=${r.width}:${r.height}:${r.x}:${r.y}`] : [],
    }
  }
  throw new Error(`capturing the screen is not supported on ${process.platform}`)
}

/** The raw capture as a file in `work`; returns its path and the backend's name. */
const capture = async (o: ScreenOptions, work: string, ffmpeg: string): Promise<{ file: string; backend: string }> => {
  const r = o.region
  const secs = String(o.seconds)
  if (isGnomeWayland()) {
    const python = findProgram(["python3", "python"])
    if (!python) throw new Error("recording the screen on GNOME needs python3 with its gi bindings (python3-gi)")
    const args = ["-c", GNOME_PY, join(work, "raw.webm"), secs, String(o.fps), ...(r ? [r.x, r.y, r.width, r.height].map(String) : [])]
    const out = (await run(python, args)).trim()
    const file = existsSync(out) ? out : join(work, "raw.webm")
    return { file, backend: "gnome-screencast" }
  }
  if (isWayland()) {
    const wf = findProgram(["wf-recorder"])
    if (!wf) throw new Error("recording the screen on this Wayland desktop needs wf-recorder (GNOME and X11 work without it)")
    const file = join(work, "raw.mp4")
    const p = spawn(wf, ["-f", file, ...(r ? ["-g", `${r.x},${r.y} ${r.width}x${r.height}`] : [])], { stdio: "ignore" })
    await new Promise((ok) => setTimeout(ok, o.seconds * 1000))
    p.kill("SIGINT")
    await new Promise((ok) => p.on("exit", ok))
    return { file, backend: "wf-recorder" }
  }
  const file = join(work, "raw.mkv")
  const g = grabber(r, o.fps)
  await run(ffmpeg, ["-v", "error", "-y", ...g.input, ...g.filter, "-t", secs, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", file])
  return { file, backend: g.backend }
}

const checked = (ffmpegOption: string | undefined, region: Region | undefined): string => {
  const ffmpeg = findFfmpeg(ffmpegOption)
  if (!ffmpeg) throw new Error("ffmpeg was not found on PATH (set the plugin's ffmpeg option)")
  if (region && (region.width < 16 || region.height < 16)) throw new Error("the region must be at least 16 x 16 pixels")
  return ffmpeg
}

/** Records the screen (or a region) for `o.seconds` and returns an H.264 mp4. */
export const recordScreen = async (o: ScreenOptions): Promise<ScreenRecording> => {
  const ffmpeg = checked(o.ffmpeg, o.region)
  const work = await mkdtemp(join(tmpdir(), "opencode-screen-"))
  try {
    const { file, backend } = await capture(o, work, ffmpeg)
    if (!existsSync(file)) throw new Error(`the ${backend} recording produced no file`)
    const out = join(work, "screen.mp4")
    const m = o.maxSide
    await run(ffmpeg, [
      "-v", "error", "-y", "-i", file,
      "-vf", `fps=${o.fps},scale='if(gt(iw,ih),min(${m},iw),-2)':'if(gt(iw,ih),-2,min(${m},ih))',scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-movflags", "+faststart", out,
    ])
    const probe = findProgram(["ffprobe"])
    let width = 0
    let height = 0
    if (probe) {
      const dims = await run(probe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", out]).catch(() => "")
      ;[width, height] = dims.trim().split(",").map(Number)
    }
    return { mp4: await readFile(out), backend, width: width || 0, height: height || 0 }
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

/** The size of a width x height image scaled down (never up) to at most `maxSide` pixels on its long side. */
export const fitWithin = (width: number, height: number, maxSide: number) => {
  const k = Math.min(1, maxSide / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) }
}

export type Screenshot = { jpeg: Buffer; backend: string; width: number; height: number; sourceWidth: number; sourceHeight: number }

/** A still on Wayland, written to `raw` as a PNG; returns the backend's name. */
const waylandStill = async (region: Region | undefined, work: string, raw: string, ffmpeg: string): Promise<string> => {
  const r = region
  if (!isGnomeWayland()) {
    const kde = /kde/i.test(process.env.XDG_CURRENT_DESKTOP ?? "")
    const grim = kde ? undefined : findProgram(["grim"])
    if (grim) {
      await run(grim, [...(r ? ["-g", `${r.x},${r.y} ${r.width}x${r.height}`] : []), raw])
      return "grim"
    }
    const spectacle = findProgram(["spectacle"])
    if (spectacle) {
      const full = join(work, "full.png")
      await run(spectacle, ["-b", "-n", "-f", "-o", full])
      await run(ffmpeg, ["-v", "error", "-y", "-i", full, ...(r ? ["-vf", `crop=${r.width}:${r.height}:${r.x}:${r.y}`] : []), "-update", "1", raw])
      return "spectacle"
    }
    if (kde) throw new Error("a screenshot on KDE Wayland needs spectacle")
    if (!findProgram(["wf-recorder"])) throw new Error("a screenshot on this Wayland desktop needs grim (GNOME and X11 work without it)")
  }
  const video = await capture({ seconds: 1, fps: 10, region: r, maxSide: 0 }, work, ffmpeg)
  await run(ffmpeg, ["-v", "error", "-y", "-i", video.file, "-update", "1", raw])      // each frame overwrites the last one
  return video.backend
}

/** One still image of the screen (or a region) as a JPEG, at most `maxSide` pixels on its long side. */
export const screenshotScreen = async (o: { region?: Region; maxSide: number; ffmpeg?: string }): Promise<Screenshot> => {
  const ffmpeg = checked(o.ffmpeg, o.region)
  const work = await mkdtemp(join(tmpdir(), "opencode-screen-"))
  try {
    const raw = join(work, "raw.png")
    let backend: string
    if (isWayland()) {
      backend = await waylandStill(o.region, work, raw, ffmpeg)
    } else {
      const g = grabber(o.region, 30)
      backend = g.backend
      await run(ffmpeg, ["-v", "error", "-y", ...g.input, ...g.filter, "-frames:v", "1", "-update", "1", raw])
    }
    if (!existsSync(raw)) throw new Error(`the ${backend} capture produced no image`)
    const head = await readFile(raw)
    const sourceWidth = head.readUInt32BE(16)      // PNG: IHDR is always the first chunk
    const sourceHeight = head.readUInt32BE(20)
    const { width, height } = fitWithin(sourceWidth, sourceHeight, o.maxSide)
    const out = join(work, "screen.jpg")
    await run(ffmpeg, ["-v", "error", "-y", "-i", raw, "-vf", `scale=${width}:${height}:flags=lanczos,format=yuvj444p`, "-q:v", "2", "-update", "1", out])
    return { jpeg: await readFile(out), backend, width, height, sourceWidth, sourceHeight }
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}
