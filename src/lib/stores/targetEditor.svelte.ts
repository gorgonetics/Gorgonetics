/**
 * State of the target genome editor (issue #674).
 *
 * At module scope, like `breedingView`, so the open target and its undo
 * history survive a visit to another tab. Edits show at once and are saved in
 * order behind the screen.
 */

import {
  createTargetGenome,
  deleteTargetGenome,
  listTargetGenomes,
  renameTargetGenome,
  setActiveTargetGenome,
  type TargetGenome,
  updateTargetGenes,
} from '#lib/services/targetGenomeService.js';
import type { Targets } from '#lib/utils/targetGenome.js';

/** The part of a target that an edit changes and undo restores. */
export interface TargetDraft {
  breed: string | null;
  genes: Targets;
}

interface History {
  past: TargetDraft[];
  future: TargetDraft[];
}

const UNDO_LIMIT = 200;
const NO_HISTORY: History = { past: [], future: [] };

let species = $state('');
let targets = $state.raw<TargetGenome[]>([]);
let openId = $state<number | null>(null);
let restores = $state(0);
let ready = $state(false);
/** The list for `species` could not be read, so nothing is known about its targets. */
let failed = $state(false);
/** Failures by what failed. Only a later success of the same thing clears one. */
let errors = $state.raw<ReadonlyMap<string, string>>(new Map());
let histories = $state.raw<ReadonlyMap<number, History>>(new Map());

const open = $derived(targets.find((t) => t.id === openId) ?? null);
const history = $derived((openId !== null && histories.get(openId)) || NO_HISTORY);

/** Writes run one after another, so an older draft can never land last. */
let queue: Promise<unknown> = Promise.resolve();
let loadSeq = 0;
/** Counts changes to `targets`, so a list read before one is not shown over it. */
let changes = 0;

function setError(what: string, message: string | null): void {
  const next = new Map(errors);
  next.delete(what);
  if (message) next.set(what, message);
  errors = next;
}

function enqueue<T>(what: string, write: () => Promise<T>, failure: string): Promise<T | undefined> {
  const run = queue.then(async () => {
    try {
      const result = await write();
      setError(what, null);
      return result;
    } catch (err) {
      console.error(failure, err);
      setError(what, failure);
      return undefined;
    }
  });
  queue = run;
  return run;
}

/** A change to a target that is no longer stored is a failure. */
async function stored(change: Promise<boolean>): Promise<void> {
  if (!(await change)) throw new Error('No such target genome');
}

function patch(id: number, change: Partial<TargetGenome>): void {
  changes++;
  targets = targets.map((t) => (t.id === id ? { ...t, ...change } : t));
}

function setHistory(id: number, next: History): void {
  histories = new Map(histories).set(id, next);
}

function show(id: number, draft: TargetDraft): void {
  patch(id, draft);
  void enqueue(
    `save ${id}`,
    () => stored(updateTargetGenes(id, draft.genes, draft.breed)),
    'Could not save the last change',
  );
}

const draftOf = (t: TargetGenome): TargetDraft => ({ breed: t.breed, genes: t.genes });

