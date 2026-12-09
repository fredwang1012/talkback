# Using the voice and face layer on its own

Talkback's voice and face code is one package, `backend/app/voiceface/`. It reads any text aloud with word timings,
hands a browser a short-lived key for a spoken conversation, lip-syncs a face to what was said, and keeps a library of
voices and faces. None of it needs a book. This page is for someone who wants those pieces in another app.

What it does **not** do: write answers. Finding passages in a book and writing a reply are Talkback's book side
(`/api/retrieve`, `/api/answer`). A host app brings its own text and has this layer speak it.

## Run it

You need Python 3.12 with [uv](https://docs.astral.sh/uv/) and a Boson AI API key.

```bash
git clone https://github.com/fredwang1012/talkback && cd talkback
cp .env.example .env            # then set BOSON_API_KEY=... in .env
cd backend && uv sync
uv run uvicorn app.voiceface.standalone:create_app --factory --port 8000
```

That starts only the voice and face routes: no books are loaded, no search index, no frontend. Check it:

```bash
curl http://localhost:8000/api/health
# {"ok":true,"boson_key_set":true,"access_required":false,"live_faces":false}
```

The full Talkback app (`uv run uvicorn app.main:app`) serves the same routes next to its book routes, so everything
below works there too.

## Settings

Set these in `talkback/.env` or as environment variables. Only the first is required.

| Setting | Default | What it does |
| --- | --- | --- |
| `BOSON_API_KEY` | none | **Required.** Every voice and face call goes to Boson with it. It never leaves the server. Set a monthly spend cap in the Boson workspace first |
| `DATA_DIR` | `talkback/data` | Where audio, clips, voices and faces are kept. Point it at an empty folder to keep this apart from Talkback's books |
| `TALKBACK_ACCESS_TOKEN` | empty | When set, every route below needs the header `X-Talkback-Token: <value>`. Set it for anything reachable from the internet |
| `CORS_ORIGINS` | `http://localhost:5173` | Comma-separated browser origins allowed to call the API. A page served from another origin must be listed |
| `TRUST_PROXY` | `false` | Set `true` only behind a proxy you trust, so rate limits use the real client address |
| `AVATAR_SIZE` | `640x640` | Lip-sync video size. `480x640` and `640x480` cost less |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | empty | Live faces. Off unless all three are set (a LiveKit Cloud project; the free tier works) |
| `LIVE_AVATAR_MAX_SECONDS`, `LIVE_AVATAR_MAX_SESSIONS` | `900`, `2` | How long one live face may run, and how many this server holds at once |
| `USAGE_LOG_FILE` | `true` | Appends every billable call to `DATA_DIR/cache/usage.jsonl` |
| `BOSON_BASE_URL` | `https://api.boson.ai` | |

`PER_USER` (per-account folders behind Google sign-in) works only in the full app: the standalone app refuses to start
with it.

## Read text aloud

Two calls. The first cuts the text into pieces and is free. The second voices one piece, so you pay only for what is
played and can skip or seek.

```bash
curl -s localhost:8000/api/read/chunks -H 'Content-Type: application/json' \
  -d '{"text": "Dr. Smith arrived at 3 p.m. on May 4, 1888. He was late.\n\nNobody minded."}'
```

```json
{"language": "eng", "chunks": [
  {"index": 0, "start": 0, "end": 56, "text": "Dr. Smith arrived at 3 p.m. on May 4, 1888. He was late."},
  {"index": 1, "start": 58, "end": 72, "text": "Nobody minded."}]}
```

```bash
curl -s localhost:8000/api/read/audio -H 'Content-Type: application/json' \
  -d '{"text": "Dr. Smith arrived at 3 p.m. on May 4, 1888. He was late.", "voice": "marcus"}'
```

```json
{"voice": "marcus", "audio_url": "/media/tts/<hash>.mp3", "cached": false,
 "timestamps": [{"start": 0.0, "end": 0.31, "char_start": 0, "char_end": 3}, ...]}
```

Play `audio_url` (an MP3 on the same server) and, as it plays, highlight `text[char_start:char_end]` of the piece
between `start` and `end` seconds.

- **Pieces.** Whole sentences packed up to 280 characters of spoken text (120 for Chinese and Japanese), never across
  a blank line. A single line break is ordinary white space, so text copied from a PDF is fine. At most 50,000
  characters per call.
- **Offsets count Unicode code points**, as Python does. In JavaScript, slice with `Array.from(text)` when the text may
  hold emoji.
- **Voices.** The presets `default`, `chloe`, `eleanor`, `jake`, `marcus`, `nora`, `oliver`, or a voice this server
  cloned (`GET /api/voices`). Anything else is a 400.
- **Other languages.** Send `language` as an ISO 639-3 code (`spa`, `fra`, `zho`...). Word timings exist only for
  English; for other languages `timestamps` is `null` and the caller highlights the whole piece.
- **Speed.** Optional `speed`: `very_slow`, `slow`, `fast` or `very_fast`.
- **Cache.** The same text in the same voice is voiced once and kept in `DATA_DIR/cache/tts`; later calls return
  `"cached": true` and cost nothing.

`POST /api/speak` is the single-sentence form for replies: `{"text", "voice"}` up to 400 characters, with an optional
`emotion` (one of 20, such as `amusement` or `fear`) and `language`. It returns the same shape.

## Highlight text as it is spoken

Every English clip comes with word timings, and the browser code can turn them into events. The code is in
`frontend/src/talk/wordEvents.ts` and knows nothing about books. There are three ways in, from least to most of
Talkback's player.

**1. Your own `<audio>` element.** `followWords` calls you each time the word under the audio's clock changes:

```ts
import { followWords } from "./talk/wordEvents";

const { audio_url, timestamps } = await readAudio(piece.text, "marcus");   // your call to POST /api/read/audio
const audio = new Audio(audio_url);
const stop = timestamps
  ? followWords(audio, timestamps, (word) => highlight(word && [word.charStart, word.charEnd]))
  : () => {};                                    // no timings (not English): highlight the whole piece
audio.onended = stop;
await audio.play();
```

`charStart` and `charEnd` index the text you sent for that piece; add the piece's `start` for a place in the whole
text. Because it reads the audio's own `currentTime`, pausing, changing speed and seeking need no handling.

**2. Talkback's sentence speaker** (`createSentenceSpeaker` in `talk/sentencePlayer.ts`) plays sentences one after
another with prefetch, pause and resume. Give it `onSpeech` and return the clip's `timestamps`:

```ts
const speaker = createSentenceSpeaker(
  async (text) => { const r = await speak(text, "marcus"); return { audio_url: r.audio_url, timestamps: r.timestamps }; },
  undefined,
  { onSpeech: (e) => {
      if (e.type === "start") showSentence(e.text);
      else if (e.type === "word") highlight(e.word && [e.word.charStart, e.word.charEnd]);
      else clearHighlight();                     // "end"; e.completed is false when it was cut off
  } },
);
```

**3. The reader engine** (`ReaderEngine.onSpeech` in `reader/ReaderEngine.ts`) reports the same three events per chunk
of a book, with `index` and `chunk` instead of `text`.

| Event | When | Carries |
| --- | --- | --- |
| `start` | the voice of a sentence or chunk actually begins (after any wait for its face) | `timestamps`, or `null` when the language has none |
| `word` | another word begins | `word`: `{index, charStart, charEnd, start, end}`, or `null` if the audio was moved back to before the first word |
| `end` | the voice is over | `completed`: `false` when it was stopped, interrupted, skipped or replaced by another voice |

- A word stays the current one through the pause before the next word, so the highlight never flickers off.
- Pause and resume are not events: the sentence stays open and the word stays where the voice is.
- A listener that throws is logged to the console and never stops the voice. With no listener, nothing extra runs.
- Following uses `requestAnimationFrame`, so in a hidden tab the events wait and catch up when the tab is shown.
- Not covered: answers spoken through a live face (its audio plays in the LiveKit room, not in an `<audio>` element).

## Hold a spoken conversation

`POST /api/realtime/token` returns `{"value", "expires_at"}`: a Boson Realtime key that lasts 10 minutes. The browser
opens the WebSocket itself, so audio never passes through this server:

```js
const { value } = await (await fetch("/api/realtime/token", { method: "POST" })).json();
const ws = new WebSocket("wss://api.boson.ai/v1/realtime?model=higgs-realtime-1.5-preview",
                         ["realtime", `bai-client-secret.${value}`]);
```

Ask for a fresh key for every connection. Talkback's own client for that socket (microphone capture, turn detection,
barge-in, playback) is `frontend/src/talk/TalkClient.ts` with `frontend/src/audio/`. It declares only the tools it is
given (`tools`, `setTools`); none by default.

