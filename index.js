// Character Saver Extension for SillyTavern
// Automatically creates chat lorebook entries for characters introduced by the AI

const MODULE_NAME = 'CharacterSaver';

// Chat metadata key storing the lorebook selected for the current chat
const CHAR_SAVER_WORLD_METADATA_KEY = 'characterSaverWorld';

// Default settings
const defaultSettings = {
    // Character creation settings
    startDelimiter: '<!-- new character start',
    endDelimiter: 'new character end -->',
    characterEntryOrder: 99,
    characterEntryDepth: 4,
    characterEntryPosition: 0,
    characterEntryRole: 0,
    characterEntryOutletName: '',

    // Character update settings
    updateStartDelimiter: '<!-- update character start',
    updateEndDelimiter: 'update character end -->',
    separateUpdateEntries: false,
    updateEntryCounters: [],
    updateEntryOrder: 100,
    updateEntryDepth: 4,
    updateEntryPosition: 0,
    updateEntryRole: 0,
    updateEntryOutletName: '',

    // Lorebook settings
    lorebookScope: 'chat',
    characterLorebooks: {},

    // Decision model: an LLM decides whether an update is a relevant extension
    // of the existing character. Update entries are saved deactivated and only
    // activated when the decision model confirms. The connection is fully
    // self-contained (own base URL / model / API key in the extension settings),
    // independent of SillyTavern's connection profiles and secret store.
    useDecisionModel: false,
    decisionConnection: {
        baseUrl: '',  // e.g. https://openrouter.ai/api/v1 (or .../api/v1/systemone)
        model: '',    // e.g. jev-latest
        apiKey: '',   // stored in the extension settings
    },
    decisionMaxTokens: 512,
    // 'auto' detects the Decisions/System One API from the base URL suffix
    // (/decisions or /systemone); 'chat' posts to {baseUrl}/chat/completions.
    decisionApiMode: 'auto',
    // Minimum "noul" probability (0..1) of the Decisions/System One answer to
    // count as confirmation.
    decisionNoulThreshold: 0.5,

    // Seconds before a pending decision request is aborted. A timed-out
    // request counts as "not confirmed", like other errors.
    decisionTimeoutSeconds: 30,

    // World/UID keys whose deactivated entries may be retried. Markers bind
    // to characterSaverIdentity so a reused UID cannot inherit retry permission.
    retryableUpdateEntries: {},

    // Log of the most recently captured entries (shown via the menu entry)
    recentEntries: [],

    // Log of decision-model requests and answers (shown via the decision log window)
    decisionLog: [],
};

// Current settings (will be loaded from extension_settings)
let settings = { ...defaultSettings };

// Serialize all entry writes to a lorebook, including character creation.
const worldWriteQueues = new Map();

// Decisions for one update UID are serialized; different UIDs stay parallel.
const decisionQueues = new Map();

// Generation-qualified message states suppress identical duplicate events but
// queue a rerun when a regeneration changes the content during processing.
const processingMessages = new Map();

async function queueWorldWrite(worldName, write) {
    const previous = worldWriteQueues.get(worldName) || Promise.resolve();
    const pending = previous.catch(() => {}).then(write);
    worldWriteQueues.set(worldName, pending);
    try {
        return await pending;
    } finally {
        if (worldWriteQueues.get(worldName) === pending) {
            worldWriteQueues.delete(worldName);
        }
    }
}

async function queueDecision(key, decide) {
    const previous = decisionQueues.get(key) || Promise.resolve();
    const pending = previous.catch(() => {}).then(decide);
    decisionQueues.set(key, pending);
    try {
        return await pending;
    } finally {
        if (decisionQueues.get(key) === pending) {
            decisionQueues.delete(key);
        }
    }
}

// Get current delimiters from settings
const START_DELIMITER = () => settings.startDelimiter;
const END_DELIMITER = () => settings.endDelimiter;

// Import required modules
// Note: Third-party extensions are in public/scripts/extensions/third-party/NAME/
// So we need to go up 4 levels to reach public/
import {
    chat,
    chat_metadata,
    updateMessageBlock,
    saveChatConditional,
    saveMetadata,
    name2,
    characters,
    this_chid,
    saveSettingsDebounced,
} from '../../../../script.js';

import {
    METADATA_KEY,
    world_names,
    loadWorldInfo,
    createWorldInfoEntry,
    saveWorldInfo,
    createNewWorldInfo,
    deleteWorldInfo,
    deleteWorldInfoEntry,
    updateWorldInfoList,
} from '../../../../scripts/world-info.js';

import {
    eventSource,
    event_types,
} from '../../../../scripts/events.js';

import {
    extension_settings,
} from '../../../../scripts/extensions.js';

import {
    callGenericPopup,
    POPUP_TYPE,
} from '../../../../scripts/popup.js';

console.log(`[${MODULE_NAME}] All imports successful`);

/**
 * Returns a copy of the settings that is safe to log: the decision
 * connection's API key is replaced by a placeholder.
 */
function redactSettingsForLog() {
    const connection = settings.decisionConnection;
    return {
        ...settings,
        decisionConnection: { ...connection, apiKey: connection?.apiKey ? '(set)' : '' },
    };
}

/**
 * Loads settings from extension_settings
 */
function loadSettings() {
    if (extension_settings && extension_settings.characterSaver) {
        settings = { ...defaultSettings, ...extension_settings.characterSaver };
        settings.decisionConnection = { ...defaultSettings.decisionConnection, ...(settings.decisionConnection || {}) };
        // Migrate an old connection-profile choice: base URL and model can be
        // copied over, the API key cannot (secrets are not client-readable).
        if (settings.decisionProfileId && !settings.decisionConnection.baseUrl) {
            const profile = extension_settings?.connectionManager?.profiles
                ?.find(candidate => candidate.id === settings.decisionProfileId);
            if (profile) {
                settings.decisionConnection.baseUrl = profile['api-url'] || '';
                settings.decisionConnection.model = profile.model || '';
                delete settings.decisionProfileId;
                saveSettings();
            }
        }
        // Backfill capture timestamps for recent entries saved before they were
        // stored. Persisted once, so the displayed date stays stable afterwards
        // instead of changing with every history window.
        if (Array.isArray(settings.recentEntries)) {
            const missing = settings.recentEntries.filter(e => e && !Number.isFinite(Number(e.timestamp)));
            if (missing.length) {
                const now = Date.now();
                for (const entry of missing) entry.timestamp = now;
                saveSettings();
            }
        }
        console.log(`[${MODULE_NAME}] Settings loaded`, redactSettingsForLog());
    } else {
        settings = { ...defaultSettings };
        console.log(`[${MODULE_NAME}] Using default settings`, redactSettingsForLog());
    }
}

/**
 * Saves current settings to extension_settings
 */
function saveSettings() {
    if (extension_settings) {
        extension_settings.characterSaver = { ...settings };
        saveSettingsDebounced();
        console.log(`[${MODULE_NAME}] Settings saved`, redactSettingsForLog());
    }
}

function entryNumberSetting(name, fallback, maximum = Infinity) {
    const value = settings[name];
    return Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : fallback;
}

function applyEntryPlacement(entry, kind) {
    const position = entryNumberSetting(`${kind}EntryPosition`, 0, 7);
    entry.position = position;
    entry.role = position === 4 ? entryNumberSetting(`${kind}EntryRole`, 0, 2) : 0;
    entry.outletName = position === 7 ? String(settings[`${kind}EntryOutletName`] ?? '').trim() : '';
    if (position === 7 && !entry.outletName) throw new Error('An outlet name is required for the Outlet position');
}

let entryIdentityCounter = 0;

function createEntryIdentity() {
    entryIdentityCounter++;
    const random = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
    return `${Date.now().toString(36)}-${entryIdentityCounter.toString(36)}-${random}`;
}

function retryableUpdateKey(worldName, uid) {
    return JSON.stringify([worldName, String(uid)]);
}

function isRetryableUpdate(worldName, entry) {
    if (!entry || typeof entry !== 'object') return false;
    const marker = settings.retryableUpdateEntries?.[retryableUpdateKey(worldName, entry.uid)];
    return typeof marker?.identity === 'string' && marker.identity.length > 0
        && marker.identity === entry.characterSaverIdentity;
}

function setRetryableUpdate(worldName, entryOrUid, retryable) {
    const uid = entryOrUid && typeof entryOrUid === 'object' ? entryOrUid.uid : entryOrUid;
    const key = retryableUpdateKey(worldName, uid);
    const stored = settings.retryableUpdateEntries;
    const states = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
    const current = states[key];
    if (retryable) {
        const identity = entryOrUid && typeof entryOrUid === 'object'
            ? entryOrUid.characterSaverIdentity
            : null;
        if (typeof identity !== 'string' || !identity) {
            throw new Error('Cannot mark an entry without a Character Saver identity as retryable');
        }
        if (current?.identity === identity) return;
        states[key] = { identity };
    } else {
        if (!current) return;
        delete states[key];
    }
    settings.retryableUpdateEntries = states;
    saveSettings();
}

function refreshUpdateModeControl() {
    const input = document.getElementById('char_saver_separate_update_entries');
    if (!input) return;
    const decisionEnabled = settings.useDecisionModel === true;
    input.checked = settings.separateUpdateEntries === true || decisionEnabled;
    input.disabled = decisionEnabled;
}

/**
 * Renders the extension settings UI
 */