export const targetEditor = {
  get targets() {
    return targets;
  },
  get open() {
    return open;
  },
  /** The list for the requested species has been read. */
  get ready() {
    return ready;
  },
  /** The list could not be read. `load` tries again. */
  get failed() {
    return failed;
  },
  /** Counts `reload`s, for a view that keeps what it read of the stored targets. */
  get restores() {
    return restores;
  },
  /** The latest failure that nothing has put right yet. */
  get error() {
    return [...errors.values()].at(-1) ?? null;
  },
  dismissErrors(): void {
    errors = new Map();
  },
  get canUndo() {
    return history.past.length > 0;
  },
  get canRedo() {
    return history.future.length > 0;
  },

  /** Read a species' targets. Keeps the open one, else opens the active one. */
  async load(next: string): Promise<void> {
    const mine = ++loadSeq;
    if (next !== species) {
      species = next;
      targets = [];
      ready = false;
      failed = false;
      errors = new Map();
    }
    // The queue saves pending drafts first. A change made while the list was
    // being read is not in it, so read it again.
    let listed: TargetGenome[] | undefined;
    let before: number;
    do {
      before = changes;
      listed = await enqueue('load', () => listTargetGenomes(next), 'Could not read the saved targets');
      if (mine !== loadSeq) return;
    } while (before !== changes);
    if (listed) {
      targets = listed;
      if (!listed.some((t) => t.id === openId)) openId = (listed.find((t) => t.active) ?? listed[0])?.id ?? null;
      ready = true;
    }
    failed = !listed;
  },

  /** Wait until every edit so far is saved, for a reader of the stored targets. */
  async settled(): Promise<void> {
    await queue;
  },

  /** Read everything again after the stored targets were replaced, as by a restore. Undo cannot reach past that. */
  async reload(): Promise<void> {
    histories = new Map();
    errors = new Map();
    restores++;
    if (species) await this.load(species);
  },

  select(id: number): void {
    openId = id;
  },

  /**
   * Create a target and open it: empty, or `from` a named draft. A species'
   * first one becomes active; no other target changes. Returns its id, or undefined when it was not created or is not open.
   */
  async create(from?: TargetDraft & { name: string }): Promise<number | undefined> {
    // Without the list, which target is active is not known.
    if (!ready) return undefined;
    const forSpecies = species;
    const taken = new Set(targets.map((t) => t.name));
    const base = from?.name.trim() ?? '';
    let n = base ? 1 : targets.length + 1;
    const nameOf = () => (base ? (n === 1 ? base : `${base} (${n})`) : `Target ${n}`);
    while (taken.has(nameOf())) n++;
    const name = nameOf();
    const first = !targets.some((t) => t.active);
    const id = await enqueue(
      'create',
      () => createTargetGenome({ species: forSpecies, name, breed: from?.breed, genes: from?.genes }),
      'Could not create the target',
    );
    if (id === undefined) return undefined;
    // On its own, so that a failure here does not hide the target that now exists.
    if (first) await enqueue('activate', () => stored(setActiveTargetGenome(id)), 'Could not make the target active');
    if (forSpecies !== species) return undefined;
    openId = id;
    await this.load(forSpecies);
    return open?.id === id ? id : undefined;
  },

  rename(id: number, name: string): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    patch(id, { name: trimmed });
    void enqueue(`rename ${id}`, () => stored(renameTargetGenome(id, trimmed)), 'Could not rename the target');
  },

  async remove(id: number): Promise<void> {
    const done = await enqueue(`delete ${id}`, () => deleteTargetGenome(id), 'Could not delete the target');
    if (done === undefined) return;
    // What went wrong with it before no longer matters.
    for (const what of ['save', 'rename']) setError(`${what} ${id}`, null);
    const next = new Map(histories);
    next.delete(id);
    histories = next;
    await this.load(species);
  },

  activate(id: number): void {
    changes++;
    targets = targets.map((t) => ({ ...t, active: t.id === id }));
    void enqueue('activate', () => stored(setActiveTargetGenome(id)), 'Could not make the target active');
  },

  /** Change the open target, as one step that undo takes back. */
  edit(draft: TargetDraft): void {
    if (!open) return;
    setHistory(open.id, { past: [...history.past, draftOf(open)].slice(-UNDO_LIMIT), future: [] });
    show(open.id, draft);
  },

  undo(): void {
    const draft = history.past.at(-1);
    if (!open || !draft) return;
    setHistory(open.id, { past: history.past.slice(0, -1), future: [draftOf(open), ...history.future] });
    show(open.id, draft);
  },

  redo(): void {
    const [draft, ...rest] = history.future;
    if (!open || !draft) return;
    setHistory(open.id, { past: [...history.past, draftOf(open)], future: rest });
    show(open.id, draft);
  },
};