### In a React page: `useVoiceTalk`

`frontend/src/talk/useVoiceTalk.ts` puts that client, the turn state machine, the sentence player, the face sync and
the chat log behind one hook. It takes no book. You say who speaks and what an answer is drawn from:

```tsx
import { useVoiceTalk } from "./talk/useVoiceTalk";

const talk = useVoiceTalk({
  conversationId: "paper-42",                 // the chat is kept under this id
  enabled: health?.boson_key_set ?? false,
  health,                                     // GET /api/health
  speakerId: "guide",
  voiceFor: () => "marcus",
  faceIdFor: () => faceId,                    // optional: lip-sync the answers on this face
  retrieve: async (question, _position, _speaker, { history }) => ({
    instructions: `Answer only from these passages:\n${await passagesFor(question, history)}`,
  }),
});
// talk.pttDown() / talk.pttUp(), talk.ask("a typed question"), talk.setHandsFree(true), talk.stop()
// talk.messages, talk.state, talk.caption, talk.speaking, talk.faceSync, talk.replay(id)
```

| Argument | What it is |
|---|---|
| `conversationId` | Names the conversation. The chat is saved in the browser under it; a new id starts a new chat and a new session. |
| `retrieve` | Called for every question. Returns the `instructions` the Realtime session answers from. |
| `answer` | Optional. Writes the answer itself, one sentence at a time. Used only when `/api/health` reports `answer_backend: "gemini"`, which the standalone server never does. |
| `reader` | Optional. Something to pause while a question is asked and to resume afterwards (`isPlaying`, `pause`, `play`, `resumeAt`, ...). |
| `sessionTools`, `tools` | Optional. The function tools declared to the session, and the function that runs one. None by default. |
| `commands` | Optional. Talkback's spoken commands and quiz rules (`TALK_COMMANDS` in `talk/tools.ts`). With `tools`, a sentence such as "read chapter 2" is run as a command instead of asked. Left out, every sentence is a question. |
| `voiceFor`, `faceIdFor`, `narratorVoice`, `language`, `liveFace` | Who speaks, with which face, in which language. |

