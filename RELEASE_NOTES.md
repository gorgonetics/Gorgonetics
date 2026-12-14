# v0.13.0

The desktop app can now read the animal open in the game's stable from a screenshot, and it records each pet's look.

- **Read stable.** Open the Read stable dialog in My Pets and press Ctrl+Shift+G while the game has focus. The app captures the game window and reads it on your machine.
  - **Stable panel:** the animal is matched to a pet by name. Missing attributes are filled in, and values that differ from what you stored are listed with a fix button. Parents and breeder are saved, and a portrait is added to the pet's gallery.
  - **Genetics window:** mutated genes (drawn red in game) are recorded and shown as a red ring on the gene grid, in the pet editor and in Free up slots.
  - **Add from screen:** if you can't save gene files, the app can build the pet from the Genetics window. A later real gene file save matches it.
  - Nothing partial is saved when the window is cut off or covered, or when some cells can't be read.
- **Recorded looks.** After each import the app pairs the pets you viewed in game with their gene files, and stores each pet's look. The pet drawer and editor show each distinct look, how often it was seen, and whether it is confirmed by Read stable. A **To do in game** list shows stabled pets with no recorded look yet. Bee and wasp looks show colour swatches. Horse looks show values only, because the logged horse colour values don't map to the in-game colour.
- **Game screenshots** can be added to a pet's gallery.
- **Sharing.** Shared pets now carry their look, mutated genes and parents, and community pets you import keep them.
- **Backups** include looks, mutated genes and stable reads.
- **Live import fixed.** Saving a genome in game imports it right away again, without clicking sync.
- **Sharing a pet with more than 27 tags** no longer fails.
- Quickstart has a new step, "Read Your Stable from the Game".

Read stable has been tested on Windows. It has not yet been tested on macOS or Linux.
