import type { LiveFace } from "./liveFace";
import { RoutedPlayer, createLiveSpeaker, createRoutedSpeaker } from "./livePlayers";
import { useCallback, useEffect, useRef, useState, useMemo } from "react";
import { fetchRealtimeKey, speak } from "../api";
import type { ChatTurn, Grounding, Health } from "../api";
import { MicCapture } from "../audio/capture";
import { RingPlayer } from "../audio/playback";
import { spend } from "../spend";
import type { LogEntry } from "../ui/DebugDrawer";
import { addNarration, addQuestion, addToolChip, appendSentenceTo, cutHeard, fillNarration, finishAnswer, loadChat, markInterrupted, priorTurns, saveChat, setSources, setTextOf, type ChatMessage } from "./chatLog";
import { createReadAloud, speechParts } from "../reader/readAloud";
import { answerLanguage, detectLanguage, type Detected } from "./language";
import { localGateForcedHere } from "./handsFree";
import { FaceSync } from "./faceSync";
import { createPlayingGate, type TimingEvent } from "./speechGate";
import { answerClip, lipSyncClip } from "./clipVideo";
import { createEmotionMemo } from "./answerEmotion";
import { createSentenceSpeaker, type Clip } from "./sentencePlayer";
import { addRoundAnswer, historyFor } from "./groupRound";
import { createReplayPlayer, createReplayStore, runPcm, runSentences, type ReplayItem } from "./replay";
import { TalkClient, type MicLike, type PlayerLike } from "./TalkClient";
import { TalkController, type Latency, type ReaderControl, type TalkCommands, type TalkState } from "./TalkController";
import type { ToolRunner } from "./tools";
import { answerModeHere, saveAnswerMode, type AnswerMode } from "./answerMode";

/** Gemini (via /api/answer) writes the answer and Boson TTS speaks it only when the server says so; else Realtime answers itself. */
export const answersViaGemini = (health: Health | null): boolean => health?.answer_backend === "gemini";

export type TalkUi = {
  state: TalkState;
  caption: string;
  toast: string | null;
  level: number;
  latency: Latency | null;
  speaking: boolean;
  question: string;
  language: Detected | null;
  faceSync: FaceSync; // owns the persistent lip-sync <video> and keeps it locked to the voice
  clipShown: boolean; // the lip-sync video has a decoded frame and is in step: show it over the talk loop
  narrating?: boolean; // a narrator recap is being read aloud now: the narrator's face shows (lip-synced like answers)
  handsFree?: boolean; // #10: the mic stays open; speaking interrupts the character and silence ends the question
  setHandsFree?: (on: boolean) => void;
  /** B1: how Realtime answers are voiced, and its switch. Both absent when Gemini answers (always expressive). */
  answerMode?: AnswerMode;
  setAnswerMode?: (mode: AnswerMode) => void;
  searching?: boolean; // B2: Boson's server-side web_search is running for the current answer ("Searching…" chip)
  logs: LogEntry[];
  pttDown: () => void;
  pttUp: () => void;
  setSpeaker: (id: string) => void;
  messages: ChatMessage[]; // the conversation so far
  ask: (text: string) => void; // a typed question
  stop: () => void; // stop speaking
  clearMessages: () => void;
  replayable: ReadonlySet<number>; // reply (message) ids that can be played: voice still in memory, or a narrator recap
  replayingId: number | null; // the reply (or recap) whose voice is playing now, live answer included
  liveId: number | null; // the answer being spoken right now: its button pauses / resumes it in place (#90)
  replay: (id: number) => void; // play / pause one reply again (voice, and its avatar clip if there was one); costs nothing
  isPaused: (id: number) => boolean; // a reply paused part-way (Play resumes it)
  /** Post a narrator recap into the chat (shown at once, filled when `load` resolves) and read it aloud in the
   * narrator voice. Never sent to the model as a question, and left out of the chat memory (see priorTurns). */
  narrate: (heading: string, load: () => Promise<Narration>) => Promise<void>;
  dismissToast: () => void;
  /** #79 group scene: every question also goes to these characters, answering in turn after the one talked to
   * (TalkController caps the round at MAX_GROUP). `nameOf` names them for each other's history. [] = one-to-one. */
  setGroup?: (ids: string[], nameOf: (id: string) => string) => void;
  roundSpeaker?: string | null; // #79: the character of a group round answering now, when not the one talked to
  /** #80: the stored voice (sentence clips) of a finished reply, for "Download clip"; undefined when not kept. */
  replayItem?: (id: number) => ReplayItem | undefined;
};

