/**
 * Integration tests for shareService against the Firestore Emulator.
 *
 * Validates two things the unit suite cannot:
 *  1. The end-to-end round-trip (upload → list → fetch) works against a
 *     real Firestore implementation, not a mock — including the
 *     metadata/genome split (listPets returns metadata only; getSharedPet
 *     combines both reads).
 *  2. `firestore.rules` actually enforces each of the predicates documented
 *     in the design across BOTH collections (`/pets/{hash}` and
 *     `/genomes/{hash}`).
 *
 * Run with `pnpm test:firestore`, which wraps this file in
 * `firebase emulators:exec --only firestore` so the emulator is up before
 * the tests start and torn down after. Without that wrapper, the tests will
 * fail to connect — see docs/firebase-setup.md.
 */

import { deleteApp, type FirebaseApp, getApp, initializeApp } from 'firebase/app';
import {
  collection,
  connectFirestoreEmulator,
  deleteDoc,
  doc,
  type Firestore,
  getDocs,
  getFirestore,
  query,
  serverTimestamp,
  setDoc,
  writeBatch,
} from 'firebase/firestore';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getSharedPet, listPets, uploadPet } from '#lib/services/shareService.js';
import { Gender } from '#lib/types/index.js';
import { sha256Hex } from '#lib/utils/hash.js';
import { BEE_LOOK_KEYS } from '#lib/utils/shareExtras.js';
import { freshPet } from '../fixtures/sharePet.js';

const META_COLLECTION = 'pets';
const GENOME_COLLECTION = 'genomes';
const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST?.split(':')[0] ?? 'localhost';
const EMULATOR_PORT = Number(process.env.FIRESTORE_EMULATOR_HOST?.split(':')[1] ?? 8080);
const PROJECT_ID = `demo-gorgonetics-${Date.now()}`;

let app: FirebaseApp;
let db: Firestore;

beforeAll(() => {
  app = initializeApp({ projectId: PROJECT_ID }, `share-test-${PROJECT_ID}`);
  db = getFirestore(app);
  connectFirestoreEmulator(db, EMULATOR_HOST, EMULATOR_PORT);
});

afterAll(async () => {
  // The default Firebase app gets initialised as a side-effect of importing
  // shareService → #lib/firebase. The integration tests never use it, but
  // leaving it open holds a gRPC channel until process exit — a real leak
  // for any long-running test harness. The test-scoped app is its own
  // cleanup below.
  await deleteApp(getApp()).catch(() => {});
  await deleteApp(app);
});