What comes back is the same object Talkback's screens use (`TalkUi`, in the same file). Talkback's own
`talk/useTalk.ts` is now a short wrapper that binds a book to this hook: `retrieve` calls `/api/retrieve`, `answer`
calls `/api/answer`, and the tools follow the kind of book.

So far this hook has run without a book only in tests, with a fake socket and fake audio
(`frontend/test/voiceTalk.test.ts`).

## Show a face

1. **Add a face.** `POST /api/faces` (multipart: `image`, `name`; PNG, JPEG or WebP up to 5 MB) returns
   `{"id", "name", "image", "voice", "talk", "idle"}`. `POST /api/faces/{id}/animate` renders its short talking and idle loops
   once (a few cents).
2. **Lip-sync a sentence.** Voice it first (`/api/read/audio` or `/api/speak`), then send that `audio_url`:
   `POST /api/avatar/stream` with `{"audio_url", "voice", "face_id"}`. A new clip streams back as fragmented MP4, so
   it can start playing before the render ends; a clip already made answers with JSON `{"video_url"}` instead.
   `POST /api/avatar/talk` takes the same body, waits for the render and always answers `{"video_url"}`.
3. **Clone a voice.** `POST /api/voices/clone` (multipart: `audio` of at least 3 seconds and at most 10 MB, its
   `transcript`, a `name`, `consent=true`, optionally a `face` image or a `face_id`). It returns the new `voice` id. `POST /api/voices/preview` plays a recording back as a
   voice without saving anything.

