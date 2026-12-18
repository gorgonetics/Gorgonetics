# Published Gene Impacts — v1 Design

**Status:** Parts 1 (producing the file) and 2 (using it) implemented; part 3 proposed.
**Target:** The study's settled answers (how many points each gene effect is worth, and each breed's base) ship with the app and the genes zip as data. The app reads them at start and treats them as known, so a player's own study only works on what is still unknown.

---

## 1. Why now

The community catalogue has stopped producing new magnitudes, so the values are treated as stable. Every player currently has to refresh the community cache (one Firestore read per entry) and rerun the study to get numbers the maintainer already has. Publishing them once per release fixes both.

## 2. Pieces

```
maintainer's DB ──pnpm impacts:exclusions──▶ tests/impacts/excluded.json    (committed)
                                                     │
Firestore catalogue ──pnpm impacts:publish (Gene impacts workflow)──▶ assets/impacts/<species>.json
                                                     │                     (PR, reviewed, merged)
                                                     ▼
                          release: bundled in the app + gorgonetics-genes.zip (MANIFEST "impacts")
```

### 2.1 Exclusions

The "use for studies" switch is stored only in the app's local SQLite: `study_corpus.use_for_studies` for community rows and `pets.use_for_studies` for the player's own (whose content hash is the catalogue id). `pnpm impacts:exclusions` copies every switched-off hash into `tests/impacts/excluded.json` (an input to the run, so not under `assets/`: nothing that ships needs it), read-only, from the default app data path or `GORGONETICS_DB`. Rerun it after flagging or unflagging an animal. The publish run refuses to start without the file.

### 2.2 The publish run

`pnpm impacts:publish` (`tests/impacts/publish.impacts.ts`) runs the app's study code unmodified under Vitest, on an empty in-memory `node:sqlite` database:

1. Migrations, then gene templates from `assets/` (as the app seeds its bundle).
2. `refreshStudyCorpus(species)` against the live catalogue, as the Study tab's refresh does.
3. Every hash in `excluded.json` switched off.
4. `runAttributeStudy(species)`. No local pets exist, so the corpus is community-only by construction.
5. `buildPublishedImpacts` (`src/lib/utils/publishedImpacts.ts`) keeps what is settled (§3) and the file is written only if its content changed. The run time and commit alone are not a change, so a rerun over the same corpus gives no diff.

The **Gene impacts** workflow (`.github/workflows/gene-impacts.yml`, manual trigger) runs it and opens a PR with a summary: corpus size, counts, validation score, and every value that is new, changed or dropped. A changed or dropped value is called out, because a published value was meant to be settled. PRs opened with the workflow token do not trigger CI by themselves.

### 2.3 Where the file lives

`assets/impacts/`, not `assets/<species>/`: the app's template loader reads every `.json` in a species folder as a chromosome. `sync-gene-reports.mjs` and `geneReportRules.test.ts`, which treat each `assets/` subfolder as a species, skip `impacts`. Being under `assets/` means the file is mirrored into the Tauri bundle and copied into the genes zip with no further plumbing.

## 3. Format (schema 1)

The user-facing description of every field is `assets/impacts/README.md`, which ships in the genes zip next to the files. Keep it in step with any format change.

One file per species. The file is public data for other tools as much as for the app, so it carries the values and what is needed to apply them, and nothing about how the run went: corpus counts, validation and coverage go to the run's summary (the workflow's PR body), not the file. Top level: `schema`, `species`, `generatedAt`, then three lists, one entry per line:

- **`impacts`**: one entry per gene **and expression**. A gene whose dominant and recessive effects are on different attributes (most of chromosome 1, for example) has two entries. Fields: `gene`, `expression`, `attribute`, `sign`, `breed`, `magnitude` (signed points). Published only when the study found it with no dissent.
- **`swings`**: a gene whose two effects are on the same attribute with opposite signs can only be measured as the gap between them. One entry with `gap`; `sign` is the recessive effect's.
- **`bases`**: a breed's base for an attribute, only when exact (`min == max`) with no dissent. `folded` lists swing genes whose dominant effect sits inside that base, as the study folds it. For a species paired as one pool (beewasp), only attributes whose breeds read one shared base.

`attribute`, `sign` and `breed` record the declaration each value was measured against. A reader applies an entry only while the current gene declaration still matches, so a template fix or a player's edit retires that one entry rather than misapplying it.

## 4. Proposed next parts

**Part 2, use the file (implemented).** `publishedImpactsService.ts` reads `resources/assets/impacts/<species>.json` once per session and refuses a file of another schema or with any malformed entry (`parsePublishedImpacts`). `applicablePublished` keeps only entries whose slot is still declared as measured, so a gene edit retires just that entry. `attributeMagnitudesFor` lays the published values over the player's own study (`withPublishedMagnitudes`): published first, the study for every slot the file does not cover, coverage counting either. The study fingerprint carries the file's hash and the setting, so the persisted table follows both; the in-memory stamp carries a revision the setting bumps. The study run itself is unchanged.

Shown: a "published values" card in the Study tab, a ✓ or the published value beside each local finding, an "Unlike published" evidence panel listing local findings that disagree, and "published value" in the gene tooltips. Settings → Study → "Use published gene impacts" (on by default) turns them off. Bases are not used yet: nothing outside the study reads a base, so they wait for part 3.

**Part 3, pin them in the solver.** `studyAll` takes pinned slots and bases: their contribution is subtracted before pairing, so they stop being unknowns, and with an exact base an animal is an equation on its own. Validation still predicts with pinned values, and a value the player's stabled animals keep contradicting is shown as disputed.

## 5. Open points

- Beewasp: the catalogue is small (11 usable animals at the first run), so its file is thin. Pooling Bee and Wasp under one base is still unverified (see `BREED_SCOPED_SPECIES` in `studyService.ts`).
- The flags live in one database per machine. Pick one machine as the source of truth for them.