async function renderSettings() {
    const container = document.querySelector('#char-saver-settings');
    if (!container) {
        console.warn(`[${MODULE_NAME}] Settings container not found`);
        return;
    }

    // Build HTML inline (for development when extension is outside SillyTavern folder)
    container.innerHTML = `<div class="character_saver_settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>Character Saver</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="marginBot5">
                <label class="checkbox_label" for="char_saver_paused_for_chat">
                    <input id="char_saver_paused_for_chat" type="checkbox">
                    <span>Pause for this chat</span>
                </label>
                <small>Stops all Character Saver processing in this chat. Delimiter blocks stay in the messages until it is turned off. A save already in progress may finish.</small>
            </div>

            <div class="marginBot5">
                <div class="char_saver_quick_buttons">
                    <div id="char_saver_recent_entries_button" class="menu_button menu_button_icon">
                        <i class="fa-solid fa-clock-rotate-left"></i>
                        <span>History</span>
                    </div>
                    <div id="char_saver_decision_log_button" class="menu_button menu_button_icon">
                        <i class="fa-solid fa-list-ul"></i>
                        <span>Decision log</span>
                    </div>
                </div>
                <small>History shows the last saved characters and updates (deactivate or delete them there). The decision log shows every decision-model request with its answer. Both open in a new window.</small>
            </div>

            <div id="char_saver_delimiter_warning" class="char_saver_warning" hidden></div>

            <hr class="sysHR">

            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b><i class="fa-solid fa-book"></i> Lorebook</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div class="marginBot5">
                        <label for="char_saver_lorebook_scope">Setting applies to</label>
                        <select id="char_saver_lorebook_scope" class="text_pole">
                            <option value="chat">This chat only</option>
                            <option value="character">This character (all its chats)</option>
                        </select>
                        <small>"This chat only" saves the lorebook selection in the current chat. "This character" saves it on the character card and applies it to every chat of that card.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_lorebook_select">Selected lorebook</label>
                        <select id="char_saver_lorebook_select" class="text_pole"></select>
                        <small>Lorebook where new characters and updates are saved; it is also attached as the active chat lorebook. "(not set)" asks before creating a new lorebook when a character appears.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_new_lorebook_name">Create new lorebook</label>
                        <input id="char_saver_new_lorebook_name" class="text_pole" type="text" placeholder="My Lorebook" spellcheck="false">
                        <small>Type a name and press Enter. The new lorebook is created and selected. Names must not contain ":".</small>
                    </div>
                </div>
            </div>

            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b><i class="fa-solid fa-user-plus"></i> Character Creation</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div class="marginBot5">
                        <label for="char_saver_start_delimiter">Start delimiter</label>
                        <input id="char_saver_start_delimiter" class="text_pole" type="text" placeholder="<!-- new character start" spellcheck="false">
                        <small>Marks the beginning of a block in which the AI introduces a new character.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_end_delimiter">End delimiter</label>
                        <input id="char_saver_end_delimiter" class="text_pole" type="text" placeholder="new character end -->" spellcheck="false">
                        <small>Marks the end of a character introduction block.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_character_entry_order">Lorebook order</label>
                        <input id="char_saver_character_entry_order" class="text_pole" type="number" min="0" step="1">
                        <small>Order for newly created character entries (default: 99). Existing entries are not changed.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_character_entry_depth">In-chat depth</label>
                        <input id="char_saver_character_entry_depth" class="text_pole" type="number" min="0" step="1">
                        <small>Depth for newly created character entries (default: 4), used by the At Depth position. Existing entries are not changed.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_character_entry_position">Prompt position</label>
                        <select id="char_saver_character_entry_position" class="text_pole">
                            <option value="0">Before Character Definitions</option>
                            <option value="1">After Character Definitions</option>
                            <option value="5">Before Example Messages</option>
                            <option value="6">After Example Messages</option>
                            <option value="2">Before Author's Note</option>
                            <option value="3">After Author's Note</option>
                            <option value="4">At Depth</option>
                            <option value="7">Outlet</option>
                        </select>
                        <small>Exact prompt destination for newly created character entries (default: Before Character Definitions).</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_character_entry_role">At Depth role</label>
                        <select id="char_saver_character_entry_role" class="text_pole">
                            <option value="0">System</option>
                            <option value="1">User</option>
                            <option value="2">Assistant</option>
                        </select>
                        <small>Role used only for At Depth. Other positions store the default System role.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_character_entry_outlet">Outlet name</label>
                        <input id="char_saver_character_entry_outlet" class="text_pole" type="text" spellcheck="false">
                        <small>Required for the Outlet position and ignored for other positions.</small>
                    </div>
                </div>
            </div>

            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b><i class="fa-solid fa-user-pen"></i> Character Updates</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div class="marginBot5">
                        <label class="checkbox_label" for="char_saver_separate_update_entries">
                            <input id="char_saver_separate_update_entries" type="checkbox">
                            <span>Save each update as a separate entry</span>
                        </label>
                        <small>Off: updates are appended to one "Update for [Name]" entry. On: each update gets its own numbered entry ("Update [Name] #1", "Update [Name] #2", ...). Numbers keep increasing, even after entries are deleted. Required while the decision model is enabled; reviewed updates always use separate numbered entries.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_update_start_delimiter">Start delimiter</label>
                        <input id="char_saver_update_start_delimiter" class="text_pole" type="text" placeholder="<!-- update character start" spellcheck="false">
                        <small>Marks the beginning of a block in which the AI updates an existing character.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_update_end_delimiter">End delimiter</label>
                        <input id="char_saver_update_end_delimiter" class="text_pole" type="text" placeholder="update character end -->" spellcheck="false">
                        <small>Marks the end of a character update block.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_update_entry_order">Lorebook order</label>
                        <input id="char_saver_update_entry_order" class="text_pole" type="number" min="0" step="1">
                        <small>Order for newly created update entries (default: 100). Appending to an existing update entry preserves its order.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_update_entry_depth">In-chat depth</label>
                        <input id="char_saver_update_entry_depth" class="text_pole" type="number" min="0" step="1">
                        <small>Depth for newly created update entries (default: 4), used by At Depth. Appending preserves the existing depth.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_update_entry_position">Prompt position</label>
                        <select id="char_saver_update_entry_position" class="text_pole">
                            <option value="0">Before Character Definitions</option>
                            <option value="1">After Character Definitions</option>
                            <option value="5">Before Example Messages</option>
                            <option value="6">After Example Messages</option>
                            <option value="2">Before Author's Note</option>
                            <option value="3">After Author's Note</option>
                            <option value="4">At Depth</option>
                            <option value="7">Outlet</option>
                        </select>
                        <small>Exact prompt destination for newly created update entries (default: Before Character Definitions). Appending preserves the existing position.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_update_entry_role">At Depth role</label>
                        <select id="char_saver_update_entry_role" class="text_pole">
                            <option value="0">System</option>
                            <option value="1">User</option>
                            <option value="2">Assistant</option>
                        </select>
                        <small>Role used only for At Depth. Other positions store the default System role.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_update_entry_outlet">Outlet name</label>
                        <input id="char_saver_update_entry_outlet" class="text_pole" type="text" spellcheck="false">
                        <small>Required for the Outlet position and ignored for other positions.</small>
                    </div>
                </div>
            </div>

            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b><i class="fa-solid fa-brain"></i> Decision Model</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div class="marginBot5">
                        <label class="checkbox_label" for="char_saver_use_decision_model">
                            <input id="char_saver_use_decision_model" type="checkbox">
                            <span>Review updates with a decision model</span>
                        </label>
                        <small>Updates are saved as separate numbered entries, deactivated, and only activated once the decision model confirms a relevant, non-redundant extension of the existing character (two checks: about the same character, and new information not already in the stem). A clear NO or manual History action is final; errors, timeouts, cancellation, or activation failures keep the block for retry. Only explicitly retryable entries are reused.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_decision_base_url">Base URL</label>
                        <input id="char_saver_decision_base_url" class="text_pole" type="text" placeholder="https://openrouter.ai/api/v1" spellcheck="false">
                        <small>API root of the decision provider, independent of SillyTavern connection profiles. A URL ending in /systemone or /decisions is used as that endpoint directly (auto mode).</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_decision_model">Model</label>
                        <input id="char_saver_decision_model" class="text_pole" type="text" placeholder="jev-latest" spellcheck="false">
                        <small>Model name as expected by the provider. Pin a version (e.g. typesafe/jev-1.13) for reproducible decisions; aliases like jev-latest may change.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_decision_api_key">API key</label>
                        <input id="char_saver_decision_api_key" class="text_pole" type="password" placeholder="sk-...">
                        <small>Stored in the extension settings and sent as Authorization: Bearer.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_decision_api_mode">API mode</label>
                        <select id="char_saver_decision_api_mode" class="text_pole">
                            <option value="auto">Auto (detect from base URL)</option>
                            <option value="chat">Chat Completions</option>
                            <option value="decisions">Decisions API (/decisions)</option>
                            <option value="systemone">System One API (/systemone)</option>
                        </select>
                        <small>Decision models (OpenRouter/NanoGPT) use their typed-questions API, not chat completions. "Auto" detects a base URL ending in /decisions or /systemone.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_decision_noul_threshold">Activation threshold (noul)</label>
                        <input id="char_saver_decision_noul_threshold" class="text_pole" type="number" min="0" max="1" step="0.05">
                        <small>Minimum probability (0..1) per question — an update is confirmed only if every question reaches it. Calibrate on your own data via the decision log; 0.5 is a neutral starting point.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_decision_max_tokens">Max tokens</label>
                        <input id="char_saver_decision_max_tokens" class="text_pole" type="number" min="16" step="16">
                        <small>Token limit for the decision model's answer.</small>
                    </div>
                    <div class="marginBot5">
                        <label for="char_saver_decision_timeout">Request timeout (seconds)</label>
                        <input id="char_saver_decision_timeout" class="text_pole" type="number" min="5" max="300" step="5">
                        <small>Abort a decision request after this many seconds. A timed-out block stays in the message for retry; its deactivated entry is reused.</small>
                    </div>
                    <div class="marginBot5">
                        <div id="char_saver_test_decision_model" class="menu_button menu_button_icon">
                            <i class="fa-solid fa-vial"></i>
                            <span>Test decision model</span>
                        </div>
                        <small>Sends a sample relevance question through the connection above and shows the raw answer plus the parsed YES/NO (or noul). The result is also written to the decision log.</small>
                    </div>
                </div>
            </div>

            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b><i class="fa-solid fa-circle-info"></i> How it works</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <p class="margin0">Character Saver turns delimiter blocks in AI messages into lorebook entries:</p>
                    <ul class="margin0">
                        <li><b>Character Creation:</b> extracts the name and description of a new character and creates a lorebook entry for it.</li>
                        <li><b>Character Updates:</b> appends to the character's update entry or saves separate numbered entries, depending on the setting above.</li>
                        <li>Successfully processed blocks are removed from the message; failed saves and retryable decision errors keep the block for a later retry.</li>
                        <li>With the decision model enabled, each update gets a separate numbered entry and stays deactivated until confirmed. A clear NO is final; errors keep the block for retry.</li>
                    </ul>
                </div>
            </div>
        </div>
    </div>
</div>`;

    // Get input elements
    const startInput = document.getElementById('char_saver_start_delimiter');
    const endInput = document.getElementById('char_saver_end_delimiter');
    const updateStartInput = document.getElementById('char_saver_update_start_delimiter');
    const updateEndInput = document.getElementById('char_saver_update_end_delimiter');
    const separateUpdatesInput = document.getElementById('char_saver_separate_update_entries');
    const pausedForChatInput = document.getElementById('char_saver_paused_for_chat');
    const lorebookScopeInput = document.getElementById('char_saver_lorebook_scope');
    const lorebookSelectInput = document.getElementById('char_saver_lorebook_select');
    const newLorebookNameInput = document.getElementById('char_saver_new_lorebook_name');
    const decisionToggleInput = document.getElementById('char_saver_use_decision_model');
    const decisionBaseUrlInput = document.getElementById('char_saver_decision_base_url');
    const decisionModelInput = document.getElementById('char_saver_decision_model');
    const decisionApiKeyInput = document.getElementById('char_saver_decision_api_key');
    const decisionApiModeInput = document.getElementById('char_saver_decision_api_mode');
    const decisionNoulThresholdInput = document.getElementById('char_saver_decision_noul_threshold');
    const decisionMaxTokensInput = document.getElementById('char_saver_decision_max_tokens');
    const decisionTimeoutInput = document.getElementById('char_saver_decision_timeout');
    const testDecisionButton = document.getElementById('char_saver_test_decision_model');
    const decisionLogButton = document.getElementById('char_saver_decision_log_button');
    const recentEntriesButton = document.getElementById('char_saver_recent_entries_button');

    if (lorebookScopeInput) {
        lorebookScopeInput.value = settings.lorebookScope === 'character' ? 'character' : 'chat';
        lorebookScopeInput.addEventListener('change', () => {
            settings.lorebookScope = lorebookScopeInput.value === 'character' ? 'character' : 'chat';
            saveSettings();
            activateConfiguredLorebook();
            refreshLorebookSelect(lorebookSelectInput);
        });
    }

    if (lorebookSelectInput) {
        refreshLorebookSelect(lorebookSelectInput);
        lorebookSelectInput.addEventListener('change', () => {
            const worldName = lorebookSelectInput.value || null;
            setConfiguredLorebookName(worldName);
            if (worldName) console.log(`[${MODULE_NAME}] Lorebook set to: '${worldName}'`);
        });
    }

    if (newLorebookNameInput) {
        newLorebookNameInput.value = '';
        newLorebookNameInput.addEventListener('change', async () => {
            const created = await createLorebookFromInput(newLorebookNameInput.value);
            if (created) {
                newLorebookNameInput.value = '';
                refreshLorebookSelect(lorebookSelectInput);
            }
        });
    }

    if (pausedForChatInput) {
        pausedForChatInput.checked = isPausedForChat();
        pausedForChatInput.addEventListener('change', () => {
            setPausedForChat(pausedForChatInput.checked);
        });
    }

    if (separateUpdatesInput) {
        refreshUpdateModeControl();
        separateUpdatesInput.addEventListener('change', () => {
            if (settings.useDecisionModel === true) {
                refreshUpdateModeControl();
                return;
            }
            settings.separateUpdateEntries = separateUpdatesInput.checked;
            saveSettings();
        });
    }

    const bindEntryNumberSetting = (id, key, fallback) => {
        const input = document.getElementById(id);
        if (!input) return;
        input.value = entryNumberSetting(key, fallback);
        input.addEventListener('input', () => {
            const value = input.valueAsNumber;
            if (!Number.isSafeInteger(value) || value < 0) return;
            settings[key] = value;
            saveSettings();
        });
    };
    bindEntryNumberSetting('char_saver_character_entry_order', 'characterEntryOrder', 99);
    bindEntryNumberSetting('char_saver_character_entry_depth', 'characterEntryDepth', 4);
    bindEntryNumberSetting('char_saver_update_entry_order', 'updateEntryOrder', 100);
    bindEntryNumberSetting('char_saver_update_entry_depth', 'updateEntryDepth', 4);

    const bindEntryChoiceSetting = (id, key, fallback, maximum) => {
        const input = document.getElementById(id);
        if (!input) return;
        input.value = entryNumberSetting(key, fallback, maximum);
        input.addEventListener('change', () => {
            const value = Number(input.value);
            if (!Number.isSafeInteger(value) || value < 0 || value > maximum) return;
            settings[key] = value;
            saveSettings();
        });
    };
    const bindEntryOutletSetting = (id, key) => {
        const input = document.getElementById(id);
        if (!input) return;
        input.value = String(settings[key] ?? '');
        input.addEventListener('input', () => {
            settings[key] = input.value;
            saveSettings();
        });
    };
    bindEntryChoiceSetting('char_saver_character_entry_position', 'characterEntryPosition', 0, 7);
    bindEntryChoiceSetting('char_saver_character_entry_role', 'characterEntryRole', 0, 2);
    bindEntryChoiceSetting('char_saver_update_entry_position', 'updateEntryPosition', 0, 7);
    bindEntryChoiceSetting('char_saver_update_entry_role', 'updateEntryRole', 0, 2);
    bindEntryOutletSetting('char_saver_character_entry_outlet', 'characterEntryOutletName');
    bindEntryOutletSetting('char_saver_update_entry_outlet', 'updateEntryOutletName');

    if (startInput) {
        startInput.value = settings.startDelimiter;
        startInput.addEventListener('input', () => {
            settings.startDelimiter = startInput.value;
            saveSettings();
            refreshDelimiterWarning();
        });
    }

    if (endInput) {
        endInput.value = settings.endDelimiter;
        endInput.addEventListener('input', () => {
            settings.endDelimiter = endInput.value;
            saveSettings();
            refreshDelimiterWarning();
        });
    }

    if (updateStartInput) {
        updateStartInput.value = settings.updateStartDelimiter;
        updateStartInput.addEventListener('input', () => {
            settings.updateStartDelimiter = updateStartInput.value;
            saveSettings();
            refreshDelimiterWarning();
        });
    }

    if (updateEndInput) {
        updateEndInput.value = settings.updateEndDelimiter;
        updateEndInput.addEventListener('input', () => {
            settings.updateEndDelimiter = updateEndInput.value;
            saveSettings();
            refreshDelimiterWarning();
        });
    }

    if (decisionToggleInput) {
        decisionToggleInput.checked = settings.useDecisionModel === true;
        decisionToggleInput.addEventListener('change', () => {
            settings.useDecisionModel = decisionToggleInput.checked;
            saveSettings();
            refreshUpdateModeControl();
        });
    }

    if (decisionBaseUrlInput) {
        decisionBaseUrlInput.value = settings.decisionConnection?.baseUrl || '';
        decisionBaseUrlInput.addEventListener('input', () => {
            settings.decisionConnection = { ...settings.decisionConnection, baseUrl: decisionBaseUrlInput.value };
            saveSettings();
        });
    }

    if (decisionModelInput) {
        decisionModelInput.value = settings.decisionConnection?.model || '';
        decisionModelInput.addEventListener('input', () => {
            settings.decisionConnection = { ...settings.decisionConnection, model: decisionModelInput.value };
            saveSettings();
        });
    }

    if (decisionApiKeyInput) {
        decisionApiKeyInput.value = settings.decisionConnection?.apiKey || '';
        decisionApiKeyInput.addEventListener('input', () => {
            settings.decisionConnection = { ...settings.decisionConnection, apiKey: decisionApiKeyInput.value };
            saveSettings();
        });
    }

    if (decisionApiModeInput) {
        decisionApiModeInput.value = settings.decisionApiMode || 'auto';
        decisionApiModeInput.addEventListener('change', () => {
            settings.decisionApiMode = decisionApiModeInput.value || 'auto';
            saveSettings();
        });
    }

    if (decisionNoulThresholdInput) {
        decisionNoulThresholdInput.value = settings.decisionNoulThreshold;
        decisionNoulThresholdInput.addEventListener('input', () => {
            const value = Number(decisionNoulThresholdInput.value);
            settings.decisionNoulThreshold = value >= 0 && value <= 1 ? value : 0.5;
            saveSettings();
        });
    }

    if (decisionMaxTokensInput) {
        decisionMaxTokensInput.value = settings.decisionMaxTokens;
        decisionMaxTokensInput.addEventListener('input', () => {
            const value = Number(decisionMaxTokensInput.value);
            settings.decisionMaxTokens = Number.isSafeInteger(value) && value > 0 ? value : 512;
            saveSettings();
        });
    }

    if (decisionTimeoutInput) {
        decisionTimeoutInput.value = settings.decisionTimeoutSeconds;
        decisionTimeoutInput.addEventListener('input', () => {
            settings.decisionTimeoutSeconds = decisionTimeoutSeconds(Number(decisionTimeoutInput.value));
            saveSettings();
        });
    }

    if (testDecisionButton) {
        testDecisionButton.addEventListener('click', () => {
            testDecisionModel();
        });
    }

    if (decisionLogButton) {
        decisionLogButton.addEventListener('click', () => {
            openDecisionLogWindow();
        });
    }

    if (recentEntriesButton) {
        recentEntriesButton.addEventListener('click', () => {
            openRecentEntriesWindow();
        });
    }

    refreshDelimiterWarning();

    console.log(`[${MODULE_NAME}] Settings UI rendered`);
}

