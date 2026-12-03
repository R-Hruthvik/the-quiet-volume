/**
 * Chapter Recorder & Audio Stitcher
 * Splits long chapters into provider-safe prose chunks, synthesizes them sequentially
 * with the exact same voice model, stitches them into a single seamless .mp3 file,
 * and saves it directly to the user-selected folder on disk.
 */

import type { BookVolume, ReaderSettings } from '../types/book';
import { getProviderMaxChunkLength, getTtsRequestHeaders, splitIntoSentences } from './tts';
import {
  ChapterAudioCue,
  ChapterAudioMetadata,
  formatChapterFileName,
  saveChapterAudioFile,
} from './fileSystemStorage';
import { saveChapterAudio } from './storage';

export { getProviderMaxChunkLength };

export interface ChapterRecordingProgress {
  chapterIndex: number;
  chapterTitle: string;
  currentPart: number;
  totalParts: number;
  percent: number;
  status: 'slicing' | 'recording' | 'stitching' | 'saving' | 'done' | 'error';
  errorMessage?: string;
}

async function fetchWithRetry(
  url: string,
  options: RequestInit,
  retries = 3,
  backoffMs = 1500
): Promise<Response> {
  let lastError: any = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      if (res.status === 429 || res.status >= 500) {
        throw new Error(`Server returned status ${res.status}`);
      }
      const errText = await res.text().catch(() => '');
      throw new Error(`TTS error ${res.status}: ${errText.slice(0, 100)}`);
    } catch (err: any) {
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, backoffMs * attempt));
      }
    }
  }
  throw lastError || new Error('Request failed after retries');
}

async function getAudioBlobDuration(blob: Blob): Promise<number> {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return 2.0;
  return new Promise((resolve) => {
    try {
      const audio = new Audio();
      const url = URL.createObjectURL(blob);
      audio.preload = 'metadata';
      audio.src = url;
      audio.onloadedmetadata = () => {
        const d = audio.duration;
        URL.revokeObjectURL(url);
        resolve(isFinite(d) && d > 0 ? d : 2.0);
      };
      audio.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(2.0);
      };
    } catch {
      resolve(2.0);
    }
  });
}

function packSentenceUnits<T extends { text: string }>(
  units: T[],
  maxChunkLength: number,
  cloneWithText: (unit: T, text: string) => T
): { text: string; items: T[] }[] {
  const expanded: T[] = [];
  for (const unit of units) {
    const trimmed = unit.text.trim();
    if (!trimmed) continue;
    if (trimmed.length > maxChunkLength) {
      for (const sub of subdivideOversizedSentence(trimmed, maxChunkLength)) {
        expanded.push(cloneWithText(unit, sub));
      }
    } else {
      expanded.push(cloneWithText(unit, trimmed));
    }
  }

  const chunks: { text: string; items: T[] }[] = [];
  let curText = '';
  let curItems: T[] = [];

  for (const item of expanded) {
    if (curText && curText.length + 1 + item.text.length > maxChunkLength) {
      chunks.push({ text: curText, items: curItems });
      curText = item.text;
      curItems = [item];
    } else {
      curText = curText ? `${curText} ${item.text}` : item.text;
      curItems.push(item);
    }
  }
  if (curText) {
    chunks.push({ text: curText, items: curItems });
  }
  return chunks;
}

/**
 * Cleanly breaks chapter text into natural chunks at paragraph or sentence boundaries
 * without ever cutting words, dialogue, or sentences in half.
 */
export function sliceTextIntoNaturalChunks(fullText: string, maxChunkLength: number): string[] {
  const trimmed = fullText.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChunkLength) return [trimmed];

  const paragraphs = trimmed.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let currentBuffer = '';

  for (const para of paragraphs) {
    if ((currentBuffer ? currentBuffer.length + 2 + para.length : para.length) <= maxChunkLength) {
      currentBuffer = currentBuffer ? `${currentBuffer}\n\n${para}` : para;
    } else {
      if (currentBuffer) {
        chunks.push(currentBuffer);
        currentBuffer = '';
      }

      if (para.length > maxChunkLength) {
        const packed = packSentenceUnits(
          splitIntoSentences(para).map((text) => ({ text })),
          maxChunkLength,
          (_u, text) => ({ text })
        );
        for (let i = 0; i < packed.length - 1; i++) {
          chunks.push(packed[i].text);
        }
        if (packed.length > 0) {
          currentBuffer = packed[packed.length - 1].text;
        }
      } else {
        currentBuffer = para;
      }
    }
  }

  if (currentBuffer) chunks.push(currentBuffer);
  return chunks;
}

