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
  3. `prepareContractUpdate` – for tag-starting structured `- Attribute=` updates, enforce the
     NPC intro/evolve schema, remove invalid fields and build canonical accepted-fact content.
     Legacy prose and non-tag formats bypass this contract path unchanged.
  4. `createLorebookEntry` / `createOrUpdateLorebookEntry` – write the lorebook entry. Legacy
     updates use the configured append/numbered mode; semantically reviewed contract updates
     always use separate numbered entries `Update [Name] #N`.
  5. remove successfully processed blocks from the latest `message.mes` via
     `applyMessageCleanups()`, then `saveChatConditional()`; stale snapshots must not
     overwrite edits or regenerations made while asynchronous work was pending. Text-identical
     block groups with mixed outcomes or changed occurrence counts remain for retry. Creation
     and dependent same-reply update cleanups are linked into dependency components with
     `atomicGroup` and simulated as transactions, so an edited/ambiguous member keeps its whole
     component without blocking unrelated creations. Applied components alone mark source parts
     as `cleaned`; text absence alone never marks them.
- **Concurrency:** all writes to a lorebook are serialized per lorebook name via
  `queueWorldWrite()` (fresh data via `structuredClone(await loadWorldInfo(...))`).
  Decision requests run outside this lock. In the legacy decision path
  (`createOrUpdateLegacyLorebookEntry`), phase 1 writes the possibly deactivated entry, phase 2
  asks the model, and activation re-enters the queue through `activateUpdateEntry` with fresh
  data. In the contract path (`saveContractUpdate`), semantic review and filtering finish before
  the first write; the commit freshly revalidates the complete stem and canonical duplicates,
  retrying the review if the stem changed. Decision-reviewed updates always use separate
  numbered entries, even when the saved preference is append mode. Legacy activation uses the
  saved UID plus comment/content checks, never the current mode setting or a shared append entry,
  so one update's decision cannot activate or deactivate a sibling. Creation and contract writes
  also carry source guards across the actual `saveWorldInfo` await: after a relevant source
  edit/regeneration, `rollbackWorldWrite()` freshly reloads the lorebook and rolls back only when
  the fresh data exactly matches the extension's own completed write. Concurrent/manual lorebook
  edits prevent rollback instead of being overwritten. Rolled-back contract writes do not advance
  update counters or Recent Entries; edited source blocks remain for a fresh rerun. Content and
  creation source guards read the captured source chat: a chat switch alone lets an in-flight save
  finish without rollback or message cleanup, while a simultaneous source edit still rolls back.
- **Pause / chat-switch safety:** `createProcessingContext()` wraps `pauseGeneration` and
  `chatGeneration`. Pausing or switching chats invalidates pending operations; saves already
  running may finish, but no new blocks are removed. Unpausing does not revive aborted work.
  Duplicate-event guards are qualified by chat generation so an old chat cannot clear a new
  chat's guard for the same numeric message ID. Guard states compare message content and queue
  a rerun when a regeneration changes the message during processing. Reruns retain the original
  processing context, so pause/unpause cannot revive cancelled work. Contract operations
  additionally compare `message.mes` with the plan's `expectedContent` before review commits and
  cleanups; stale reviews abort and the rerun builds a fresh plan. This content guard does not
  change the legacy decision/activation path.

## Principles

- **Delimiters determine semantics:** the outer delimiters decide whether a block is a
  character creation or an update – regardless of the NPC tag used inside.
- **Robust parsing, conservative cleanup:** legacy XML content (incl. tags, attributes,
  internal formatting) is stored 1:1. Structured contract updates are the exception: only
  accepted fields survive, and partially filtered blocks are rebuilt canonically. Multiple
  sibling `<npc_update>` elements in one block are stored individually per character;
  ambiguous/malformed groups remain in the chat together with unsaved elements (retryable).
- **Handle errors conservatively:** failed saves change neither lorebook nor message;
  only successfully processed blocks are removed. Retryable decision/activation errors keep
  the affected block for retry; a clear decision-model NO is final for automatic processing unless
  the user explicitly chooses **Activate anyway**. "All NPC" is maintained as a shared constant
  entry (order 98, vectorized off).
