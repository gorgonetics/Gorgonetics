# v0.13.1

Read stable is better at working out which pet is on screen, after feedback from players.

- **Names read through OCR slips.** A name now matches even when the screen reader mixes up look-alike characters, such as 5 and S ("5int" read as "Sint") or 1, I and l ("44I3" read as "4413"). It also matches when a letter is lost at the start or a stray character turns up at the end.
- **Matched by what is on screen, not just the text.** The app now scores each of your pets' names against everything the reader saw, not only the single reading it settled on. When the reader saw a 5 at all, "5int" still matches, and two pets whose names differ only in "F" and "M" are told apart.
- **Look-alike names told apart by the rest of the read.** When names alone don't settle it, the app also uses the gender symbol on the panel, a pregnancy, the breed, the parents, the attributes and the Genetics window's grid. A grid that is one pet's genes settles it on its own, and the app no longer reports "124 genes differ" because it compared the wrong pet.
- **Asks when it can't tell.** If several pets still fit, the dialog asks which one it is instead of guessing.
- **Add from screen** offers the Genetics window's reading of the name when it differs from the panel's, warns about look-alike characters, and stores the gender shown on the panel.

Read stable has been tested on Windows. It has not yet been tested on macOS or Linux.
