import { fetchRetrieve, streamAnswer } from "../api";
import type { Health } from "../api";
import type { LiveFace } from "./liveFace";
import type { ReaderControl } from "./TalkController";
import { TALK_COMMANDS } from "./tools";
import type { BookKind, ToolRunner } from "./tools";
import { useVoiceTalk } from "./useVoiceTalk";
import type { TalkUi } from "./useVoiceTalk";
import { sessionTools, webSearchAllowed } from "./webSearch";

export { answersViaGemini } from "./useVoiceTalk";
export type { Narration, TalkUi } from "./useVoiceTalk";

type Args = {
  bookId: string;
  enabled: boolean; // only when the server has a Boson key
  reader: ReaderControl;
  speakerId: string;
  voiceFor: (speakerId: string) => string;
  autoResume: boolean;
  health: Health | null;
  faceIdFor?: (speakerId: string) => string | null; // the face shown for a speaker's answers (#113: any face lip-syncs any voice); null = none
  narratorFaceId?: () => string | null; // the same for the narrator's face, which reads recaps aloud
  spoilers?: boolean; // full-book mode: the reader allows spoilers (novels only)
  talkback?: boolean; // the dedicated conversation view is open: a mic tap never toggles reading
  narratorVoice?: string | null; // reads recaps aloud in the chat
  /** Picks the tools declared to the Realtime session: a textbook gets section / topic tools and no cast (tools.ts). */
  bookKind?: BookKind;
  /** The book's language (ISO 639-3, #117): answers and read-aloud recaps of a book in another language are voiced in it. */
  bookLanguage?: string;
  tools?: ToolRunner; // the reader tools the character may call (#72): jump, read chapter, pause/resume, voices, speed, recap, bookmark, cast
  /** #140: a live preset face in a LiveKit room. While set, answers are spoken through it (its own audio and video, in
   * sync) instead of local playback and per-sentence lip-sync clips. Null = today's clips. */
  liveFace?: LiveFace | null;
  /** #34: who a question is addressed to (see talk/route), or null to keep `speakerId`. */
  route?: (question: string) => string | null;
  /** #34: a question was addressed to another character: make them the speaker (they answer this and what follows). */
  onRoute?: (speakerId: string) => void;
};

/**
 * Owns the Talk session for the reader screen: the book-free conversation (`useVoiceTalk`) bound to a book. The book
 * gives the chat its name, the passages an answer is drawn from (/api/retrieve) or the answer itself (/api/answer),
 * the tools the character may use (web_search only for a textbook, or a novel with spoilers on, B2), and the
 * spoken commands and quiz that go with those tools.
 */
export function useTalk({ bookId, spoilers = false, bookKind, bookLanguage, health, ...rest }: Args): TalkUi {
  const searchOn = health?.web_search !== false; // the server's WEB_SEARCH switch
  return useVoiceTalk({
    ...rest,
    health,
    conversationId: bookId,
    sessionKey: bookKind,
    language: bookLanguage,
    commands: TALK_COMMANDS,
    sessionTools: () => sessionTools(bookKind, spoilers, undefined, searchOn),
    retrieve: (query, para, speaker, opts) => fetchRetrieve(bookId, query, para, speaker, spoilers, { ...opts, webSearch: webSearchAllowed(bookKind, spoilers, searchOn) }),
    answer: (query, para, speaker, onSentence, signal, history, onSources) => streamAnswer(bookId, query, para, speaker, onSentence, signal, spoilers, history, onSources),
  });
}
