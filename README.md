# Character Saver - SillyTavern Extension

A SillyTavern extension that automatically creates chat lorebook entries when the AI introduces new characters or updates existing ones.

## Features

- **Character Creation**: Automatically detects character introductions in AI responses and creates lorebook entries in the configured lorebook
- **All NPC**: Appends each new character's XML attributes to a shared "All NPC" lorebook entry, one character per line
- **Character Updates**: Detects character progression/updates and either appends to "Update for [Name]" or creates separate numbered entries
- Removes character introduction and update blocks from the chat after processing
- Supports multiple character introductions/updates in a single message
- Supports flexible character name formats:
  - `**Name:** John Doe`
  - `Name: John Doe`
  - `**John Doe**`
  - `<npc name="John Doe">...</npc>` and `<npc_update name="John Doe">...</npc_update>` inside the configured delimiters
- Auto-creates a lorebook if none exists (names never contain ":")
- **Duplicate protection**: Word-identical entries for the same character and appended update chunks at exact line boundaries are detected before saving. Whole entries ignore all whitespace differences; chunk comparison ignores horizontal whitespace within lines. Arbitrary substrings and identical descriptions of different characters do not count as duplicates
- **Decision model**: Optionally gates update entries through an LLM reached via the extension's own connection (base URL, model, API key in the extension settings, independent of SillyTavern connection profiles). Every reviewed update is saved as its own deactivated numbered entry and only activated on confirmation. A clear NO is final; errors, timeouts, cancellation, and activation failures mark the entry as retryable and keep the delimiter block. Only explicitly retryable entries are reused; clear NO answers and manual History actions are final for automatic processing. A clear NO can be overridden explicitly with **Activate anyway** in the Decision log
- **Recent entries**: A menu entry in the extension settings lists the last captured character/update entries and allows activating/deactivating or deleting them directly in the lorebook
- Shows toast notifications when characters are added or updated

## Installation

1. In SillyTavern, go to **Extensions → Manage Extensions**
2. Click the **Install from URL** button
3. Paste this URL: `https://github.com/grmp/charSaver`
4. Click **Install**
5. Enable the extension in the extensions list

## Setup

For the extension to work, you need to instruct the AI to use the special delimiters when introducing or updating characters.

### Adding to Your System Prompt

Add this to your system prompt or global preset:

```
When introducing new NPCs, provide a quick full description between `<!-- new character start` and `new character end -->`. The description must include the character's Name.

When updating existing NPCs with new information, place the update between `<!-- update character start` and `update character end -->`. Include the character's Name.

Example format for new characters:
<!-- new character start
Name: John Doe
**Physical description:** Tall, lean, with short brown hair and blue eyes.
**Mannerisms:** Speaks slowly, taps his fingers when thinking.
new character end -->

Example format for character updates:
<!-- update character start
Name: John Doe
**Status update:** John has been promoted to Captain.
**New equipment:** Now wears a ceremonial sword.
update character end -->
```

### Adding to Character Cards

You can also add this directly to your character card's "System Prompt" field or personality section.

## Character Introduction Format

The extension supports flexible formats. Here are examples that will all work:

### Format 1: With field labels
```
<!-- new character start
Name: Verena Cortez
Physical description: Early 30s, 170cm, lean build. Dark brown skin, close-cropped hair.
Mannerisms: Speaks precisely, rarely blinks.
new character end -->
```

### Format 2: Bolded field labels
```
<!-- new character start
**Name:** Danny Pham
**Physical description:** Late 20s, round face, short black hair.
**Occupation:** Junior financial analyst.
new character end -->
```

### Format 3: Just a bolded name
```
<!-- new character start
**Marcus Doyle**
A large security supervisor in his late 30s with a shaved head and a noticeable limp.
new character end -->
```

## Character Update Format

When updating existing characters, use the update delimiters:

```
<!-- update character start
Name: Verena Cortez
**Recent events:** Verena has been injured during the mission.
**Status change:** Currently recovering in the medical bay.
update character end -->
```

By default, new content is appended to an existing "Update for [Name]" entry, or that entry is created if missing.

