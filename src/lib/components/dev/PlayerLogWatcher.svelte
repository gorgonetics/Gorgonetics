<script lang="ts">
/**
 * Dev-only live view of the appearance pairing (docs/design/appearance-study-v1.md §1a).
 *
 * Tails Player.log (horse descriptors) and today's chat log (genome saves),
 * re-runs `pairSaves` on every change, and shows each save with the
 * descriptor it pairs to and whether the saved genome is a pet in the app.
 */
import { onDestroy, onMount } from 'svelte';
import { pets } from '#lib/stores/pets.js';
import { HORSE_BREED_ABBREVIATIONS, HORSE_BREEDS, type Pet } from '#lib/types/index.js';
import {
  type AppearancePair,
  type HorseDescriptor,
  pairSaves,
  parseChatLog,
  parsePlayerLog,
  withFileTimeSaves,
} from '#lib/utils/appearanceLog.js';
import { isTauri } from '#lib/utils/environment.js';

const POLL_MS = 1000;

interface Tail {
  path: string;
  offset: number;
  text: string;
}

// Hidden until Ctrl+Shift+L: even a small tab covered the controls under it.
let open = $state(false);
let running = $state(false);
let status = $state('idle');
let gameDir = '';
const player: Tail = { path: '', offset: 0, text: '' };
const chat: Tail = { path: '', offset: 0, text: '' };
let chatName = $state('');
let sizes = $state({ player: 0, chat: 0 });
let descriptors = $state<HorseDescriptor[]>([]);
let pairs = $state<AppearancePair[]>([]);
let timer: ReturnType<typeof setInterval> | null = null;

let petByName = $derived(new Map($pets.map((p: Pet) => [p.name.replace(/\s+/g, '').toLowerCase(), p])));

/** `Genes_KbM0304.txt` → the pet whose name, spaces removed, is the file stem (`Kb M 0 304`). */
function petForFile(file: string): Pet | undefined {
  const stem = file.replace(/^Genes_/, '').replace(/\.txt$/i, '');
  return petByName.get(stem.replace(/\s+/g, '').toLowerCase());
}

function breedCode(p: Pet | undefined): string | undefined {
  return p?.breed ? (HORSE_BREEDS[p.breed] ?? p.breed) : undefined;
}

/** Unique views: the client logs one copy per asset loaded. */
let views = $derived.by(() => {
  const out: HorseDescriptor[] = [];
  for (const d of descriptors) {
    const prev = out[out.length - 1];
    if (!prev || prev.key !== d.key || d.at - prev.at > 5000) out.push(d);
  }
  return out.reverse();
});

function chatFileName(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `Chat-${p(now.getFullYear() % 100)}-${p(now.getMonth() + 1)}-${p(now.getDate())}.log`;
}

async function readMore(t: Tail): Promise<boolean> {
  const { invoke } = await import('@tauri-apps/api/core');
  const c = await invoke<{ text: string; next_offset: number; reset: boolean }>('read_log_from', {
    path: t.path,
    offset: t.offset,
  });
  if (c.reset) t.text = '';
  t.offset = c.next_offset;
  t.text += c.text;
  return c.reset || c.text.length > 0;
}

/** Genes_*.txt modification times, the fallback save time. */
let fileTimes: { name: string; modified_ms: number }[] = [];
let fileTimesKey = '';
/** Files whose save time came from the file, not the chat log. */
let fromFileTime = $state(new Set<string>());

async function readFileTimes(): Promise<boolean> {
  const { invoke } = await import('@tauri-apps/api/core');
  const { join } = await import('@tauri-apps/api/path');
  const list = await invoke<{ name: string; modified_ms: number }[]>('list_genome_saves', {
    dir: await join(gameDir, 'Reports'),
  });
  const key = list.map((f) => `${f.name}@${f.modified_ms}`).join('|');
  if (key === fileTimesKey) return false;
  fileTimes = list;
  fileTimesKey = key;
  return true;
}

