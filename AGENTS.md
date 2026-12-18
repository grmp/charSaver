# AGENTS.md – Character Saver (SillyTavern Extension)

## Goal

Character Saver is a third-party extension for SillyTavern. It detects marked blocks for **new NPCs**
and **NPC updates** in AI responses, automatically creates entries for them in the chat lorebook
(World Info) or appends updates, and then removes the delimiter blocks from the displayed message.

## Basic architecture

- **No build step, no framework.** Pure JavaScript, loaded via `manifest.json`
  (`"js": "index.js"`). Entry point is `index.js` (all logic in one file).
- **SillyTavern host APIs** are imported as ES modules from `../../../../script.js`,
  `scripts/world-info.js`, `scripts/events.js`, `scripts/extensions.js`, `scripts/popup.js`.
  In tests these imports are stripped via regex and replaced with VM stubs.
- **Event-driven:** `MESSAGE_RECEIVED` triggers `processMessage()` (character creation) and
  `processUpdates()` (updates). `APP_READY` / `CHAT_CHANGED` render or update
  the settings UI and activate the configured lorebook.
- **Central data flows:**
  1. `detectCharacterBlocks` / `detectUpdateBlocks` – regex scan for configurable delimiters.
  2. `parseCharacterBlock` / `parseUpdateBlock` – extract name + content (XML tag attributes
     take precedence over legacy text formats like `Name: X` or `**X**`).
  3. `createLorebookEntry` / `createOrUpdateLorebookEntry` – write the lorebook entry
     (append to `Update for [Name]` or numbered entries `Update [Name] #N`).
  4. remove successfully processed blocks from the latest `message.mes` via
     `applyMessageCleanups()`, then `saveChatConditional()`; stale snapshots must not
     overwrite edits or regenerations made while asynchronous work was pending. Text-identical
     block groups with mixed outcomes or changed occurrence counts remain for retry.
- **Concurrency:** all writes to a lorebook are serialized per lorebook name via
  `queueWorldWrite()` (fresh data via `structuredClone(await loadWorldInfo(...))`).
  The decision request runs outside this lock (`createOrUpdateLorebookEntry`: phase 1 writes
  the possibly deactivated entry in the queue, phase 2 asks the model, activation goes through
  `activateUpdateEntry` back into the queue with fresh data). Decision-reviewed updates always
  use separate numbered entries, even when the saved preference is append mode. Activation uses
  the saved UID plus comment/content checks, never the current mode setting or a shared append
  entry, so one update's decision cannot activate or deactivate a sibling.
- **Pause / chat-switch safety:** `createProcessingContext()` wraps `pauseGeneration` and
  `chatGeneration`. Pausing or switching chats invalidates pending operations; saves already
  running may finish, but no new blocks are removed. Unpausing does not revive aborted work.
  Duplicate-event guards are qualified by chat generation so an old chat cannot clear a new
  chat's guard for the same numeric message ID. Guard states compare message content and queue
  a rerun when a regeneration changes the message during processing. Reruns retain the original
  processing context, so pause/unpause cannot revive cancelled work.

## Principles

- **Delimiters determine semantics:** the outer delimiters decide whether a block is a
  character creation or an update – regardless of the NPC tag used inside.
- **Robust parsing, conservative cleanup:** XML content (incl. tags, attributes, internal
  formatting) is stored 1:1. Multiple sibling `<npc_update>` elements in one block are
  stored individually per character; ambiguous/malformed groups remain in the chat together
  with unsaved elements (retryable).
- **Handle errors conservatively:** failed saves change neither lorebook nor message;
  only successfully processed blocks are removed. Retryable decision/activation errors keep
  the affected block for retry; a clear decision-model NO is final. "All NPC" is maintained
  as a shared constant entry (order 98, vectorized off).
- **Duplicate check before saving:** `isDuplicateContent` / `isDuplicateUpdate`
  compare whitespace-normalized content for the same character and exact appended chunks;
  arbitrary substrings and identical descriptions of different characters are not duplicates.
  Whole entries ignore all whitespace; appended chunks preserve line boundaries and ignore
  horizontal whitespace. Active duplicates count as processed. Only deactivated entries marked
  in `settings.retryableUpdateEntries` are reused for decision retries only when the marker's
  identity matches the entry's `characterSaverIdentity`; clear NO, manual History actions,
  stale UID markers and unknown legacy deactivation states remain final. Active duplicates win,
  then an identity-valid standalone numbered retry, regardless of object iteration order.