- **Duplicate check before saving:** `isDuplicateContent` / `isDuplicateUpdate`
  compare whitespace-normalized content for the same character and exact appended chunks;
  arbitrary substrings and identical descriptions of different characters are not duplicates.
  Whole entries ignore all whitespace; appended chunks preserve line boundaries and ignore
  horizontal whitespace. Active duplicates count as processed. Only deactivated entries marked
  in `settings.retryableUpdateEntries` are reused for decision retries only when the marker's
  identity matches the entry's `characterSaverIdentity`; clear NO, manual History actions,
  stale UID markers and unknown legacy deactivation states are final for automatic processing.
  A clear NO can still be overridden explicitly through **Activate anyway**. Active duplicates win,
  then an identity-valid standalone numbered retry, regardless of object iteration order.
- **Contract fact identity:** exact duplicate attributes/relationship properties are removed
  before review; relationship property names compare case-insensitively, and conflicting values
  for the same identity remain retryable. XML comments are validated before removal; malformed
  markup is never finally cleaned. Duplicate lorebook checks use the canonical accepted content,
  so raw variants differing only by rejected fields cannot bypass them. Active duplicates win,
  then an identity-valid standalone numbered retry.
- **Decision model — own connection, no ST dependency:** `settings.decisionConnection`
  (`baseUrl`, `model`, `apiKey` stored in the extension settings; key sent as `Authorization: Bearer`).
  No SillyTavern connection profiles, no secret store (`findSecret` needs `allowKeysExposure`),
  no `ConnectionManagerRequestService`. Two legacy relevance modes (`settings.decisionApiMode`, default `auto`):
  - `chat`: POST `{baseUrl}/chat/completions` with OpenAI messages; only an explicit YES activates.
  - `decisions`/`systemone`: POST `{baseUrl}/decisions|systemone` (OpenRouter System One, NanoGPT)
    with `{model, questions:{on_character, adds_new_information, consistent_with_stem}, state}` —
    three atomic `noul` questions (character relevance, new information, and consistency) with
    `criteria:{true, false}` in **both** modes. `state` is an object for `systemone`
    (`character`/`existing_stem`/`proposed_update`), whose fields are referenced via backticks;
    `decisions` uses a string with identically named labels and natural-language references.
    Relevance requires at least one statement about the character, not that every statement is
    exclusively about them. Legacy relevance requests cap the stem at
    `MAX_STEM_PROMPT_CHARS` (400000, tail with truncation marker) before sending; the decision log
    keeps the full stem. Contract requests never make a novelty decision on a truncated stem:
    overlong stems stay retryable without an HTTP request. The 400000 value is the hardcoded
    `MAX_STEM_PROMPT_CHARS` code constant, not a provider/UI setting; after shortening the stem,
    **Retry open blocks** reprocesses the waiting block through the normal handler.
    `auto` detects the URL suffix `/decisions`/`/systemone`. The chat route would append
    `/chat/completions` → 404. Response: every `answers.<question>.noul` >=
    `decisionNoulThreshold` (default 0.5) confirms — the reported `noul` is the minimum
    (binding question), `nouls` the individual values.
  - Structured NPC contract updates always require this connection, independently of
    `useDecisionModel`. Chat mode returns strict JSON `{"accepted":["candidate_0"]}`;
    Decisions/System One requires five independent `noul` checks per fact (relevance, novelty,
    durability, character specificity and quality), each with explicit instructions and criteria. Batch up to 12 facts
    per request, pin the connection and threshold, and validate every batch before committing.
    The summary score is the highest per-fact minimum. Background excludes scene recaps
    and inferred lasting consequences.
    System One references the exact `candidates[index]` entry; the string-state `decisions` mode
    uses the candidate ID and natural-language section names. Criteria explicitly allow lasting
    relationships, agreements, roles, goals and circumstances involving other people or topics.
    Unknown IDs, missing answers, invalid probabilities and malformed JSON are retryable, never
    approval. Only accepted facts are committed automatically, as active separate numbered entries
    after review. A clear contract rejection writes nothing initially, but **Activate anyway** in
    the Decision Log explicitly saves the complete valid candidate content through the normal
    fresh-read, duplicate and counter checks. **Re-check** on a clear rejection requests a new
    decision against the fresh stem and saves only approved facts. Legacy re-checks guard
    the existing UID, identity, content and manual History changes. On confirmed rows,
    Re-check is read-only and reviews only accepted content against the current stem excluding
    the matched entry, falling back to the original stem for merged or unmatched entries.
    **Übernehmen** commits a completed preview only to its matched numbered entry after
    revalidating the target and stem inside the world queue. Full rejection preserves text
    and disables the entry. Partial approval replaces content in place without a new UID.
    Same-reply updates for a new NPC are reviewed against
    the proposed creation and merged instead of receiving an update UID/counter. Legacy
    clear-NO/retry-marker behavior below is unchanged.
  - The old `decisionProfileId` setting is migrated on load (base URL + model; key not readable).
  Legacy reviewed updates are saved as separate numbered entries with `disable: true` and only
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
  can be activated/deactivated (`setRecentEntryDisabled`) or deleted (`deleteRecentEntry` via
  `deleteWorldInfoEntry`) there. Both actions clear the entry's retry marker so pending
  responses cannot override the manual decision.