/** Bee and wasp descriptors, raw: not parsed yet, shown so their shape can be checked (§1b). */
let insects = $state<{ time: string; template: string; body: string }[]>([]);
const INSECT = /^\[(\d{2}:\d{2}:\d{2})\] Download appearance loop @(\w*(?:Bee|Wasp)\w*)\((.*?)\) is /gim;

function scanInsects(text: string) {
  const seen = new Set<string>();
  const out: { time: string; template: string; body: string }[] = [];
  for (const m of text.matchAll(INSECT)) {
    const key = `${m[2]}(${m[3]})`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ time: m[1], template: m[2], body: m[3] });
  }
  insects = out.reverse();
}

function recompute() {
  descriptors = parsePlayerLog(player.text);
  scanInsects(player.text);
  // Live: anything saved since this Player.log's first horse view counts.
  const from = descriptors.length ? descriptors[0].at - 60_000 : Number.POSITIVE_INFINITY;
  const merged = withFileTimeSaves(
    parseChatLog(chat.text),
    fileTimes.map((f) => ({ file: f.name, modifiedAt: f.modified_ms })),
    { from, to: Number.POSITIVE_INFINITY },
  );
  const saves = merged.saves;
  fromFileTime = merged.fromFileTime;
  const genomeBreeds: Record<string, string> = {};
  for (const s of saves) {
    const code = breedCode(petForFile(s.file));
    if (code) genomeBreeds[s.file] = code;
  }
  pairs = pairSaves(descriptors, saves, { genomeBreeds }).reverse();
}

/** A poll still running: the interval skips rather than read the same offset twice. */
let polling = false;