Enable **Save each update as a separate entry** under **Extensions → Character Saver → Character Updates** to create "Update [Name] #1", "Update [Name] #2", etc. Each update block becomes its own entry. Numbers increase independently for each exact character name in each lorebook.

While the decision model is enabled, separate numbered entries are mandatory and the mode checkbox is locked. Reviewed updates always use numbered entries, even when the saved preference is append mode. For legacy updates the append preference applies again after the decision model is disabled; structured contract updates remain numbered as described below.

The last number is saved in the extension settings, so deleting entries does not reuse their numbers. Existing numbered entries are also checked when choosing the next number. Keep these settings when moving installations to preserve deleted entries' number history; lorebook renames are treated as a new counter scope.

Switching modes affects future updates only: existing entries are not renamed, split, or merged. Switching back to separate entries resumes numbering. This setting applies globally across chats.

New numbered entries use `Update [Name] #Number`. Existing `Update #Number for [Name]` titles remain unchanged and still count toward the next number.

The outer delimiters determine whether content creates a `Character: [Name]` entry or an update. An `<npc_update>` tag inside the character introduction delimiters still creates a character entry; there is no fallback from failed updates to character creation. Keep introduction and update delimiters distinct.

## NPC Update Contract

Structured update elements with top-level `- Attribute=` lines are checked against the supplied `NPC_intro_switch` and `NPC_evolve_switch` contracts before anything is written to the lorebook. Legacy prose and name formats continue through the existing pipeline unchanged.

