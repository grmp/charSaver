# HANDOFF.md – Character Saver

## What is this project?

SillyTavern extension (plain JS, no build) that detects AI-generated NPC blocks between
configurable delimiters and stores them as lorebook entries.
Repo: `grmp/charSaver`, branch `main`, files: `index.js`, `index.html`, `style.css`,
`manifest.json`, `package.json`, `test/parser.test.mjs`, `test/settings-ui.test.mjs`,
`test/ux.test.mjs`, `README.md`, `AGENTS.md`, `HANDOFF.md`.

## Core logic in `index.js`

| Area | Function(s) | Note |
|---|---|---|
| Settings | `defaultSettings`, `loadSettings`, `saveSettings`, `renderSettings` | UI HTML is inline in `renderSettings()` and mirrored in `index.html` (sync + control-ID check via `test/settings-ui.test.mjs`); structure: pause/retry/history/decision log on top, the rest in collapsible `inline-drawer` sections; layout polish in `style.css` |
| Delimiter detection | `detectCharacterBlocks`, `detectUpdateBlocks`, `stripBlockDelimiters` | Regex via `escapeRegExp` from the settings |
| Parsing | `parseCharacterBlock`, `parseUpdateBlock`, `extractNpcName`, `splitUpdateBlock`, `prepareContractUpdate`, `buildContractContent` | `name` attribute beats legacy formats. Tag-starting structured `- Attribute=` updates use the NPC intro/evolve allowlist, format checks, exact deduplication and conflict retry; legacy prose bypasses contract filtering |
| Writing | `createLorebookEntry`, `createOrUpdateLorebookEntry`, `processUpdateEntry`, `saveContractUpdate`, `createOrUpdateLegacyLorebookEntry`, `processDecision`, `activateUpdateEntry`, `queueWorldWrite`, `queueDecision`, `nextUpdateNumber` | Serialized per lorebook with fresh data and canonical duplicate checks. Contract review finishes before the first write and revalidates the stem at commit; accepted facts always use separate numbered entries. Legacy decision requests keep the deactivated-write/per-UID activation flow with identity-bound retry markers |
| Duplicates | `normalizeForDuplicateCheck`, `normalizeForChunkCheck`, `findDuplicateUpdate`, `isDuplicateContent`, `isDuplicateUpdate` | Same-character whole entries ignore all whitespace; appended chunks preserve line boundaries and ignore horizontal whitespace. Arbitrary substrings and equal descriptions of different characters are not duplicates. Active duplicates count as processed; only explicitly retryable deactivated entries are reused |
| Decision model | `askDecisionModelDetailed`, `askDecisionModel`, `getDecisionConnection`, `resolveDecisionEndpoint`, `decisionTimeoutSeconds`, `sendDecisionRequest`, `postDecisionRequest`, `testDecisionModel`, `findCharacterStem` | Own connection in `settings.decisionConnection` (`baseUrl`/`model`/`apiKey`, key as Bearer header) — independent of ST profiles/secrets. Modes: `chat` (POST `{baseUrl}/chat/completions`, only YES activates) and `decisions`/`systemone` (POST `{baseUrl}/decisions|systemone`, three atomic `noul` questions `on_character` + `adds_new_information` + `consistent_with_stem` with `criteria:{true,false}` in both modes + `state` [object with backtick references for systemone, labeled string with natural-language references for decisions], auto on URL suffix; all `answers.<question>.noul >= decisionNoulThreshold`, reported noul = minimum; stem in the prompt capped at 400000 chars, full stem in the log). Requests with timeout (`decisionTimeoutSeconds`, default 30, 5..300, AbortController). Reviewed updates use separate numbered entries and are activated only on confirmation; clear NO and manual History actions are final, while errors, ambiguous answers, cancellation and activation failures set the persistent retry marker. Manual test: button "Test decision model" or `CharacterSaver.testDecisionModel()` |
| Contract review | `reviewContractPrepared`, `sendContractDecisionRequest`, `buildContractDecisionMessages`, `buildContractDecisionsPayload`, `saveContractUpdate`, `activateDecisionLogEntry`, `buildSameReplyPlan`, `mergeContractFieldsIntoCreation` | Mandatory for structured contract updates even when legacy gating is off. Chat uses strict accepted-ID JSON; Decisions/System One uses dynamic per-fact `noul` questions with exact `candidates[index]` references for System One and natural-language candidate IDs for string-state Decisions. Missing/ambiguous answers save nothing. Stems over 400000 chars retry without request rather than silent truncation. Same-reply facts merge into creation without an update UID/counter. Clear rejections write nothing initially but can be explicitly overridden from the Decision Log through the normal fresh-read/duplicate/counter commit path |
| Recent entries / history | `recordRecentEntry`, `openRecentEntriesWindow`, `buildRecentEntriesDocument`, `setRecentEntryDisabled`, `deleteRecentEntry` | Log in `settings.recentEntries` (max. 50), one current row per lorebook/UID; history opens in its own window (`window.open`, fallback in-app popup); activate/deactivate = toggle `entry.disable`, delete = `deleteWorldInfoEntry(data, uid, {silent:true})` + `saveWorldInfo`; changes refresh an open Decision Log |
| Decision log | `recordDecisionLog`, `getDecisionLog`, `clearDecisionLog`, `renderDecisionLogRows`, `wireDecisionLogContainer`, `openDecisionLogWindow`, `activateDecisionLogEntry` | Log in `settings.decisionLog` (max. 50): timestamp, kind, character, sent stem/update, mode/endpoint, raw, noul (minimum), nouls (per question), confirmed, error, plus world/UID metadata for completed reviews. Rows preserve the historical outcome, show current entry state and offer Activate anyway for completed legacy rejections and clear contract rejections, never for retryable errors. Open standalone windows refresh after recent-entry and decision changes |
| Lorebook management | `getOrCreateWorldInfoName`, `resolveWorldNameForContent`, `createLorebookFromInput`, `setConfiguredLorebookName`, `getConfiguredLorebookName`, `activateConfiguredLorebook`, `discardCreatedLorebook` | Scope chat (`chat_metadata.characterSaverWorld`) vs. character (`characterLorebooks['avatar:...']`); native `world_info` is kept in sync. Without a configured book the extension only asks for messages with blocks and only once per message; a decline is remembered per chat (`characterSaverLorebookDeclined`), selecting a book clears it. Auto names get a numeric suffix on collision |
| Pause / chat switch | `createProcessingContext`, `isPausedForChat`, `setPausedForChat` | Generation counters invalidate pending operations |
| Events | `handleMessageReceived`, `retryOpenBlocks`, `findOpenBlockMessageIds`, `MESSAGE_RECEIVED`, `APP_READY`, `CHAT_CHANGED`, `buildSameReplyPlan`, `withContentGuard`, `assignSameReplyAtomicGroups`, `applyMessageCleanups` | Manual **Retry open blocks** sends current-chat messages oldest first through the same handler as `MESSAGE_RECEIVED`; an active run gets one queued rerun, and pause/chat switch stops the loop. Builds the same-reply plan before cleanup; standalone calls rebuild it. Contract work compares `expectedContent` and aborts stale reviews without changing legacy decisions. Dependency components are simulated atomically; only applied components mark source IDs `cleaned`, never text absence. Unrelated creations remain independent and reruns build a fresh plan |

