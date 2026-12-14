// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Runs the readers of hostile files outside the thread of the home
// (specification: "Kinds", K-LIMIT-1; "Operations", artifact_render: the
// software that renders has limits on time, memory and CPU).
//
// - `ThreadPool` has the threads. Each task has a time limit and a memory
//   limit. A thread that passes one is stopped, and a new one takes its place.
// - The tasks of one user wait in a line of their own. A free thread takes the
//   next task from the next user, and it never runs two tasks of one user at
//   the same time. So a user with many slow files waits for himself, and the
//   others get their turn.
// - `Examiner` keeps the answers. A file is named by the hash of its bytes, so
//   a file that did not change is read one time, whoever asks and how often.

import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { NO_DECK } from './checks/html.ts';
import type { DeckInfo, DeckProblem } from './checks/html.ts';
import type { OoxmlExamined, OoxmlFormat, OoxmlLimits, OoxmlReading } from './checks/ooxml.ts';
import type { References, TaskName, Tasks } from './checks/worker.ts';
import type { SvgProblem } from './checks/xml.ts';
import { Fail } from './errors.ts';

export interface ExaminerOptions {
  /** The most threads. They start when the first task needs them. */
  threads: number;
  /** The time for one task, in milliseconds. */
  timeoutMs: number;
  /**
   * The memory for the objects of one task, in megabytes. The unpacked bytes
   * of an Office file are not part of it: `max_artifact_bytes` limits them.
   */
  memoryMb: number;
  /** The most tasks of one user that can wait. */
  maxWaiting: number;
}

export const EXAMINER_DEFAULTS: Readonly<ExaminerOptions> = Object.freeze({
  // At least two, so that one user cannot hold all of them.
  threads: Math.max(2, Math.min(4, availableParallelism() - 1)),
  // The slowest file within the limits of the home takes 5 to 10 seconds on a computer of 2026.
  timeoutMs: 30_000,
  memoryMb: 512,
  maxWaiting: 50,
});

/** A user has too many tasks that wait. The HTTP layer answers 429, which is how the specification gives a rate limit. */
export class Busy extends Error {
  constructor() {
    super('Too many of your calls wait for this home to read their files. Wait for the answers, then send the request again.');
    this.name = 'Busy';
  }
}

/** The answer of a task, or the limit at which it was stopped, in words: "more than 30 seconds". */
type Outcome<Answer> = { answer: Answer } | { over: string };

interface Job {
  user: string;
  name: TaskName;
  /** Made when a thread takes the job, so that a job that waits holds no copy of the file. */
  input: () => object & { bytes?: Uint8Array };
  settle(outcome: Outcome<unknown>): void;
  fail(error: Error): void;
}

interface Thread {
  worker: Worker;
  job: Job | null;
  timer: NodeJS.Timeout | undefined;
}

export class ThreadPool {
  private readonly options: ExaminerOptions;
  private readonly threads = new Set<Thread>();
  /** The jobs that wait, by user. The user whose turn is next is the first. */
  private readonly waiting = new Map<string, Job[]>();
  private closed = false;

  constructor(options: ExaminerOptions) {
    this.options = options;
  }

  /** Runs one task for a user. Rejects with `Busy` when too many of their tasks wait. */
  run<Name extends TaskName>(user: string, name: Name, input: () => Tasks[Name]['input']): Promise<Outcome<Tasks[Name]['answer']>> {
    return new Promise((settle, fail) => {
      if (this.closed) return fail(new Error('The home is closed.'));
      const line = this.waiting.get(user) ?? [];
      if (line.length >= this.options.maxWaiting) return fail(new Busy());
      line.push({ user, name, input, settle: settle as Job['settle'], fail });
      this.waiting.set(user, line);
      this.next();
    });
  }

  /** Stops each thread. A task that did not end fails. */
  close(): void {
    this.closed = true;
    const ended = new Error('The home closed before the file was read.');
    for (const line of this.waiting.values()) for (const job of line) job.fail(ended);
    this.waiting.clear();
    for (const thread of this.threads) {
      const { job } = thread;
      this.stop(thread);
      job?.fail(ended);
    }
  }

  /** Gives jobs to threads, while there is a user whose turn it is and a free thread. */
  private next(): void {
    while (!this.closed) {
      const busy = new Set([...this.threads].flatMap(thread => thread.job?.user ?? []));
      const user = [...this.waiting.keys()].find(name => !busy.has(name));
      if (user === undefined) return;
      const thread = [...this.threads].find(item => item.job === null) ?? (this.threads.size < this.options.threads ? this.start() : null);
      if (!thread) return;
      const line = this.waiting.get(user)!;
      const job = line.shift()!;
      if (line.length === 0) this.waiting.delete(user);
      this.give(thread, job);
    }
  }

  private give(thread: Thread, job: Job): void {
    thread.job = job;
    thread.timer = setTimeout(() => {
      this.stop(thread);
      job.settle({ over: `more than ${this.options.timeoutMs / 1000} seconds` });
      this.next();
    }, this.options.timeoutMs);
    // A thread with no job does not keep the process alive. One with a job does: somebody waits for the answer.
    thread.worker.ref();
    try {
      const input = job.input();
      // The bytes are a copy of their own, so they move to the thread and are not copied again.
      const moved = input.bytes ? [input.bytes.buffer as ArrayBuffer] : [];
      thread.worker.postMessage({ name: job.name, input }, moved);
    } catch (error) {
      this.free(thread);
      job.fail(error as Error);
    }
  }

