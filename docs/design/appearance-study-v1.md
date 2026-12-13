# Appearance study — v1 Scope (draft)

Issue: TBD. Status: Phase 0 tooling built (parser, time pairing, probe,
`measure:appearance`, dev live watcher). Capture not built.

Extend the study engine from the seven attributes to **appearance**: learn
which genes drive which visible trait, then predict a foal's look (e.g. "has
a horn") from its parents' genomes. Horses first; bees and wasps too (§1b).

## 0. Findings from the first live session (2026-12-12)

- Viewing a horse and saving its genes logged one descriptor; both test saves
  paired (gaps 8 s and 18 s).
- The chat log reaches disk minutes late and has no line for saves made while
  it is not logging. The gene file's modification time is the fallback
  (`withFileTimeSaves`), used by the watcher and the runner.
- The gene file name is the genome's `Entity=` name with spaces removed.
- **The game will not save a horse's genes a second time.** The re-save
  backfill of §1a does not work, so already-imported horses need manual
  pairing (§1c).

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

~~Backfill by re-saving~~: ruled out, the game refuses a second save of the
same animal (§0). Backfill uses manual pairing instead (§1c).

## 1b. Bees and wasps

`Player.log` also prints bee descriptors, a different shape from the horse
one:

```
@FaeBee(skin=^Mat-Bee3, bodycolorh=63, bodycolors=1.06, bodycolorv=1.05,
  wingcolorh=241, wingcolors=0.41, wingcolorv=0.95, colorlookup_glow=30,
  scalelookup=0, scalelookup_head=10, scalelookup_antenna=-20,
  scalelookup_wing=-15, scalelookup_tail=-15, deformitylookup_leftleg=-15,
  deformitylookup_rightleg=0, deformitylookup_leftantenna=-35,
  deformitylookup_rightantenna=15, particlelookup_mount=-5, particlelookup_name=5)
```

(floats shortened; the log prints them unrounded, e.g. `1.0500000000000003`.)

- No `breed=` field; `skin=^Mat-Bee3` may stand for it. Unverified.
- Values are floats and can be negative. The `*lookup*` values seen so far are
  multiples of 5, which suggests sums of ±5 steps. Unverified.
- Unlike horses, the beewasp gene assets already name a specific target per
  gene: Body/Wing Color Hue, Saturation, Intensity; Body/Head/Antenna/Wing/Tail
  Scale; Leg and Antenna Deformity; Glow; Particles; Particle Location. These
  line up almost one to one with the descriptor keys (`bodycolorh` ↔ Body
  Color Hue, `scalelookup_head` ↔ Head Scale, …). The mapping is a hypothesis
  from names, but a much stronger prior than the horse categories, so bees may
  be the easier first target for the solver.
- Unknowns: left/right parameters against one "Leg Deformity" category; what
  `scalelookup` (no suffix) and `particlelookup_name` correspond to; whether
  wasps log under another template (none seen yet); whether a bee viewed in
  the stable logs as a horse does.

`appearanceLog.ts` reads `@Horse2(` only. Capture needs a per-species
descriptor reader and per-species key; pairing (§1a, §1c) is unchanged.

## 1c. Manual pairing for animals already imported