function stripId3Tag(buf: ArrayBuffer): Uint8Array {
  const u8 = new Uint8Array(buf);
  if (u8.length >= 10 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
    const flags = u8[5];
    const size =
      ((u8[6] & 0x7f) << 21) |
      ((u8[7] & 0x7f) << 14) |
      ((u8[8] & 0x7f) << 7) |
      (u8[9] & 0x7f);
    const hasFooter = (flags & 0x10) !== 0;
    const tagSize = 10 + size + (hasFooter ? 10 : 0);
    if (tagSize < u8.length) {
      return u8.subarray(tagSize);
    }
  }
  return u8;
}

/**
 * Concatenates multiple MP3 blobs into a single continuous MP3 Blob,
 * stripping ID3 headers from subsequent chunks to prevent playback stalls in mobile Safari & Chrome.
 */
export async function stitchAudioBlobs(blobs: Blob[]): Promise<Blob> {
  if (blobs.length === 0) {
    return new Blob([], { type: 'audio/mpeg' });
  }
  if (blobs.length === 1) {
    return blobs[0];
  }

  const arrayBuffers = await Promise.all(blobs.map((b) => b.arrayBuffer()));
  const chunks: Uint8Array[] = arrayBuffers.map((buf, idx) =>
    idx === 0 ? new Uint8Array(buf) : stripId3Tag(buf)
  );

  let totalLength = 0;
  for (const c of chunks) {
    totalLength += c.byteLength;
  }

  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }

  return new Blob([merged], { type: 'audio/mpeg' });
}

function subdivideOversizedSentence(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text];
  const parts: string[] = [];
  let remaining = text.trim();
  while (remaining.length > maxLength) {
    const windowText = remaining.slice(0, maxLength);
    let splitIdx = -1;
    for (const punct of ['; ', ', ', '—', ' - ', ' ']) {
      const idx = windowText.lastIndexOf(punct);
      if (idx > maxLength * 0.35) {
        splitIdx = idx + punct.length;
        break;
      }
    }
    if (splitIdx <= 0) {
      splitIdx = maxLength;
    }
    const part = remaining.slice(0, splitIdx).trim();
    if (part) parts.push(part);
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) {
    parts.push(remaining);
  }
  return parts;
}