  /** The task of a thread ended. Its user goes to the end of the line of users. */
  private end(thread: Thread): void {
    clearTimeout(thread.timer);
    const user = thread.job?.user;
    thread.job = null;
    const line = user === undefined ? undefined : this.waiting.get(user);
    if (!line) return;
    this.waiting.delete(user!);
    this.waiting.set(user!, line);
  }

  private free(thread: Thread): void {
    this.end(thread);
    thread.worker.unref();
  }

  private stop(thread: Thread): void {
    this.end(thread);
    this.threads.delete(thread);
    void thread.worker.terminate();
  }

  private start(): Thread {
    const { memoryMb } = this.options;
    const worker = new Worker(new URL('./checks/worker.ts', import.meta.url), {
      resourceLimits: { maxOldGenerationSizeMb: memoryMb, maxYoungGenerationSizeMb: 64 },
      // The readers need nothing from the environment or the command line of the home.
      env: {},
      execArgv: [],
    });
    worker.unref();
    const thread: Thread = { worker, job: null, timer: undefined };
    this.threads.add(thread);
    worker.on('message', (answer: unknown) => {
      const { job } = thread;
      // The thread was stopped at the same moment.
      if (!job) return;
      this.free(thread);
      job.settle({ answer });
      this.next();
    });
    const ended = (error: Error): void => {
      const { job } = thread;
      this.stop(thread);
      if (!job) return;
      if ((error as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY') job.settle({ over: `more than ${memoryMb} MB of memory` });
      else job.fail(error);
      this.next();
    };
    worker.on('error', ended);
    worker.on('exit', () => ended(new Error('The thread that reads files ended.')));
    return thread;
  }
}

/** The answers that were used last, up to a total weight. */
class Kept<Value> {
  private readonly values = new Map<string, { value: Value; weight: number }>();
  private total = 0;
  private readonly most: number;

  constructor(most: number) {
    this.most = most;
  }

  get(key: string): Value | undefined {
    const found = this.values.get(key);
    if (!found) return undefined;
    // A map gives its items in the order in which they were added, so the first one is the one that was not used for the longest time.
    this.values.delete(key);
    this.values.set(key, found);
    return found.value;
  }

  set(key: string, value: Value, weight: number): void {
    this.total += weight - (this.values.get(key)?.weight ?? 0);
    this.values.delete(key);
    this.values.set(key, { value, weight });
    for (const [oldest, item] of this.values) {
      if (this.total <= this.most) return;
      this.values.delete(oldest);
      this.total -= item.weight;
    }
  }
}

/** The most answers of checks that the home keeps, and the most characters of the text of Office files and of the slides of decks. */
const KEPT_CHECKS = 10_000;
const KEPT_CHARS = 16_000_000;

/** A file whose bytes are read only when no answer for it is kept. */
export interface Examined {
  sha256: string;
  bytes(): Uint8Array;
}

/** A copy with memory of its own. A file can be a view of a larger piece of memory, such as a bundle, and that must not go to the thread. */
const copyOf = (bytes: Uint8Array): Uint8Array => new Uint8Array(bytes);

const stoppedMessage = (over: string): string =>
  `This home needs ${over} to examine this file, and that is the limit of this home for one file. Make its content smaller or its structure simpler, then send the file again.`;

export class Examiner {
  private readonly pool: ThreadPool;
  private readonly limits: OoxmlLimits;
  private readonly checks = new Kept<unknown>(KEPT_CHECKS);
  private readonly texts = new Kept<unknown>(KEPT_CHARS);
  /** The tasks that run or wait, so that two calls of one user about one file wait for one task. Nobody waits in the line of a different user. */
  private readonly started = new Map<string, Promise<Outcome<unknown>>>();

  /** `limits` are those on one Office file. They are the same for the life of the home, so they are not part of the name of an answer. */
  constructor(limits: OoxmlLimits, options: Partial<ExaminerOptions> = {}) {
    this.limits = limits;
    this.pool = new ThreadPool({ ...EXAMINER_DEFAULTS, ...options });
  }

  close(): void {
    this.pool.close();
  }

  /**
   * One answer for each key, from the kept ones, from a task that another call
   * started, or from a new task. A limit is not kept: the next try can be on a
   * computer with less to do.
   */
  private async once<Name extends TaskName>(kept: Kept<unknown>, key: string, weight: (answer: Tasks[Name]['answer']) => number, user: string, name: Name, input: () => Tasks[Name]['input']): Promise<Outcome<Tasks[Name]['answer']>> {
    const id = `${name}:${key}`;
    const known = kept.get(id);
    if (known !== undefined) return known as Outcome<Tasks[Name]['answer']>;
    let task = this.started.get(`${user} ${id}`) as Promise<Outcome<Tasks[Name]['answer']>> | undefined;
    if (!task) {
      task = this.pool.run(user, name, input);
      this.started.set(`${user} ${id}`, task);
      const end = (): void => void this.started.delete(`${user} ${id}`);
      task.then(outcome => {
        end();
        if ('answer' in outcome) kept.set(id, outcome, weight(outcome.answer));
      }, end);
    }
    return task;
  }

  /** K-OOXML-1 to K-OOXML-4 and K-LIMIT-1 for one Office file, and what the check cost. */
  async checkOffice(user: string, format: OoxmlFormat, file: Examined): Promise<OoxmlExamined> {
    const { limits } = this;
    const outcome = await this.once(this.checks, `${format}:${file.sha256}`, () => 1, user, 'checkOffice', () => ({ format, bytes: copyOf(file.bytes()), limits }));
    if ('answer' in outcome) return outcome.answer;
    // What such a file would cost is not known, so it counts as the most that one file can have.
    return { problem: { rule: 'K-LIMIT-1', message: stoppedMessage(outcome.over) }, entries: limits.maxEntries, bytes: limits.maxUnpackedBytes };
  }

  /** The text of an Office file, for `artifact_render` and for the frame. */
  async readOffice(user: string, format: OoxmlFormat, file: Examined): Promise<OoxmlReading> {
    const { limits } = this;
    const weight = (reading: OoxmlReading): number => ('parts' in reading ? reading.parts.reduce((sum, part) => sum + part.text.length + 50, 50) : 50);
    const outcome = await this.once(this.texts, `${format}:${file.sha256}`, weight, user, 'readOffice', () => ({ format, bytes: copyOf(file.bytes()), limits }));
    return 'answer' in outcome ? outcome.answer : { failure: 'stopped', limit: outcome.over };
  }

  /** K-SLIDES-1, K-SLIDES-2 and K-LIMIT-1 for a deck. `sha256` is the hash of its file. */
  async checkDeck(user: string, sha256: string, html: string): Promise<DeckProblem | null> {
    const outcome = await this.once(this.checks, sha256, () => 1, user, 'checkDeck', () => ({ html }));
    return 'answer' in outcome ? outcome.answer : { rule: 'K-LIMIT-1', message: stoppedMessage(outcome.over) };
  }

  /** The slides and the size of a deck, for the page that shows it. At a limit the deck has no list, and the page shows it without the buttons. */
  async deckInfo(user: string, file: Examined): Promise<DeckInfo> {
    const weight = ({ slides }: DeckInfo): number => slides.reduce((sum, { id }) => sum + (id?.length ?? 0) + 50, 50);
    const outcome = await this.once(this.texts, file.sha256, weight, user, 'deckInfo', () => ({ bytes: copyOf(file.bytes()) }));
    return 'answer' in outcome ? outcome.answer : NO_DECK;
  }

  /** K-IMAGE-1 and K-LIMIT-1 for an SVG file. */
  async checkSvg(user: string, file: Examined): Promise<SvgProblem | null> {
    const outcome = await this.once(this.checks, file.sha256, () => 1, user, 'checkSvg', () => ({ bytes: copyOf(file.bytes()) }));
    return 'answer' in outcome ? outcome.answer : { rule: 'K-LIMIT-1', message: stoppedMessage(outcome.over) };
  }

  /** What an HTML file refers to. It is for a warning, so at a limit there is none. Not kept: the answer follows also from the other files. */
  async references(user: string, html: string, entry: string, paths: string[]): Promise<References> {
    const outcome = await this.pool.run(user, 'references', () => ({ html, entry, paths }));
    return 'answer' in outcome ? outcome.answer : { outside: [], missing: [] };
  }
}

/**
 * What all the Office files of one call cost together, the earlier versions of
 * an import included. One file can cost a thread some seconds, so the limits on
 * one file are not sufficient for a call with two hundred of them.
 *
 * A file counts one time, also when it is at two paths, and it counts also
 * when its answer was kept: the same call always gets the same answer.
 */
export class OfficeTotal {
  private readonly limits: { max_office_total_bytes: number; max_office_total_entries: number };
  private readonly seen = new Set<string>();
  private bytes = 0;
  private entries = 0;

  constructor(limits: OfficeTotal['limits']) {
    this.limits = limits;
  }

  /** Adds one file. Throws `too_large` when the total passes a limit of the home. */
  add(format: OoxmlFormat, sha256: string, cost: { bytes: number; entries: number }): void {
    const id = `${format}:${sha256}`;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    this.bytes += cost.bytes;
    this.entries += cost.entries;
    const { max_office_total_bytes: bytes, max_office_total_entries: entries } = this.limits;
    const fix = 'Use fewer or smaller Office files. For a bundle with the files of earlier versions, export the artifact with "versions": "current".';
    if (this.bytes > bytes) throw new Fail('too_large', `The Office files of this call have more than ${bytes} bytes together when they are unpacked, which is the limit of this home ("max_office_total_bytes"). ${fix}`);
    if (this.entries > entries) throw new Fail('too_large', `The Office files of this call have more than ${entries} entries together in their zip packages, which is the limit of this home ("max_office_total_entries"). ${fix}`);
  }
}
