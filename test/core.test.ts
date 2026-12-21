import assert from "node:assert/strict"
import { test } from "node:test"
import { attachedVideoPaths, hideVideos, marker, MARK_OPEN, restoreVideos, splitMarkers, videoMimeOf, VideoStore } from "../src/core.ts"

const b64 = Buffer.from("fake mp4 bytes").toString("base64")
const dataUrl = `data:video/mp4;base64,${b64}`

test("a user video part becomes a marker and comes back as video_url (Chat Completions)", () => {
  const store = new VideoStore()
  const messages: any[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "Is the wheel turning the right way?" },
        { type: "media", media: { source: { type: "base64", data: b64 }, mediaType: "video/mp4" }, filename: "wheel.mp4" },
      ],
    },
  ]
  assert.equal(hideVideos(messages, store), 1)
  assert.equal(messages[0].content[1].type, "text")
  assert.ok(messages[0].content[1].text.startsWith(MARK_OPEN))

  // what OpenCode's Chat encoder would build from that
  const body: any = {
    model: "m",
    messages: [{ role: "user", content: [{ type: "text", text: "Is the wheel turning the right way?" }, { type: "text", text: messages[0].content[1].text }] }],
  }
  assert.equal(restoreVideos(body, store), 1)
  assert.deepEqual(body.messages[0].content[1], { type: "video_url", video_url: { url: dataUrl } })
})

test("bytes sources and string user content", () => {
  const store = new VideoStore()
  const messages: any[] = [{ role: "user", content: [{ type: "media", media: { source: { type: "bytes", data: Buffer.from("fake mp4 bytes") }, mediaType: "video/webm" } }] }]
  hideVideos(messages, store)
  const text = `look: ${messages[0].content[0].text} thanks`
  const body: any = { messages: [{ role: "user", content: text }] }
  assert.equal(restoreVideos(body, store), 1)
  assert.deepEqual(body.messages[0].content, [
    { type: "text", text: "look: " },
    { type: "video_url", video_url: { url: `data:video/webm;base64,${b64}` } },
    { type: "text", text: " thanks" },
  ])
})

test("images and other media are left alone", () => {
  const store = new VideoStore()
  const image = { type: "media", media: { source: { type: "base64", data: "iVBOR" }, mediaType: "image/png" } }
  const messages: any[] = [{ role: "user", content: [image] }]
  assert.equal(hideVideos(messages, store), 0)
  assert.equal(messages[0].content[0], image)
})

test("a tool's video moves into a user message after the tool results", () => {
  const store = new VideoStore()
  const messages: any[] = [
    { role: "tool", content: [{ type: "tool-result", id: "c1", name: "read", result: { type: "content", value: [{ type: "file", mime: "video/mp4", uri: dataUrl, name: "clip.mp4" }] } }] },
  ]
  assert.equal(hideVideos(messages, store), 1)
  const hidden = messages[0].content[0].result.value[0]
  assert.equal(hidden.type, "text")
  const body: any = {
    messages: [
      { role: "user", content: "read clip.mp4" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: hidden.text },
      { role: "assistant", content: "next" },
    ],
  }
  assert.equal(restoreVideos(body, store), 1)
  assert.equal(body.messages.length, 5)
  assert.equal(body.messages[2].content, "[video attached in the next user message]")
  assert.equal(body.messages[3].role, "user")
  assert.deepEqual(body.messages[3].content[1], { type: "video_url", video_url: { url: dataUrl } })
  assert.equal(body.messages[4].content, "next")
})

test("Responses bodies get input_video parts", () => {
  const store = new VideoStore()
  const token = store.put(dataUrl)
  const body: any = { input: [{ role: "user", content: [{ type: "input_text", text: `see ${marker(token)}` }] }] }
  assert.equal(restoreVideos(body, store), 1)
  assert.deepEqual(body.input[0].content, [{ type: "input_text", text: "see " }, { type: "input_video", video_url: dataUrl }])
})

test("unknown markers and other bodies are left alone", () => {
  const store = new VideoStore()
  const text = `${marker("0".repeat(24))} hi`
  assert.deepEqual(splitMarkers(text, store), [text])
  const gemini: any = { contents: [{ parts: [{ text }] }] }
  assert.equal(restoreVideos(gemini, store), 0)
})

test("a video attached by path only (OpenCode Desktop: application/octet-stream) is read and carried", () => {
  const store = new VideoStore()
  const read: string[] = []
  const load = (path: string, mime: string) => (read.push(`${path} ${mime}`), path.includes("missing") ? undefined : dataUrl)
  const text = "what is in this video?\nAttached file: `/home/me/Downloads/sample-5s.mp4`\nAttached file: `/home/me/notes.txt`\nAttached file: `/home/me/missing.webm`"
  const messages: any[] = [
    { role: "user", content: [{ type: "text", text }] },
    { role: "assistant", content: [{ type: "text", text: "Attached file: `/home/me/other.mp4`" }] },
  ]
  assert.equal(hideVideos(messages, store, { load }), 1)
  assert.deepEqual(read, ["/home/me/Downloads/sample-5s.mp4 video/mp4", "/home/me/missing.webm video/webm"])
  assert.equal(messages[0].content.length, 2)
  assert.equal(messages[0].content[0].text, text)
  assert.ok(messages[0].content[1].text.startsWith(MARK_OPEN))
  assert.equal(messages[1].content[0].text, "Attached file: `/home/me/other.mp4`")
  const body: any = { messages: [{ role: "user", content: [{ type: "text", text: messages[0].content[0].text + messages[0].content[1].text }] }] }
  assert.equal(restoreVideos(body, store), 1)
  assert.deepEqual(body.messages[0].content[1], { type: "video_url", video_url: { url: dataUrl } })
})

