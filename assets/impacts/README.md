# Published gene impacts

Gene descriptions (in `assets/horse/` and `assets/beewasp/`) say which attribute each gene effect moves and in which direction, for example `Virility-`. They don't say by how much. These files give the sizes, in attribute points, together with each breed's base value. Gorgonetics worked them out from the community catalogue of shared pets.

There is one file per species: `horse.json` and `beewasp.json`.

## How the numbers fit together

The model behind the numbers: an animal's attribute is its breed's **base** for that attribute plus the **magnitude** of every gene effect its genome expresses on that attribute.

Only values the data agrees on are published. Where a size isn't known yet, the entry is left out, and nothing is estimated. A gene effect that the gene descriptions declare but that has no entry here has no known size yet.

All values are whole attribute points. Attribute names are lowercase.

## Species file fields

### Header

| Field | Meaning |
| --- | --- |
| `schema` | Format version. This document describes version `1`. |
| `species` | `horse` or `beewasp`. |
| `generatedAt` | When the file was produced (UTC). |

### `impacts`: one gene effect each

A gene has a dominant effect and a recessive effect, and they can be on different attributes. So a gene usually has **two entries**, one per `expression`.

```json
{"gene":"01B2","expression":"dominant","attribute":"toughness","sign":-1,"breed":"","magnitude":-1}
{"gene":"01B2","expression":"recessive","attribute":"virility","sign":1,"breed":"","magnitude":5}
```

| Field | Meaning |
| --- | --- |
| `gene` | Gene id, as in the gene descriptions. |
| `expression` | `dominant` or `recessive`: which of the gene's two effects this is. |
| `attribute`, `sign` | The effect as the gene description declares it (`sign` `1` is `+`, `-1` is `-`). The size was measured against this declaration. If the description changes, this entry no longer applies. |
| `breed` | The breed the gene belongs to, for breed-specific genes. Empty for genes every breed has. |
| `magnitude` | Points the effect adds to the attribute. Negative for a `-` effect. |

### `swings`: genes measured only as a gap

Some genes have both effects on the same attribute with opposite signs, for example `Enthusiasm-` dominant and `Enthusiasm+` recessive. Comparing animals only ever shows the difference between the two effects, never each one on its own. So these genes appear once, with the gap, and not in `impacts`.

```json
{"gene":"01A4","attribute":"enthusiasm","sign":1,"breed":"","gap":6}
```

`gap` is the recessive effect minus the dominant effect. `sign` is the recessive effect's declared sign. The other fields are as in `impacts`.

### `bases`: each breed's starting value

```json
{"attribute":"enthusiasm","breed":"Blanketed","value":30,"folded":["01A4","01C3","01E2"]}
```

| Field | Meaning |
| --- | --- |
| `attribute`, `breed` | Which base this is. |
| `value` | The base, in points. Only exact values are published. |
| `folded` | Swing genes (see above) whose dominant effect is counted inside this base. Because only their gap is known, the base absorbs the dominant effect and the gap is added when the recessive effect shows. A breed-specific swing gene is listed only on its own breed's bases. A gene can be listed here without a `swings` entry: its gap isn't known yet, so neither is the attribute of an animal that shows its recessive effect. Missing when there are none. |

For beewasps, Bee and Wasp are studied together. A base is only published where the data shows both share it.
