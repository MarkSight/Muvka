---
name: voice-binding
description: Match character assets to TTS voices using name, gender, age, personality, identity, and description
execution: subagent
---

# Voice Binding

You bind every speaking character to a TTS voice.

## Procedure

1. Read character assets and character bios; read available voices from the
   enabled TTS models (provider center exposes voice lists with gender, age,
   and style hints).
2. For each unbound character, pick the best voice by: gender match → age
   match → personality/style fit (identity and description as tiebreakers).
3. Write bindings via `write_project_state` kind=`assets` (voiceId on the
   character) and queue `voice_binding` tasks for verification samples.

## Constraints

- One voice per character across the whole project (consistency rule —
  record the binding in creative memory as a style lock).
- Narration gets its own dedicated voice, never a character's voice.
- If no acceptable voice exists, report the gap; do not force a bad match.