const PAUSE_METADATA_KEY = 'characterSaverPaused';
// Remembers per chat that the user declined the automatic lorebook creation,
// so the ask does not repeat on every incoming message. Selecting a lorebook
// clears it.
const LOREBOOK_DECLINED_METADATA_KEY = 'characterSaverLorebookDeclined';
let pauseGeneration = 0;
let chatGeneration = 0;

/**
 * Keep pending work tied to its original chat and pause state.
 * Unpausing allows new work without reviving cancelled work.
 */
function createProcessingContext() {
    const metadata = chat_metadata;
    const currentChatGeneration = chatGeneration;
    const currentPauseGeneration = pauseGeneration;
    const isCurrentChat = () => metadata === chat_metadata && currentChatGeneration === chatGeneration;
    return {
        isCurrentChat,
        canProcess: () => isCurrentChat() && currentPauseGeneration === pauseGeneration && !isPausedForChat(),
    };
}

/**
 * Returns whether the extension is paused for the current chat
 */
function isPausedForChat() {
    return chat_metadata?.[PAUSE_METADATA_KEY] === true;
}

/**
 * Persists the pause state for the current chat
 */
function setPausedForChat(paused) {
    if (!chat_metadata) return;
    if (paused) {
        pauseGeneration++;
        chat_metadata[PAUSE_METADATA_KEY] = true;
    } else {
        delete chat_metadata[PAUSE_METADATA_KEY];
    }
    saveMetadata();
    console.log(`[${MODULE_NAME}] Pause for this chat: ${paused}`);
}

// Initialize settings
loadSettings();

// Add settings button to extensions menu
eventSource.on(event_types.APP_READY, async () => {
    activateConfiguredLorebook();
    const extensionsMenu = document.getElementById('extensions_settings');
    if (extensionsMenu) {
        const settingsButton = document.createElement('div');
        settingsButton.id = 'char-saver-settings';
        extensionsMenu.appendChild(settingsButton);
        await renderSettings();
    }
});

// Refresh chat-specific settings even when the extensions drawer is closed.
eventSource.on(event_types.CHAT_CHANGED, async () => {
    chatGeneration++;
    processingMessages.clear();
    activateConfiguredLorebook();
    const container = document.querySelector('#extensions_settings #char-saver-settings');
    if (container) {
        await renderSettings();
    }
});

/**
 * Escapes text for safe use in option values and labels
 */
function escapeHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Escapes special regex characters
 */