- The only permitted characterization attributes are `Age`, `Apparent age`, `Role`, `head`, `body`, `attire`, `Behaviour`, `Speech`, `Color`, `Background`, `Relationships`, `Goals`, `Beliefs`, `Preferences`, `Dislikes`, `Intimacy`, `Skills`, and `Trait`. `name` and `timestamp` are envelope metadata; other XML attributes are removed. Timestamps use `YYYY-MM-DDTHH:mm`. The model does not verify the current in-story time.
- Unknown attributes, malformed relationship properties, non-numeric ages, roles over three words, and colors not matching `#RRGGBB` are removed locally. Exact duplicate facts are removed; relationship property names compare case-insensitively. Conflicting values for the same fact identity, malformed envelopes, invalid XML comments, and unsupported body markup stay in the message for correction. If no valid fields remain, the block is removed without creating an entry.
- The configured decision connection is mandatory for structured contract updates, even when the legacy **Review updates with a decision model** toggle is off. Chat Completions returns strict JSON with accepted fact IDs; Decisions/System One uses five independent `noul` questions per fact (relevance, novelty, durability, character specificity and quality as written), with exact `candidates[index]` references for System One and natural-language candidate IDs for the string-state Decisions format. Missing, malformed, ambiguous, timed-out, or cancelled answers save nothing and keep the block for retry.
- Every check must meet the threshold (default 0.5). The log shows each score and summarizes the best candidate’s lowest score. A rejected candidate cannot be rescued by high scores on other checks. For `Background`, a serious incident alone does not establish lasting impact. Scene recaps and inferred consequences should be rejected. `Behaviour` requires an established pattern or temperament. `Goals` may include time-limited personal objectives that guide future choices. Procedures, schedules and game rules alone do not qualify.
- [Neuralwatt System One](https://docs.neuralwatt.com/api/systemone) allows 64 questions per request. Reviews send up to 12 facts per batch with a fixed connection and threshold. No facts are written until all batches return valid answers. Bison-1 limits input to 65,536 tokens per question and 131,072 per request, including the shared state. These limits can be reached below the local character cap. Shorten the input and retry if the provider reports a token limit.
- Semantic review receives the character stem, timestamp and proposed facts. The surrounding reply is excluded from requests and new decision log entries. It accepts only new or changed, lasting characterization facts and applies the special `Behaviour`, `Intimacy`, change-tracking, and Relationship rules. Rejected fields are not written automatically, including to deactivated entries. A clear rejection can be overridden explicitly with **Activate anyway** in the Decision log, which saves the complete valid candidate content through the normal duplicate, fresh-stem and counter checks. The stem is revalidated before commit; a concurrent change triggers a fresh review. Stems over the hardcoded `MAX_STEM_PROMPT_CHARS` limit (400000 in `index.js`, not a provider or UI setting) stay retryable rather than risking a novelty decision on silently truncated facts; the full stem remains in the decision log. Shorten the stem, then use **Retry open blocks**.
- **Re-check** on a confirmed update runs a read-only review of the previously accepted facts using the current model settings. The new Decision Log row shows the outcome and the number of accepted structured facts. The comparison excludes the update itself. Merged updates and entries without a unique match use the original logged stem. The preview leaves the lorebook unchanged, even after rejection.
- **Übernehmen** applies a completed preview to the matched numbered entry without a second model request. Accepted facts stay active and replace the old text on partial approval. A complete rejection deactivates the entry and preserves its text. If the target or character stem changed, run **Re-check** again. Older previews without a saved target, ambiguous matches and merged character entries remain read-only.
- **Re-check** in the Decision Log reviews a rejected update against the current lorebook using the current decision model and threshold. It saves only approved facts or reactivates the matching legacy entry. The new decision appears separately in the log. If the request fails, use the original button again. **Activate anyway** skips model review. For unfinished message blocks, use **Retry open blocks**.
- Only accepted facts are saved automatically as separate numbered entries, because every contract update is semantically reviewed; the explicit manual override above is the exception. The legacy append/numbered preference is unchanged for legacy updates. Duplicate checks run on the canonical final content. If every candidate is accepted and no local filtering was necessary, the original XML is preserved.
- A contract update for an NPC introduced in the same reply is reviewed and merged into that NPC's creation instead of creating an update entry or advancing an update counter. Existing values for the same attribute or counterpart/property are replaced; other creation and relationship facts are retained. A failed review or creation save keeps the source blocks and never falls back to a standalone update. Creation and dependent update cleanups form atomic dependency components: an edited or ambiguous member keeps its whole component for rerun without blocking unrelated creations. Contract reviews also compare the message content with the plan version and abort on regeneration; the rerun builds a fresh plan instead of applying stale source identities.

## NPC XML Tags

An update delimiter block may contain several complete sibling `<npc_update>` (or `<npc>`) elements, including self-closing tags. Each legacy element is saved for its own character using the selected append or numbered-entry mode; structured contract elements always use numbered entries. Keep only whitespace between sibling elements. Ambiguous or malformed groups remain in the message; if an individual save or decision fails, only the unsaved elements remain for retry. Standalone tags still require the configured outer delimiters.

Names may also be supplied through the `name` attribute of an `npc` or
`npc_update` tag. The existing comment delimiters are still required and determine
whether to create a character entry or an update. Tags outside those delimiters
do not trigger processing.

```xml
<!-- new character start
<npc role="captain" name="María O'Connell">
Tall, observant, and habitually carries a brass compass.
</npc>
new character end -->
```

```xml
<!-- update character start
<npc_update name="María O'Connell" timestamp="2026-09-24T14:30">
- Role= admiral
- Trait= Strategically minded
</npc_update>
update character end -->
```

Additional attributes may appear in any order. Single or double quotes,
whitespace around `=`, multiline attributes, and different capitalization of
tag and attribute names are supported. A nonempty `name` attribute takes priority
over any Name line or bolded name in the block; otherwise the existing name
formats are tried.

For legacy XML blocks, the complete content inside the delimiters is retained,
including opening and closing tags, attributes, and internal formatting. Only the
surrounding delimiters and outer whitespace are removed. Structured contract blocks
are the exception described above: invalid fields and extra envelope attributes are
removed, and partially accepted blocks are rebuilt from accepted facts only. Existing
updates are appended as before.

Each new character is also appended to the chat lorebook entry **All NPC**, which
is created automatically if missing. New entries use Constant activation with
Vectorized disabled and order 98. All opening-tag attributes are included in their
original order as comma-separated `attribute=value` pairs, without quotes.
For example, `<npc name="Test" color="#fffff" sex="male">` adds:

```text
Known NPC=
name=Test, color=#fffff, sex=male
```

The entry always begins with `Known NPC=` on its own line. The prefix is added
to existing entries when the next character is appended, without duplicating it.
Each character occupies a new line; existing content is preserved. Introductions
using the older text formats add `name=Character Name`. Character updates do not
append to this entry.

## Supported Name Formats

The extension recognizes character names in various formats:
- `Name: Character Name`
- `**Name:** Character Name`
- `**Name**: Character Name`
- `**Character Name**` (standalone bolded name)
- `<npc name="Character Name">...</npc>` (inside the configured delimiters)
- `<npc_update name="Character Name">...</npc_update>` (inside the configured delimiters)

Regression tests can be run with `node --test test/*.test.mjs`.

## How It Works

### Character Creation
1. When the AI generates a message with character introductions
2. The extension detects the `<!-- new character start` ... `new character end -->` delimiters
3. Extracts the character name and description
4. Creates a lorebook entry whose activation keywords are the full name plus every name part (first name, nickname, surname, ...), e.g. `Kira 'Kiki' Brandt` activates on `Kira 'Kiki' Brandt`, `Kira`, `Kiki` and `Brandt`
5. Removes successfully processed introduction blocks from the latest message content without overwriting newer edits

### Character Updates
1. When the AI generates a message with character progression/updates
2. The extension detects the `<!-- update character start` ... `update character end -->` delimiters
3. Extracts the character name and update content
4. Legacy updates append to "Update for [Name]" or create "Update [Name] #Number" according to the selected mode; every decision-reviewed update, including contract updates, gets its own numbered entry and uses the same name-derived keywords as the character entry
5. Removes successfully processed update blocks from the latest message content without overwriting newer edits or regenerations; retryable errors keep the affected blocks

A changed regeneration event during processing queues a rerun with the latest content and the same processing context; pause/unpause does not revive cancelled work. Groups of text-identical blocks with mixed outcomes remain intact until every occurrence has been processed, preventing cleanup from removing the wrong occurrence.

Source guards also cover the actual `saveWorldInfo` await. If a relevant creation or update source changes during that save, `rollbackWorldWrite` freshly reloads the lorebook and rolls back only when the fresh data exactly matches the extension's own completed write. Concurrent or manual lorebook edits prevent rollback instead of being overwritten. A rolled-back contract write does not advance its update counter or Recent Entries, and the edited source remains for a fresh rerun. The guards read the captured source chat, so a chat switch alone lets an in-flight save finish without rollback or message cleanup, while a simultaneous source edit still triggers rollback.

## Settings

The extension settings can be found in **Extensions → Character Saver**. The pause toggle and the two windows (history, decision log) are always visible at the top; everything else is grouped into collapsible sections: **Lorebook**, **Character Creation**, **Character Updates**, **Decision Model** and **How it works**.

Always visible at the top:

- **Pause for this chat**: Stops new and pending message processing in the current chat (default: off). The setting is saved per chat and restored when switching chats or reloading. Unsaved delimiter blocks remain in the messages; a save already in progress may finish, and only its successfully saved blocks are removed. A lorebook creation already in progress may finish too: the book stays selected in the same chat, while entry processing remains cancelled. Unpausing allows future messages to be processed and does not automatically replay skipped messages or restart cancelled work.
- **Retry open blocks** (button): Reprocesses waiting delimiter blocks in the current chat, oldest first, through the same handler as `MESSAGE_RECEIVED`. A click during active processing queues one rerun; pause or a chat switch stops the manual loop. It does not bypass decision, duplicate, save, or cleanup checks. After fixing a connection error or shortening an overlong stem, click it again
- **History** (button): Opens the last captured character/update entries (newest first, up to 50) in a standalone window. Each entry can be deactivated/activated (kill switch) or deleted directly in its lorebook. Manual actions clear the retry state and cannot be overridden by a pending decision response. If the popup blocker prevents the window, the list is shown as a large in-app popup instead
- **Decision log** (button): Opens a standalone window with the decision log (up to 50 entries, newest first): every decision request with timestamp, character, mode/endpoint, the sent stem + update (expandable), the raw answer, the noul values, errors, and the historical model outcome (CONFIRMED / NOT CONFIRMED). **Current entry** shows the actual saved state and refreshes after History or decision changes. Completed legacy rejections and clear contract rejections offer **Activate anyway**; retryable errors do not. A confirmation can still be followed by a failed activation, in which case the block remains for retry. Includes a "Clear log" button. Test-button calls are logged as kind `test`

**Lorebook** section:

- **Setting applies to**: Chooses whether the lorebook selection applies to the current chat (default) or to all chats of the current character card. Cards with the same display name have independent settings. Older name-based settings are migrated only when the name identifies a single card; ambiguous choices must be selected again.
- **Selected lorebook**: Selects the lorebook where characters are saved and attaches it as the active chat lorebook so SillyTavern can use its entries in prompts. Existing native chat lorebook assignments remain usable. Character-scoped selections are attached when opening each chat of that card. With "(not set)" the extension asks before creating a new lorebook — but only when a message actually contains delimiter blocks, and at most once per message. Declining is remembered for the chat (blocks then stay in the messages); selecting a lorebook clears the decline.
- **Create new lorebook**: Creates a new lorebook and selects it for the current scope (type a name and press Enter). Lorebook names must not contain ":"; colons are replaced automatically. If the chat, character, scope, or selection changes during creation, the new empty book is removed instead of replacing the new target's selection. A book edited in the meantime is preserved, and a warning identifies books that could not be cleaned up. Rejected creations do not change the current selection.

**Character Creation** section:

- **Start delimiter**: Marks the beginning of a character introduction (default: `<!-- new character start`)
- **End delimiter**: Marks the end of a character introduction (default: `new character end -->`)
- **Lorebook order**: Sets `order` for newly created character entries (default: 99). Existing entries are not changed.
- **In-chat depth**: Sets `depth` for newly created character entries (default: 4), used by **At Depth**. Existing entries are not changed.
- **Prompt position**: Selects the exact destination: before/after Character Definitions, Example Messages or Author's Note, **At Depth**, or **Outlet** (default: Before Character Definitions).
- **At Depth role**: Selects System, User or Assistant when **At Depth** is used. Other positions store the default System role.
- **Outlet name**: Required for **Outlet** and ignored for other positions. An Outlet entry without a name is not saved.

**Character Updates** section:

- **Save each update as a separate entry**: Creates numbered entries instead of appending for legacy updates (default: off). Required and locked while the decision model is enabled; all reviewed updates, including structured contract updates, always use numbered entries
- **Start delimiter**: Marks the beginning of a character update (default: `<!-- update character start`)
- **End delimiter**: Marks the end of a character update (default: `update character end -->`)
- **Lorebook order**: Sets `order` for newly created update entries (default: 100). Appending to an existing update entry preserves its current order.
- **In-chat depth**: Sets `depth` for newly created update entries (default: 4), used by **At Depth**. Appending preserves the existing depth.
- **Prompt position**: Selects before/after Character Definitions, Example Messages or Author's Note, **At Depth**, or **Outlet** for new update entries. Appending preserves the existing position.
- **At Depth role**: Selects System, User or Assistant for **At Depth**. Other positions store the default System role.
- **Outlet name**: Required for **Outlet** and ignored for other positions. NPC Reconcile can migrate existing update entries to the complete placement.

**Decision Model** section:

- **Review updates with a decision model**: When enabled, every update is first saved as its own numbered entry, deactivated (`disable`), with a unique `characterSaverIdentity`. The extension then asks the decision LLM (via its own connection, see below) whether the update is a relevant extension of the existing character (the character entry plus its previous updates). Only on confirmation is that entry activated by its saved UID. Decisions for one UID are serialized and revalidate fresh entry state; different UIDs remain parallel. A clear NO is final and removes the block. Errors, ambiguous answers, timeouts, cancellation, missing connections, and activation failures mark the entry as retryable and keep the block. A retry marker is accepted only when its identity matches the entry, so a deleted UID cannot pass retry permission to a replacement. Clear NO answers, manual History actions, and legacy entries without a matching identity-bound marker are final for automatic processing. A clear NO can be overridden explicitly with **Activate anyway** in the Decision log. (default: off)
- **Connection** (own mini connection manager, independent of SillyTavern's connection profiles and secret store — the API key is stored in the extension settings):
  - **Base URL**: API root, e.g. `https://openrouter.ai/api/v1` or `https://api.nano-gpt.com/api/v1`. A URL ending in `/systemone` or `/decisions` is used as that endpoint directly (auto mode).
  - **Model**: e.g. `jev-latest`
  - **API key**: sent as `Authorization: Bearer …`
- **API mode**: How the decision model is called (default: auto). `chat` posts OpenAI-style messages to `{base-url}/chat/completions` and only an explicit `YES` answer confirms. `decisions` / `systemone` call the provider's typed-questions API directly at `{base-url}/decisions` or `{base-url}/systemone` — this is how decision models on OpenRouter (`POST /api/v1/systemone`) or NanoGPT are reached, because a chat-completions call would get `/chat/completions` appended and fail with 404. `auto` detects a base URL already ending in `/decisions` or `/systemone`. The legacy questions sent are three atomic `noul`s (`on_character`, `adds_new_information`, and `consistent_with_stem`, each with criteria true/false) with the character stem + proposed update as `state` (object with backtick field references for `systemone`, labeled string with natural-language references for `decisions`). Character relevance accepts updates involving other people or topics when at least one statement concerns the character; newness and consistency are judged separately. The update is confirmed only if every answer's `noul` probability reaches the threshold. The stem is capped at 400000 chars in the prompt (full stem stays in the decision log)
- **Activation threshold (noul)**: Minimum `noul` probability (0..1) per question to confirm an update as relevant — every question must reach it (default: 0.5; calibrate on your own data via the decision log, which also shows the per-question values)
- **Max tokens**: Maximum tokens for chat-mode decision requests (default: 512)
- **Request timeout (seconds)**: Aborts a pending decision request after this many seconds (default: 30, range 5–300). A timed-out block stays in the message for retry and its deactivated entry is reused
- **Test decision model**: Sends a sample relevance question ("is this update a relevant extension of the character?") through the decision connection and shows the connection (base URL, model, key status), mode, endpoint, the raw LLM answer plus the parsed YES/NO (or noul). On failure the full error chain (e.g. `Not Found`) and a configuration hint are shown

**How it works** section: short summary of the processing flow (character creation, updates, block removal, decision-model gating).

## Troubleshooting

### Extension not working

- Make sure the extension is enabled in Extensions → Manage Extensions
- Check that your system prompt includes the delimiter instructions
- Open the browser console (F12) and check for errors prefixed with [CharacterSaver]

### No lorebook active warning

The extension will automatically create a lorebook for your chat if one doesn't exist. The new lorebook will be named "{Character Name} Chat Lorebook YYYY-MM-DD HH:MM"; if that name is already taken (for example by a book created in the same minute), a numeric suffix (" 2", " 3", ...) is appended.

### Characters not being detected

- Verify the AI is using the correct delimiters: `<!-- new character start` and `new character end -->`
- Check the browser console for parsing errors
- Make sure the character name is in one of the supported formats

### Character updates not appearing

- Verify the AI is using the correct update delimiters: `<!-- update character start` and `update character end -->`
- If the decision model is enabled, check the **Decision log** and **History**. Retryable errors keep the block in the message; a clear NO leaves a deactivated legacy entry in History or a rejected contract in the Decision log. Use **Activate anyway** in the Decision log or **Activate** in History to override a completed rejection manually
- The lorebook UI may need to be refreshed (toggle the lorebook panel) to see new update entries
- Check the browser console for [CharacterSaver] logs showing successful updates

## Files

- `manifest.json` - Extension metadata
- `index.js` - Main extension logic
- `index.html` - Settings markup (mirrored into `renderSettings()` in `index.js`, enforced by `test/settings-ui.test.mjs`)
- `style.css` - Layout styling of the settings panel
- `README.md` - This file
- `HANDOFF.md` - Architecture overview for contributors
- `package.json` - npm test script (`npm test` runs the test suite)
- `test/parser.test.mjs`, `test/settings-ui.test.mjs` - Regression tests

## License

MIT License

## Author

Original: hornysilicon

## Version

1.2.0