## Important rules for further development

1. Run tests before/after changes: `node --test test/*.test.mjs`.
2. Never remove blocks whose save, decision or activation failed retryably; a clear decision NO is final for automatic processing unless the user explicitly chooses **Activate anyway**.
3. Always write to a lorebook via `queueWorldWrite` with a fresh `loadWorldInfo`.
4. Check `processing.canProcess()` before every asynchronous step (pause/chat switch).
5. Apply completed cleanups to the latest message via `applyMessageCleanups`; never restore a stale snapshot or remove an ambiguous identical occurrence.
6. Decision-reviewed updates always use separate numbered entries; legacy reviews serialize per UID and activate only after fresh UID/comment/content/retry-state checks. Contract reviews instead finish before the atomic numbered-entry commit.
7. "All NPC" entry: starts with `Known NPC=`, one line per character, attributes as `k=v, k=v`.
8. Lorebook names without `:` (`sanitizeWorldName`); respect case-insensitive collisions.
9. Debug API: `globalThis.CharacterSaver` at the end of `index.js`.
10. Contract updates require a complete semantic review before the first automatic lorebook write; rejected fields are not written automatically, including to deactivated entries. An explicit Decision Log **Activate anyway** action is the sole manual override and must use the same separate numbered entry, fresh stem and canonical duplicate/counter checks at commit.
11. Same-reply creation and dependent update cleanups must share an `atomicGroup`; never clean up only one side after an edit/regeneration, and never fall back to a standalone update for a failed merge.

## Known design decisions

- The outer delimiters decide creation vs. update, no matter which tag is used inside.
- Decision-reviewed updates always use separate numbered entries, even when append mode is the saved preference. Contract reviews happen before the first write; legacy deactivated-write activation remains a separate path.
- Completed cleanups are applied to the latest message content; edited, replaced or ambiguous identical blocks are left untouched.
- Clear NO, manual History actions, stale UID markers and unknown legacy deactivation states are final for automatic processing; only retry markers matching `characterSaverIdentity` are reused. A clear NO can still be overridden explicitly through **Activate anyway** in the Decision Log.
- Multiple sibling `<npc_update>` in one block are stored individually per character;
  malformed groups stay unchanged in the chat.
- Pausing does not stop saves already running, but only removes their blocks on success.
- Auto lorebook creation asks via popup when none is configured; rollback deletes only
  empty, newly created books.
- Creation and contract writes carry source guards across the actual `saveWorldInfo` await.
  After a relevant source edit/regeneration, `rollbackWorldWrite` freshly reloads the lorebook
  and rolls back only when the fresh data exactly matches the extension's own completed write.
  Concurrent/manual lorebook edits prevent rollback rather than being overwritten. Rolled-back
  contract writes do not advance update counters or Recent Entries; edited sources stay for rerun.
  Guards read the captured source chat: a chat switch alone keeps the in-flight save without
  cleanup, while a simultaneous source edit still rolls it back.

## Useful commands

```bash
node --test test/*.test.mjs   # regression tests
```