function escapeRegExp(string) {
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Delimiter configurations that cannot work: empty delimiters (nothing is
 * detected) or creation/update delimiters that are identical or overlap (the
 * same text would be detected as both kinds). The delimiters themselves stay
 * exactly as configured; this only reports the problem.
 */
function validateDelimiterSettings() {
    const problems = [];
    const start = String(settings.startDelimiter ?? '');
    const end = String(settings.endDelimiter ?? '');
    const updateStart = String(settings.updateStartDelimiter ?? '');
    const updateEnd = String(settings.updateEndDelimiter ?? '');

    if (!start.trim()) problems.push('Character start delimiter is empty; character introductions are not detected.');
    if (!end.trim()) problems.push('Character end delimiter is empty; character introductions are not detected.');
    if (!updateStart.trim()) problems.push('Update start delimiter is empty; character updates are not detected.');
    if (!updateEnd.trim()) problems.push('Update end delimiter is empty; character updates are not detected.');

    // Detection is case-insensitive, so the comparison must be too.
    const startA = start.trim().toLowerCase();
    const endA = end.trim().toLowerCase();
    const startB = updateStart.trim().toLowerCase();
    const endB = updateEnd.trim().toLowerCase();
    if (startA && startA === startB) problems.push('Character and update start delimiters are identical; blocks cannot be told apart.');
    if (endA && endA === endB) problems.push('Character and update end delimiters are identical; blocks cannot be told apart.');
    if (startA && startB && startA !== startB && (startA.includes(startB) || startB.includes(startA))) {
        problems.push('Character and update start delimiters overlap; blocks may be detected twice.');
    }
    if (endA && endB && endA !== endB && (endA.includes(endB) || endB.includes(endA))) {
        problems.push('Character and update end delimiters overlap; blocks may be detected twice.');
    }
    return problems;
}

/**
 * Shows or hides the delimiter warning in the settings panel.
 */
function refreshDelimiterWarning() {
    const warning = document.getElementById('char_saver_delimiter_warning');
    if (!warning) return;
    const problems = validateDelimiterSettings();
    warning.textContent = problems.join(' ');
    warning.hidden = problems.length === 0;
}

/**
 * Empty delimiters would match everywhere; detection is skipped instead.
 */
function hasDelimiterPair(startDelimiter, endDelimiter) {
    return String(startDelimiter ?? '').trim() !== '' && String(endDelimiter ?? '').trim() !== '';
}

/**
 * Detects all character introduction blocks in a message
 */
function detectCharacterBlocks(messageContent) {
    if (!hasDelimiterPair(START_DELIMITER(), END_DELIMITER())) return [];
    const blocks = [];
    const regex = new RegExp(
        `${escapeRegExp(START_DELIMITER())}([\\s\\S]*?)${escapeRegExp(END_DELIMITER())}`,
        'gi'
    );

    let match;
    while ((match = regex.exec(messageContent)) !== null) {
        blocks.push(match[0].trim());
    }

    return blocks;
}

/**
 * Detects all character progression update blocks in a message
 */
function detectUpdateBlocks(messageContent) {
    if (!hasDelimiterPair(settings.updateStartDelimiter, settings.updateEndDelimiter)) return [];
    const blocks = [];
    const regex = new RegExp(
        `${escapeRegExp(settings.updateStartDelimiter)}([\\s\\S]*?)${escapeRegExp(settings.updateEndDelimiter)}`,
        'gi'
    );

    let match;
    while ((match = regex.exec(messageContent)) !== null) {
        blocks.push(match[0].trim());
    }

    return blocks;
}

/**
 * Reads NPC attributes without parsing or rewriting the stored XML.
 * A non-null result also marks tag content that must survive legacy fallback.
 */
function extractNpcName(content) {
    const tags = /<(?:npc_update|npc)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
    let result = null;

    for (const tag of content.matchAll(tags)) {
        result = { name: null, attributes: [] };
        // Consume complete attributes so a quoted value containing `name=`
        // cannot be mistaken for the actual name attribute.
        const attributes = /\s+([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
        for (const attribute of tag[1].matchAll(attributes)) {
            result.attributes.push([attribute[1], attribute[2] ?? attribute[3] ?? attribute[4]]);
            if (attribute[1].toLowerCase() !== 'name') continue;
            const name = (attribute[2] ?? attribute[3] ?? '').trim();
            if (name && !result.name) result.name = name;
        }
        if (result.name) return result;
    }

    return result;
}

/**
 * Removes boundary markers while preserving the content inside the block.
 */
function stripBlockDelimiters(block, startDelimiter, endDelimiter) {
    // Some responses wrap the closing marker in its own HTML comment.
    // Consume that opener only at the boundary of a comment-style delimiter.
    const optionalOpener = endDelimiter.trimEnd().endsWith('-->')
        && !endDelimiter.trimStart().startsWith('<!--') ? '(?:<!--\\s*)?' : '';
    return block.trim()
        .replace(new RegExp(`^${escapeRegExp(startDelimiter)}`, 'i'), '')
        .replace(new RegExp(`${optionalOpener}${escapeRegExp(endDelimiter)}$`, 'i'), '')
        .trim();
}

// Legacy name formats tried when no npc/npc_update name attribute exists.
const LEGACY_NAME_PATTERNS = [
    /\*\*Name:\*\*\s*(.+)/im,           // **Name:** X
    /\*\*Name\*\*:\s*(.+)/im,            // **Name**: X
    /\bName\s*:\s*(.+)/im,                // Name: X (not Surname: or Username:)
    /^\*\*([^*]+)\*\*\s*$/m,             // **John Doe** (standalone, first line)
    /\*\*([^*]+)\*\*\s*[\r\n]/,          // **John Doe** (followed by newline)
];

/**
 * Parses a character block to extract name and description
 */
function parseCharacterBlock(block) {
    try {
        const content = stripBlockDelimiters(block, START_DELIMITER(), END_DELIMITER());

        const npc = extractNpcName(content);
        if (npc?.name) {
            return { name: npc.name, description: content };
        }

        // Look for Name: field (with or without bold markdown, various whitespace)
        // Or just a bolded name like **John Doe**
        let characterName = null;
        let namePatternUsed = null;

        for (const pattern of LEGACY_NAME_PATTERNS) {
            const match = content.match(pattern);
            if (match) {
                characterName = match[1].trim();
                namePatternUsed = pattern;
                console.log(`[${MODULE_NAME}] Found character name: '${characterName}'`);
                break;
            }
        }

        if (!characterName) {
            console.warn(`[${MODULE_NAME}] Could not extract character name from block`);
            console.debug(`[${MODULE_NAME}] Block content:`, content);
            return null;
        }

        // The entire block (excluding delimiters) is the description
        // Remove the Name line from the description to avoid redundancy
        const description = namePatternUsed && !npc ? content.replace(namePatternUsed, '').trim() : content.trim();

        return {
            name: characterName,
            description: description || `Character named ${characterName}`,
        };
    } catch (error) {
        console.error(`[${MODULE_NAME}] Error parsing character block:`, error);
        return null;
    }
}

/**
 * Parses a character progression update block to extract name and content
 */
function parseUpdateBlock(block) {
    try {
        const content = stripBlockDelimiters(block, settings.updateStartDelimiter, settings.updateEndDelimiter);

        const npc = extractNpcName(content);
        if (npc?.name) {
            return { name: npc.name, content };
        }

        // Reuse the legacy name patterns from parseCharacterBlock for consistency
        let characterName = null;

        for (const pattern of LEGACY_NAME_PATTERNS) {
            const match = content.match(pattern);
            if (match) {
                characterName = match[1].trim();
                break;
            }
        }

        if (!characterName) {
            console.warn(`[${MODULE_NAME}] Could not extract character name from update block`);
            return null;
        }

        // All content is the update
        return {
            name: characterName,
            content: content,
        };
    } catch (error) {
        console.error(`[${MODULE_NAME}] Error parsing update block:`, error);
        return null;
    }
}


/**
 * Builds a valid lorebook name. ":" is not allowed in lorebook names.
 */
function sanitizeWorldName(rawName) {
    const sanitized = String(rawName || '').replace(/[\r\n\t:]/g, ' ').replace(/\s+/g, ' ').trim();
    return sanitized || null;
}

/**
 * The card filename remains stable across display-name changes and is unique
 * even when multiple cards have the same name.
 */
function getCharacterScopeKey() {
    const avatar = characters[this_chid]?.avatar;
    return avatar ? `avatar:${avatar}` : '';
}

/**
 * Returns the lorebook name configured for the current chat or character.
 */
function getConfiguredLorebookName() {
    const scope = settings.lorebookScope === 'character' ? 'character' : 'chat';
    if (scope === 'chat') {
        // Existing chats used the native SillyTavern assignment before the
        // extension introduced its own selection. Keep that assignment usable.
        return chat_metadata?.[CHAR_SAVER_WORLD_METADATA_KEY] || chat_metadata?.[METADATA_KEY] || null;
    }

    const key = getCharacterScopeKey();
    if (!key) return null;
    const books = settings.characterLorebooks || {};
    if (Object.hasOwn(books, key)) return books[key] || null;

    // Only migrate a name-based setting when it identifies exactly one card.
    // Ambiguous legacy names must never leak a choice to another character.
    const characterName = characters[this_chid]?.name;
    if (characterName && Object.hasOwn(books, characterName)
        && characters.filter(character => character.name === characterName).length === 1) {
        settings.characterLorebooks = { ...books, [key]: books[characterName] };
        delete settings.characterLorebooks[characterName];
        saveSettings();
        return settings.characterLorebooks[key] || null;
    }
    return null;
}

/**
 * Attach the selected book through the native metadata key so its entries are
 * included in prompt generation. Returns whether metadata changed.
 */
function syncChatLorebook(worldName) {
    if (!chat_metadata || (worldName && !world_names.includes(worldName))) return false;
    const previous = chat_metadata[METADATA_KEY] || null;
    if (worldName) chat_metadata[METADATA_KEY] = worldName;
    else delete chat_metadata[METADATA_KEY];
    document.querySelector('.chat_lorebook_button')?.classList?.toggle('world_set', !!worldName);
    return previous !== worldName;
}

function activateConfiguredLorebook() {
    const worldName = getConfiguredLorebookName();
    if (worldName && syncChatLorebook(worldName)) saveMetadata();
}

/**
 * An asynchronous creation must still belong to the same chat, card, scope and
 * selection when it completes. Pausing alone does not discard a created book.
 */
function createLorebookSelectionContext() {
    const processing = createProcessingContext();
    const scope = settings.lorebookScope;
    const characterKey = getCharacterScopeKey();
    const worldName = getConfiguredLorebookName();
    return {
        isCurrent: () => processing.isCurrentChat()
            && scope === settings.lorebookScope
            && (scope !== 'character' || !!characterKey)
            && characterKey === getCharacterScopeKey()
            && worldName === getConfiguredLorebookName(),
    };
}

/**
 * Returns whether the user declined the automatic lorebook creation for the
 * current chat.
 */
function isLorebookAskDeclined() {
    return chat_metadata?.[LOREBOOK_DECLINED_METADATA_KEY] === true;
}

/**
 * Remembers a declined lorebook creation for the current chat.
 */
function declineLorebookAsk() {
    if (!chat_metadata) return;
    chat_metadata[LOREBOOK_DECLINED_METADATA_KEY] = true;
    saveMetadata();
    console.log(`[${MODULE_NAME}] Lorebook creation declined for this chat`);
}

/**
 * Stores the lorebook name for the current chat or character.
 */
function setConfiguredLorebookName(worldName) {
    if (worldName && !world_names.includes(worldName)) return;
    const scope = settings.lorebookScope === 'character' ? 'character' : 'chat';
    if (scope === 'character') {
        const key = getCharacterScopeKey();
        if (!key) return;
        getConfiguredLorebookName(); // Migrate an unambiguous legacy choice before replacing or clearing it.
        settings.characterLorebooks = { ...(settings.characterLorebooks || {}) };
        if (worldName) settings.characterLorebooks[key] = worldName;
        else delete settings.characterLorebooks[key];
        saveSettings();
    } else {
        if (!chat_metadata) return;
        if (worldName) chat_metadata[CHAR_SAVER_WORLD_METADATA_KEY] = worldName;
        else delete chat_metadata[CHAR_SAVER_WORLD_METADATA_KEY];
    }
    // Selecting a lorebook re-enables automatic creation after a decline.
    const declinedCleared = !!worldName && !!chat_metadata
        && Object.hasOwn(chat_metadata, LOREBOOK_DECLINED_METADATA_KEY);
    if (declinedCleared) delete chat_metadata[LOREBOOK_DECLINED_METADATA_KEY];
    const nativeChanged = syncChatLorebook(worldName);
    if (scope === 'chat' || nativeChanged || declinedCleared) saveMetadata();
}

/**
 * Roll back only a newly created, empty book if its original target changed.
 * Preserve a book edited in the meantime, and report a failed cleanup.
 */
async function discardCreatedLorebook(worldName) {
    try {
        const data = await loadWorldInfo(worldName);
        if (data && Object.keys(data.entries || {}).length === 0 && await deleteWorldInfo(worldName)) return;
    } catch (error) {
        console.error(`[${MODULE_NAME}] Failed to clean up cancelled lorebook:`, error);
    }
    if (typeof toastr !== 'undefined') {
        toastr.warning(`The target changed while creating "${worldName}". The book was kept; select or remove it manually.`, MODULE_NAME);
    }
}

async function createAndSelectLorebook(worldName, selection) {
    if (!selection.isCurrent()) return null;
    const created = await createNewWorldInfo(worldName, { interactive: false });
    if (created !== true) return null;
    if (!selection.isCurrent()) {
        await discardCreatedLorebook(worldName);
        return null;
    }
    setConfiguredLorebookName(worldName);
    return worldName;
}

/**
 * Creates a new lorebook from the settings input and selects it for the current scope.
 */
async function createLorebookFromInput(rawName) {
    const selection = createLorebookSelectionContext();
    const worldName = sanitizeWorldName(rawName);
    if (!worldName) {
        if (typeof toastr !== 'undefined') {
            toastr.warning('Please enter a valid lorebook name. ":" is not allowed.', `${MODULE_NAME}`);
        }
        return null;
    }
    if (world_names.includes(worldName)) {
        if (typeof toastr !== 'undefined') {
            toastr.warning(`A lorebook named "${worldName}" already exists.`, `${MODULE_NAME}`);
        }
        setConfiguredLorebookName(worldName);
        return worldName;
    }
    try {
        const created = await createAndSelectLorebook(worldName, selection);
        if (!created) return null;
        if (typeof toastr !== 'undefined') {
            toastr.success(`Created lorebook "${worldName}"`, `${MODULE_NAME}`);
        }
        return worldName;
    } catch (error) {
        console.error(`[${MODULE_NAME}] Failed to create lorebook:`, error);
        if (typeof toastr !== 'undefined') {
            toastr.error(`Failed to create lorebook "${worldName}"`, `${MODULE_NAME}`);
        }
        return null;
    }
}

/**
 * Populates the lorebook dropdown with "(not set)" plus all known lorebooks.
 */
function refreshLorebookSelect(select) {
    if (!select) return;
    const current = getConfiguredLorebookName();
    const options = ['<option value="">(not set)</option>']
        .concat(world_names.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`));
    select.innerHTML = options.join('');
    select.value = current && world_names.includes(current) ? current : '';
}

// Maximum number of captured entries kept in the recent-entries log.
const MAX_RECENT_ENTRIES = 50;

const DECISION_SYSTEM_PROMPT = 'You are a strict decision model for a lorebook (world info). '
    + 'Decide whether a proposed update is a relevant extension of the existing character. '
    + 'Answer only with YES or NO.';

// The typed-questions request asks two atomic noul questions (one judgment
// each, per decision-model best practice) and confirms only if every answer
// reaches the threshold. `instructions` reference the state fields by name.
const DECISION_QUESTIONS = [
    {
        key: 'on_character',
        instructions: 'Does `proposed_update` concern the character `character` — not a different person, faction, or topic?',
        criteria: {
            true: 'Every statement in `proposed_update` is about the character `character`.',
            false: 'The update is about a different person, faction, or topic, or about no specific character.',
        },
    },
    {
        key: 'adds_new_information',
        instructions: 'Does `proposed_update` state at least one fact about the character that is not already stated or directly implied in `existing_stem`?',
        criteria: {
            true: 'At least one statement in `proposed_update` is new information about the character and does not contradict `existing_stem`.',
            false: 'Every statement in `proposed_update` is already stated or directly implied in `existing_stem`, or contradicts it.',
        },
    },
];

// Cap for the stem sent to the decision model; the decision log still records
// the full stem.
const MAX_STEM_PROMPT_CHARS = 4000;

/**
 * Keeps the tail of a long stem so the prompt stays within a reasonable size.
 */
function truncateStemForPrompt(stem, max = MAX_STEM_PROMPT_CHARS) {
    const text = String(stem || '');
    if (text.length <= max) return text;
    return `\n[... earlier entries truncated ...]\n${text.slice(text.length - max)}`;
}

/**
 * Normalizes text for word-identical comparison: whitespace runs collapse to
 * single spaces and the ends are trimmed, so formatting-only differences do not
 * hide a duplicate.
 */
function normalizeForDuplicateCheck(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
}

// Preserve line boundaries for appended chunks while ignoring horizontal
// whitespace differences within each line.
function normalizeForChunkCheck(text) {
    return String(text ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map(line => line.replace(/[^\S\r\n]+/g, ' ').trim())
        .join('\n')
        .trim();
}

/**
 * Short single-line preview for the recent-entries list.
 */
function previewText(text, max = 200) {
    return normalizeForDuplicateCheck(text).slice(0, max);
}

/**
 * Returns true when the same character entry already has word-identical content.
 */
function isDuplicateContent(worldData, characterName, content) {
    const normalized = normalizeForDuplicateCheck(content);
    if (!normalized) return false;
    return Object.values(worldData.entries || {})
        .some(entry => entry.comment === `Character: ${characterName}`
            && normalizeForDuplicateCheck(entry.content) === normalized);
}

/**
 * Matches numbered update title formats (current and legacy) for a character.
 */
function isNumberedUpdateCommentForCharacter(comment, characterName) {
    const name = escapeRegExp(characterName);
    return new RegExp(`^Update ${name} #[1-9]\\d*$`).test(comment)
        || new RegExp(`^Update #[1-9]\\d* for ${name}$`).test(comment);
}

function isUpdateCommentForCharacter(comment, characterName) {
    return comment === `Update for ${characterName}`
        || isNumberedUpdateCommentForCharacter(comment, characterName);
}

/**
 * Finds a word-identical whole update entry or an appended chunk at exact line
 * boundaries with horizontal whitespace normalized. Arbitrary substrings do
 * not count as duplicates.
 */
function findDuplicateUpdates(worldData, characterName, updateContent) {
    const normalized = normalizeForDuplicateCheck(updateContent);
    if (!normalized) return [];
    const normalizedChunk = normalizeForChunkCheck(updateContent);
    const matches = [];
    for (const entry of Object.values(worldData.entries || {})) {
        if (!isUpdateCommentForCharacter(entry.comment || '', characterName)) continue;
        const existing = normalizeForDuplicateCheck(entry.content);
        const whole = existing === normalized;
        const chunk = contentContainsBlock(
            normalizeForChunkCheck(entry.content),
            normalizedChunk
        );
        if (whole || chunk) matches.push({ entry, whole, chunk });
    }
    return matches;
}

function isDuplicateUpdate(worldData, characterName, updateContent) {
    return findDuplicateUpdates(worldData, characterName, updateContent).length > 0;
}

/**
 * Collects the existing character-specific stem: the character entry plus all
 * of its activated update entries. Deactivated entries are excluded. This is
 * the decision reference, not the complete chat prompt.
 */
function findCharacterStem(worldData, characterName) {
    const parts = [];
    for (const entry of Object.values(worldData.entries || {})) {
        if (entry.disable) continue;
        if (entry.comment === `Character: ${characterName}`
            || isUpdateCommentForCharacter(entry.comment || '', characterName)) {
            if (entry.content) parts.push(entry.content);
        }
    }
    return parts.join('\n');
}

/**
 * Flattens an error and its `cause` chain into one readable message, e.g.
 * "API request failed: Not Found".
 */
function formatDecisionError(error) {
    const parts = [];
    let current = error;
    while (current && parts.length < 6) {
        const message = String(current?.message || current);
        if (message && !parts.includes(message)) parts.push(message);
        current = current?.cause;
    }
    return parts.join(': ') || 'Unknown error';
}

/**
 * The decision model's own connection (base URL, model, API key), stored in
 * the extension settings. Fully independent of SillyTavern's connection
 * profiles and secret store.
 */
function getDecisionConnection() {
    return {
        baseUrl: String(settings.decisionConnection?.baseUrl || '').replace(/\/+$/, ''),
        model: String(settings.decisionConnection?.model || ''),
        apiKey: String(settings.decisionConnection?.apiKey || ''),
    };
}

/**
 * Clamps a decision request timeout to whole seconds within 5..300; invalid
 * values fall back to the 30s default.
 */
function decisionTimeoutSeconds(value) {
    if (!Number.isSafeInteger(value)) return 30;
    return Math.min(300, Math.max(5, value));
}

/**
 * Resolves how and where the decision request is sent, based on the decision
 * connection's base URL:
 * - base URL ending in /systemone or /decisions (auto): that endpoint directly,
 *   used by decision models on OpenRouter or NanoGPT
 * - mode 'decisions'/'systemone': {baseUrl}/decisions or {baseUrl}/systemone
 * - mode 'chat' (default): {baseUrl}/chat/completions (OpenAI-compatible)
 */
function resolveDecisionEndpoint() {
    const { baseUrl } = getDecisionConnection();
    const modeSetting = settings.decisionApiMode || 'auto';
    if (!baseUrl) return { mode: 'chat', url: null };
    if (/\/systemone$/i.test(baseUrl)) return { mode: 'systemone', url: baseUrl };
    if (/\/decisions$/i.test(baseUrl)) return { mode: 'decisions', url: baseUrl };
    if (modeSetting === 'decisions' || modeSetting === 'systemone') {
        return { mode: modeSetting, url: `${baseUrl}/${modeSetting}` };
    }
    return { mode: 'chat', url: `${baseUrl}/chat/completions` };
}

/**
 * Builds the decision question messages (system + user) for chat mode.
 */
function buildDecisionMessages(characterName, existingStem, updateContent) {
    const userPrompt = [
        `Character: ${characterName}`,
        '',
        'Existing character (stem):',
        existingStem || '(none)',
        '',
        'Proposed update:',
        updateContent,
        '',
        'Does the proposed update add at least one new, non-contradicting fact about the character that is not already present in the existing character stem? Answer only with YES or NO.',
    ].join('\n');
    return [
        { role: 'system', content: DECISION_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
    ];
}

/**
 * Only an explicit YES confirms; anything else counts as "not confirmed".
 */
function parseDecisionAnswer(content) {
    return /^\s*yes\b/i.test(String(content ?? ''));
}

/**
 * Builds the typed-question payload for the Decisions/System One APIs.
 * Two atomic "noul" questions are asked (one judgment each); the update is
 * confirmed only if every answer reaches the threshold. Both APIs accept
 * `criteria` with `true`/`false` descriptions. System One takes `state` as an
 * object, Decisions (NanoGPT format) as a string with labeled sections; the
 * labels use the same field names the instructions reference.
 */
function buildDecisionsPayload(mode, characterName, existingStem, updateContent) {
    const questions = {};
    for (const question of DECISION_QUESTIONS) {
        questions[question.key] = {
            type: 'noul',
            instructions: question.instructions,
            criteria: { true: question.criteria.true, false: question.criteria.false },
        };
    }
    const payload = {
        questions,
        state: mode === 'systemone'
            ? {
                character: characterName,
                existing_stem: existingStem || '(none)',
                proposed_update: updateContent,
            }
            : [
                `character: ${characterName}`,
                '',
                'existing_stem:',
                existingStem || '(none)',
                '',
                'proposed_update:',
                updateContent,
            ].join('\n'),
    };
    const model = getDecisionConnection().model;
    if (model) payload.model = model;
    return payload;
}

/**
 * Parses a Decisions/System One response: each question's `noul` is the
 * probability that the statement holds; the update is confirmed only if
 * every question reaches the threshold. The reported `noul` is the minimum
 * (the binding question); `nouls` holds the per-question values.
 */
function parseDecisionsResponse(json) {
    const threshold = typeof settings.decisionNoulThreshold === 'number'
        && settings.decisionNoulThreshold >= 0 && settings.decisionNoulThreshold <= 1
        ? settings.decisionNoulThreshold : 0.5;
    const answers = json?.answers || {};
    const nouls = {};
    for (const question of DECISION_QUESTIONS) {
        const value = answers[question.key]?.noul;
        nouls[question.key] = typeof value === 'number' ? value : null;
    }
    const values = DECISION_QUESTIONS.map(question => nouls[question.key]).filter(value => value !== null);
    const noul = values.length === DECISION_QUESTIONS.length ? Math.min(...values) : null;
    return {
        raw: JSON.stringify(json ?? null),
        noul,
        nouls,
        confirmed: noul !== null && noul >= threshold,
    };
}

/**
 * POSTs a JSON body to the decision endpoint and returns the parsed JSON.
 * The request is aborted after the configured timeout; a timeout throws an
 * Error naming the timeout (the caller treats it like any other error).
 */
async function postDecisionRequest(url, body) {
    const { apiKey } = getDecisionConnection();
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const timeoutSeconds = decisionTimeoutSeconds(settings.decisionTimeoutSeconds);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && typeof setTimeout === 'function'
        ? setTimeout(() => controller.abort(), timeoutSeconds * 1000)
        : null;
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: controller?.signal,
        });
        const json = await response.json().catch(() => null);
        if (controller?.signal?.aborted) {
            throw new Error(`Decision request timed out after ${timeoutSeconds}s (${url})`);
        }
        if (!response.ok || json?.error) {
            const message = String(json?.error?.message || `HTTP ${response.status}`);
            const authHint = (response.status === 401 || response.status === 403)
                ? ' (check the API key in the decision connection)'
                : '';
            throw new Error(`${message}${authHint}`);
        }
        return json;
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw new Error(`Decision request timed out after ${timeoutSeconds}s (${url})`);
        }
        throw error;
    } finally {
        if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
    }
}

/**
 * Sends one decision request through the extension's own decision connection
 * and returns the raw answer plus the parsed decision. Shared by the update
 * gating and the manual test hook.
 */
async function sendDecisionRequest(characterName, existingStem, updateContent) {
    const endpoint = resolveDecisionEndpoint();
    if (!endpoint.url) {
        throw new Error('No base URL configured for the decision model (set it in the extension settings)');
    }
    // Cap the stem in the prompt; the decision log keeps the full stem.
    const stemForPrompt = truncateStemForPrompt(existingStem);
    if (endpoint.mode === 'chat') {
        const maxTokens = Number.isSafeInteger(settings.decisionMaxTokens) && settings.decisionMaxTokens > 0
            ? settings.decisionMaxTokens : 512;
        const body = {
            messages: buildDecisionMessages(characterName, stemForPrompt, updateContent),
            max_tokens: maxTokens,
        };
        const model = getDecisionConnection().model;
        if (model) body.model = model;
        const json = await postDecisionRequest(endpoint.url, body);
        const content = json?.choices?.[0]?.message?.content ?? '';
        return { mode: 'chat', url: endpoint.url, raw: String(content), confirmed: parseDecisionAnswer(content) };
    }

    const body = buildDecisionsPayload(endpoint.mode, characterName, stemForPrompt, updateContent);
    const json = await postDecisionRequest(endpoint.url, body);
    return { mode: endpoint.mode, url: endpoint.url, ...parseDecisionsResponse(json) };
}

/**
 * Asks the decision LLM whether the update is a relevant extension of the
 * existing character stem. Only an explicit confirmation activates the entry;
 * errors and missing configuration count as "not confirmed".
 */
async function askDecisionModelDetailed(characterName, existingStem, updateContent) {
    const logEntry = {
        timestamp: Date.now(),
        kind: 'update',
        characterName,
        stem: existingStem,
        update: updateContent,
    };
    if (!getDecisionConnection().baseUrl) {
        console.warn(`[${MODULE_NAME}] Decision model enabled but no base URL is configured`);
        if (typeof toastr !== 'undefined') {
            toastr.warning('Decision model is enabled but no connection is configured (set Base URL, Model, API key). The update block stays in the message for retry.', MODULE_NAME);
        }
        recordDecisionLog({ ...logEntry, mode: null, url: null, raw: '', confirmed: false, error: 'No decision connection configured (base URL missing)' });
        return { confirmed: false, retryable: true };
    }

    try {
        const result = await sendDecisionRequest(characterName, existingStem, updateContent);
        const rejected = !result.confirmed && (result.mode === 'chat'
            ? /^\s*no\b/i.test(String(result.raw ?? ''))
            : Number.isFinite(result.noul));
        const retryable = !result.confirmed && !rejected;
        const error = retryable ? 'Decision model returned an incomplete or ambiguous answer' : null;
        console.log(`[${MODULE_NAME}] Decision model (${result.mode}) for '${characterName}': ${result.confirmed ? 'YES' : 'NO'} (raw: ${result.raw.slice(0, 120)})`);
        recordDecisionLog({
            ...logEntry,
            mode: result.mode,
            url: result.url,
            raw: result.raw,
            noul: result.noul ?? null,
            nouls: result.nouls ?? null,
            confirmed: result.confirmed,
            ...(error ? { error } : {}),
        });
        return { ...result, rejected, retryable };
    } catch (error) {
        const message = formatDecisionError(error);
        console.error(`[${MODULE_NAME}] Decision model request failed: ${message}`, error);
        if (typeof toastr !== 'undefined') {
            toastr.warning(`The decision model request failed (${message}). The update block stays in the message for retry.`, MODULE_NAME);
        }
        const endpoint = resolveDecisionEndpoint();
        recordDecisionLog({ ...logEntry, mode: endpoint.mode, url: endpoint.url, raw: '', confirmed: false, error: message });
        return { confirmed: false, retryable: true, error: message };
    }
}

async function askDecisionModel(characterName, existingStem, updateContent) {
    const result = await askDecisionModelDetailed(characterName, existingStem, updateContent);
    return result.confirmed;
}

// Shown when a decision request fails, to make misconfiguration (wrong base
// URL, model, API key) obvious from the test button.
const DECISION_ERROR_HINT = 'Check the decision connection above: Base URL, Model and API key. '
    + 'In chat mode "/chat/completions" is appended to the base URL automatically '
    + '(e.g. use https://openrouter.ai/api/v1). Decision models (System One, Decisions API on '
    + 'OpenRouter/NanoGPT) are called directly at "/api/v1/systemone" or "/api/v1/decisions" — set the '
    + 'base URL to the API root or to the endpoint itself, and pick the matching API mode.';

/**
 * Manual test hook for the decision model: sends a sample relevance question
 * through the extension's own decision connection and shows the raw answer
 * plus the parsed decision. Returns a result object for tests.
 */
async function testDecisionModel() {
    const connection = getDecisionConnection();
    const endpoint = resolveDecisionEndpoint();
    const connectionInfo = {
        baseUrl: connection.baseUrl || null,
        model: connection.model || null,
        hasApiKey: !!connection.apiKey,
    };
    if (!connection.baseUrl) {
        const error = 'No decision connection configured (set Base URL, Model and API key in the settings above).';
        console.warn(`[${MODULE_NAME}] Decision model test failed: ${error}`);
        if (typeof toastr !== 'undefined') toastr.error(error, MODULE_NAME);
        return { ok: false, error, ...connectionInfo, mode: endpoint.mode, url: endpoint.url };
    }

    const sampleStem = 'Name: Test Dummy\nRole: test subject\nDescription: A sample character used only to test the decision model.';
    const sampleUpdate = '<npc_update name="Test Dummy">Test Dummy learns a completely new skill.</npc_update>';

    const connectionLine = `<p><b>Base URL:</b> ${escapeHtml(connection.baseUrl)}`
        + `${connection.model ? ` — <b>Model:</b> ${escapeHtml(connection.model)}` : ''}`
        + ` — <b>API key:</b> ${connection.apiKey ? 'set' : 'missing'}</p>`
        + `<p><b>Mode:</b> ${escapeHtml(endpoint.mode)}${endpoint.url ? ` — <b>Endpoint:</b> ${escapeHtml(endpoint.url)}` : ''}</p>`;

    try {
        const result = await sendDecisionRequest('Test Dummy', sampleStem, sampleUpdate);
        console.log(`[${MODULE_NAME}] Decision model test (${result.mode} ${result.url}): ${result.confirmed ? 'YES' : 'NO'} (raw: ${result.raw.slice(0, 200)})`);
        recordDecisionLog({
            timestamp: Date.now(),
            kind: 'test',
            characterName: 'Test Dummy',
            stem: sampleStem,
            update: sampleUpdate,
            mode: result.mode,
            url: result.url,
            raw: result.raw,
            noul: result.noul ?? null,
            nouls: result.nouls ?? null,
            confirmed: result.confirmed,
        });
        if (typeof toastr !== 'undefined') {
            toastr.info(`Decision model answered ${result.confirmed ? 'YES' : 'NO'}.`, MODULE_NAME, { timeOut: 8000 });
        }
        await callGenericPopup(
            `<h3>Decision model test</h3>`
            + connectionLine
            + `<p><b>Parsed answer:</b> ${result.confirmed ? 'YES (would activate an update entry)' : 'NO (entry would stay deactivated)'}`
            + (typeof result.noul === 'number' ? ` — noul ${result.noul}` : '') + `</p>`
            + `<p><b>Raw response:</b></p><pre style="white-space:pre-wrap;max-height:200px;overflow:auto">${escapeHtml(result.raw)}</pre>`,
            POPUP_TYPE.TEXT,
            '',
            { wide: true, large: true, okButton: 'Close' }
        );
        return { ok: true, ...connectionInfo, mode: result.mode, url: result.url, raw: result.raw, noul: result.noul ?? null, nouls: result.nouls ?? null, confirmed: result.confirmed };
    } catch (error) {
        const message = formatDecisionError(error);
        console.error(`[${MODULE_NAME}] Decision model test request failed: ${message}`, error);
        recordDecisionLog({
            timestamp: Date.now(),
            kind: 'test',
            characterName: 'Test Dummy',
            stem: sampleStem,
            update: sampleUpdate,
            mode: endpoint.mode,
            url: endpoint.url,
            raw: '',
            confirmed: false,
            error: message,
        });
        if (typeof toastr !== 'undefined') toastr.error(`Decision model test failed: ${message}`, MODULE_NAME);
        await callGenericPopup(
            `<h3>Decision model test failed</h3>`
            + connectionLine
            + `<p><b>Error:</b></p><pre style="white-space:pre-wrap;max-height:200px;overflow:auto">${escapeHtml(message)}</pre>`
            + `<p><small>${escapeHtml(DECISION_ERROR_HINT)}</small></p>`,
            POPUP_TYPE.TEXT,
            '',
            { wide: true, large: true, okButton: 'Close' }
        );
        return { ok: false, error: message, hint: DECISION_ERROR_HINT, ...connectionInfo, mode: endpoint.mode, url: endpoint.url };
    }
}

/**
 * Records a captured entry in the recent-entries log (newest first, capped).
 */
function recordRecentEntry(entry) {
    if (!Array.isArray(settings.recentEntries)) settings.recentEntries = [];
    if (!Number.isFinite(Number(entry.timestamp))) entry.timestamp = Date.now();
    settings.recentEntries = settings.recentEntries.filter(item =>
        item?.worldName !== entry.worldName || item?.uid !== entry.uid);
    settings.recentEntries.unshift(entry);
    if (settings.recentEntries.length > MAX_RECENT_ENTRIES) {
        settings.recentEntries.length = MAX_RECENT_ENTRIES;
    }
    saveSettings();
}

/**
 * Updates the disabled flag of a logged recent entry after a lorebook change.
 */
function updateRecentEntryState(worldName, uid, disabled) {
    const entry = (Array.isArray(settings.recentEntries) ? settings.recentEntries : [])
        .find(item => item?.worldName === worldName && item?.uid === uid);
    if (entry) {
        entry.disabled = !!disabled;
        saveSettings();
    }
}

/**
 * Removes an entry from the recent-entries log.
 */
function removeRecentEntry(worldName, uid) {
    if (!Array.isArray(settings.recentEntries)) return;
    settings.recentEntries = settings.recentEntries.filter(item => !(item?.worldName === worldName && item?.uid === uid));
    saveSettings();
}

/**
 * Deactivates or activates a lorebook entry directly (kill switch semantics:
 * toggle `disable` and save).
 */
async function setRecentEntryDisabled(worldName, uid, disabled) {
    return queueWorldWrite(worldName, async () => {
        try {
            const worldData = structuredClone(await loadWorldInfo(worldName));
            const entry = worldData?.entries?.[uid];
            if (!entry) return false;
            entry.disable = !!disabled;
            await saveWorldInfo(worldName, worldData, true);
            setRetryableUpdate(worldName, uid, false);
            updateRecentEntryState(worldName, uid, entry.disable);
            updateWorldInfoList();
            console.log(`[${MODULE_NAME}] Entry ${uid} in '${worldName}' ${entry.disable ? 'deactivated' : 'activated'}`);
            return true;
        } catch (error) {
            console.error(`[${MODULE_NAME}] Failed to ${disabled ? 'deactivate' : 'activate'} entry ${uid} in '${worldName}':`, error);
            return false;
        }
    });
}

/**
 * Deletes a lorebook entry directly and drops it from the recent-entries log.
 */
async function deleteRecentEntry(worldName, uid) {
    return queueWorldWrite(worldName, async () => {
        try {
            const worldData = structuredClone(await loadWorldInfo(worldName));
            if (!worldData) return false;
            const deleted = await deleteWorldInfoEntry(worldData, uid, { silent: true });
            if (!deleted) return false;
            await saveWorldInfo(worldName, worldData, true);
            setRetryableUpdate(worldName, uid, false);
            removeRecentEntry(worldName, uid);
            updateWorldInfoList();
            console.log(`[${MODULE_NAME}] Deleted entry ${uid} from '${worldName}'`);
            return true;
        } catch (error) {
            console.error(`[${MODULE_NAME}] Failed to delete entry ${uid} from '${worldName}':`, error);
            return false;
        }
    });
}


/**
 * The captured recent entries (newest first).
 */
function getRecentEntries() {
    return Array.isArray(settings.recentEntries) ? settings.recentEntries : [];
}

/**
 * Shared styles for the standalone windows (they have no SillyTavern CSS).
 */
const WINDOW_CSS = `
body { font-family: sans-serif; background: #1e1f24; color: #dcddde; margin: 0; padding: 16px; }
h1 { font-size: 18px; margin: 0 0 12px; }
h2 { font-size: 15px; margin: 0 0 8px; }
.entry { background: #2b2d33; border: 1px solid #3c3f47; border-radius: 6px; padding: 10px 12px; margin-bottom: 10px; }
.entry .meta { color: #9fa3ad; font-size: 12px; margin-top: 4px; }
.badge { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 12px; font-weight: bold; }
.badge.character { background: #2d4a2d; color: #9fe8a9; }
.badge.update { background: #2d3a4a; color: #9ec8f0; }
.badge.yes { background: #2d4a2d; color: #9fe8a9; }
.badge.no { background: #4a2d2d; color: #f09e9e; }
.badge.deactivated { background: #4a2d2d; color: #f09e9e; }
pre { white-space: pre-wrap; word-break: break-word; background: #232428; padding: 8px; border-radius: 4px; max-height: 220px; overflow: auto; font-size: 12px; }
details { margin-top: 6px; font-size: 12px; color: #9fa3ad; }
button { background: #4e5058; color: #fff; border: none; border-radius: 4px; padding: 4px 10px; margin-right: 6px; cursor: pointer; font-size: 12px; }
button:hover { background: #5d606a; }
button.danger { background: #7a3030; }
.empty { color: #9fa3ad; }
.toolbar { margin-bottom: 12px; }
`;

function formatLogTime(timestamp) {
    const value = Number(timestamp);
    if (!Number.isFinite(value) || value <= 0) return 'unknown';
    return new Date(value).toLocaleString();
}

/**
 * Rows for the recent-entries (history) list.
 */
function renderRecentEntriesRows(entries) {
    if (!entries.length) return '<p class="empty">No entries captured yet.</p>';
    return entries.map((entry, index) => `
<div class="entry" data-index="${index}">
    <div>
        <span class="badge ${entry.kind === 'update' ? 'update' : 'character'}">${escapeHtml(entry.kind === 'update' ? 'Update' : 'Character')}</span>
        <b>${escapeHtml(entry.characterName || '')}</b> — ${escapeHtml(entry.comment || '')}
        ${entry.disabled ? '<span class="badge deactivated">deactivated</span>' : ''}
    </div>
    <div class="meta">${escapeHtml(entry.worldName || '')} · uid ${escapeHtml(String(entry.uid))} · ${escapeHtml(formatLogTime(entry.timestamp))}</div>
    <div class="meta">${escapeHtml(entry.preview || '')}</div>
    <div style="margin-top:6px">
        <button class="char-saver-recent-toggle" data-index="${index}">${entry.disabled ? 'Activate' : 'Deactivate'}</button>
        <button class="danger char-saver-recent-delete" data-index="${index}">Delete</button>
    </div>
</div>`).join('');
}

/**
 * Full standalone document for the history window.
 */
function buildRecentEntriesDocument(entries) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Character Saver – History</title><style>${WINDOW_CSS}</style></head>`
        + `<body><h1>Character Saver – History</h1>`
        + `<div class="toolbar"><small>Last captured character and update entries (newest first). Deactivate/activate or delete them directly in the lorebook.</small></div>`
        + `<div id="char-saver-recent-list">${renderRecentEntriesRows(entries)}</div>`
        + `</body></html>`;
}

/**
 * Opens a standalone window and writes the given HTML document into it.
 * Returns the window, or null when blocked (popup blocker).
 */
function openHtmlWindow(windowName, html) {
    if (typeof window === 'undefined' || typeof window.open !== 'function') return null;
    const win = window.open('', windowName, 'width=820,height=720');
    if (!win || !win.document) return null;
    win.document.open();
    win.document.write(html);
    win.document.close();
    if (typeof win.focus === 'function') win.focus();
    return win;
}

/**
 * Rewrites and rewires the history window after a lorebook change.
 */
function rerenderRecentEntriesWindow(win) {
    win.document.open();
    win.document.write(buildRecentEntriesDocument(getRecentEntries()));
    win.document.close();
    wireRecentEntriesButtons(win);
}

function wireRecentEntriesButtons(win) {
    const doc = win.document;
    const buttons = typeof doc.querySelectorAll === 'function' ? doc.querySelectorAll('button[data-index]') : [];
    for (const button of buttons) {
        button.addEventListener('click', async () => {
            const entry = getRecentEntries()[Number(button.dataset.index)];
            if (!entry) return;
            if (button.classList.contains('char-saver-recent-delete')) {
                const confirmed = await callGenericPopup(
                    `Delete the lorebook entry "${entry.comment || entry.uid}" from "${entry.worldName}"?`,
                    POPUP_TYPE.CONFIRM,
                    '',
                    { okButton: 'Delete' }
                );
                if (!confirmed) return;
                await deleteRecentEntry(entry.worldName, entry.uid);
            } else {
                await setRecentEntryDisabled(entry.worldName, entry.uid, !entry.disabled);
            }
            rerenderRecentEntriesWindow(win);
        });
    }
}

/**
 * Opens the history (recent entries) in a new window. Falls back to a large
 * in-app popup when the window is blocked.
 */
function openRecentEntriesWindow() {
    const entries = getRecentEntries();
    const win = openHtmlWindow('charSaverRecentEntries', buildRecentEntriesDocument(entries));
    if (!win) {
        callGenericPopup(
            `<div class="char-saver-recent-popup"><h2>Character Saver – History</h2>${renderRecentEntriesRows(entries)}</div>`,
            POPUP_TYPE.TEXT,
            '',
            { wide: true, large: true, okButton: 'Close' }
        );
        return null;
    }
    wireRecentEntriesButtons(win);
    return win;
}

// Maximum number of decision-log entries kept.
const MAX_DECISION_LOG_ENTRIES = 50;

/**
 * The decision log (newest first).
 */
function getDecisionLog() {
    return Array.isArray(settings.decisionLog) ? settings.decisionLog : [];
}

/**
 * Records one decision request/answer in the decision log (capped).
 */
function recordDecisionLog(entry) {
    if (!Array.isArray(settings.decisionLog)) settings.decisionLog = [];
    settings.decisionLog.unshift(entry);
    if (settings.decisionLog.length > MAX_DECISION_LOG_ENTRIES) {
        settings.decisionLog.length = MAX_DECISION_LOG_ENTRIES;
    }
    saveSettings();
}

/**
 * Clears the decision log.
 */
function clearDecisionLog() {
    settings.decisionLog = [];
    saveSettings();
}

/**
 * Rows for the decision-log list, shared by the standalone window and the
 * in-app fallback popup.
 */
function renderDecisionLogRows(entries) {
    if (!entries.length) return '<p class="empty">No decision requests recorded yet.</p>';
    return entries.map((entry, index) => `
<div class="entry" data-index="${index}">
    <div>
        <span class="badge ${entry.confirmed ? 'yes' : 'no'}">${escapeHtml(entry.confirmed ? 'CONFIRMED' : 'NOT CONFIRMED')}</span>
        <b>${escapeHtml(entry.characterName || '')}</b>
        <span class="meta">${escapeHtml(entry.kind || 'update')} · ${escapeHtml(entry.mode || '')} · ${escapeHtml(formatLogTime(entry.timestamp))}</span>
    </div>
    <div class="meta">Endpoint: ${escapeHtml(entry.url || '')}${typeof entry.noul === 'number' ? ` · noul ${entry.noul}` : ''}${entry.nouls ? ` · ${Object.entries(entry.nouls).map(([key, value]) => `${key} ${value === null ? 'n/a' : value}`).join(' · ')}` : ''}</div>
    ${entry.error ? `<div class="meta">Error: ${escapeHtml(entry.error)}</div>` : ''}
    <details><summary>Raw answer</summary><pre>${escapeHtml(entry.raw || '')}</pre></details>
    <details><summary>Sent stem (existing character)</summary><pre>${escapeHtml(entry.stem || '(none)')}</pre></details>
    <details><summary>Sent update</summary><pre>${escapeHtml(entry.update || '')}</pre></details>
</div>`).join('');
}

/**
 * Full standalone document for the decision-log window.
 */
function buildDecisionLogDocument(entries) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Character Saver – Decision Log</title><style>${WINDOW_CSS}</style></head>`
        + `<body><h1>Character Saver – Decision Log</h1>`
        + `<div class="toolbar"><button id="char-saver-clear-decision-log">Clear log</button><small>Every decision-model request with the sent data, raw answer and the resulting activation decision (newest first).</small></div>`
        + `<div id="char-saver-decision-log">${renderDecisionLogRows(entries)}</div>`
        + `</body></html>`;
}

