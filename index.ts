// opencode-video-input: lets video attachments reach Chat Completions / Responses models that declare video input.
// See README.md.  The logic is in src/core.ts; this file wires it to OpenCode V2's plugin hooks.
import { appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import { hideVideos, MARK_OPEN, restoreVideos, VideoStore } from "./src/core.ts"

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