afterEach(async () => {
  // Clear both collections between tests. Rules deny SDK deletes, so we
  // hit the emulator's clearData REST endpoint — cheaper than re-init.
  await fetch(
    `http://${EMULATOR_HOST}:${EMULATOR_PORT}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
});

describe('shareService end-to-end via emulator', () => {
  it('uploads, lists (metadata only), then fetches the full pet with genome', async () => {
    const pet = await freshPet('A');

    const result = await uploadPet(pet, db);
    expect(result.status).toBe('created');
    expect(result.contentHash).toBe(pet.content_hash);

    const { pets, cursor } = await listPets({}, db);
    expect(pets).toHaveLength(1);
    expect(cursor).not.toBeNull();
    expect(pets[0].contentHash).toBe(pet.content_hash);
    expect(pets[0].name).toBe('Buzz');
    expect(pets[0].character).toBe('PlayerA');
    // The whole point of the split: list rows do NOT carry the genome.
    expect(pets[0].genomeData).toBeUndefined();

    const fetched = await getSharedPet(pet.content_hash, db);
    // The genome doc carries the RAW genome_text, NOT the JSON-stringified
    // genome_data — that's what content_hash is the SHA-256 of.
    expect(fetched?.genomeData).toBe(pet.genome_text);
    expect(fetched?.uploadedAt).toBeInstanceOf(Date);
  });

  it('share → fetch → verify roundtrip succeeds (hash matches over the wire)', async () => {
    const pet = await freshPet('R');
    await uploadPet(pet, db);

    const fetched = await getSharedPet(pet.content_hash, db);
    expect(fetched).not.toBeNull();
    // Re-hash the genomeData we just got back from Firestore — it must
    // match the content_hash that was the doc ID. This is the property
    // that the JSON-vs-raw bug masks: if uploadPet sent the JSON form,
    // sha256(fetched.genomeData) wouldn't equal pet.content_hash.
    const refetchedHash = await sha256Hex(fetched?.genomeData ?? '');
    expect(refetchedHash).toBe(pet.content_hash);
  });

  it('rejects sharing a pet that lacks genome_text (legacy pre-v13)', async () => {
    const pet = await freshPet('L');
    await expect(uploadPet({ ...pet, genome_text: '' }, db)).rejects.toThrow(/genome_text is required/);
    // Nothing should have landed in either collection.
    const { pets } = await listPets({}, db);
    expect(pets).toHaveLength(0);
  });

  it('second upload of the same content returns already-shared', async () => {
    const pet = await freshPet('B');
    expect((await uploadPet(pet, db)).status).toBe('created');
    expect((await uploadPet(pet, db)).status).toBe('already-shared');
    const { pets } = await listPets({}, db);
    expect(pets).toHaveLength(1);
  });

  it('paginates deterministically via the opaque cursor, even with same-request.time uploads', async () => {
    // Putting all three pets in ONE writeBatch forces every metadata doc
    // to share the same `request.time` (Firestore commits a batch
    // atomically with a single server timestamp). Sequential awaited
    // uploads might land in different milliseconds and miss the
    // tiebreaker case the snapshot cursor is meant to handle. The
    // shared timestamp is exactly the regression we want under test.
    const petA = await freshPet('X');
    const petB = await freshPet('Y');
    const petC = await freshPet('Z');

    const batch = writeBatch(db);
    for (const pet of [petA, petB, petC]) {
      batch.set(doc(db, META_COLLECTION, pet.content_hash), {
        name: pet.name,
        character: pet.breeder,
        species: pet.species,
        gender: pet.gender,
        breed: pet.breed,
        breeder: pet.breeder,
        notes: pet.notes,
        tags: pet.tags,
        attributes: validAttributes(),
        schemaVersion: 1,
        appVersion: '0.6.3',
        uploadedAt: serverTimestamp(),
        uploaderUid: null,
      });
      batch.set(doc(db, GENOME_COLLECTION, pet.content_hash), { genomeData: pet.genome_text });
    }
    await batch.commit();

    const first = await listPets({ limit: 2 }, db);
    const second = await listPets({ limit: 2, after: first.cursor }, db);

    // Every pet appears exactly once across the two pages with no overlap.
    const firstHashes = first.pets.map((p) => p.contentHash);
    const secondHashes = second.pets.map((p) => p.contentHash);
    expect(first.pets).toHaveLength(2);
    expect(second.pets).toHaveLength(1);
    expect([...firstHashes, ...secondHashes].sort()).toEqual(
      [petA.content_hash, petB.content_hash, petC.content_hash].sort(),
    );
    expect(firstHashes.some((h) => secondHashes.includes(h))).toBe(false);
  });

  it('getSharedPet returns null for an unknown hash', async () => {
    expect(await getSharedPet('0'.repeat(64), db)).toBeNull();
  });

  it('re-sharing with corrected attributes appends a superseding entry (add-only)', async () => {
    const pet = await freshPet('C1');
    expect((await uploadPet(pet, db)).status).toBe('created');

    // Same genome (same hash) but corrected attributes → a new metadata
    // entry, not a mutation. Attributes aren't part of the hashed genome.
    const corrected = { ...pet, intelligence: 99, toughness: 7 };
    expect((await uploadPet(corrected, db)).status).toBe('created');

    // getSharedPet resolves latest-wins.
    const fetched = await getSharedPet(pet.content_hash, db);
    expect(fetched?.attributes?.intelligence).toBe(99);
    expect(fetched?.attributes?.toughness).toBe(7);
    expect(fetched?.genomeData).toBe(pet.genome_text);

    // Two metadata docs (base + correction), a single shared genome blob.
    expect((await getDocs(query(collection(db, META_COLLECTION)))).size).toBe(2);
    expect((await getDocs(query(collection(db, GENOME_COLLECTION)))).size).toBe(1);
  });

  it('re-sharing an identical pet stays already-shared (no correction appended)', async () => {
    const pet = await freshPet('C2');
    await uploadPet(pet, db);
    expect((await uploadPet(pet, db)).status).toBe('already-shared');
    expect((await getDocs(query(collection(db, META_COLLECTION)))).size).toBe(1);
  });

  it('a rename-only local change is already-shared (identity is not correction-eligible)', async () => {
    const pet = await freshPet('C3');
    await uploadPet(pet, db);
    expect((await uploadPet({ ...pet, name: 'RenamedLocally' }, db)).status).toBe('already-shared');
    expect((await getDocs(query(collection(db, META_COLLECTION)))).size).toBe(1);
  });

  it('a correction after a local rename passes the rules (identity pinned to first share)', async () => {
    // The correction payload must carry the FIRST-share identity — sending
    // the renamed local values would trip identityMatchesFirstShare and
    // fail the whole re-share with permission-denied.
    const pet = await freshPet('C4');
    await uploadPet(pet, db);

    const corrected = { ...pet, name: 'RenamedLocally', intelligence: 99 };
    expect((await uploadPet(corrected, db)).status).toBe('created');

    const fetched = await getSharedPet(pet.content_hash, db);
    expect(fetched?.name).toBe(pet.name); // identity from the first share
    expect(fetched?.attributes?.intelligence).toBe(99); // eligible field corrected
    expect((await getDocs(query(collection(db, META_COLLECTION)))).size).toBe(2);
  });
});

// Any 64-char lowercase hex value passes the rule regex; the rules
// can't verify hash agreement (the SHA-256 ↔ genomeData binding is
// enforced client-side via verifySharedPet).
const VALID_DOC_ID = 'a'.repeat(64);

function validAttributes() {
  return {
    intelligence: 50,
    toughness: 50,
    friendliness: 50,
    ruggedness: 50,
    enthusiasm: 50,
    virility: 50,
    ferocity: 50,
    temperament: 0,
  };
}

function validMetadata() {
  return {
    name: 'Buzz',
    character: 'PlayerOne',
    species: 'BeeWasp',
    gender: Gender.FEMALE,
    breed: '',
    breeder: 'PlayerOne',
    notes: '',
    tags: ['fast'],
    attributes: validAttributes(),
    schemaVersion: 1,
    appVersion: '0.6.3',
    // Rules require `uploadedAt == request.time`, so the only way to
    // satisfy that is the server-side sentinel.
    uploadedAt: serverTimestamp(),
    uploaderUid: null,
  };
}

/** Valid metadata whose identity fields equal `pet`'s first share. */
function validMetadataFor(pet: Awaited<ReturnType<typeof freshPet>>) {
  return {
    ...validMetadata(),
    name: pet.name,
    character: pet.breeder,
    species: pet.species,
    gender: pet.gender,
    breed: pet.breed,
    breeder: pet.breeder,
  };
}

function validGenome() {
  return { genomeData: '[Overview]\nEntity=Buzz\n[Genes]\n' };
}

/**
 * Write both halves atomically. With `existsAfter()` in the rules, a
 * single-collection setDoc is always rejected — the rule-by-rule
 * negative tests below override one half of the batch to exercise
 * individual predicates without tripping the existsAfter check.
 */
function batchWrite(hash: string, metaOverride = {}, genomeOverride = {}) {
  const batch = writeBatch(db);
  batch.set(doc(db, META_COLLECTION, hash), { ...validMetadata(), ...metaOverride });
  batch.set(doc(db, GENOME_COLLECTION, hash), { ...validGenome(), ...genomeOverride });
  return batch.commit();
}

async function expectRejected(promise: Promise<unknown>) {
  let threw = false;
  try {
    await promise;
  } catch (e) {
    threw = true;
    expect(String(e)).toMatch(/permission|invalid/i);
  }
  expect(threw).toBe(true);
}

describe('firestore.rules — /pets metadata schema', () => {
  // Each test deliberately builds a metadata payload that violates one
  // rule clause and expects the batch (still atomic, genome half valid)
  // to be rejected. We bypass the service layer here because the
  // service is built to produce valid payloads — these tests assert the
  // server-side guard, not the client.

  it('rejects payload with an extra unknown field', async () => {
    await expectRejected(batchWrite(VALID_DOC_ID, { nope: 'x' }));
  });

  it('rejects a payload that still carries genomeData (legacy schema attempt)', async () => {
    await expectRejected(batchWrite(VALID_DOC_ID, { genomeData: '[Overview]\nEntity=Buzz\n[Genes]\n' }));
  });

  it('rejects payload missing a required field', async () => {
    const meta: Record<string, unknown> = validMetadata();
    delete meta.name;
    const batch = writeBatch(db);
    batch.set(doc(db, META_COLLECTION, VALID_DOC_ID), meta);
    batch.set(doc(db, GENOME_COLLECTION, VALID_DOC_ID), validGenome());
    await expectRejected(batch.commit());
  });

  it.each([
    ['species enum violation', { species: 'Dragon' }],
    ['gender enum violation', { gender: 'Other' }],
    ['oversized name (>100 chars)', { name: 'x'.repeat(101) }],
    ['tags > 30 entries', { tags: Array.from({ length: 31 }, (_, i) => `t${i}`) }],
    ['non-string entry in tags', { tags: ['ok', 42] }],
    ['over-long tag entry (>64 chars)', { tags: ['x'.repeat(65)] }],
    ['over-long tag after short ones', { tags: ['a', 'b', 'x'.repeat(65)] }],
    ['a tag containing a NUL character', { tags: ['a\u0000b'] }],
    ['a boolean in tags', { tags: [true] }],
    ['a map in tags', { tags: ['ok', { a: 1 }] }],
    ['uploaderUid != null', { uploaderUid: 'someone' }],
    ['attribute above 100', { attributes: { ...validAttributes(), intelligence: 101 } }],
    ['attribute below 0', { attributes: { ...validAttributes(), toughness: -1 } }],
    ['non-integer attribute', { attributes: { ...validAttributes(), ferocity: 50.5 } }],
    ['attributes missing a key', { attributes: { intelligence: 50 } }],
    ['attributes not a map', { attributes: 'nope' }],
  ])('rejects %s', async (_label, override) => {
    await expectRejected(batchWrite(VALID_DOC_ID, override));
  });

  it.each([
    ['short id', 'short-id'],
    ['uppercase hex', 'A'.repeat(64)],
  ])('rejects /pets doc ID that does not match SHA-256 hex regex: %s', async (_label, badId) => {
    await expectRejected(batchWrite(badId));
  });

  it('accepts 30 tags of 64 characters, and none', async () => {
    await batchWrite(VALID_DOC_ID, { tags: Array.from({ length: 30 }, (_, n) => `${n}`.padEnd(64, 'x')) });
    await batchWrite('b'.repeat(64), { tags: [] });
    expect((await getDocs(query(collection(db, META_COLLECTION)))).size).toBe(2);
  });

  it('accepts a fully valid batched payload', async () => {
    // Positive control — proves the negative tests above are failing for the
    // right reason and not a generic emulator/setup issue.
    await batchWrite(VALID_DOC_ID);
    const snap = await getDocs(query(collection(db, META_COLLECTION)));
    expect(snap.size).toBe(1);
  });
});

describe('firestore.rules — /genomes blob schema', () => {
  it('accepts a valid genome blob (batched with valid /pets twin)', async () => {
    await batchWrite(VALID_DOC_ID);
    const snap = await getDocs(query(collection(db, GENOME_COLLECTION)));
    expect(snap.size).toBe(1);
  });

  it('rejects empty genome data', async () => {
    await expectRejected(batchWrite(VALID_DOC_ID, {}, { genomeData: '' }));
  });

  it('rejects oversized genome data (>64 KiB)', async () => {
    await expectRejected(batchWrite(VALID_DOC_ID, {}, { genomeData: 'x'.repeat(65537) }));
  });

  it('rejects extra keys beyond genomeData', async () => {
    await expectRejected(batchWrite(VALID_DOC_ID, {}, { extra: 1 }));
  });

  it.each([
    ['short id', 'short-id'],
    ['uppercase hex', 'A'.repeat(64)],
  ])('rejects /genomes doc ID that does not match SHA-256 hex regex: %s', async (_label, badId) => {
    await expectRejected(batchWrite(badId));
  });
});

describe('firestore.rules — existsAfter() bans orphan docs', () => {
  it('rejects a single-collection write to /pets (no matching /genomes)', async () => {
    await expectRejected(setDoc(doc(db, META_COLLECTION, VALID_DOC_ID), validMetadata()));
  });

  it('rejects a single-collection write to /genomes (no matching /pets)', async () => {
    await expectRejected(setDoc(doc(db, GENOME_COLLECTION, VALID_DOC_ID), validGenome()));
  });
});

describe('firestore.rules — add-only corrections', () => {
  // A correction is an auto-ID /pets doc carrying a `contentHash` field that
  // points back at an already-published genome. It lets a user append a
  // superseding metadata entry without mutating the immutable original.
  function correctionMeta(hash: string, override = {}) {
    return { ...validMetadata(), contentHash: hash, ...override };
  }

  it('accepts a correction doc referencing an existing genome', async () => {
    await batchWrite(VALID_DOC_ID); // first share establishes the genome
    await setDoc(doc(collection(db, META_COLLECTION)), correctionMeta(VALID_DOC_ID));
    // Base + correction both present under the same content hash.
    expect((await getDocs(query(collection(db, META_COLLECTION)))).size).toBe(2);
  });

  it('rejects a correction whose contentHash points at a genome that does not exist', async () => {
    await expectRejected(setDoc(doc(collection(db, META_COLLECTION)), correctionMeta('b'.repeat(64))));
  });

  it('rejects a correction with a malformed contentHash', async () => {
    await batchWrite(VALID_DOC_ID);
    await expectRejected(setDoc(doc(collection(db, META_COLLECTION)), correctionMeta('not-hex')));
  });

  it('rejects a correction carrying an unknown extra field', async () => {
    await batchWrite(VALID_DOC_ID);
    await expectRejected(setDoc(doc(collection(db, META_COLLECTION)), correctionMeta(VALID_DOC_ID, { nope: 1 })));
  });

  it('accepts a correction that changes only the correction-eligible fields (attributes/tags/notes)', async () => {
    await batchWrite(VALID_DOC_ID);
    await setDoc(
      doc(collection(db, META_COLLECTION)),
      correctionMeta(VALID_DOC_ID, {
        attributes: { ...validAttributes(), intelligence: 99 },
        tags: ['fast', 'corrected'],
        notes: 'corrected notes',
      }),
    );
    expect((await getDocs(query(collection(db, META_COLLECTION)))).size).toBe(2);
  });

  // Identity binding (issue #393): a correction whose identity fields differ
  // from the first-share doc would let anyone permanently deface someone
  // else's published pet (reads resolve latest-wins; update/delete denied).
  // Every override below is individually valid per isValidPetMeta — the
  // rejection must come from identityMatchesFirstShare alone.
  it.each([
    ['name', { name: 'Defaced' }],
    ['character', { character: 'Mallory' }],
    ['species', { species: 'Horse' }],
    ['gender', { gender: Gender.MALE }],
    ['breed', { breed: 'FakeBreed' }],
    ['breeder', { breeder: 'Mallory' }],
  ])('rejects a correction that changes the identity field %s', async (_field, override) => {
    await batchWrite(VALID_DOC_ID);
    await expectRejected(setDoc(doc(collection(db, META_COLLECTION)), correctionMeta(VALID_DOC_ID, override)));
    // The defacement never landed — the base entry stays the only doc.
    expect((await getDocs(query(collection(db, META_COLLECTION)))).size).toBe(1);
  });
});

describe('firestore.rules — forbids mutations after create', () => {
  it('rejects update of an existing /pets doc', async () => {
    const pet = await freshPet('U');
    await uploadPet(pet, db);
    await expectRejected(setDoc(doc(db, META_COLLECTION, pet.content_hash), { name: 'rewritten' }, { merge: true }));
  });

  it('rejects deletion from /pets', async () => {
    const pet = await freshPet('D');
    await uploadPet(pet, db);
    await expectRejected(deleteDoc(doc(db, META_COLLECTION, pet.content_hash)));
  });

  it('rejects update of an existing /genomes doc', async () => {
    const pet = await freshPet('UG');
    await uploadPet(pet, db);
    await expectRejected(
      setDoc(doc(db, GENOME_COLLECTION, pet.content_hash), { genomeData: 'tampered' }, { merge: true }),
    );
  });

  it('rejects deletion from /genomes', async () => {
    const pet = await freshPet('DG');
    await uploadPet(pet, db);
    await expectRejected(deleteDoc(doc(db, GENOME_COLLECTION, pet.content_hash)));
  });
});

// A full horse look as the game logs it: all 54 parameters.
const HORSE_PARAMS = Object.fromEntries(
  'bay=57;coatcolorh=68;coatcolors=85;coatcolorv=34;coatsheen=100;dapple=54;deformityears=34;deformitylegs=40;facemarking=37;flaxen=46;glowcolorb=100;glowcolorh=49;glowcolors=96;hasdeformityear=34;hasdeformityleg=19;hasfeathering=1;hashorn=98;hasluscioushair=0;hasnomane=0;hasparticles=0;haspattern=100;hassabino=24;hasunnaturalcoat=28;horncolorh=100;horncolors=15;horncolorv=46;horntype=2;ismagical=0;legmarkinglocs=19;legmarkings=5678;particleslocation=3;particlestype=2;rand_calico=0;rand_face=0;rand_glow=0;rand_leg1=2;rand_leg2=3;rand_leg3=0;rand_leg4=2;rand_pat_blanket=2;rand_pat_calico=2;rand_pat_dapple=0;rand_pat_leopard=2;rand_pat_pinto=0;rand_sabino=1;scalebody=24;scaleears=47;scaleheadlength=63;scaleheadwidth=22;scalehorn=38;scalelegs=30;scalelegslength=11;scaleneck=28;scaletail=33'
    .split(';')
    .map((kv) => [kv.split('=')[0], Number(kv.split('=')[1])]),
);
const HORSE_LOOK = { species: 'horse' as const, breed: 'Kb', status: 'confirmed' as const, params: HORSE_PARAMS };
const BEE_LOOK = {
  species: 'beewasp' as const,
  status: 'inferred' as const,
  params: {
    ...Object.fromEntries(BEE_LOOK_KEYS.map((k) => [k, 0])),
    bodycolorh: 63,
    bodycolors: 1.06,
    bodycolorv: 1.0500000000000003,
    scalelookup: -2,
  },
};

describe('shared looks, mutations and parents', () => {
  it('a first share carries them, and a fetch returns them', async () => {
    const pet = await freshPet('X1');
    const extras = {
      appearance: HORSE_LOOK,
      mutations: ['35B4', '24G1'],
      father: 'Kb M 36 97 94 89 88 26 31 Ant',
      mother: 'Kb F 36 87 99 98 75 28 30',
    };
    expect((await uploadPet(pet, db, { extras })).status).toBe('created');
    const fetched = await getSharedPet(pet.content_hash, db);
    expect(fetched?.appearance).toEqual(extras.appearance);
    expect(fetched?.mutations).toEqual(['24G1', '35B4']);
    expect(fetched?.father).toBe(extras.father);
    expect(fetched?.mother).toBe(extras.mother);
  });

  it('a look recorded after sharing goes out as a correction; the same again is a no-op', async () => {
    const pet = await freshPet('X2');
    await uploadPet(pet, db, { extras: {} });
    const extras = { appearance: BEE_LOOK };
    expect((await uploadPet(pet, db, { extras })).status).toBe('created');
    expect((await uploadPet(pet, db, { extras })).status).toBe('already-shared');
    expect((await getSharedPet(pet.content_hash, db))?.appearance).toEqual(extras.appearance);
  });

  it('a later correction without the extras carries them forward', async () => {
    const pet = await freshPet('X3');
    await uploadPet(pet, db, { extras: { mutations: ['31H1'], father: 'Dad' } });
    expect((await uploadPet({ ...pet, intelligence: 77 }, db, { extras: {} })).status).toBe('created');
    const fetched = await getSharedPet(pet.content_hash, db);
    expect(fetched?.attributes?.intelligence).toBe(77);
    expect(fetched?.mutations).toEqual(['31H1']);
    expect(fetched?.father).toBe('Dad');
  });

  it('an inferred look does not replace a confirmed one', async () => {
    const pet = await freshPet('X4');
    const confirmed = HORSE_LOOK;
    await uploadPet(pet, db, { extras: { appearance: confirmed } });
    const inferred = { ...HORSE_LOOK, status: 'inferred' as const, params: { ...HORSE_PARAMS, bay: 12 } };
    expect((await uploadPet(pet, db, { extras: { appearance: inferred } })).status).toBe('already-shared');
    expect((await getSharedPet(pet.content_hash, db))?.appearance).toEqual(confirmed);
  });

  it('a look goes to /looks, not onto the /pets doc', async () => {
    const pet = await freshPet('X6');
    await uploadPet(pet, db, { extras: { appearance: HORSE_LOOK } });
    expect((await getDocs(query(collection(db, 'looks')))).size).toBe(1);
    const meta = await getDocs(query(collection(db, META_COLLECTION)));
    expect(meta.docs.every((d) => !('appearance' in d.data()))).toBe(true);
  });

  it('an entry from an older app (no extras) does not hide earlier ones on read', async () => {
    const pet = await freshPet('X5');
    await uploadPet(pet, db, { extras: { mother: 'Mum' } });
    // An older client's correction: plain metadata, no extras fields.
    await setDoc(doc(collection(db, META_COLLECTION)), {
      ...validMetadataFor(pet),
      contentHash: pet.content_hash,
    });
    expect((await getSharedPet(pet.content_hash, db))?.mother).toBe('Mum');
  });
});

/** A /looks doc for `hash`, valid unless overridden. */
function lookDoc(hash: string, override: Record<string, unknown> = {}) {
  return {
    ...HORSE_LOOK,
    contentHash: hash,
    schemaVersion: 1,
    appVersion: '0.13.0',
    uploadedAt: serverTimestamp(),
    uploaderUid: null,
    ...override,
  };
}

const withoutBay = Object.fromEntries(Object.entries(HORSE_PARAMS).filter(([k]) => k !== 'bay'));

describe('firestore.rules — mutations and parents on /pets', () => {
  it('stays inside the rules budget: a correction with 30 tags, 64 mutations and both parents', async () => {
    await batchWrite(VALID_DOC_ID);
    await setDoc(doc(collection(db, META_COLLECTION)), {
      ...validMetadata(),
      contentHash: VALID_DOC_ID,
      tags: Array.from({ length: 30 }, (_, n) => `${n}`.padEnd(64, 'x')),
      mutations: Array.from({ length: 64 }, () => '01A1'),
      father: 'x'.repeat(100),
      mother: 'y'.repeat(100),
    });
    expect((await getDocs(query(collection(db, META_COLLECTION)))).size).toBe(2);
  });

  it.each([
    ['a look on the /pets doc (it has its own collection)', { appearance: HORSE_LOOK }],
    ['more than 64 mutations', { mutations: Array.from({ length: 65 }, () => '01A1') }],
    ['mutations not a list', { mutations: '01A1' }],
    ['an over-long father', { father: 'x'.repeat(101) }],
    ['a non-string mother', { mother: 7 }],
  ])('rejects %s', async (_label, override) => {
    await expectRejected(batchWrite(VALID_DOC_ID, override));
  });
});

describe('firestore.rules — /looks', () => {
  it('accepts a full horse look and a full bee look for a published genome', async () => {
    await batchWrite(VALID_DOC_ID);
    await setDoc(doc(collection(db, 'looks')), lookDoc(VALID_DOC_ID));
    const { breed: _breed, ...bee } = lookDoc(VALID_DOC_ID, BEE_LOOK);
    await setDoc(doc(collection(db, 'looks')), bee);
    expect((await getDocs(query(collection(db, 'looks')))).size).toBe(2);
  });

  it('rejects a look for a genome that is not published', async () => {
    await expectRejected(setDoc(doc(collection(db, 'looks')), lookDoc(VALID_DOC_ID)));
  });

  it.each([
    ['an unknown parameter', { params: { ...HORSE_PARAMS, wings: 1 } }],
    ['a missing parameter', { params: withoutBay }],
    ['a bee parameter on a horse', { params: { ...withoutBay, bodycolorh: 1 } }],
    ['a non-number parameter', { params: { ...HORSE_PARAMS, bay: '57' } }],
    ['params not a map', { params: 'bay=1' }],
    ['an unknown status', { status: 'guessed' }],
    ['an unknown species', { species: 'dragon' }],
    ['a horse look with an over-long breed', { breed: 'Kurbone' }],
    ['a bee look with a breed', { ...BEE_LOOK, breed: 'Kb' }],
    ['an extra field', { viewedAt: 1 }],
    ['an uploader id', { uploaderUid: 'someone' }],
    ['a malformed contentHash', { contentHash: 'abc' }],
  ])('rejects %s', async (_label, override) => {
    await batchWrite(VALID_DOC_ID);
    await expectRejected(setDoc(doc(collection(db, 'looks')), lookDoc(VALID_DOC_ID, override)));
  });

  it('rejects updates and deletes', async () => {
    await batchWrite(VALID_DOC_ID);
    const ref = doc(collection(db, 'looks'));
    await setDoc(ref, lookDoc(VALID_DOC_ID));
    await expectRejected(setDoc(ref, lookDoc(VALID_DOC_ID, { status: 'inferred' })));
    await expectRejected(deleteDoc(ref));
  });
});