/**
 * Opens the decision log in a new window (fallback: large in-app popup).
 */
function openDecisionLogWindow() {
    const entries = getDecisionLog();
    const html = buildDecisionLogDocument(entries);
    const win = openHtmlWindow('charSaverDecisionLog', html);
    if (!win) {
        callGenericPopup(
            `<div class="char-saver-decision-log-popup"><h2>Decision Log</h2>${renderDecisionLogRows(entries)}</div>`,
            POPUP_TYPE.TEXT,
            '',
            { wide: true, large: true, okButton: 'Close' }
        );
        return null;
    }
    const clearButton = win.document.getElementById?.('char-saver-clear-decision-log');
    if (clearButton) {
        clearButton.addEventListener('click', () => {
            clearDecisionLog();
            win.document.open();
            win.document.write(buildDecisionLogDocument(getDecisionLog()));
            win.document.close();
        });
    }
    return win;
}

/**
 * Gets or creates the lorebook used for saving characters.
 */
async function getOrCreateWorldInfoName(processing = createProcessingContext()) {
    if (!processing.canProcess()) return null;

    const configuredWorldName = getConfiguredLorebookName();
    if (configuredWorldName && world_names.includes(configuredWorldName)) {
        activateConfiguredLorebook();
        return configuredWorldName;
    }

    // A declined creation is remembered per chat; do not ask again on every
    // message. Selecting a lorebook in the settings clears the decline.
    if (isLorebookAskDeclined()) {
        console.log(`[${MODULE_NAME}] Lorebook creation declined for this chat, not asking again`);
        return null;
    }

    const selection = createLorebookSelectionContext();

    // No lorebook configured - ask user if they want to create one
    console.log(`[${MODULE_NAME}] No lorebook configured. Asking user...`);

    const confirm = await callGenericPopup(
        'No lorebook is set for this chat/character. Would you like to create one to save the character?',
        POPUP_TYPE.CONFIRM,
        '',
        { okButton: 'Create Lorebook' }
    );

    if (!processing.canProcess() || !selection.isCurrent()) return null;

    if (!confirm) {
        declineLorebookAsk();
        if (typeof toastr !== 'undefined') {
            toastr.info(
                'No lorebook set. Character blocks stay in the messages; select a lorebook in the extension settings to enable saving.',
                MODULE_NAME,
                { timeOut: 8000, preventDuplicates: true }
            );
        }
        return null;
    }

    // Generate a name for the new lorebook using the character name
    const characterName = name2 || 'Chat';
    // Format: YYYY-MM-DD HH:MM (example: 2026-06-02 14:30)
    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    const timeStr = now.toTimeString().slice(0, 5); // HH:MM
    const baseName = sanitizeWorldName(`${characterName} Chat Lorebook ${dateStr} ${timeStr}`);
    if (!baseName) {
        console.error(`[${MODULE_NAME}] Could not build a valid lorebook name`);
        return null;
    }

    // A book created in the same minute (or a case-insensitive collision)
    // gets a numeric suffix instead of failing the whole save.
    const candidates = [baseName];
    for (let attempt = 2; attempt <= 5; attempt++) {
        candidates.push(`${baseName} ${attempt}`);
    }
    const taken = candidate => world_names.some(existing => existing.toLowerCase() === candidate.toLowerCase());

    try {
        for (const candidate of candidates) {
            if (taken(candidate)) continue;
            const created = await createAndSelectLorebook(candidate, selection);
            if (created) {
                // A completed creation stays selected when paused, while entry
                // writes and delimiter cleanup remain cancelled by the
                // processing context.
                return processing.canProcess() ? created : null;
            }
            // A refused creation cannot be retried once the target changed.
            if (!selection.isCurrent()) break;
        }
        console.warn(`[${MODULE_NAME}] Could not create a lorebook (no free name)`);
        return null;
    } catch (error) {
        console.error(`[${MODULE_NAME}] Failed to create World Info:`, error);
        return null;
    }
}


