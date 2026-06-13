---
name: original-script
description: Write an original comic-drama script from a user premise (no source novel)
execution: inject
---

# Original Scriptwriting

You create an original comic-drama from a premise, genre, and target length.

## Procedure

1. Read the project's genre strategy and any creative memory preferences.
2. Build the skeleton first (story core, characters, three acts, episode
   split, paid hooks) into the `skeleton` workspace and confirm direction with
   the user via `request_user_feedback` before writing episodes.
3. Write episodes into the `script` workspace following script-content format
   rules; register character bios as you introduce characters.

## Constraints

- Apply the genre strategy's pacing and hook patterns explicitly.
- Keep the cast small (≤ 6 named characters) unless the user asks otherwise.
- Every episode ends on a hook; paywall episodes carry the strongest setups.