/** A loaded recap: its text, a better heading (e.g. with the chapter name), and what to say when the text is empty. */
export type Narration = { text: string; heading?: string; empty?: string };

/** What a question is answered from on the Realtime path: the session is given `instructions` before it speaks.
 * `position` is where the reader is (`reader.currentPara()`; 0 with no reader), `history` the earlier turns with this
 * speaker, `textAnswer` whether the model writes the answer for a voice to speak (text mode) or speaks it itself. */
export type RetrieveContext = (
  query: string, position: number, speakerId: string, opts: { textAnswer: boolean; history: ChatTurn[] },
) => Promise<{ instructions: string }>;

/** An answer written outside the Realtime session, one sentence at a time (each is spoken as it arrives). */
export type AnswerStream = (
  query: string, position: number, speakerId: string, onSentence: (text: string, emotion?: string) => void,
  signal: AbortSignal | undefined, history: ChatTurn[], onSources: (grounding: Grounding) => void,
) => Promise<void>;

export type VoiceTalkArgs = {
  /** Names the conversation: its chat is kept under this id, and a new id starts a new chat and a new session. */
  conversationId: string;
  enabled: boolean; // only when the server has a Boson key
  speakerId: string;
  voiceFor: (speakerId: string) => string;
  health: Health | null;
  /** Where an answer's context comes from (Talkback: the passages read so far, /api/retrieve). */
  retrieve: RetrieveContext;
  /** Writes the answer itself. Used only when the server says answers are written this way
   * (`health.answer_backend === "gemini"`); without it the Realtime session answers. */
  answer?: AnswerStream;
  /** What is paused while a question is asked and resumed afterwards. Left out: nothing is. */
  reader?: ReaderControl;
  autoResume?: boolean;
  faceIdFor?: (speakerId: string) => string | null; // the face shown for a speaker's answers (#113: any face lip-syncs any voice); null = none
  narratorFaceId?: () => string | null; // the same for the narrator's face, which reads recaps aloud
  talkback?: boolean; // the dedicated conversation view is open: a mic tap never toggles reading
  narratorVoice?: string | null; // reads recaps aloud in the chat
  /** The language of what is talked about (ISO 639-3, #117): answers and read-aloud recaps are voiced in it. */
  language?: string;
  /** The tools declared to the Realtime session, read again before every turn. Left out: none. */
  sessionTools?: () => readonly unknown[];
  /** Runs a tool the session called (#72). Without it the session has no tools, and no spoken command is acted on. */
  tools?: ToolRunner;
  /** Talkback's spoken commands and quiz rules (`TALK_COMMANDS` in talk/tools.ts). With `tools`, a question that is
   * a command ("read chapter 2") is run instead of asked, and `quiz_me` can start a quiz. Left out: neither happens.
   * Read when the session starts, so pass the same object on every render. */
  commands?: TalkCommands;
  /** A change of this value starts a new session (Talkback: the kind of book, which decides the tools). */
  sessionKey?: string;
  /** #140: a live preset face in a LiveKit room. While set, answers are spoken through it (its own audio and video, in
   * sync) instead of local playback and per-sentence lip-sync clips. Null = today's clips. */
  liveFace?: LiveFace | null;
  /** #34: who a question is addressed to (see talk/route), or null to keep `speakerId`. */
  route?: (question: string) => string | null;
  /** #34: a question was addressed to another speaker: make them the speaker (they answer this and what follows). */
  onRoute?: (speakerId: string) => void;
};

const NO_READER: ReaderControl = { isPlaying: () => false, currentIndex: () => 0, currentPara: () => 0, pause() {}, play() {}, resumeAt() {} };
const NO_TOOLS = (): readonly unknown[] => [];
const noFace = () => null;