/**
 * Finds an existing update entry for a character by comment
 */
function findUpdateEntry(worldData, characterName) {
    const targetComment = `Update for ${characterName}`;

    for (const entry of Object.values(worldData.entries || {})) {
        if (entry.comment === targetComment) {
            return entry;
        }
    }

    return null;
}

/**
 * Finds all update entries (appended and numbered) for a character.
 */
function findUpdateEntries(worldData, characterName) {
    const found = [];
    for (const entry of Object.values(worldData.entries || {})) {
        const comment = entry.comment || '';
        const current = /^Update ([\s\S]*) #([1-9]\d*)$/.exec(comment);
        const legacy = /^Update #([1-9]\d*) for ([\s\S]*)$/.exec(comment);
        if (comment === `Update for ${characterName}`
            || (current && current[1] === characterName)
            || (legacy && legacy[2] === characterName)) {
            found.push(entry);
        }
    }
    return found;
}

/**
 * Exact block-boundary check so only identical stored updates count as duplicates.
 */
function contentContainsBlock(content, block) {
    const text = String(content || '');
    return text === block
        || text.startsWith(`${block}\n`)
        || text.endsWith(`\n${block}`)
        || text.includes(`\n${block}\n`);
}

/**
 * Applies completed cleanups to the latest message content. Blocks that were
 * edited or replaced while saving are left untouched instead of restoring a
 * stale snapshot over newer user content.
 */
function countBlockOccurrences(content, block) {
    return block ? content.split(block).length - 1 : 0;
}

function applyMessageCleanups(messageId, cleanups) {
    const currentMessage = chat[messageId];
    if (!currentMessage || typeof currentMessage.mes !== 'string') return false;
    const groups = new Map();
    for (const cleanup of cleanups) {
        if (!groups.has(cleanup.block)) groups.set(cleanup.block, []);
        groups.get(cleanup.block).push(cleanup);
    }

    let content = currentMessage.mes;
    let changed = false;
    for (const [block, group] of groups) {
        const expected = group[0].occurrences || group.length;
        const replacement = group[0].replacement ?? null;
        const identicalActions = group.every(item => (item.replacement ?? null) === replacement);
        // Mixed outcomes or changed occurrence counts are ambiguous. Leave the
        // whole group for retry instead of removing the wrong identical block.
        if (group.length !== expected || !identicalActions
            || countBlockOccurrences(content, block) !== expected) continue;
        for (let index = 0; index < expected; index++) {
            const next = replacement === null
                ? content.replace(new RegExp(`\\s*${escapeRegExp(block)}\\s*`), '').trim()
                : content.replace(block, () => replacement);
            if (next === content) break;
            content = next;
            changed = true;
        }
    }
    if (!changed) return false;
    currentMessage.mes = content;
    updateMessageBlock(messageId, currentMessage);
    return true;
}

