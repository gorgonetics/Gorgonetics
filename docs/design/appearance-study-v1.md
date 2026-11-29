# Appearance study — v1 Scope (draft)

Issue: TBD. Status: scoping. Nothing built.

Extend the study engine from the seven attributes to horse **appearance**:
learn which genes drive which visible trait, then predict a foal's look
(e.g. "has a horn") from its parents' genomes.

## 1. Data source

The game client's Unity log (`Player.log`) prints the full appearance
descriptor whenever it loads a horse model:

```
Download appearance loop @Horse2(breed=Kb, coatcolorh=44, coatcolors=22, coatcolorv=100,
  coatsheen=78, hashorn=98, horntype=4, scalebody=55, scaleneck=51, dapple=44, …,
  saddle=@eq-horse-saddle-high-0(…))
```

- Breed code plus ~50 parameters, almost all 0–100 integers. Some are not:
  `hasfeathering` is 0/1, `legmarkings` is a 4-digit number (`3713`),
  `horntype`/`particlestype` are small codes, `rand_*` are 0–3.
- The same descriptor repeats once per asset loaded (9 identical copies for one
  load), so dedupe by content.
- Other players' mounts appear inside their appearance strings
  (`Mount=@Horse2(Breed=Pt;CoatColorH=84;…)`, semicolon form, capitalised
  keys). No genome is ever available for those — range data only.
- **No horse name or id on the line.** Pairing a descriptor to a genome is the
  central problem (§3).
- Written whenever the client loads a horse model: on mount, and when the
  player views a horse in the stable (user-observed).
- Timestamps are time-only (`[15:43:28]`). The date comes from the login line,
  `Logged in as character X. Time UTC=11/29/2026 15:42:58. Timezone Offset …`;
  a session crossing midnight needs rollover handling.
- `Player.log` does not record genome saves.
- Unverified: Unity normally overwrites `Player.log` on each client launch
  (keeping one `Player-prev.log`), so descriptors must be captured per session.

## 1a. Pairing by time

The usual export flow is: view the horse in the stable → **Genes** → **Save**.
Viewing writes the descriptor; saving writes the gene file. So the descriptor
for a newly saved genome is the **last horse descriptor before the save time**.

Save time, best source first:

1. The chat log line `[Status] Saved genome to …/Reports/Genes_<name>.txt`
   — full date, exact file name, UTC offset in the login line.
2. The gene file's modification time — no chat log needed, but it changes
   if the file is copied or synced.

Guards against a wrong pair:

- The descriptor's `breed=` must match the genome's breed.
- Reject the pair if the gap between view and save is longer than a set limit,
  or if two saves fall after one view (the second save has no new view).
- Store the pairing as *inferred*, with the gap, and let the user confirm or
  re-pair. A wrong pair corrupts the corpus like a mis-recorded attribute.

**Backfill is possible for stabled horses only**: view each one and save its
genome again. The importer already dedupes identical genomes by hash, so the
re-save only adds the descriptor. Released, sold and community horses cannot
be backfilled.

## 2. Gene side

The horse gene assets give every gene a coarse `appearance` category but, unlike
attributes, **no target parameter and no sign**:

| category | generic chr | per-breed chr |
|---|---|---|
| Coat, Hair | 02 | Coat on N+2 |
| Scale | 03 | Scale on N+3 |
| Face Markings | 05 | — |
| Leg Markings | 06 | — |
| Magical, Aura | 07 | — |
| Horn | 08 | Horn on N+3 |
| Markings | — | N+2 |
| Selector | — | N (09, 13 … 45) |

(N = a breed's selector chromosome; each of the 10 breeds owns N…N+3.)

Name matching gives a **hypothesis** prior for which parameters each category
can touch: Scale → `scale*`; Horn → `hashorn`, `horntype`, `horncolor*`,
`scalehorn`; Coat → `coatcolor*`, `coatsheen`, `dapple`, `flaxen`, `bay`,
`hasunnaturalcoat`; Hair → `hasfeathering`, `hasluscioushair`, `hasnomane`;
Aura → `glowcolor*`; Magical → `ismagical`, `hasparticles`, `particles*`;
Face/Leg Markings → `facemarking`, `legmarking*`; Markings → `haspattern`,
`hassabino`, `rand_pat_*`. Deformity parameters have no obvious category.
None of this is verified — the study must confirm or reject each link.

## 3. What has to be true first (Phase 0 — feasibility, no app code)

The attribute solver rests on one premise: *value = base + Σ integer effects,
exactly*. Appearance must be tested against that premise before any solver
work. Collect 10–20 known pairs, then check offline:

1. **Determinism** — the same horse loaded twice gives an identical descriptor.
2. **Breed field** — `breed=` agrees with what the selector chromosomes say.
3. **Additivity** — two same-breed horses identical on every locus of a
   category have identical values for that category's parameters.
4. **Mapping** — horses differing at one locus differ only in the parameters
   the category prior predicts.
5. **Thresholds** — whether `hashorn` is a score with a cut-off (98 → antlers
   on the user's main horse; a Pt horse reads 53, look unknown).

Collection protocol: in one client session, view each stabled horse and save
its genome (§1a), then send `Player.log` plus that day's chat log. The chat
log's `Saved genome` lines give the pairing. View one horse twice to test
determinism.

## 4. Phases after feasibility

1. **Capture** — read `Player.log` (and the chat log, if present) next to
   the gene-file import; pair by time (§1a); store in a new `appearance`
   table (new migration) with the pairing marked inferred or confirmed. Show
   unpaired descriptors in a picker for manual pairing.
2. **Solver** — generalise `attributeStudy.ts` slots from a declared
   `(gene, attribute, sign)` to `(gene, parameter)` with sign unknown, limited
   by the category prior. The difference method carries over unchanged if
   Phase 0 check 3 holds.
3. **Use** — show a horse's appearance profile; in the breeding assistant,
   predict offspring traits ("chance of horn").

## 5. Risks

- **Corpus size.** The attribute solver needed hundreds of horses for good
  coverage. One player pairs maybe 30–40. A full per-gene solve likely needs
  descriptors shared through the community catalogue — a sharing-schema change.
- **Non-additive parameters.** Hue values, codes and `rand_*` fields may come
  from selection, not sums. Those need a categorical model, not the integer one.
- **Pairing errors** poison the corpus as mis-recorded attributes did; the
  contradiction report must cover descriptors too.

## 6. Open questions

- Is the stable-view descriptor the same format as the mount one?
- Where does the client write chat logs, and are they on by default?
- Is `breed=` the selector-expressed breed, or the registered breed?
