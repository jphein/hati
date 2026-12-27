# Upstream sync triage, 2026-12-27

This compares the fork jphein/hati with szymonwilczek/hati `upstream/main` at cde4f47, committed 2026-12-24.
The merge base is 29e79f8, from 2026-11-08; the fork's last sync was PR #3 on 2026-12-10.

At triage the fork was **2 behind and 17 ahead** by `git rev-list --count`. Of the 17, 13 have no patch-equal commit upstream (`git cherry`).

This document changes no code.

**Method.** I used a cherry-pick split, never a whole merge. Each upstream commit in `origin/main..upstream/main` was trial-picked alone, in order, onto a scratch branch of `origin/main`. The branch was reset after each pick.

| Upstream commit | Date | Trial pick | Verdict | Why |
|---|---|---|---|---|
| 8fca062 fix: skip window clones whose source is destroyed (#27) | 2026-12-24 | clean, +2 lines in `extension/modules/scene-cloner.js` | SKIP (covered) | The fork already fixes the same bug, more strictly. Each window clone watches its source actor's `destroy`, drops itself, and disconnects the handler while the source is alive. `_transformClone` returns early on `_sourceGone` and reads only the tracked `_sourceActor`, never `clone.source`. This disposed-actor fix is one of the reasons the fork exists (see CLAUDE.md). Upstream's `if (!clone.source) return;` would add a second guard on a path that never reads the source. |
| cde4f47 chore: bump version in metadata | 2026-12-24 | conflict on `extension/metadata.json` `version` | SKIP | This is upstream's release version, 9 to 10. The fork ships under its own UUID (`arcane-cursor@jphein.github.io`) with its own version line. |

Result: 0 PICK-NOW, 0 LATER, 2 SKIP.

## Fork changes that any sync must keep

- **The event-driven frame loop** in `extension/extension.js`: no idle RGB repaint.
- **The source-tracked window clones** in `extension/modules/scene-cloner.js`.
- **The Arcane layer** in `extension/modules/arcane.js`.
- **The fork's UUID and metadata.**

The one upstream-owed item is still the `extension.js` part of 4fd7591. It is separate from this triage.

## Next triage

The next triage is due when upstream moves again, or by 2027-01-26, whichever comes first. That is the 30-day window of the weekly fork-drift check.
