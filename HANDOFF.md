# HANDOFF.md – Character Saver

## What is this project?

SillyTavern extension (plain JS, no build) that detects AI-generated NPC blocks between
configurable delimiters and stores them as lorebook entries.
Repo: `grmp/charSaver`, branch `main`, files: `index.js`, `index.html`, `style.css`,
`manifest.json`, `test/parser.test.mjs`, `test/settings-ui.test.mjs`, `README.md`.

## Core logic in `index.js`

| Area | Function(s) | Note |
|---|---|---|
| Settings | `defaultSettings`, `loadSettings`, `saveSettings`, `renderSettings` | UI HTML is inline in `renderSettings()` and mirrored in `index.html` (sync + control-ID check via `test/settings-ui.test.mjs`); structure: pause/history/decision log on top, the rest in collapsible `inline-drawer` sections; layout polish in `style.css` |
| Delimiter detection | `detectCharacterBlocks`, `detectUpdateBlocks`, `stripBlockDelimiters` | Regex via `escapeRegExp` from the settings |
| Parsing | `parseCharacterBlock`, `parseUpdateBlock`, `extractNpcName`, `splitUpdateBlock` | `name` attribute from `<npc>`/`<npc_update>` beats legacy formats (`Name:`, `**Name**`) |
| Writing | `createLorebookEntry`, `createOrUpdateLorebookEntry`, `activateUpdateEntry`, `queueWorldWrite`, `nextUpdateNumber` | Serialized per lorebook; counters in `settings.updateEntryCounters`; duplicate check inside the same write. `createOrUpdateLorebookEntry` writes the (possibly deactivated) entry in the queue, asks the decision model afterwards **outside** the lock, and on confirmation activates via `activateUpdateEntry` back in the queue (append mode: only while its own chunk is the last one) |
| Duplicates | `normalizeForDuplicateCheck`, `isDuplicateContent`, `isDuplicateUpdate` | Whitespace-normalized comparison; word-identical entries are not saved again, but the block is still removed |
| Decision model | `askDecisionModel`, `getDecisionConnection`, `resolveDecisionEndpoint`, `decisionTimeoutSeconds`, `sendDecisionRequest`, `postDecisionRequest`, `testDecisionModel`, `findCharacterStem` | Own connection in `settings.decisionConnection` (`baseUrl`/`model`/`apiKey`, key as Bearer header) — independent of ST profiles/secrets. Modes: `chat` (POST `{baseUrl}/chat/completions`, only YES activates) and `decisions`/`systemone` (POST `{baseUrl}/decisions|systemone`, two atomic `noul` questions `on_character` + `adds_new_information` with `criteria:{true,false}` in both modes + `state` [object for systemone, string for decisions], auto on URL suffix; all `answers.<question>.noul >= decisionNoulThreshold`, reported noul = minimum; stem in the prompt capped at 4000 chars, full stem in the log). Requests with timeout (`decisionTimeoutSeconds`, default 30, 5..300, AbortController). Update entry only activated on confirmation. Manual test: button "Test decision model" or `CharacterSaver.testDecisionModel()` |
| Recent entries / history | `recordRecentEntry`, `openRecentEntriesWindow`, `buildRecentEntriesDocument`, `setRecentEntryDisabled`, `deleteRecentEntry` | Log in `settings.recentEntries` (max. 50); history opens in its own window (`window.open`, fallback in-app popup); deactivate = toggle `entry.disable`, delete = `deleteWorldInfoEntry(data, uid, {silent:true})` + `saveWorldInfo` |
| Decision log | `recordDecisionLog`, `getDecisionLog`, `clearDecisionLog`, `buildDecisionLogDocument`, `openDecisionLogWindow` | Log in `settings.decisionLog` (max. 50): timestamp, kind, character, sent stem/update, mode/endpoint, raw, noul (minimum), nouls (per question), confirmed, error; own window with clear button; recorded in `askDecisionModel` and `testDecisionModel` |
| Lorebook management | `getOrCreateWorldInfoName`, `resolveWorldNameForContent`, `createLorebookFromInput`, `setConfiguredLorebookName`, `getConfiguredLorebookName`, `activateConfiguredLorebook`, `discardCreatedLorebook` | Scope chat (`chat_metadata.characterSaverWorld`) vs. character (`characterLorebooks['avatar:...']`); native `world_info` is kept in sync. Without a configured book the extension only asks for messages with blocks and only once per message; a decline is remembered per chat (`characterSaverLorebookDeclined`), selecting a book clears it. Auto names get a numeric suffix on collision |
| Pause / chat switch | `createProcessingContext`, `isPausedForChat`, `setPausedForChat` | Generation counters invalidate pending operations |
| Events | `MESSAGE_RECEIVED`, `APP_READY`, `CHAT_CHANGED` | `MESSAGE_RECEIVED` resolves the lorebook name once per message (`resolveWorldNameForContent`, only when blocks are present) and passes it to `processMessage` + `processUpdates`; standalone calls resolve it themselves |

## Important rules for further development

1. Run tests before/after changes: `node --test test/*.test.mjs`.
2. Never remove blocks from the chat whose save failed (retry stays possible).
3. Always write to a lorebook via `queueWorldWrite` with a fresh `loadWorldInfo`.
4. Check `processing.canProcess()` before every asynchronous step (pause/chat switch).
5. "All NPC" entry: starts with `Known NPC=`, one line per character, attributes as `k=v, k=v`.
6. Lorebook names without `:` (`sanitizeWorldName`); respect case-insensitive collisions.
7. Debug API: `globalThis.CharacterSaver` at the end of `index.js`.

## Known design decisions

- The outer delimiters decide creation vs. update, no matter which tag is used inside.
- Multiple sibling `<npc_update>` in one block are stored individually per character;
  malformed groups stay unchanged in the chat.
- Pausing does not stop saves already running, but only removes their blocks on success.
- Auto lorebook creation asks via popup when none is configured; rollback deletes only
  empty, newly created books.

## Useful commands

```bash
node --test test/*.test.mjs   # regression tests
```