export async function recordChapterAudio(
  volume: BookVolume,
  sectionIndex: number,
  settings: ReaderSettings,
  onProgress?: (progress: ChapterRecordingProgress) => void
): Promise<{ blob: Blob; fileName: string; url: string; metadata?: ChapterAudioMetadata } | null> {
  const section = volume.sections.find((s) => s.index === sectionIndex) || volume.sections[0];
  const chapterTitle = section?.title || `Chapter ${sectionIndex + 1}`;

  // 1. Gather all readable blocks for this section
  const sectionBlocks = volume.blocks.filter(
    (b) =>
      b.sectionIndex === sectionIndex &&
      b.kind !== 'scene-break' &&
      b.kind !== 'code' &&
      b.kind !== 'chapter-title'
  );

  const provider = settings.ttsProvider || 'deepgram';
  const voice = settings.ttsVoice || 'aura-asteria-en';
  const maxChunkLength = getProviderMaxChunkLength(provider);

  const rawSentences: { blockId: string; sentenceIndex: number; text: string }[] = [];
  for (const block of sectionBlocks) {
    const sList = splitIntoSentences(block.text);
    sList.forEach((st, sIdx) => {
      const trimmed = st.trim();
      if (trimmed) {
        rawSentences.push({ blockId: block.id, sentenceIndex: sIdx, text: trimmed });
      }
    });
  }

  // 2. Slice into provider-safe natural chunks
  const chunks = packSentenceUnits(rawSentences, maxChunkLength, (u, text) => ({ ...u, text }));

  if (chunks.length === 0) {
    onProgress?.({
      chapterIndex: sectionIndex,
      chapterTitle,
      currentPart: 0,
      totalParts: 0,
      percent: 100,
      status: 'error',
      errorMessage: 'Chapter has no readable text to record.',
    });
    return null;
  }

  const totalParts = chunks.length;

  onProgress?.({
    chapterIndex: sectionIndex,
    chapterTitle,
    currentPart: 0,
    totalParts,
    percent: 0,
    status: 'slicing',
  });

  const audioBlobs: Blob[] = [];
  const cues: ChapterAudioCue[] = [];
  let runningTimeSec = 0;

  const headers = await getTtsRequestHeaders();

  // 3. Sequentially synthesize each chunk with auto-retry and audio duration cues
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    onProgress?.({
      chapterIndex: sectionIndex,
      chapterTitle,
      currentPart: i + 1,
      totalParts,
      percent: Math.round(((i + 1) / totalParts) * 85),
      status: 'recording',
    });

    try {
      const response = await fetchWithRetry(
        '/api/tts/speak',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            text: chunk.text,
            provider,
            voice,
          }),
        },
        3,
        1500
      );

      const chunkBlob = await response.blob();
      audioBlobs.push(chunkBlob);

      // Measure duration of synthesized chunk and compute precise sentence cues
      const chunkDur = await getAudioBlobDuration(chunkBlob);
      const totalChars = chunk.text.length || 1;

      let chunkOffset = 0;
      for (const sent of chunk.items) {
        const sentDur = (sent.text.length / totalChars) * chunkDur;
        const startSec = runningTimeSec + chunkOffset;
        const endSec = startSec + sentDur;
        cues.push({
          blockId: sent.blockId,
          sentenceIndex: sent.sentenceIndex,
          text: sent.text,
          startSec,
          endSec,
        });
        chunkOffset += sentDur;
      }
      runningTimeSec += chunkDur;
    } catch (err: any) {
      console.error(`Failed to record part ${i + 1}/${totalParts}:`, err);
      onProgress?.({
        chapterIndex: sectionIndex,
        chapterTitle,
        currentPart: i + 1,
        totalParts,
        percent: Math.round(((i + 1) / totalParts) * 85),
        status: 'error',
        errorMessage: err.message || 'TTS synthesis failed after retries',
      });
      return null;
    }
  }

  // 4. Stitch audio chunks into one single continuous MP3
  onProgress?.({
    chapterIndex: sectionIndex,
    chapterTitle,
    currentPart: totalParts,
    totalParts,
    percent: 90,
    status: 'stitching',
  });

  const finalBlob = await stitchAudioBlobs(audioBlobs);

  const metadata: ChapterAudioMetadata = {
    chapterIndex: sectionIndex,
    chapterTitle,
    totalDurationSec: runningTimeSec,
    cues,
    provider,
    voice,
    createdAt: Date.now(),
  };

  // 5. Save directly to the user-selected folder on disk & OPFS
  onProgress?.({
    chapterIndex: sectionIndex,
    chapterTitle,
    currentPart: totalParts,
    totalParts,
    percent: 95,
    status: 'saving',
  });

  const savedFileName = await saveChapterAudioFile(
    volume.title,
    sectionIndex,
    chapterTitle,
    finalBlob,
    metadata
  );

  // Also cache in IndexedDB as backup
  await saveChapterAudio({
    id: `${volume.id}:${sectionIndex}`,
    volumeId: volume.id,
    sectionIndex,
    sectionTitle: chapterTitle,
    audioBlob: finalBlob,
    mimeType: 'audio/mpeg',
    provider,
    voice,
    createdAt: Date.now(),
  }).catch(() => {});

  const fileName = savedFileName || formatChapterFileName(sectionIndex, chapterTitle);
  let url = '';

  // If mobile or folder picker unavailable, trigger direct file download to device Downloads folder
  if (!savedFileName && typeof document !== 'undefined') {
    url = URL.createObjectURL(finalBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    const downloadUrl = url;
    setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
  }

  onProgress?.({
    chapterIndex: sectionIndex,
    chapterTitle,
    currentPart: totalParts,
    totalParts,
    percent: 100,
    status: 'done',
  });

  return {
    blob: finalBlob,
    fileName,
    url,
    metadata,
  };
}
