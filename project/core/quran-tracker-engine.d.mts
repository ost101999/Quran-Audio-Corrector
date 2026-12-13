export interface SurahMeta {
  id: number;
  name: string;
  ayahCount: number;
  startPage: number;
}

export interface TrackerMistake {
  id: string;
  type: 'skipped' | 'wrong_word' | 'mutashabihat_jump';
  surah: number;
  ayah: number;
  wordIdx: number;
  totalWordsInAyah: number;
  page: number;
  flatIdx: number;
  expectedWord: string;
  heardText: string;
  timestampMs: number;
  dismissed: boolean;
}

export interface TrackerPositionState {
  locked: boolean;
  cursorIdx: number;
  page: number;
  surah: number;
  ayah: number;
  wordIdx: number;
  totalWordsInAyah: number;
  uthmaniWord: string;
  mistakes: TrackerMistake[];
}

export declare function normalizeArabicToken(raw: string): string;
export declare function toPhoneticSkeleton(normWord: string): string;
export declare function expandSpokenTokens(rawText: string): string[];
export declare function buildQuranWordIndex(quranPagesData: any): any;

export declare class QuranTrackerSession {
  constructor(wordIndex: any, opts?: { hintPage?: number; hintSurah?: number; startSurah?: number; startPage?: number });
  jumpToWordIdx(flatIdx: number, lockNow?: boolean): TrackerPositionState | null;
  setManualSurah(surah: number): TrackerPositionState | null;
  setManualPage(page: number): TrackerPositionState | null;
  setAutoDetectMode(): TrackerPositionState;
  dismissMistake(mistakeId: string): boolean;
  getActiveMistakes(): TrackerMistake[];
  getPromptContext(): string;
  getPositionState(): TrackerPositionState;
  processTranscript(rawTranscript: string, nowMs?: number): {
    state: TrackerPositionState;
    newMistake: TrackerMistake | null;
    matched: boolean;
    autoLocked?: boolean;
    repeated?: boolean;
    pending?: boolean;
  };
}