- **Decision model — own connection, no ST dependency:** `settings.decisionConnection`
  (`baseUrl`, `model`, `apiKey` stored in the extension settings; key sent as `Authorization: Bearer`).
  No SillyTavern connection profiles, no secret store (`findSecret` needs `allowKeysExposure`),
  no `ConnectionManagerRequestService`. Two modes (`settings.decisionApiMode`, default `auto`):
  - `chat`: POST `{baseUrl}/chat/completions` with OpenAI messages; only an explicit YES activates.
  - `decisions`/`systemone`: POST `{baseUrl}/decisions|systemone` (OpenRouter System One, NanoGPT)
    with `{model, questions:{on_character, adds_new_information}, state}` — two atomic
    `noul` questions (one judgment per question, `instructions` reference the state fields via
    backticks) with `criteria:{true, false}` in **both** modes; `state` is an object for
    `systemone` (`character`/`existing_stem`/`proposed_update`), a string with identically
    named labels for `decisions` (NanoGPT format). The stem is capped at `MAX_STEM_PROMPT_CHARS`
    (4000, tail with truncation marker) before sending; the decision log keeps the full stem.
    `auto` detects the URL suffix `/decisions`/`/systemone`. The chat route would append
    `/chat/completions` → 404. Response: every `answers.<question>.noul` >=
    `decisionNoulThreshold` (default 0.5) confirms — the reported `noul` is the minimum
    (binding question), `nouls` the individual values.
  - The old `decisionProfileId` setting is migrated on load (base URL + model; key not readable).
  Reviewed updates are saved as separate numbered entries with `disable: true` and only
  activated on confirmation (the `disable` field is the kill switch in `world-info.js`); the stem
  is captured before the update is written. Only activated entries (no `disable` flag) go into
  the character-specific stem sent to the decision model (`findCharacterStem`); this is not the
  complete chat prompt. `queueDecision()` serializes decisions per world/UID and fresh reads
  revalidate UID, comment, content, activation and identity-bound retry state before side effects. A clear NO
  or manual History action is final and clears `retryableUpdateEntries`; errors, ambiguous
  answers, cancellation and activation failures keep the block and the retry marker. Decision
  requests run with a configurable timeout
  (`decisionTimeoutSeconds`, default 30, clamped 5..300, via AbortController). Test option:
  button "Test decision model" or `CharacterSaver.testDecisionModel()`.
- **Recent entries / history:** captured entries are logged in `settings.recentEntries`
  (max. 50, newest first), with one current row per lorebook/UID; retries and appends update
  the existing row instead of duplicating it. The "History" button opens the history in a **separate window**
  (`window.open` + `document.write`, fallback: large in-app popup on popup blocker); entries
  can be deactivated (`setRecentEntryDisabled`) or deleted (`deleteRecentEntry` via
  `deleteWorldInfoEntry`) there. Both actions clear the entry's retry marker so pending
  responses cannot override the manual decision.
- **Decision log:** every decision request is recorded in `settings.decisionLog` (max. 50,
  newest first): timestamp, kind (`update`/`test`), character, sent stem + update,
  mode/endpoint, raw answer, noul, nouls, confirmed, error. Window via the "Decision log" button
  (with clear button); `recordDecisionLog` in `askDecisionModelDetailed`/`testDecisionModel`.
- **Configuration per chat or per character card:** lorebook selection via
  `chat_metadata.characterSaverWorld` (scope `chat`) or
  `extension_settings.characterSaver.characterLorebooks` keyed by `avatar:<file>`
  (scope `character`; name-based legacy entries are only migrated when unambiguous).
  The native `world_info` metadata assignment stays compatible and is kept in sync.
  Without a configured lorebook the extension only asks when the message actually contains
  blocks, and only once per message (`resolveWorldNameForContent` in the event handler); a
  decline is remembered per chat (`chat_metadata.characterSaverLorebookDeclined`) and reset by
  selecting a lorebook. Auto names append a numeric suffix on collision (same minute,
  case-insensitive) instead of failing.
- **Delimiter validation:** empty delimiters are ignored during detection
  (`hasDelimiterPair`); identical or overlapping creation/update delimiters are shown as a
  warning in the settings UI (`validateDelimiterSettings`/`refreshDelimiterWarning`).
  Failed saves show a toastr warning (blocks remain for retry).
- **Lorebook names** must not contain `:` (`sanitizeWorldName`). Auto-created books are named
  `{Character} Chat Lorebook YYYY-MM-DD HH:MM`. Rollback deletes only newly created, empty
  books on target change; externally edited books are kept with a warning.

## Roadmap (evident from README & code)

- Numbered update entries with persistent counters (`updateEntryCounters`) that are not reused
  even after entries are deleted; both title formats
  (`Update [Name] #N` and legacy `Update #N for [Name]`) count.
- Flexible delimiters (also non-comment forms), correct handling of
  `<!-- ... end -->` special cases when closing.
- Extensive regression tests for pause, rollback and concurrency scenarios.

## Development workflow

- **Tests:** `node --test test/*.test.mjs` (Node test runner, VM-based host stubs, no DOM needed).
- **Local structure:** `index.js` (all logic), `index.html` (settings markup, mirrored in
  `renderSettings()` in `index.js` — sync enforced by `test/settings-ui.test.mjs`),
  `style.css` (pure layout styling of the settings, loaded via `manifest.json` `css`/`dark_css`),
  `manifest.json`, `test/parser.test.mjs`, `test/settings-ui.test.mjs`.
- **Debugging in SillyTavern:** filter the console for `[CharacterSaver]`; test hooks via
  `globalThis.CharacterSaver` (see export at the end of `index.js`).
- **Do not introduce new dependencies**; the extension stays plain JS without a build.

## Conventions

- Console logging with prefix `[CharacterSaver]`; `toastr` for user notices (only if defined).
- Settings defaults in `defaultSettings` in `index.js`; persistence via `extension_settings.characterSaver`.
- Settings UI: pause toggle, "History" and "Decision log" always visible at the top; everything
  else in collapsible sections (nested `inline-drawer`s). When restructuring, no function may
  disappear: `test/settings-ui.test.mjs` checks mirroring and all control IDs.
- Entry defaults: character entries order 99 / vectorized on; update entries order 100 /
  vectorized on, depth 4, probability 100, position 0; "All NPC" constant, order 98, vectorized off.