/**
 * A voice conversation with a speaker who has a voice and, optionally, a face: push-to-talk or hands-free questions,
 * typed questions, spoken answers with lip-sync, replay, narrated notes and group rounds. It knows nothing about
 * books: the host says where an answer's context comes from (`retrieve`), or writes the answer (`answer`). The real
 * mic, speaker and socket are created once per conversation. Talkback binds a book to it in `useTalk`.
 */
export function useVoiceTalk({ conversationId, enabled, speakerId, voiceFor, health, retrieve, answer, reader = NO_READER, autoResume = false, faceIdFor = noFace, narratorFaceId = noFace, talkback = false, narratorVoice = null, language: contentLanguage, sessionTools = NO_TOOLS, tools, commands, sessionKey, liveFace = null, route, onRoute }: VoiceTalkArgs): TalkUi {
  const [state, setState] = useState<TalkState>("reading");
  const [caption, setCaption] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [level, setLevel] = useState(0);
  const [latency, setLatency] = useState<Latency | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [question, setQuestion] = useState("");
  const [language, setLanguage] = useState<Detected | null>(null);
  const [clipShown, setClipShown] = useState(false);
  const faceSync = useRef<FaceSync | null>(null);
  if (!faceSync.current) faceSync.current = new FaceSync(setClipShown);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const logSeq = useRef(0);
  const [messages, setMessagesState] = useState<ChatMessage[]>(() => loadChat(conversationId));
  const msgs = useRef(messages);
  const via = useRef<"voice" | "typed">("voice");
  const setMessages = useCallback((fn: (m: ChatMessage[]) => ChatMessage[]) => {
    const next = fn(msgs.current);
    if (next === msgs.current) return;
    msgs.current = next;
    saveChat(chatIdRef.current, next);
    setMessagesState(next);
  }, []);
  const chatIdRef = useRef(conversationId);
  useEffect(() => { replayer.current?.stop(); narration.current?.reset(); replayStore.current.clear(); chatIdRef.current = conversationId; msgs.current = loadChat(conversationId); setMessagesState(msgs.current); }, [conversationId]);
  const controller = useRef<TalkController | null>(null);
  const [replayable, setReplayable] = useState<ReadonlySet<number>>(new Set());
  const [replayingId, setReplayingId] = useState<number | null>(null);
  const floor = useRef(0);   // bumped by whatever starts a voice (a question, a replay, a recap): see narrate
  const cleared = useRef(0); // bumped by "Clear chat"
  const replayStore = useRef(createReplayStore(undefined, () => setReplayable(new Set(replayStore.current.ids()))));
  const replayIdRef = useRef(0);
  const replayer = useRef<ReturnType<typeof createReplayPlayer> | null>(null);
  const pendingId = () => msgs.current.findLast((x) => x.pending)?.id;
  // narrator recaps: one read-aloud for all of them, keyed by message id, in the narrator voice
  const narratorVoiceRef = useRef(narratorVoice);
  narratorVoiceRef.current = narratorVoice;
  const languageRef = useRef(contentLanguage);
  languageRef.current = contentLanguage;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const [narratingKey, setNarratingKey] = useState<string | null>(null);
  const [livePaused, setLivePaused] = useState(false);
  const [handsFree, setHandsFreeState] = useState(false);
  const [realtimeAnswers, setRealtimeAnswers] = useState<AnswerMode>(answerModeHere); // B1: the user's pick, remembered
  const [searching, setSearching] = useState(false);
  const [roundSpeaker, setRoundSpeaker] = useState<string | null>(null);
  const roundIds = useRef<number[]>([]); // #79: the answer bubbles of the current question, in order
  const nameOf = useRef<(id: string) => string>((id) => id);
  const groupIds = useRef<string[]>([]); // #79: kept here too, so a rebuilt controller (new book, backend) gets it
  /** The history given to `speaker`: their own chat, plus the answers of this group round so far (#79). */
  const historyOf = (speaker: string) => historyFor(msgs.current, speaker, roundIds.current, nameOf.current);
  /** The message of the answer being given now (retrieving or speaking), if any. */
  const liveMsgId = () => {
    const c = controller.current;
    return c && ["retrieving", "answering"].includes(c.state) ? pendingId() : undefined;
  };
  const narration = useRef<ReturnType<typeof createReadAloud> | null>(null);
  if (!narration.current) {
    // lip-synced on the narrator's face like an answer (same clip path, start gate and face sync); the talk loop or
    // the still face stands in when no face is shown or a render fails
    narration.current = createReadAloud(() => createSentenceSpeaker(async (text) => {
      const voice = narratorVoiceRef.current ?? "";
      const lang = languageRef.current; // a recap of something in another language is in that language (#117)
      const r = lang && lang !== "eng" ? await speak(text, voice, undefined, lang) : await speak(text, voice);
      if (!r.cached) spend.addTts(text.length);
      return lipSyncClip(r.audio_url, voice, latest.current.narratorFaceId());
    }, undefined, { sync: faceSync.current as FaceSync, onPlaying: setSpeaking }), setNarratingKey, (e) => setToast(e instanceof Error ? e.message : String(e)));
  }
  const clientRef = useRef<TalkClient | null>(null);
  const viaGemini = answersViaGemini(health) && !!answer; // no answer function: the Realtime session answers
  // Each character has their own memory (priorTurns is per speaker). A Realtime session holds every turn said in it,
  // so after a speaker switch it is dropped once no answer is in progress: the next press opens a session seeded with
  // that character's own turns (historyProvider), instead of one carrying the other character's chat (or none of theirs).
  const viaGeminiRef = useRef(viaGemini);
  viaGeminiRef.current = viaGemini;
  const sessionSpeaker = useRef(speakerId);
  const resetIfSpeakerChanged = useRef(() => {});
  resetIfSpeakerChanged.current = () => {
    const c = controller.current;
    if (!c || viaGeminiRef.current || sessionSpeaker.current === latest.current.speakerId) return;
    // an answer in progress plays on and the reset waits until it ends, or until the reader cuts in: a new question
    // (listening, also a hands-free barge-in straight from answering) always goes to the new character's session
    if (!["reading", "talk-idle", "resuming", "listening"].includes(c.state)) return;
    sessionSpeaker.current = latest.current.speakerId;
    clientRef.current?.resetConversation();
  };
  const latest = useRef({ reader, voiceFor, speakerId, faceIdFor, narratorFaceId, tools, commands, route, onRoute, retrieve, answer, sessionTools });
  // #140: read per reply, never a dependency of the session effect (a rebuild would drop a question asked meanwhile)
  const liveRef = useRef<LiveFace | null>(liveFace);
  liveRef.current = liveFace;
  latest.current = { reader, voiceFor, speakerId, faceIdFor, narratorFaceId, tools, commands, route, onRoute, retrieve, answer, sessionTools };
  const hasTools = !!tools;
  const hasCommands = !!commands;

  useEffect(() => {
    if (!enabled) return;
    let answerVoice = "";
    let answerFaceId: string | null = null;
    let answerMsgId: number | undefined;
    let answerLang: string | null = null; // #135: ISO 639-3 when the reader's questions are clearly not English
    let lastQuestion = "";
    const answerEmotion = createEmotionMemo();
    let rtMsgId: number | undefined;
    // the answer bubble of the current question (made by onTranscript): text only ever goes into it, never into an
    // older (interrupted, finished) one, so answers cannot stack in one bubble
    let liveAnswerId: number | undefined;
    let talk: TalkController | null = null;
    const gate = createPlayingGate((on) => talk?.notePlaying(on));
    const logTiming = (e: TimingEvent) => {
      console.info("[talk] timing", e);
      setLogs((l) => [...l.slice(-299), { id: ++logSeq.current, dir: "info", type: `timing:${e.stage}`, at: Date.now(), raw: e }]);
    };
    // B1: on the Realtime answer path Boson speaks the answer itself by default; "text" (the Expressive answers switch,
    // or `?answers=text`) has the model write it and Higgs TTS speak each sentence with its emotion tag, lip-synced,
    // like a Gemini answer (slower to start). A change of mode rebuilds the session (it is fixed when one opens).
    const answerMode = viaGemini ? "audio" : realtimeAnswers;
    /** The tools declared to the session right now: the host's list, as of its latest render. */
    const toolsNow = () => latest.current.sessionTools();
    /** The voice, face, language and bubble of an answer are fixed when it starts, so a mid-answer speaker switch cannot change them. */
    const startAnswer = (speaker: string) => {
      answerVoice = latest.current.voiceFor(speaker);
      answerFaceId = latest.current.faceIdFor(speaker);
      answerMsgId = liveAnswerId ?? pendingId();
      answerEmotion.clear();
      answerLang = answerLanguage([...priorTurns(msgs.current, speaker).filter((t) => t.role === "user").map((t) => t.text), lastQuestion], languageRef.current);
    };
    /** Voice one answer sentence and keep it for replay in the place it has in the answer: sentences are voiced a few
     * at a time, and a short one is often ready before the longer one in front of it. */
    const voiced = async <T,>(text: string, make: () => Promise<{ clip: Clip; out: T }>): Promise<T> => {
      const keep = answerMsgId !== undefined ? replayStore.current.reserveSentence(answerMsgId, text) : null;
      try {
        const { clip, out } = await make();
        keep?.(clip);
        return out;
      } catch (e) { keep?.(null); throw e; }
    };
    const client = new TalkClient({
      tokenProvider: fetchRealtimeKey,
      tools: toolsNow(),
      answerMode,
      createPlayer: (onSpeaking) => new RoutedPlayer(() => liveRef.current, new RingPlayer(onSpeaking) as unknown as PlayerLike, onSpeaking),
      createMic: (onChunk, onLevel) => new MicCapture(onChunk, onLevel) as unknown as MicLike,
      ...(viaGemini ? {} : {
        // text mode (B1): each sentence through /api/speak (emotion tag, the speaker's voice, the answer's language) and
        // its lip-sync clip on the face shown; the same sentence player, start gate and face sync as the Gemini path
        createSpeaker: (onPlaying: (on: boolean) => void) => createRoutedSpeaker(() => liveRef.current, (face) => createLiveSpeaker((text) => voiced(text, async () => {
          const r = await speak(text, answerVoice, answerEmotion.get(text), answerLang);
          if (!r.cached) spend.addTts(text.length);
          return { clip: { audio_url: r.audio_url }, out: r.audio_url };
        }), face, { onPlaying: (on: boolean) => { gate.playing(on); onPlaying(on); } }), createSentenceSpeaker((text) => voiced(text, async () => {
          const voice = answerVoice;
          const r = await speak(text, voice, answerEmotion.get(text), answerLang);
          if (!r.cached) spend.addTts(text.length);
          const clip = lipSyncClip(r.audio_url, voice, answerFaceId);
          return { clip, out: clip };
        }), undefined, { sync: faceSync.current as FaceSync, onPlaying: (on: boolean) => { gate.playing(on); onPlaying(on); }, onTiming: logTiming })),
        onSentence: (text: string, emotion: string | null, first: boolean) => {
          if (first) startAnswer(talk?.answerSpeaker ?? latest.current.speakerId); // #79: a group round's current character
          answerEmotion.note(text, emotion ?? undefined);
        },
      }),
      onLevel: (rms) => { setLevel(rms); talk?.noteLevel(rms); },
      onAudioChunk: (b64, first) => { if (first) rtMsgId = pendingId(); if (rtMsgId !== undefined) replayStore.current.addPcm(rtMsgId, b64); },
      historyProvider: () => priorTurns(msgs.current, latest.current.speakerId),
      onLog: (dir, type, raw) => {
        const r = raw as { audio?: string; delta?: string };
        if (dir === "send" && type === "input_audio_buffer.append" && r.audio) spend.addAudioIn(r.audio.length);
        if (dir === "recv" && type === "response.output_audio.delta" && r.delta) spend.addAudioOut(r.delta.length);
        setLogs((l) => [...l.slice(-299), { id: ++logSeq.current, dir, type, at: Date.now(), raw }]);
      },
    });
    talk = new TalkController({
      session: client,
      reader: {
        isPlaying: () => latest.current.reader.isPlaying(),
        currentIndex: () => latest.current.reader.currentIndex(),
        currentPara: () => latest.current.reader.currentPara(),
        pause: () => latest.current.reader.pause(),
        play: () => latest.current.reader.play(),
        resumeAt: (i) => latest.current.reader.resumeAt(i),
      },
      retrieve: (query, para, speaker) => {
        client.setTools(toolsNow()); // B2: read again every turn, so a host switch (Talkback: spoilers) takes web_search away (or gives it) at once
        return latest.current.retrieve(query, para, speaker, { textAnswer: answerMode === "text", history: historyOf(speaker) });
      },
      ...(viaGemini ? {
        answer: (query, para, speaker, onSentence, signal) => {
          lastQuestion = query;
          startAnswer(speaker);
          return (latest.current.answer as AnswerStream)(query, para, speaker, (t, emotion) => { answerEmotion.note(t, emotion); const id = answerMsgId; setMessages((m) => appendSentenceTo(m, id, t)); onSentence(t); }, signal, historyOf(speaker), (s) => setMessages((m) => setSources(m, s)));
        },
        speaker: createRoutedSpeaker(() => liveRef.current, (face) => createLiveSpeaker((text) => voiced(text, async () => {
          const r = await speak(text, answerVoice, answerEmotion.get(text), answerLang);
          return { clip: { audio_url: r.audio_url }, out: r.audio_url };
        }), face, { onPlaying: gate.playing }), createSentenceSpeaker((text) => voiced(text, async () => {
          const voice = answerVoice;
          // always lip-synced when a face is shown (#92, any face since #113): the first word waits (bounded) until
          // this clip can start with it from 0 (start gate: sentencePlayer, faceSync). A non-English answer is voiced
          // in its language (#135; its TTS has no word timestamps, which answers never needed)
          const clip = await answerClip(speak, text, voice, { emotion: answerEmotion.get(text), language: answerLang, faceId: answerFaceId });
          return { clip, out: clip };
        }), undefined, { sync: faceSync.current as FaceSync, onPlaying: gate.playing, onTiming: logTiming })),
      } : {}),
      voiceFor: (id) => latest.current.voiceFor(id),
      // only with a tool runner: without one the controller has no tools at all, so where the answer is written
      // outside the session a question that reads like a Talkback spoken command ("quiz me") is asked, not swallowed
      commands: latest.current.commands,
      tools: hasTools ? (name, args) => {
        const run = latest.current.tools;
        if (!run) return { ok: false, output: "Tools are not available here.", chip: null };
        return run(name, args);
      } : undefined,
      onToolRun: (chip) => setMessages((m) => addToolChip(m, chip)),
      onInterrupted: () => setMessages(markInterrupted),
      onHeard: (text) => setMessages((m) => cutHeard(m, text)), // #135: the cut-off reply keeps the words heard
      // B2: the "Searching…" chip while Boson searches; a lasting chip once its answer followed; links under the reply
      onSearching: (active, completed) => { setSearching(active); if (!active && completed) setMessages((m) => addToolChip(m, "Looked it up on the web")); },
      onSources: (sources) => setMessages((m) => setSources(m, { sources })),
      serverTurns: !localGateForcedHere(), // #135: hands-free on Boson's turn detection unless ?gate=local
      readingIsEcho: true, // #34: hands-free while reading: the book read aloud is echo, never a question
      onState: (st) => { setState(st); if (["reading", "talk-idle", "resuming", "listening"].includes(st)) setRoundSpeaker(null); if (st !== "answering") setLivePaused(false); if (["listening", "retrieving", "answering"].includes(st)) { replayer.current?.stop(); narration.current?.stop(); } if (["reading", "talk-idle", "resuming"].includes(st)) { setMessages(finishAnswer); resetIfSpeakerChanged.current(); } if (st === "listening") resetIfSpeakerChanged.current(); },
      onToast: setToast,
      onCaption: (text) => { setCaption(text); if (!viaGemini && text) setMessages((m) => setTextOf(m, liveAnswerId, text)); },
      onSpeaking: setSpeaking,
      onTiming: logTiming,
      route: (q) => latest.current.route?.(q) ?? null,
      // the routed speaker is current at once (the question's bubble, the answer's voice and face), before React re-renders
      onRoute: (id) => { latest.current.speakerId = id; latest.current.onRoute?.(id); },
      onTranscript: (text) => {
        floor.current++; // a new question has the floor: a recap still loading is shown when it arrives, not read over the answer
        lastQuestion = text;
        setQuestion(text); setLanguage(detectLanguage(text));
        setMessages((m) => addQuestion(m, text, latest.current.speakerId, via.current));
        liveAnswerId = pendingId(); // the new empty answer bubble of this question
        roundIds.current = liveAnswerId === undefined ? [] : [liveAnswerId];
        setRoundSpeaker(null); // #79: a new question (typed over a round, too): the one talked to answers first
        via.current = "voice";
      },
      onLatency: (l) => { setLatency(l); console.info("[talk] latency", l); },
      // #79: the next character of the group round: their own bubble (captions and sentences go there) and face
      onRoundTurn: (speaker) => {
        setMessages((m) => addRoundAnswer(m, speaker));
        liveAnswerId = pendingId();
        if (liveAnswerId !== undefined) roundIds.current = [...roundIds.current, liveAnswerId];
        setRoundSpeaker(speaker);
      },
    });
    controller.current = talk;
    talk.setGroup(groupIds.current);
    clientRef.current = client;
    const sync = faceSync.current;
    const replaySpeaker = createSentenceSpeaker(async (text) => {
      const part = (replayStore.current.get(replayIdRef.current) as Extract<ReplayItem, { kind: "sentences" }> | undefined)?.parts.find((p) => p.text === text);
      if (!part) throw new Error("That reply is no longer available.");
      return part.clip as Clip;
    }, undefined, { sync: sync as FaceSync, onPlaying: setSpeaking });
    replayer.current = createReplayPlayer(replayStore.current, (item) => {
      if (item.kind === "pcm") return runPcm(item.chunks);
      return runSentences(item.parts, replaySpeaker);
    }, setReplayingId, (e) => setToast(e instanceof Error ? e.message : String(e)));
    return () => {
      replayer.current?.stop(); replayer.current = null; narration.current?.reset(); gate.reset(); sync?.leave(); talk?.dispose(); client.close(); controller.current = null; clientRef.current = null; setState("reading"); setSpeaking(false); setHandsFreeState(false); setSearching(false); };
  }, [conversationId, enabled, viaGemini, realtimeAnswers, sessionKey, hasTools, hasCommands]);

  useEffect(() => { controller.current?.setAutoResume(autoResume); }, [autoResume, enabled]);
  useEffect(() => { controller.current?.setTalkback(talkback); }, [talkback, enabled]);
  useEffect(() => { resetIfSpeakerChanged.current(); void controller.current?.setSpeaker(speakerId); }, [speakerId, enabled]);
  // the same speaker with a different resolved voice must reach an open realtime session too
  const voiceKey = voiceFor(speakerId);
  useEffect(() => { void controller.current?.refreshVoice(); }, [voiceKey, enabled]);

  const liveId = ["retrieving", "answering"].includes(state) ? messages.findLast((m) => m.pending)?.id ?? null : null;
  const playable = useMemo(() => {
    const ids = new Set(replayable);
    if (narratorVoice && enabled) for (const m of messages) if (m.role === "narrator" && m.text && !m.loading && !m.quiet) ids.add(m.id);
    return ids;
  }, [replayable, messages, narratorVoice, enabled]);

  return {
    state, caption, toast, level, latency, speaking, question, language, faceSync: faceSync.current, clipShown, logs,
    narrating: narratingKey !== null,
    roundSpeaker,
    setGroup: useCallback((ids: string[], names: (id: string) => string) => { nameOf.current = names; groupIds.current = ids; controller.current?.setGroup(ids); }, []),
    handsFree,
    answerMode: viaGemini ? undefined : realtimeAnswers,
    setAnswerMode: useMemo(() => viaGemini ? undefined : (mode: AnswerMode) => { saveAnswerMode(mode); setRealtimeAnswers(mode); }, [viaGemini]),
    searching,
    setHandsFree: useCallback((on: boolean) => {
      const c = controller.current;
      if (!c) return;
      setHandsFreeState(on);
      void c.setHandsFree(on).then(() => { if (!c.isHandsFree) setHandsFreeState(false); }); // the mic was refused: back off
    }, []),
    pttDown: useCallback(() => { floor.current++; void controller.current?.pttDown(); }, []),
    pttUp: useCallback(() => { void controller.current?.pttUp(); }, []),
    messages,
    ask: useCallback((text: string) => {
      via.current = "typed";
      void controller.current?.ask(text); // onTranscript fires synchronously inside ask, before its first await
      via.current = "voice"; // an ignored (empty) ask must not label the next spoken question as typed
    }, []),
    stop: useCallback(() => { void controller.current?.stop(); narration.current?.stop(); }, []),
    clearMessages: useCallback(() => { floor.current++; cleared.current++; controller.current?.endQuiz(); void controller.current?.stop(); replayer.current?.stop(); narration.current?.reset(); replayStore.current.clear(); clientRef.current?.resetConversation(); setMessages(() => []); }, [setMessages]),
    replayable: playable, liveId,
    replayingId: narratingKey !== null ? Number(narratingKey) : replayingId ?? (liveId !== null && !livePaused ? liveId : null),
    isPaused: (id: number) => {
      if (id === liveId) return livePaused;
      if (replayer.current?.paused() === id) return true;
      const m = msgs.current.find((x) => x.id === id);
      return m?.role === "narrator" && narratingKey !== String(id) && !!narration.current?.paused(String(id), speechParts(m.text));
    },
    narrate: useCallback(async (heading: string, load: () => Promise<Narration>) => {
      const live = controller.current && !["reading", "talk-idle"].includes(controller.current.state);
      if (live) void controller.current?.giveWay(); // a recap is not a question: the live answer stops, nothing is sent to the model
      replayer.current?.stop();
      narration.current?.stop();
      const chat = chatIdRef.current;
      const mine = ++floor.current; // this recap has the floor until a question, a replay or another recap takes it
      const before = cleared.current;
      let id = 0;
      setMessages((m) => { const next = addNarration(m, heading); id = next[next.length - 1].id; return next; });
      let r: Narration;
      try { r = await load(); } catch (e) {
        if (chatIdRef.current === chat) setMessages((m) => fillNarration(m, id, null));
        setToast(`Could not load the recap: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      if (chatIdRef.current !== chat) return; // another conversation is open now: this chat is not on screen
      if (cleared.current !== before) return; // the chat was cleared while it loaded: the recap is not on screen either
      const text = r.text.trim();
      setMessages((m) => fillNarration(m, id, text || (r.empty ?? "Nothing to recap yet — keep reading."), r.heading, !text));
      // read aloud only when nothing else took the floor meanwhile (one voice at a time): a question asked, a reply
      // replayed or a newer recap since then leaves this one on screen with its play button
      if (text && narratorVoiceRef.current && enabledRef.current && floor.current === mine) narration.current?.restart(String(id), speechParts(text));
    }, [setMessages]),
    replay: useCallback((id: number) => {
      floor.current++;
      const msg = msgs.current.find((x) => x.id === id);
      const c = controller.current;
      if (c && id === liveMsgId()) { // the answer being spoken: pause / resume it in place
        if (c.answerPaused) {
          narration.current?.stop(); replayer.current?.stop();
          if (c.resumeAnswer()) setLivePaused(false);
        } else if (c.pauseAnswer()) setLivePaused(true);
        else if (c.state === "answering") void c.stop(); // cannot be held (no playback control): Stop, replay later
        return;
      }
      const live = c && !["reading", "talk-idle"].includes(c.state);
      if (msg?.role === "narrator") {
        if (!msg.text || msg.loading || msg.quiet) return;
        replayer.current?.stop();
        if (live) void controller.current?.giveWay();
        narration.current?.toggle(String(id), speechParts(msg.text));
        return;
      }
      narration.current?.stop(); // pauses the recap: one voice at a time
      const item = replayStore.current.get(id);
      if (!item) return;
      if (live && replayer.current?.playing() !== id) void controller.current?.giveWay(); // live answer stops cleanly first
      replayIdRef.current = id;
      replayer.current?.toggle(id);
    }, []),
    setSpeaker: useCallback((id: string) => { void controller.current?.setSpeaker(id); }, []),
    dismissToast: useCallback(() => setToast(null), []),
    replayItem: useCallback((id: number) => replayStore.current.get(id), []),
  };
}
