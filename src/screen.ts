// Records the screen (all of it or a region) to an mp4, for record_screen (index.ts).  One backend per system:
//   Linux, GNOME on Wayland: GNOME Shell's own screencast service (org.gnome.Shell.Screencast) through Python's gi, because
//                            the recording lives as long as the D-Bus connection that started it
//   Linux, X11:              ffmpeg x11grab
//   Linux, other Wayland:    wf-recorder (wlroots compositors), when installed
//   macOS:                   ffmpeg avfoundation (needs the Screen Recording permission for the app running OpenCode)
//   Windows:                 ffmpeg gdigrab
// The raw capture is then re-encoded to H.264 at a constant frame rate, at most `maxSide` pixels on its long side.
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

const isGnomeWayland = () =>
  process.platform === "linux" && process.env.XDG_SESSION_TYPE === "wayland" && /gnome/i.test(process.env.XDG_CURRENT_DESKTOP ?? "")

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
  if (process.platform === "linux" && process.env.XDG_SESSION_TYPE === "wayland") {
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
  const common = ["-v", "error", "-y", "-framerate", String(o.fps)]
  const tail = ["-t", secs, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", file]
  if (process.platform === "linux") {
    const display = process.env.DISPLAY ?? ":0"
    await run(ffmpeg, [...common, ...(r ? ["-video_size", `${r.width}x${r.height}`] : []), "-f", "x11grab", "-i", r ? `${display}+${r.x},${r.y}` : display, ...tail])
    return { file, backend: "x11grab" }
  }
  if (process.platform === "win32") {
    await run(ffmpeg, [...common, ...(r ? ["-offset_x", String(r.x), "-offset_y", String(r.y), "-video_size", `${r.width}x${r.height}`] : []), "-f", "gdigrab", "-i", "desktop", ...tail])
    return { file, backend: "gdigrab" }
  }
  if (process.platform === "darwin") {
    // the first screen device; a region is cropped afterwards
    await run(ffmpeg, [...common, "-f", "avfoundation", "-capture_cursor", "1", "-i", "Capture screen 0:none",
      ...(r ? ["-vf", `crop=${r.width}:${r.height}:${r.x}:${r.y}`] : []), ...tail])
    return { file, backend: "avfoundation" }
  }
  throw new Error(`recording the screen is not supported on ${process.platform}`)
}

/** Records the screen (or a region) for `o.seconds` and returns an H.264 mp4. */
export const recordScreen = async (o: ScreenOptions): Promise<ScreenRecording> => {
  const ffmpeg = findFfmpeg(o.ffmpeg)
  if (!ffmpeg) throw new Error("ffmpeg was not found on PATH (set the plugin's ffmpeg option)")
  if (o.region && (o.region.width < 16 || o.region.height < 16)) throw new Error("the region must be at least 16 x 16 pixels")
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