Since a saved animal cannot be saved again, an imported animal gets its
descriptor by a confirmed manual pair (the user's proposal):

1. The app lists **stabled** animals with no appearance yet and names the next
   one. Only stabled animals: the player cannot view any other in game.
2. The player views it in the stable and clicks "It's on screen". The app pairs
   the latest descriptor of that species to the pet, stored as **confirmed**.
3. Refuse the pair when the latest descriptor is older than ~30 s, its breed
   differs from the pet's, or it is identical to a descriptor already paired to
   another pet. Other players' mounts are already skipped.
4. Viewing the same animal again adds a second observation: the determinism
   check of §3 comes for free.

New animals keep pairing automatically on save (§1a). This needs the
`appearance` table of Phase 1, so manual pairing moves into Phase 0
collection: pairs persist at the click, which also removes the risk of the
game overwriting `Player.log` on its next launch.

The same panel also lists stabled animals whose **attributes** are missing:
`attributes_measured` false, i.e. not parsed from a structured name and not
entered by the player. Those get a "needs attributes" mark in My Pets and a
prompt to open the pet and enter the readings. The flag already exists; no
schema change is needed for this part.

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

Collection protocol: new animals pair on save (§1a, chat log or file time);
animals already imported pair by the manual flow of §1c. View one animal twice
to test determinism. `pnpm measure:appearance` runs the checks; the chat log is
optional there. Run the same checks on bees (§1b) once their reader exists.

## 4. Phases after feasibility

1. **Capture** — built on `feat/appearance-capture`: migration v25 adds
   `appearance_observations` (keyed by genome content hash); each import pairs
   fresh saves by time (§1a, inferred); the "To do in game" dialog pairs
   stabled animals on screen (§1c, confirmed). Windows only for now.
1b. **Community sharing** — see §4a. Needed before the solver has enough data.
2. **Solver** — generalise `attributeStudy.ts` slots from a declared
   `(gene, attribute, sign)` to `(gene, parameter)` with sign unknown, limited
   by the category prior. The difference method carries over unchanged if
   Phase 0 check 3 holds.
3. **Use** — show a horse's appearance profile; in the breeding assistant,
   predict offspring traits ("chance of horn").

## 4a. Sharing observations with the community

One player pairs maybe 30–40 animals; the solver needs hundreds (§5). The
community catalogue already shares genomes by content hash, and observations
are keyed by the same hash, so they travel on the shared-pet doc itself, not
in a collection of their own (which would need a second query per page and a
join on every read).

- **Field.** A new optional `appearance` on `/pets` docs carrying the look
  and its status (inferred / confirmed). Its encoding is undecided (see Open):
  either the canonical descriptor string (`breed=Kb;coatcolorh=64;…`, the same
  string stored locally as `descriptor_key`) or a map of numbers.
- **Writes.** No new write shape. A pet shared after its look is recorded
  carries `appearance` in its first-share doc. A look recorded for a pet
  already shared goes out as a correction doc (the existing append-only
  path: auto-ID, `contentHash`, identity fields equal to the first share),
  repeating the latest metadata plus `appearance`. Rules change only by
  adding `appearance` to the `hasOnly` list and validating it when present.
  Emulator tests for both shapes.
- **Reads.** Unchanged: a hash resolves to its latest entry by `uploadedAt`,
  so the look arrives with the metadata, no join. The study corpus refresh
  (`study_corpus`) stores it next to the cached genome.
- **One look per hash.** Latest-wins keeps one look per genome, which is
  enough if Phase 0 check 2 (determinism) holds. A confirmed look should not
  be replaced by an inferred one: the uploader skips sending an inferred look
  for a hash whose latest entry already has a confirmed one. A later
  correction that omits `appearance` (say, fixed attributes from an older app
  version) would hide it; the reader therefore takes the latest entry that
  has an `appearance`, not just the latest entry.
- **Upload.** With share and auto-share; when a look is stored for a pet
  already shared, send a correction then; a one-off backfill for pets shared
  before.
- **Privacy.** No view time at all: the field holds only the look and its
  status. No character name beyond what the shared pet already carries.
- **Decided (2026-12-13), as built.** `appearance` is `{ look, status }`: the
  canonical descriptor string (rules: length ≤ 4096 and a pattern) and
  `confirmed`/`inferred`. Inferred looks are uploaded, never replacing a
  confirmed one. The same docs also carry `mutations` (gene ids, ≤ 64,
  checked per id by the reader) and `father`/`mother` (stable panel names).
  A correction carries the previous extras forward, and the reader takes
  each from the newest entry that has it. A full horse look passes the rules
  in the emulator tests. With auto-share on, Read stable publishes right
  after a read; otherwise the next share does. Imported community pets keep
  the extras locally (look source `community`), never over the app's own.
- **Open: encoding of `appearance`** (undecided, 2026-12-12; see above).
  - *Descriptor string*: compact; rules check length (`size() <= 4096`) and a
    `name=number;…` pattern; the app parses it back. Not readable or
    queryable per component in Firestore (the solver reads whole looks anyway).
  - *Map of numbers*: readable in the console and queryable per component.
    Rules have no loops, so checking every value means one written-out check
    per key (~80 for horses, a different set for bees), or checking only that
    it is a bounded map and validating values in the reader.
  - The 1000-expressions-per-request limit is not a reason to prefer either.
    Commit 0d0c5f2 blamed it for denied corrections, but a rough count of the
    `/pets` create rule then (30 unrolled tag checks, evaluated twice) comes
    to well under 1000, so that diagnosis is doubtful. An emulator test with
    a full horse map would settle it before choosing.
- **Open.** Whether to upload inferred looks at all; whether a correction
  should carry forward the previous `appearance` automatically (simplest for
  readers) or rely on the "latest with appearance" read rule.

## 5. Risks

- **Corpus size.** The attribute solver needed hundreds of horses for good
  coverage. One player pairs maybe 30–40. A full per-gene solve likely needs
  descriptors shared through the community catalogue — a sharing-schema change
  (§4a).
- **Non-additive parameters.** Hue values, codes and `rand_*` fields may come
  from selection, not sums. Those need a categorical model, not the integer one.
- **Pairing errors** poison the corpus as mis-recorded attributes did; the
  contradiction report must cover descriptors too.

## 6. Open questions

- ~~Is the stable-view descriptor the same format as the mount one?~~ Yes,
  seen live 2026-12-12.
- ~~Where does the client write chat logs?~~ `ChatLogs/Chat-YY-MM-DD.log`,
  written late and with gaps (§0).
- Does viewing a stabled animal that is not the mount log a new descriptor?
  Needed for §1c; user-observed for horses, not yet checked for bees.
- Bee open questions: see §1b.
- Is `breed=` the selector-expressed breed, or the registered breed?