Only audio this server made can be lip-synced, and only with a face from this server's library. Without `face_id`,
the face saved with that cloned voice is used.

**One file for a whole answer.** `POST /api/clip/answer` with `{"sentences": [{"audio_url", "voice", "face_id"}],
"speaker"}` joins the lip-sync clips already made for those sentences into one MP4 and returns it as a download. It
never renders: if a sentence's clip is not in the cache the answer is 409. With `still` (a small raw picture) it puts
the sentences' audio over that picture instead. `book_id` is optional; when given, the book is checked and its id goes
into the file name.

**Live faces** need the three LiveKit settings. `GET /api/live-avatar` lists the faces Boson offers (its presets only;
a face of your own cannot be live). `POST /api/live-avatar/sessions` with `{"avatar_id"}` starts one and returns what
the browser needs to join the room; `DELETE /api/live-avatar/sessions/{id}` ends it. Boson bills a live face for as
long as it is held, so end it when the view closes. How the browser drives one is in
[HOW-IT-WORKS.md](HOW-IT-WORKS.md#95-live-faces).

## Limits

Per client address, per minute. Audio and clips already in the cache never count.

| What | Limit |
| --- | --- |
| New audio (`/api/read/audio`, `/api/speak`) | 120 |
| Text splits (`/api/read/chunks`) | 30 |
| Lip-sync renders | 12 |
| Realtime keys | 10 |
| Face uploads | 10 |
| Live face starts | 6 |
| Voice clones and previews | 5 |

Over a limit is a 429. A missing key is a 503 that names the setting. Boson refusing for billing is a 402.

## Mount it inside another FastAPI app

`app/voiceface/standalone.py` is the whole recipe in about thirty lines: include the routers from
`app.voiceface.routes`, add `Depends(users.bind_identity)` to the app, and serve `DATA_DIR/cache/tts` at `/media/tts`,
the lip-sync folder at `/media/avatar` and `DATA_DIR/portraits` at `/portraits`. The package imports only itself and
four small modules beside it (`app.config`, `app.users`, `app.ratelimit`, `app.usage`), and
`backend/tests/test_voiceface_boundary.py` fails if that ever changes, so those are all you carry along.

## Not separated yet

- **The frontend is not a package.** The book-free hook (`talk/useVoiceTalk.ts`) and the pieces under it live in
  this app's `frontend/src` and reach the server by relative URL through `frontend/src/api.ts`. Another app builds
  inside this frontend or copies the files; `frontend/test/talkBoundary.test.ts` walks the imports and fails if the
  hook, the turn controller or the Realtime client starts loading book code.
- **Licence.** This repository is all rights reserved (see `LICENSE`), and parts of the frontend are adapted from an
  Apache-2.0 project (`frontend/THIRD_PARTY_NOTICES.md`). Using this code in another project needs the copyright
  holders' agreement.

Every route, with what it calls: [ARCHITECTURE.md, section 3.1](ARCHITECTURE.md#3-backend-module-map).
How each feature works: [HOW-IT-WORKS.md](HOW-IT-WORKS.md).