test("attachment lines: backticks, a mention label, bare names; video extensions only", () => {
  assert.deepEqual(attachedVideoPaths("Attached file (@clip.MOV): `C:\\Users\\me\\clip.MOV`"), ["C:\\Users\\me\\clip.MOV"])
  assert.deepEqual(attachedVideoPaths("Attached file: /tmp/a.webm\nAttached file: /tmp/a.webm"), ["/tmp/a.webm"])
  assert.deepEqual(attachedVideoPaths("Attached file: `src/app.ts`\nsee clip.mp4"), [])
  assert.equal(videoMimeOf("x.mkv"), "video/x-matroska")
  assert.equal(videoMimeOf("x.ts"), undefined)
})

test("a media part typed application/octet-stream with a video file name is carried as video", () => {
  const store = new VideoStore()
  const messages: any[] = [
    { role: "user", content: [{ type: "media", media: { source: { type: "base64", data: b64 }, mediaType: "application/octet-stream" }, filename: "clip.webm" }] },
  ]
  let loaded = 0
  assert.equal(hideVideos(messages, store, { load: () => (loaded++, dataUrl) }), 1)
  assert.equal(loaded, 0)
  const body: any = { messages: [{ role: "user", content: messages[0].content[0].text }] }
  restoreVideos(body, store)
  assert.deepEqual(body.messages[0].content, [{ type: "video_url", video_url: { url: `data:video/webm;base64,${b64}` } }])
})

test("a mode a tool asked for travels in the video part (Chat: inside video_url; Responses: on the part)", () => {
  const store = new VideoStore()
  const messages: any[] = [
    { role: "tool", content: [{ type: "tool-result", id: "c1", name: "watch_video", result: { type: "content", value: [{ type: "file", mime: "video/mp4", uri: dataUrl }] } }] },
  ]
  hideVideos(messages, store, { extraOf: (url) => (url === dataUrl ? { mode: "detail" } : undefined) })
  const token = messages[0].content[0].result.value[0].text
  const chat: any = { messages: [{ role: "tool", tool_call_id: "c1", content: token }] }
  restoreVideos(chat, store)
  assert.deepEqual(chat.messages[1].content[1], { type: "video_url", video_url: { url: dataUrl, mode: "detail" } })
  const responses: any = { input: [{ type: "function_call_output", call_id: "c1", output: token }] }
  restoreVideos(responses, store)
  assert.deepEqual(responses.input[1].content[1], { type: "input_video", video_url: dataUrl, mode: "detail" })
  // the same video without a mode is another entry, and its part has no extra fields
  assert.notEqual(store.put(dataUrl), store.put(dataUrl, { mode: "detail" }))
  assert.deepEqual(store.get(store.put(dataUrl)), { url: dataUrl })
})

test("the same video gets the same marker (stable prompts for prefix caches)", () => {
  const store = new VideoStore()
  assert.equal(store.put(dataUrl), store.put(dataUrl))
  const small = new VideoStore(2)
  small.put("data:video/mp4;base64,AAA")
  small.put("data:video/mp4;base64,BBB")
  small.put("data:video/mp4;base64,CCC")
  assert.equal(small.size, 2)
})

test("fitWithin scales down to the long side and never up", async () => {
  const { fitWithin } = await import("../src/screen.ts")
  assert.deepEqual(fitWithin(2560, 1600, 1920), { width: 1920, height: 1200 })
  assert.deepEqual(fitWithin(1080, 3840, 1920), { width: 540, height: 1920 })
  assert.deepEqual(fitWithin(400, 300, 1920), { width: 400, height: 300 })
})

test("toUrl keeps URLs and turns paths into file:// URLs", async () => {
  const { toUrl } = await import("../src/recorder.ts")
  assert.equal(toUrl("https://example.com/a", "/x"), "https://example.com/a")
  assert.equal(toUrl("about:blank", "/x"), "about:blank")
  // resolve() rebases POSIX paths onto the current drive on Windows, so the
  // fixtures have to be platform-native: the code is right, the fixtures were
  // platform-blind.
  const win = process.platform === "win32"
  assert.equal(
    toUrl("game/index.html", win ? "C:\\home\\me\\proj" : "/home/me/proj"),
    win ? "file:///C:/home/me/proj/game/index.html" : "file:///home/me/proj/game/index.html",
  )
  assert.equal(
    toUrl(win ? "C:\\abs\\page.html" : "/abs/page.html", "/x"),
    win ? "file:///C:/abs/page.html" : "file:///abs/page.html",
  )
})