- **Decision log:** every decision request is recorded in `settings.decisionLog` (max. 50,
  newest first): timestamp, kind (`update`/`test`/`contract`/`contract-merge`), character, sent
  stem + update (plus accepted filtered content for contract reviews), mode/endpoint,
  raw answer, noul, nouls, confirmed, error, and world/UID metadata for completed reviews. Window
  via the "Decision log" button (with clear button); `recordDecisionLog` in the legacy and contract
  review helpers/`testDecisionModel`. Rows preserve the historical model outcome and show the
  current entry state. Completed NOT CONFIRMED legacy reviews and clear contract rejections offer
  **Activate anyway** through `activateDecisionLogEntry`; retryable errors are excluded. Recent
  entry and decision changes refresh an open standalone log window.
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

## Roadmap

Verified done (see README, code and tests):
- Numbered update entries with persistent counters (`updateEntryCounters`) that are not reused
  even after entries are deleted; both title formats
  (`Update [Name] #N` and legacy `Update #N for [Name]`) count.
- Flexible, freely configurable delimiters, including correct handling of
  `<!-- ... end -->` special cases when closing.
- Extensive regression tests for pause, rollback and concurrency scenarios
  (335 tests: `node --test test/*.test.mjs`).

Open tasks are not tracked in this file; please use GitHub issues in `grmp/charSaver`.

## Development workflow

- **Tests:** `node --test test/*.test.mjs` (Node test runner, VM-based host stubs, no DOM needed).
- **Local structure:** `index.js` (all logic), `index.html` (settings markup, mirrored in
  `renderSettings()` in `index.js` — sync enforced by `test/settings-ui.test.mjs`),
  `style.css` (pure layout styling of the settings, loaded via `manifest.json` `css`/`dark_css`),
  `manifest.json`, `package.json`, `test/parser.test.mjs`, `test/settings-ui.test.mjs`,
  `test/ux.test.mjs`, `HANDOFF.md`.
- **Debugging in SillyTavern:** filter the console for `[CharacterSaver]`; test hooks via
  `globalThis.CharacterSaver` (see export at the end of `index.js`).
- **Do not introduce new dependencies**; the extension stays plain JS without a build.

## Conventions

- Console logging with prefix `[CharacterSaver]`; `toastr` for user notices (only if defined).
- Settings defaults in `defaultSettings` in `index.js`; persistence via `extension_settings.characterSaver`.
- Settings UI: pause toggle, "Retry open blocks", "History" and "Decision log" always visible at
  the top; everything else in collapsible sections (nested `inline-drawer`s). Manual retry must
  use `handleMessageReceived()` and preserve all processing guards. When restructuring, no function
  may disappear: `test/settings-ui.test.mjs` checks mirroring and all control IDs.
- Entry defaults: character entries order 99 / vectorized on; update entries order 100 /
  vectorized on, depth 4, probability 100, position 0; "All NPC" constant, order 98, vectorized off.
