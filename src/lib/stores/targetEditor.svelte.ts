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
let ready = $state(false);
let error = $state<string | null>(null);
let histories = $state.raw<ReadonlyMap<number, History>>(new Map());

const open = $derived(targets.find((t) => t.id === openId) ?? null);
const history = $derived((openId !== null && histories.get(openId)) || NO_HISTORY);

/** Writes run one after another, so an older draft can never land last. */
let queue: Promise<unknown> = Promise.resolve();
let loadSeq = 0;
/** Counts changes to `targets`, so a list read before one is not shown over it. */
let changes = 0;

function enqueue<T>(write: () => Promise<T>, failure: string): Promise<T | undefined> {
  const run = queue.then(async () => {
    try {
      const result = await write();
      error = null;
      return result;
    } catch (err) {
      console.error(failure, err);
      error = failure;
      return undefined;
    }
  });
  queue = run;
  return run;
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
  void enqueue(() => updateTargetGenes(id, draft.genes, draft.breed), 'Could not save the last change');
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
  get error() {
    return error;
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
    }
    // The queue saves pending drafts first. A change made while the list was
    // being read is not in it, so read it again.
    let listed: TargetGenome[] | undefined;
    let before: number;
    do {
      before = changes;
      listed = await enqueue(() => listTargetGenomes(next), 'Could not read the saved targets');
      if (mine !== loadSeq) return;
    } while (before !== changes);
    if (listed) {
      targets = listed;
      if (!listed.some((t) => t.id === openId)) openId = (listed.find((t) => t.active) ?? listed[0])?.id ?? null;
    }
    ready = true;
  },

  select(id: number): void {
    openId = id;
  },

  /** Create an empty target and open it. A species' first one becomes active. */
  async create(): Promise<void> {
    const forSpecies = species;
    const taken = new Set(targets.map((t) => t.name));
    let n = targets.length + 1;
    while (taken.has(`Target ${n}`)) n++;
    const first = !targets.some((t) => t.active);
    const id = await enqueue(async () => {
      const created = await createTargetGenome({ species: forSpecies, name: `Target ${n}` });
      if (first) await setActiveTargetGenome(created);
      return created;
    }, 'Could not create the target');
    if (id === undefined || forSpecies !== species) return;
    openId = id;
    await this.load(forSpecies);
  },

  rename(id: number, name: string): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    patch(id, { name: trimmed });
    void enqueue(() => renameTargetGenome(id, trimmed), 'Could not rename the target');
  },

  async remove(id: number): Promise<void> {
    await enqueue(() => deleteTargetGenome(id), 'Could not delete the target');
    const next = new Map(histories);
    next.delete(id);
    histories = next;
    await this.load(species);
  },

  activate(id: number): void {
    changes++;
    targets = targets.map((t) => ({ ...t, active: t.id === id }));
    void enqueue(() => setActiveTargetGenome(id), 'Could not make the target active');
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