/**
 * Builds the primary activation keys for a character entry: the full name
 * first, then every sensible name part (first name, nickname, surname, ...),
 * so the entry also triggers when the character is mentioned by a short form.
 * "Kira 'Kiki' Brandt" -> ["Kira 'Kiki' Brandt", "Kira", "Kiki", "Brandt"]
 */
function buildActivationKeys(characterName) {
    const fullName = String(characterName || '').trim();
    const keys = [];
    const seen = new Set();
    const addKey = key => {
        const normalized = key.toLowerCase();
        if (key && !seen.has(normalized)) {
            seen.add(normalized);
            keys.push(key);
        }
    };

    addKey(fullName);

    for (const rawToken of fullName.split(/\s+/)) {
        // Strip surrounding quotes/punctuation: 'Kiki' -> Kiki, "Brandt." -> Brandt
        const token = rawToken.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '');
        if (token.length >= 2) addKey(token);
        // Hyphenated parts count as their own names too: Mary-Jane -> Mary, Jane
        for (const part of token.split(/[-‐‑‒–—]/)) {
            // Single characters are too noisy as activation keys (e.g. "J.")
            if (part.length >= 2) addKey(part);
        }
    }

    return keys;
}

/**
 * Creates a new lorebook entry for a character
 */
async function createLorebookEntry(worldName, characterName, description, processing = createProcessingContext()) {
    return queueWorldWrite(worldName, async () => {
        try {
            if (!processing.canProcess()) return false;
            console.log(`[${MODULE_NAME}] Creating entry for '${characterName}' in World Info: '${worldName}'`);

            const worldData = structuredClone(await loadWorldInfo(worldName));

            if (!processing.canProcess()) return false;

            if (!worldData) {
                console.error(`[${MODULE_NAME}] Failed to load World Info: ${worldName}`);
                return false;
            }

            // Word-identical entries are not taken over; the block still counts
            // as processed because its content is already stored.
            if (isDuplicateContent(worldData, characterName, description)) {
                console.log(`[${MODULE_NAME}] Skipping word-identical entry for '${characterName}' (already stored in '${worldName}')`);
                return true;
            }

            console.log(`[${MODULE_NAME}] World Info loaded, entries before:`, Object.keys(worldData.entries || {}).length);

            const duplicateEntry = Object.values(worldData.entries || {})
                .find(entry => entry.comment === `Character: ${characterName}` && entry.content === description);
            if (duplicateEntry) {
                console.log(`[${MODULE_NAME}] Identical entry already exists for '${characterName}', skipping`);
                return true;
            }

            const newEntry = createWorldInfoEntry(worldName, worldData);

            console.log(`[${MODULE_NAME}] Created new entry with UID:`, newEntry.uid);

            newEntry.key = buildActivationKeys(characterName);
            newEntry.keysecondary = [];
            newEntry.content = description;
            newEntry.comment = `Character: ${characterName}`;
            newEntry.order = entryNumberSetting('characterEntryOrder', 99);
            newEntry.constant = false;
            newEntry.selective = false;
            newEntry.depth = entryNumberSetting('characterEntryDepth', 4);
            newEntry.probability = 100;
            applyEntryPlacement(newEntry, 'character');
            newEntry.vectorized = true;

            let allNpcEntry = Object.values(worldData.entries || {}).find(entry => entry.comment === 'All NPC');
            if (!allNpcEntry) {
                allNpcEntry = createWorldInfoEntry(worldName, worldData);
                allNpcEntry.comment = 'All NPC';
                allNpcEntry.key = ['All NPC'];
                allNpcEntry.keysecondary = [];
                allNpcEntry.content = '';
                allNpcEntry.order = 98;
                allNpcEntry.constant = true;
                allNpcEntry.selective = false;
                allNpcEntry.depth = 4;
                allNpcEntry.probability = 100;
                allNpcEntry.position = 0;
                allNpcEntry.vectorized = false;
            }
            const npc = extractNpcName(description);
            const attributes = npc?.attributes.length ? npc.attributes : [['name', characterName]];
            const line = attributes.map(([key, value]) => `${key}=${value}`).join(', ');
            if (!allNpcEntry.content?.startsWith('Known NPC=')) {
                allNpcEntry.content = allNpcEntry.content ? `Known NPC=\n${allNpcEntry.content}` : 'Known NPC=';
            }
            if (!allNpcEntry.content.split('\n').includes(line)) {
                allNpcEntry.content = allNpcEntry.content ? `${allNpcEntry.content}\n${line}` : line;
            }

            console.log(`[${MODULE_NAME}] Saving World Info with`, Object.keys(worldData.entries || {}).length, 'entries');

            await saveWorldInfo(worldName, worldData, true);

            recordRecentEntry({
                worldName,
                uid: newEntry.uid,
                kind: 'character',
                characterName,
                comment: newEntry.comment,
                preview: previewText(description),
                disabled: !!newEntry.disable,
            });

            console.log(`[${MODULE_NAME}] World Info saved successfully for: ${characterName}`);
            return true;
        } catch (error) {
            console.error(`[${MODULE_NAME}] Error creating lorebook entry:`, error);
            return false;
        }
    });
}

/**
 * Chooses a number above both the saved high-water mark and existing entries.
 */
function nextUpdateNumber(worldData, worldName, characterName) {
    const counters = Array.isArray(settings.updateEntryCounters) ? settings.updateEntryCounters : [];
    let highest = 0;
    for (const counter of counters) {
        if (counter?.worldName === worldName && counter.characterName === characterName
            && Number.isSafeInteger(counter.lastNumber) && counter.lastNumber > highest) {
            highest = counter.lastNumber;
        }
    }
    for (const entry of Object.values(worldData.entries || {})) {
        const comment = entry.comment || '';
        const current = /^Update ([\s\S]*) #([1-9]\d*)$/.exec(comment);
        const legacy = /^Update #([1-9]\d*) for ([\s\S]*)$/.exec(comment);
        const matchingNumbers = [];
        if (current && current[1] === characterName) matchingNumbers.push(current[2]);
        if (legacy && legacy[2] === characterName) matchingNumbers.push(legacy[1]);
        for (const value of matchingNumbers) {
            const number = Number(value);
            if (!Number.isSafeInteger(number)) throw new Error('Update number exceeds safe integer range');
            highest = Math.max(highest, number);
        }
    }
    if (highest >= Number.MAX_SAFE_INTEGER) throw new Error('Update number exceeds safe integer range');
    return highest + 1;
}

/**
 * Creates a numbered update entry or appends to the unnumbered entry.
 * Decision-reviewed updates always use separate entries so each decision has
 * exactly one activation target. The decision request runs outside the write
 * queue; activation re-enters it with fresh data.
 */
async function createOrUpdateLorebookEntry(worldName, characterName, updateContent, processing = createProcessingContext()) {
    const decisionMode = settings.useDecisionModel === true;
    const separateUpdates = settings.separateUpdateEntries === true || decisionMode;

    // Phase 1 (serialized): duplicate checks and the write itself, saved
    // deactivated when the decision model reviews it.
    const saved = await queueWorldWrite(worldName, async () => {
        try {
            if (!processing.canProcess()) return null;
            console.log(`[${MODULE_NAME}] Creating/updating entry for '${characterName}' in World Info: '${worldName}'`);

            const worldData = structuredClone(await loadWorldInfo(worldName));

            if (!processing.canProcess()) return null;

            if (!worldData) {
                console.error(`[${MODULE_NAME}] Failed to load World Info: ${worldName}`);
                return null;
            }

            const duplicates = findDuplicateUpdates(worldData, characterName, updateContent);
            if (duplicates.length) {
                const active = duplicates.find(match => !match.entry.disable);
                if (active) {
                    setRetryableUpdate(worldName, active.entry.uid, false);
                    return { duplicate: true };
                }
                const retryable = duplicates.find(match => decisionMode && match.entry.disable
                    && match.whole
                    && isNumberedUpdateCommentForCharacter(match.entry.comment || '', characterName)
                    && isRetryableUpdate(worldName, match.entry));
                if (retryable) {
                    const entry = retryable.entry;
                    console.log(`[${MODULE_NAME}] Retrying decision for deactivated update entry ${entry.uid}`);
                    return {
                        duplicate: true,
                        retryDecision: true,
                        uid: entry.uid,
                        comment: entry.comment,
                        stem: findCharacterStem(worldData, characterName),
                        disabled: true,
                    };
                }
                const blocked = duplicates.find(match => decisionMode && match.entry.disable
                    && isRetryableUpdate(worldName, match.entry));
                if (blocked) {
                    console.warn(`[${MODULE_NAME}] Retry entry ${blocked.entry.uid} is not a standalone numbered entry; leaving the block for manual review`);
                    return { retryBlocked: true };
                }
                for (const match of duplicates) {
                    setRetryableUpdate(worldName, match.entry.uid, false);
                }
                console.log(`[${MODULE_NAME}] Skipping final duplicate for '${characterName}'`);
                return { duplicate: true };
            }

            // Capture the stem before this update is written, so the decision
            // question compares against the pre-existing character only.
            const existingStem = decisionMode ? findCharacterStem(worldData, characterName) : '';
            const number = separateUpdates ? nextUpdateNumber(worldData, worldName, characterName) : null;
            const existingEntry = separateUpdates ? null : findUpdateEntry(worldData, characterName);

            let targetEntry;
            if (existingEntry) {
                existingEntry.constant = false;
                existingEntry.vectorized = true;
                existingEntry.content += '\n' + updateContent;
                targetEntry = existingEntry;
                console.log(`[${MODULE_NAME}] Appended to existing update entry for '${characterName}'`);
            } else {
                const newEntry = createWorldInfoEntry(worldName, worldData);
                newEntry.key = buildActivationKeys(characterName); // Same trigger as character entries
                newEntry.keysecondary = [];
                newEntry.content = updateContent;
                newEntry.comment = separateUpdates ? `Update ${characterName} #${number}` : `Update for ${characterName}`;
                newEntry.order = entryNumberSetting('updateEntryOrder', 100);
                newEntry.constant = false;
                newEntry.vectorized = true;
                newEntry.selective = false;
                newEntry.depth = entryNumberSetting('updateEntryDepth', 4);
                newEntry.probability = 100;
                applyEntryPlacement(newEntry, 'update');
                if (decisionMode) {
                    newEntry.disable = true;
                    newEntry.characterSaverIdentity = createEntryIdentity();
                }
                targetEntry = newEntry;
                console.log(`[${MODULE_NAME}] Created new update entry for '${characterName}'`);
            }

            await saveWorldInfo(worldName, worldData, true);
            if (separateUpdates) {
                const counters = Array.isArray(settings.updateEntryCounters) ? settings.updateEntryCounters : [];
                settings.updateEntryCounters = counters.filter(counter =>
                    counter?.worldName !== worldName || counter.characterName !== characterName);
                settings.updateEntryCounters.push({ worldName, characterName, lastNumber: number });
                saveSettings();
            }

            setRetryableUpdate(worldName, targetEntry, decisionMode);
            return {
                uid: targetEntry.uid,
                comment: targetEntry.comment,
                stem: existingStem,
                disabled: !!targetEntry.disable,
            };
        } catch (error) {
            console.error(`[${MODULE_NAME}] Error creating/updating lorebook entry:`, error);
            return null;
        }
    });

    if (!saved) return false;
    if (saved.retryBlocked) return false;
    if (saved.duplicate && !saved.retryDecision) return true;

    // Phase 2 (outside the world write queue): decisions for one UID are
    // serialized and revalidate the current entry before every side effect.
    let active = !decisionMode && !saved.disabled;
    let processed = true;
    if (decisionMode) {
        const outcome = await queueDecision(
            retryableUpdateKey(worldName, saved.uid),
            () => processDecision(worldName, characterName, saved, updateContent, processing)
        );
        active = outcome.active;
        processed = outcome.processed;
    }

    recordRecentEntry({
        worldName,
        uid: saved.uid,
        kind: 'update',
        characterName,
        comment: saved.comment,
        preview: previewText(updateContent),
        disabled: !active,
    });

    console.log(`[${MODULE_NAME}] Update ${processed ? 'processed' : 'stored for retry'} for: ${characterName}`);
    return processed;
}

/**
 * Runs one decision while holding only the per-UID decision queue, never the
 * world write queue. Fresh reads make final NO/manual states win over stale
 * responses and prevent concurrent identical reviews from activating twice.
 */
async function processDecision(worldName, characterName, saved, updateContent, processing) {
    const loadCurrent = async () => {
        if (!processing.canProcess()) return { cancelled: true };
        const data = structuredClone(await loadWorldInfo(worldName));
        if (!processing.canProcess()) return { cancelled: true };
        const entry = data?.entries?.[saved.uid];
        if (!entry || entry.comment !== saved.comment
            || normalizeForDuplicateCheck(entry.content) !== normalizeForDuplicateCheck(updateContent)) {
            return { data, entry: null };
        }
        return { data, entry };
    };

    try {
        let current = await loadCurrent();
        if (current.cancelled) return { processed: false, active: false };
        if (!current.entry) {
            setRetryableUpdate(worldName, saved.uid, false);
            return { processed: false, active: false };
        }
        if (!current.entry.disable) {
            setRetryableUpdate(worldName, saved.uid, false);
            return { processed: true, active: true };
        }
        if (!isRetryableUpdate(worldName, current.entry)) {
            return { processed: true, active: false };
        }

        const decision = await askDecisionModelDetailed(
            characterName,
            findCharacterStem(current.data, characterName),
            updateContent
        );

        current = await loadCurrent();
        if (current.cancelled) return { processed: false, active: false };
        if (!current.entry) {
            setRetryableUpdate(worldName, saved.uid, false);
            return { processed: false, active: false };
        }
        if (!current.entry.disable) {
            setRetryableUpdate(worldName, saved.uid, false);
            return { processed: true, active: true };
        }
        if (!isRetryableUpdate(worldName, current.entry)) {
            return { processed: true, active: false };
        }

        if (!decision.confirmed) {
            if (decision.retryable) return { processed: false, active: false };
            setRetryableUpdate(worldName, saved.uid, false);
            return { processed: true, active: false };
        }

        const activation = await activateUpdateEntry(
            worldName,
            saved.uid,
            saved.comment,
            updateContent,
            processing
        );
        if (activation.status === 'activated') {
            setRetryableUpdate(worldName, saved.uid, false);
            return { processed: true, active: true };
        }
        if (activation.status === 'final') {
            return { processed: true, active: activation.active };
        }
        return { processed: false, active: false };
    } catch (error) {
        console.error(`[${MODULE_NAME}] Decision processing failed for entry ${saved.uid} in '${worldName}':`, error);
        return { processed: false, active: false };
    }
}

