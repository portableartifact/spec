// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The thread that reads the files of users. `src/examiner.ts` starts it, gives
// it one task at a time, and stops it when a task is at a limit on time or memory.
//
// A task can take seconds: a small Office file can unpack to fifty megabytes
// of XML. On the thread of the home, nobody would get an answer in that time.
// This module loads only the readers. It knows nothing of the store, of users
// or of the network.

import { parentPort } from 'node:worker_threads';
import { checkDeck, deckInfo, missingReferences, outsideReferences } from './html.ts';
import type { DeckInfo, DeckProblem } from './html.ts';
import { examineOoxml, readOoxml } from './ooxml.ts';
import type { OoxmlExamined, OoxmlFormat, OoxmlLimits, OoxmlReading } from './ooxml.ts';
import { svgProblem } from './xml.ts';
import type { SvgProblem } from './xml.ts';

/** What a page refers to: addresses on a different origin, and paths of files that the artifact does not have. */
export interface References { outside: string[]; missing: string[] }

/** Each task, with what it needs and what it answers. */
export interface Tasks {
  checkOffice: { input: { format: OoxmlFormat; bytes: Uint8Array; limits: OoxmlLimits }; answer: OoxmlExamined };
  readOffice: { input: { format: OoxmlFormat; bytes: Uint8Array; limits: OoxmlLimits }; answer: OoxmlReading };
  checkDeck: { input: { html: string }; answer: DeckProblem | null };
  deckInfo: { input: { bytes: Uint8Array }; answer: DeckInfo };
  checkSvg: { input: { bytes: Uint8Array }; answer: SvgProblem | null };
  references: { input: { html: string; entry: string; paths: string[] }; answer: References };
}
export type TaskName = keyof Tasks;

const TASKS: { [Name in TaskName]: (input: Tasks[Name]['input']) => Tasks[Name]['answer'] } = {
  checkOffice: ({ format, bytes, limits }) => examineOoxml(format, bytes, limits),
  readOffice: ({ format, bytes, limits }) => readOoxml(format, bytes, limits),
  checkDeck: ({ html }) => checkDeck(html),
  deckInfo: ({ bytes }) => deckInfo(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('utf8')),
  checkSvg: ({ bytes }) => svgProblem(bytes),
  references: ({ html, entry, paths }) => {
    const there = new Set(paths);
    return { outside: outsideReferences(html), missing: missingReferences(html, entry, path => there.has(path)) };
  },
};

// An exception here ends the thread, and the examiner then starts a new one.
parentPort?.on('message', <Name extends TaskName>({ name, input }: { name: Name; input: Tasks[Name]['input'] }) => {
  parentPort!.postMessage(TASKS[name](input));
});