async function poll() {
  if (polling) return;
  polling = true;
  try {
    const { join } = await import('@tauri-apps/api/path');
    const name = chatFileName();
    if (name !== chatName) {
      chatName = name;
      chat.path = await join(gameDir, 'ChatLogs', name);
      chat.offset = 0;
      chat.text = '';
    }
    let changed = await readMore(player);
    try {
      changed = (await readMore(chat)) || changed;
    } catch {
      // Today's chat log may not exist yet.
    }
    changed = (await readFileTimes()) || changed;
    sizes = { player: player.offset, chat: chat.offset };
    if (changed) recompute();
    status = `watching · ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    status = `error: ${err}`;
  } finally {
    polling = false;
  }
}

async function start() {
  if (!isTauri()) {
    status = 'needs the Tauri app (pnpm tauri:dev)';
    return;
  }
  const { homeDir, join } = await import('@tauri-apps/api/path');
  gameDir = await join(await homeDir(), 'AppData', 'LocalLow', 'Elder Game', 'Project Gorgon');
  player.path = await join(gameDir, 'Player.log');
  player.offset = 0;
  player.text = '';
  chatName = '';
  running = true;
  await poll();
  timer = setInterval(poll, POLL_MS);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
  status = 'stopped';
}

function time(ms: number): string {
  return new Date(ms).toLocaleTimeString();
}

function breedName(code: string): string {
  return HORSE_BREED_ABBREVIATIONS[code] ?? `unknown code ${code}`;
}

onMount(start);
onDestroy(stop);

function onKey(e: KeyboardEvent) {
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'l') {
    e.preventDefault();
    open = !open;
  }
}
</script>

<svelte:window onkeydown={onKey} />

{#if open}
<div class="plw" data-testid="player-log-watcher">
  <div class="plw-head">
    <button class="plw-title" onclick={() => (open = !open)}>Appearance log watcher ✕ (Ctrl+Shift+L)</button>
    <span class="plw-status">{status}</span>
  </div>
  {#if open}
    <div class="plw-controls">
      {#if running}
        <button onclick={stop}>Stop</button>
      {:else}
        <button onclick={start}>Start</button>
      {/if}
      <span class="muted">Player.log {(sizes.player / 1024).toFixed(0)} KB · {chatName} {(sizes.chat / 1024).toFixed(0)} KB · {$pets.length} pets loaded</span>
    </div>
    <div class="plw-body">
      <h4>Genome saves → paired appearance ({pairs.length})</h4>
      {#each pairs as p (p.save.file + p.save.at)}
        {@const pet = petForFile(p.save.file)}
        <details class="plw-item" open={p === pairs[0]}>
          <summary>
            <b>{p.save.file}</b> <span class="muted"
              >saved {time(p.save.at)} ({fromFileTime.has(p.save.file) ? 'file time' : 'chat log'})</span
            >
            <span class={p.status === 'paired' ? 'ok' : 'bad'}>{p.status}</span>
            {#if p.gapMs !== null}<span class="muted">gap {Math.round(p.gapMs / 1000)}s</span>{/if}
            {#if pet}
              <span class="ok">· pet #{pet.id} in app ({pet.breed || 'no breed'})</span>
            {:else}
              <span class="muted">· not imported yet</span>
            {/if}
          </summary>
          {#if p.descriptor}
            <div class="muted">
              descriptor {breedName(p.descriptor.breed)} viewed {time(p.descriptor.at)}, Player.log line {p.descriptor.line}
            </div>
            <div class="plw-params">
              {#each Object.entries(p.descriptor.params) as [k, v] (k)}<span>{k}={v}</span>{/each}
            </div>
          {/if}
        </details>
      {:else}
        <p class="muted">No genome saves in today's chat log yet. View a horse, then Genes → Save.</p>
      {/each}

      <h4>Bee / wasp descriptors, raw ({insects.length})</h4>
      {#each insects as d (d.template + d.body)}
        <details class="plw-item">
          <summary>{d.time} · <b>{d.template}</b></summary>
          <div class="plw-raw">{d.body}</div>
        </details>
      {:else}
        <p class="muted">None yet. Summon or view a bee or wasp.</p>
      {/each}

      <h4>Horse views in Player.log ({views.length})</h4>
      {#each views as d (d.line)}
        <details class="plw-item">
          <summary>
            {time(d.at)} · <b>{d.breed}</b> = {breedName(d.breed)}
            <span class="muted">· {Object.keys(d.params).length} values · line {d.line}</span>
          </summary>
          <div class="plw-params">
            {#each Object.entries(d.params) as [k, v] (k)}<span>{k}={v}</span>{/each}
          </div>
        </details>
      {:else}
        <p class="muted">No horse descriptors yet (lines before the login line are skipped).</p>
      {/each}
    </div>
  {/if}
</div>
{/if}

<style>
  .plw {
    position: fixed;
    right: var(--space-lg);
    bottom: var(--space-lg);
    width: 600px;
    max-height: 70vh;
    display: flex;
    flex-direction: column;
    background: var(--bg-primary, #fff);
    color: var(--text-primary, #111);
    border: 2px solid #c47f00;
    border-radius: 8px;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.3);
    z-index: 9999;
    font-size: 12px;
  }
  .plw-head {
    display: flex;
    gap: var(--space-sm);
    align-items: center;
    padding: var(--space-xs) var(--space-sm);
    background: #c47f00;
    color: #fff;
  }
  .plw-title {
    background: none;
    border: none;
    color: inherit;
    font-weight: 700;
    cursor: pointer;
  }
  .plw-status {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .plw-controls {
    display: flex;
    gap: var(--space-sm);
    padding: var(--space-xs) var(--space-sm);
    align-items: center;
  }
  .plw-body {
    overflow: auto;
    padding: 0 var(--space-sm) var(--space-sm);
  }
  h4 {
    margin: var(--space-sm) 0 var(--space-2xs);
  }
  .plw-item {
    padding: 3px 0;
    border-bottom: 1px solid rgba(128, 128, 128, 0.2);
  }
  .plw-params {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2xs) var(--space-md);
    padding: var(--space-2xs) 0 var(--space-2xs) var(--space-lg);
    font-family: monospace;
  }
  .plw-raw {
    font-family: monospace;
    word-break: break-all;
  }
  .ok {
    color: #1a7f37;
  }
  .bad {
    color: #c62828;
  }
  .muted {
    opacity: 0.65;
  }
</style>