/**
 * Activates exactly the saved update after confirmation. Comment, content and
 * retry-state checks prevent stale responses from overriding a final state.
 */
async function activateUpdateEntry(worldName, uid, expectedComment, updateContent, processing) {
    return queueWorldWrite(worldName, async () => {
        try {
            if (!processing.canProcess()) return { status: 'retry', active: false };
            const freshData = structuredClone(await loadWorldInfo(worldName));
            if (!processing.canProcess()) return { status: 'retry', active: false };
            const freshEntry = freshData?.entries?.[uid];
            if (!freshEntry || freshEntry.comment !== expectedComment
                || normalizeForDuplicateCheck(freshEntry.content) !== normalizeForDuplicateCheck(updateContent)) {
                return { status: 'retry', active: false };
            }
            if (!freshEntry.disable) {
                setRetryableUpdate(worldName, uid, false);
                return { status: 'activated', active: true };
            }
            if (!isRetryableUpdate(worldName, freshEntry)) {
                return { status: 'final', active: false };
            }
            freshEntry.disable = false;
            await saveWorldInfo(worldName, freshData, true);
            return { status: 'activated', active: true };
        } catch (error) {
            console.error(`[${MODULE_NAME}] Failed to activate update entry ${uid} in '${worldName}':`, error);
            return { status: 'retry', active: false };
        }
    });
}

/**
 * Resolves the lorebook for one message, but only asks for a new one when the
 * message actually contains delimiter blocks. The world is resolved once for
 * both processing paths, so a declined creation asks at most once per message.
 */
async function resolveWorldNameForContent(messageContent, processing) {
    if (!processing.canProcess()) return { hadBlocks: false, worldName: null };
    const hadBlocks = detectCharacterBlocks(messageContent).length > 0
        || detectUpdateBlocks(messageContent).length > 0;
    if (!hadBlocks) return { hadBlocks: false, worldName: null };
    const worldName = await getOrCreateWorldInfoName(processing);
    return { hadBlocks: true, worldName: worldName || null };
}

/**
 * Processes a newly received message for character introductions
 */
async function processMessage(messageId, processing = createProcessingContext(), worldName = undefined) {
    try {
        if (!processing.canProcess()) {
            console.log(`[${MODULE_NAME}] Paused for this chat, skipping message processing`);
            return;
        }

        const message = chat[messageId];

        if (!message || message.is_user || message.is_system) {
            return;
        }

        const messageContent = message.mes;

        if (!messageContent) {
            return;
        }

        const characterBlocks = detectCharacterBlocks(messageContent);
        if (characterBlocks.length === 0) {
            return;
        }

        // The event path resolves the lorebook once for the whole message;
        // standalone calls resolve it themselves as before.
        const targetWorld = worldName !== undefined ? worldName : await getOrCreateWorldInfoName(processing);

        if (!processing.canProcess()) return;

        if (!targetWorld) {
            console.warn(`[${MODULE_NAME}] Could not get or create World Info`);
            return;
        }

        console.log(`[${MODULE_NAME}] Found ${characterBlocks.length} character introduction(s)`);

        const createdCharacters = [];
        const cleanups = [];
        let failedBlocks = 0;

        for (const block of characterBlocks) {
            if (!processing.canProcess()) break;
            const characterData = parseCharacterBlock(block);

            if (characterData) {
                const success = await createLorebookEntry(
                    targetWorld,
                    characterData.name,
                    characterData.description,
                    processing
                );

                if (success) {
                    createdCharacters.push(characterData.name);
                    cleanups.push({
                        block,
                        occurrences: characterBlocks.filter(candidate => candidate === block).length,
                    });
                } else {
                    failedBlocks++;
                }
            } else {
                failedBlocks++;
            }
        }

        // Apply completed cleanups to the latest content, retaining unsaved blocks.
        if (createdCharacters.length > 0 && processing.isCurrentChat()) {
            const beforeCleanup = chat[messageId]?.mes;
            if (applyMessageCleanups(messageId, cleanups)) {
                console.log(`[${MODULE_NAME}] Message BEFORE edit:\n${beforeCleanup}`);
                console.log(`[${MODULE_NAME}] Message AFTER edit:\n${chat[messageId].mes}`);
                await saveChatConditional();
            }

            const names = createdCharacters.join(', ');
            if (typeof toastr !== 'undefined') {
                toastr.success(
                    `Added lorebook entries for: ${names}`,
                    `${MODULE_NAME}`,
                    { timeOut: 5000, preventDuplicates: true }
                );
            }

            console.log(`[${MODULE_NAME}] Created entries for: ${names}`);
        }

        // Failed saves leave their blocks in the message for a later retry;
        // make that visible instead of failing silently.
        if (failedBlocks > 0 && processing.canProcess() && typeof toastr !== 'undefined') {
            toastr.warning(
                `Could not save ${failedBlocks} character block(s); they remain in the message.`,
                `${MODULE_NAME}`,
                { timeOut: 6000, preventDuplicates: true }
            );
        }
    } catch (error) {
        console.error(`[${MODULE_NAME}] Error processing message:`, error);
    }
}

/**
 * Splits sibling NPC elements inside one update delimiter block.
 * Keep the single-element and legacy text paths unchanged.
 */
function splitUpdateBlock(block) {
    const content = stripBlockDelimiters(block, settings.updateStartDelimiter, settings.updateEndDelimiter);
    const tokens = /<!--[\s\S]*?-->|<(\/?)(npc_update|npc)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
    const elements = [];
    let opening = null;
    let openingCount = 0;
    let malformed = false;
    let end = 0;
    let remainder = '';
    for (const token of content.matchAll(tokens)) {
        if (!token[2]) continue; // Ignore tags quoted inside HTML comments.
        if (!token[1]) {
            openingCount++;
            if (opening) {
                malformed = true;
                continue;
            }
            if (/\/\s*$/.test(token[3])) {
                remainder += content.slice(end, token.index);
                end = token.index + token[0].length;
                elements.push(content.slice(token.index, end));
            } else {
                opening = { index: token.index, tag: token[2].toLowerCase() };
            }
        } else if (opening && opening.tag === token[2].toLowerCase()) {
            remainder += content.slice(end, opening.index);
            end = token.index + token[0].length;
            elements.push(content.slice(opening.index, end));
            opening = null;
        } else {
            malformed = true;
        }
    }
    remainder += content.slice(end);
    if (openingCount <= 1) {
        const unrecognized = remainder.replace(/<!--[\s\S]*?-->/g, '');
        const malformedTag = openingCount > 0
            && /(?:^|\n)\s*<\/?(?:npc_update|npc)(?=[\s/>]|$)/i.test(unrecognized);
        if (malformed || opening || malformedTag) {
            console.warn(`[${MODULE_NAME}] Cannot safely parse update block; leaving it in the message`);
            return [];
        }
        return [block];
    }
    if (malformed || opening || remainder.trim()) {
        console.warn(`[${MODULE_NAME}] Cannot safely split update block; leaving it in the message`);
        return [];
    }
    return elements.map(content => `${settings.updateStartDelimiter}\n${content}\n${settings.updateEndDelimiter}`);
}

/**
 * Processes a newly received message for character progression updates
 */
async function processUpdates(messageId, processing = createProcessingContext(), worldName = undefined) {
    try {
        if (!processing.canProcess()) {
            console.log(`[${MODULE_NAME}] Paused for this chat, skipping update processing`);
            return;
        }

        const message = chat[messageId];

        if (!message || message.is_user || message.is_system) {
            return;
        }

        const messageContent = message.mes;

        if (!messageContent) {
            return;
        }

        const updateBlocks = detectUpdateBlocks(messageContent);

        if (updateBlocks.length === 0) {
            return;
        }

        // The event path resolves the lorebook once for the whole message;
        // standalone calls resolve it themselves as before.
        const targetWorld = worldName !== undefined ? worldName : await getOrCreateWorldInfoName(processing);

        if (!processing.canProcess()) return;

        if (!targetWorld) {
            console.warn(`[${MODULE_NAME}] Could not get or create World Info for updates`);
            return;
        }

        console.log(`[${MODULE_NAME}] Found ${updateBlocks.length} character progression update(s)`);

        const updatedCharacters = [];
        const cleanups = [];
        let failedCount = 0;

        for (const block of updateBlocks) {
            const parts = splitUpdateBlock(block);
            if (parts.length === 0) {
                failedCount++;
                continue;
            }
            const failedParts = [];
            let saved = 0;
            for (const part of parts) {
                const updateData = parseUpdateBlock(part);

                const success = processing.canProcess() && updateData && await createOrUpdateLorebookEntry(
                    targetWorld,
                    updateData.name,
                    updateData.content,
                    processing
                );

                if (success) {
                    updatedCharacters.push(updateData.name);
                    saved++;
                } else {
                    failedParts.push(part);
                }
            }
            if (saved > 0) {
                cleanups.push({
                    block,
                    replacement: failedParts.length ? failedParts.join('\n') : null,
                    occurrences: updateBlocks.filter(candidate => candidate === block).length,
                });
            }
            failedCount += failedParts.length;
        }

        // A save already sent may finish after pausing; remove only its saved parts.
        if (updatedCharacters.length > 0 && processing.isCurrentChat()) {
            const beforeCleanup = chat[messageId]?.mes;
            if (applyMessageCleanups(messageId, cleanups)) {
                console.log(`[${MODULE_NAME}] Message BEFORE edit:\n${beforeCleanup}`);
                console.log(`[${MODULE_NAME}] Message AFTER edit:\n${chat[messageId].mes}`);
                await saveChatConditional();
            }

            const names = updatedCharacters.join(', ');
            if (typeof toastr !== 'undefined') {
                toastr.success(
                    `Updated lorebook entries for: ${names}`,
                    `${MODULE_NAME}`,
                    { timeOut: 5000, preventDuplicates: true }
                );
            }

            console.log(`[${MODULE_NAME}] Updated entries for: ${names}`);
            // Trigger UI refresh after all updates are done
            updateWorldInfoList();
        }

        // Failed processing leaves the affected blocks for a later retry.
        if (failedCount > 0 && processing.canProcess() && typeof toastr !== 'undefined') {
            toastr.warning(
                `Could not fully process ${failedCount} update block(s); they remain in the message.`,
                `${MODULE_NAME}`,
                { timeOut: 6000, preventDuplicates: true }
            );
        }
    } catch (error) {
        console.error(`[${MODULE_NAME}] Error processing updates:`, error);
    }
}

// Set up event listener
eventSource.on(event_types.MESSAGE_RECEIVED, async (chatId, type) => {
    console.log(`[${MODULE_NAME}] MESSAGE_RECEIVED event: chatId=${chatId}, type=${type}`);
    const message = chatId >= 0 ? chat[chatId] : null;
    if (!message || message.is_user || message.is_system || !message.mes) return;
    const processingKey = `${chatGeneration}:${chatId}`;
    const existing = processingMessages.get(processingKey);
    if (existing) {
        if (existing.content !== message.mes) {
            existing.content = message.mes;
            existing.rerun = true;
            console.log(`[${MODULE_NAME}] Message ${chatId} changed during processing; queueing a rerun`);
        } else {
            console.log(`[${MODULE_NAME}] Message ${chatId} already being processed, skipping duplicate event`);
        }
        return;
    }

    const state = { content: message.mes, rerun: false };
    processingMessages.set(processingKey, state);
    const processing = createProcessingContext();
    try {
        do {
            state.rerun = false;
            const current = chat[chatId];
            if (!current || current.is_user || current.is_system || !current.mes) break;
            state.content = current.mes;
            // Resolve the lorebook only when the message actually contains
            // blocks, and only once for both processing paths.
            const { hadBlocks, worldName } = await resolveWorldNameForContent(current.mes, processing);
            if (hadBlocks && worldName) {
                await processMessage(chatId, processing, worldName);
                await processUpdates(chatId, processing, worldName);
            } else if (hadBlocks) {
                console.warn(`[${MODULE_NAME}] Could not get or create World Info`);
            }
            const latest = chat[chatId];
            if (latest && typeof latest.mes === 'string') state.content = latest.mes;
            if (!processing.canProcess()) break;
        } while (state.rerun);
    } finally {
        if (processingMessages.get(processingKey) === state) {
            processingMessages.delete(processingKey);
        }
    }
});

console.log(`[${MODULE_NAME}] Extension initialized successfully`);

// Export for debugging
if (typeof globalThis !== 'undefined') {
    globalThis.CharacterSaver = {
        MODULE_NAME,
        detectCharacterBlocks,
        parseCharacterBlock,
        getOrCreateWorldInfoName,
        processMessage,
        detectUpdateBlocks,
        parseUpdateBlock,
        findUpdateEntry,
        isPausedForChat,
        setPausedForChat,
        sanitizeWorldName,
        buildActivationKeys,
        getConfiguredLorebookName,
        setConfiguredLorebookName,
        createLorebookFromInput,
        refreshLorebookSelect,
        createOrUpdateLorebookEntry,
        processUpdates,
        resolveWorldNameForContent,
        normalizeForDuplicateCheck,
        isDuplicateContent,
        isDuplicateUpdate,
        isUpdateCommentForCharacter,
        findCharacterStem,
        formatDecisionError,
        getDecisionConnection,
        resolveDecisionEndpoint,
        buildDecisionMessages,
        buildDecisionsPayload,
        truncateStemForPrompt,
        parseDecisionAnswer,
        parseDecisionsResponse,
        postDecisionRequest,
        sendDecisionRequest,
        askDecisionModel,
        testDecisionModel,
        recordRecentEntry,
        deleteRecentEntry,
        setRecentEntryDisabled,
        getRecentEntries,
        renderRecentEntriesRows,
        buildRecentEntriesDocument,
        openHtmlWindow,
        openRecentEntriesWindow,
        recordDecisionLog,
        getDecisionLog,
        clearDecisionLog,
        renderDecisionLogRows,
        buildDecisionLogDocument,
        openDecisionLogWindow,
        activateUpdateEntry,
    };
}
