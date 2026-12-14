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

    // Character update settings
    updateStartDelimiter: '<!-- update character start',
    updateEndDelimiter: 'update character end -->',
    separateUpdateEntries: false,
    updateEntryCounters: [],

    // Lorebook settings
    lorebookScope: 'chat',
    characterLorebooks: {},

    // Decision model: a connection profile's LLM decides whether an update is a
    // relevant extension of the existing character. Update entries are saved
    // deactivated and only activated when the decision model confirms.
    useDecisionModel: false,
    decisionProfileId: '', // Empty: use the currently selected connection profile
    decisionMaxTokens: 512,
    // 'auto' detects the Decisions/System One API from the profile's base URL
    // (suffix /decisions or /systemone); 'chat' uses chat completions.
    decisionApiMode: 'auto',
    // Minimum "noul" probability (0..1) of the Decisions/System One answer to
    // count as confirmation.
    decisionNoulThreshold: 0.5,

    // Log of the most recently captured entries (shown via the menu entry)
    recentEntries: [],
};

// Current settings (will be loaded from extension_settings)
let settings = { ...defaultSettings };

// Serialize all entry writes to a lorebook, including character creation.
const worldWriteQueues = new Map();

// Message ids currently being processed, guarding against duplicate events.
const processingMessageIds = new Set();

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
    getRequestHeaders,
} from '../../../../script.js';

import {
    findSecret,
    SECRET_KEYS,
} from '../../../../scripts/secrets.js';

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
    getContext,
} from '../../../../scripts/extensions.js';

import {
    callGenericPopup,
    POPUP_TYPE,
} from '../../../../scripts/popup.js';

console.log(`[${MODULE_NAME}] All imports successful`);

/**
 * Loads settings from extension_settings
 */
function loadSettings() {
    if (extension_settings && extension_settings.characterSaver) {
        settings = { ...defaultSettings, ...extension_settings.characterSaver };
        console.log(`[${MODULE_NAME}] Settings loaded:`, settings);
    } else {
        settings = { ...defaultSettings };
        console.log(`[${MODULE_NAME}] Using default settings:`, settings);
    }
}

/**
 * Saves current settings to extension_settings
 */
function saveSettings() {
    if (extension_settings) {
        extension_settings.characterSaver = { ...settings };
        saveSettingsDebounced();
        console.log(`[${MODULE_NAME}] Settings saved:`, settings);
    }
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
    container.innerHTML = `
<div class="character_saver_settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>Character Saver</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="marginBot5">
                <label class="checkbox_label" for="char_saver_paused_for_chat">
                    <input id="char_saver_paused_for_chat" type="checkbox">
                    <span>Pause for this Chat</span>
                </label>
                <small>Stops new and pending processing in this chat. Unsaved delimiter blocks stay in the messages. A save already in progress may finish.</small>
            </div>

            <hr class="sysHR">

            <div class="marginBot5">
                <label>Lorebook</label>
                <div class="marginBot5">
                    <label for="char_saver_lorebook_scope">Lorebook Setting valid for</label>
                    <select id="char_saver_lorebook_scope" class="text_pole">
                        <option value="chat">This Chat</option>
                        <option value="character">This Character</option>
                    </select>
                    <small>"This Chat": the lorebook setting applies to the current chat only. "This Character": the setting applies to all chats of the current character.</small>
                </div>
                <div class="marginBot5">
                    <label for="char_saver_lorebook_select">Lorebook</label>
                    <select id="char_saver_lorebook_select" class="text_pole"></select>
                    <small>Select the lorebook where characters are saved. "(not set)" asks before creating a new lorebook when a character is introduced.</small>
                </div>
                <div class="marginBot5">
                    <label for="char_saver_new_lorebook_name">Create New Lorebook</label>
                    <input id="char_saver_new_lorebook_name" class="text_pole" type="text" placeholder="My Lorebook">
                    <small>Creates a new lorebook with this name and selects it. Names must not contain ":".</small>
                </div>
            </div>

            <hr class="sysHR">

            <div class="marginBot5">
                <label>Character Creation</label>
                <div class="marginBot5">
                    <label for="char_saver_start_delimiter">Start Delimiter</label>
                    <input id="char_saver_start_delimiter" class="text_pole" type="text" placeholder="<!-- new character start">
                    <small>Text that marks the beginning of a character introduction block</small>
                </div>
                <div class="marginBot5">
                    <label for="char_saver_end_delimiter">End Delimiter</label>
                    <input id="char_saver_end_delimiter" class="text_pole" type="text" placeholder="new character end -->">
                    <small>Text that marks the end of a character introduction block</small>
                </div>
            </div>

            <hr class="sysHR">

            <div class="marginBot5">
                <label>Character Updates</label>
                <div class="marginBot5">
                    <label class="checkbox_label" for="char_saver_separate_update_entries">
                        <input id="char_saver_separate_update_entries" type="checkbox">
                        <span>Save each update as a separate entry</span>
                    </label>
                    <small>Off: append to "Update for [Name]". On: create "Update [Name] #1", "Update [Name] #2", etc. Numbers increase per character and lorebook, even after deleting entries.</small>
                </div>
                <div class="marginBot5">
                    <label for="char_saver_update_start_delimiter">Start Delimiter</label>
                    <input id="char_saver_update_start_delimiter" class="text_pole" type="text" placeholder="<!-- update character start">
                    <small>Text that marks the beginning of a character progression block</small>
                </div>
                <div class="marginBot5">
                    <label for="char_saver_update_end_delimiter">End Delimiter</label>
                    <input id="char_saver_update_end_delimiter" class="text_pole" type="text" placeholder="update character end -->">
                    <small>Text that marks the end of a character progression block</small>
                </div>
            </div>

            <hr class="sysHR">

            <div class="marginBot5">
                <label>Decision Model (Update Activation)</label>
                <div class="marginBot5">
                    <label class="checkbox_label" for="char_saver_use_decision_model">
                        <input id="char_saver_use_decision_model" type="checkbox">
                        <span>Use a decision model for updates</span>
                    </label>
                    <small>When enabled, update entries are saved deactivated and only activated when the decision LLM confirms that the update is a relevant extension of the existing character.</small>
                </div>
                <div class="marginBot5">
                    <label for="char_saver_decision_profile">Connection Profile</label>
                    <select id="char_saver_decision_profile" class="text_pole"></select>
                    <small>Connection profile whose LLM answers the relevance question. "(currently selected profile)" uses the active profile of the Connection Manager.</small>
                </div>
                <div class="marginBot5">
                    <label for="char_saver_decision_api_mode">Decision API Mode</label>
                    <select id="char_saver_decision_api_mode" class="text_pole">
                        <option value="auto">Auto (detect from base URL)</option>
                        <option value="chat">Chat Completions</option>
                        <option value="decisions">Decisions API (/decisions)</option>
                        <option value="systemone">System One API (/systemone)</option>
                    </select>
                    <small>Decision models like Jev (OpenRouter/NanoGPT) are reached via their typed-questions API, not via chat completions (which would append "/chat/completions" and 404). "Auto" detects a base URL ending in /decisions or /systemone.</small>
                </div>
                <div class="marginBot5">
                    <label for="char_saver_decision_noul_threshold">Decisions Threshold (noul)</label>
                    <input id="char_saver_decision_noul_threshold" class="text_pole" type="number" min="0" max="1" step="0.05">
                    <small>Minimum probability (0..1) of the "noul" answer for an update to count as a relevant extension.</small>
                </div>
                <div class="marginBot5">
                    <label for="char_saver_decision_max_tokens">Decision Max Tokens</label>
                    <input id="char_saver_decision_max_tokens" class="text_pole" type="number" min="16" step="16">
                </div>
                <div class="marginBot5">
                    <div id="char_saver_test_decision_model" class="menu_button menu_button_icon">
                        <i class="fa-solid fa-vial"></i>
                        <span>Test decision model</span>
                    </div>
                    <small>Sends a sample relevance question to the configured connection profile and shows the raw answer plus the parsed YES/NO.</small>
                </div>
            </div>

            <hr class="sysHR">

            <div class="marginBot5">
                <label>Recent Entries</label>
                <div id="char_saver_recent_entries_button" class="menu_button menu_button_icon">
                    <i class="fa-solid fa-clock-rotate-left"></i>
                    <span>Show recent entries</span>
                </div>
                <small>Shows the last captured character and update entries. Entries can be deactivated or deleted directly in the lorebook from this list.</small>
                <div id="char_saver_recent_entries" class="marginTop5"></div>
            </div>

            <hr class="sysHR">

            <div class="marginBot5">
                <label>Info</label>
                <p class="margin0">
                    Character Saver automatically creates chat lorebook entries for characters introduced by the AI:
                </p>
                <ul class="margin0">
                    <li><b>Character Creation:</b> Extracts the character name and description, creates a new lorebook entry</li>
                    <li><b>Character Updates:</b> Appends to "Update for [Name]" or creates separate numbered entries, depending on the setting above</li>
                    <li>Delimiter blocks are removed from messages after processing</li>
                </ul>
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
    const decisionProfileInput = document.getElementById('char_saver_decision_profile');
    const decisionApiModeInput = document.getElementById('char_saver_decision_api_mode');
    const decisionNoulThresholdInput = document.getElementById('char_saver_decision_noul_threshold');
    const decisionMaxTokensInput = document.getElementById('char_saver_decision_max_tokens');
    const testDecisionButton = document.getElementById('char_saver_test_decision_model');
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
        separateUpdatesInput.checked = settings.separateUpdateEntries === true;
        separateUpdatesInput.addEventListener('change', () => {
            settings.separateUpdateEntries = separateUpdatesInput.checked;
            saveSettings();
        });
    }

    if (startInput) {
        startInput.value = settings.startDelimiter;
        startInput.addEventListener('input', () => {
            settings.startDelimiter = startInput.value;
            saveSettings();
        });
    }

    if (endInput) {
        endInput.value = settings.endDelimiter;
        endInput.addEventListener('input', () => {
            settings.endDelimiter = endInput.value;
            saveSettings();
        });
    }

    if (updateStartInput) {
        updateStartInput.value = settings.updateStartDelimiter;
        updateStartInput.addEventListener('input', () => {
            settings.updateStartDelimiter = updateStartInput.value;
            saveSettings();
        });
    }

    if (updateEndInput) {
        updateEndInput.value = settings.updateEndDelimiter;
        updateEndInput.addEventListener('input', () => {
            settings.updateEndDelimiter = updateEndInput.value;
            saveSettings();
        });
    }

    if (decisionToggleInput) {
        decisionToggleInput.checked = settings.useDecisionModel === true;
        decisionToggleInput.addEventListener('change', () => {
            settings.useDecisionModel = decisionToggleInput.checked;
            saveSettings();
        });
    }

    if (decisionProfileInput) {
        refreshDecisionProfileSelect(decisionProfileInput);
        decisionProfileInput.addEventListener('change', () => {
            settings.decisionProfileId = decisionProfileInput.value || '';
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

    if (testDecisionButton) {
        testDecisionButton.addEventListener('click', () => {
            testDecisionModel();
        });
    }

    if (recentEntriesButton) {
        recentEntriesButton.addEventListener('click', () => {
            recentEntriesVisible = !recentEntriesVisible;
            renderRecentEntries();
        });
    }

    renderRecentEntries();

    console.log(`[${MODULE_NAME}] Settings UI rendered`);
}

const PAUSE_METADATA_KEY = 'characterSaverPaused';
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
    processingMessageIds.clear();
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
 * Detects all character introduction blocks in a message
 */
function detectCharacterBlocks(messageContent) {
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
        const namePatterns = [
            /\*\*Name:\*\*\s*(.+)/im,           // **Name:** X
            /\*\*Name\*\*:\s*(.+)/im,            // **Name**: X
            /Name\s*:\s*(.+)/im,                 // Name: X
            /^\*\*([^*]+)\*\*\s*$/m,             // **John Doe** (standalone, first line)
            /\*\*([^*]+)\*\*\s*[\r\n]/,          // **John Doe** (followed by newline)
        ];

        let characterName = null;
        let namePatternUsed = null;

        for (const pattern of namePatterns) {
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

        if (!characterName) {
            console.warn(`[${MODULE_NAME}] Empty character name in block`);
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
 * Removes character progression update blocks from a message
 */
function removeUpdateBlocks(messageContent) {
    const regex = new RegExp(
        `\\s*${escapeRegExp(settings.updateStartDelimiter)}[\\s\\S]*?${escapeRegExp(settings.updateEndDelimiter)}\\s*`,
        'gi'
    );

    return messageContent.replace(regex, '').trim();
}

/**
 * Removes character introduction blocks from a message
 */
function removeCharacterBlocks(messageContent) {
    const regex = new RegExp(
        `\\s*${escapeRegExp(START_DELIMITER())}[\\s\\S]*?${escapeRegExp(END_DELIMITER())}\\s*`,
        'gi'
    );

    return messageContent.replace(regex, '').trim();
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

        // Reuse the same namePatterns from parseCharacterBlock for consistency
        const namePatterns = [
            /\*\*Name:\*\*\s*(.+)/im,
            /\*\*Name\*\*:\s*(.+)/im,
            /Name\s*:\s*(.+)/im,
            /^\*\*([^*]+)\*\*\s*$/m,
            /\*\*([^*]+)\*\*\s*[\r\n]/,
        ];

        let characterName = null;

        for (const pattern of namePatterns) {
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
    const nativeChanged = syncChatLorebook(worldName);
    if (scope === 'chat' || nativeChanged) saveMetadata();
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

// Whether the recent-entries list is currently shown in the settings menu.
let recentEntriesVisible = false;

/**
 * Normalizes text for word-identical comparison: whitespace runs collapse to
 * single spaces and the ends are trimmed, so formatting-only differences do not
 * hide a duplicate.
 */
function normalizeForDuplicateCheck(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Short single-line preview for the recent-entries list.
 */
function previewText(text, max = 200) {
    return normalizeForDuplicateCheck(text).slice(0, max);
}

/**
 * Returns true when any entry in the lorebook already has word-identical content.
 */
function isDuplicateContent(worldData, content) {
    const normalized = normalizeForDuplicateCheck(content);
    if (!normalized) return false;
    return Object.values(worldData.entries || {})
        .some(entry => normalizeForDuplicateCheck(entry.content) === normalized);
}

/**
 * Matches both update title formats (current and legacy) for a character.
 */
function isUpdateCommentForCharacter(comment, characterName) {
    if (comment === `Update for ${characterName}`) return true;
    const name = escapeRegExp(characterName);
    return new RegExp(`^Update ${name} #[1-9]\\d*$`).test(comment)
        || new RegExp(`^Update #[1-9]\\d* for ${name}$`).test(comment);
}

/**
 * Returns true when the update content is already stored verbatim (word-identical)
 * in an update entry of this character, either as the whole entry (separate mode)
 * or as an appended chunk (append mode).
 */
function isDuplicateUpdate(worldData, characterName, updateContent) {
    const normalized = normalizeForDuplicateCheck(updateContent);
    if (!normalized) return false;
    for (const entry of Object.values(worldData.entries || {})) {
        if (!isUpdateCommentForCharacter(entry.comment || '', characterName)) continue;
        const existing = normalizeForDuplicateCheck(entry.content);
        if (existing && (existing === normalized || existing.includes(normalized))) return true;
    }
    return false;
}

/**
 * Collects the existing character stem: the character entry plus all of its
 * update entries. Used as the reference for the decision model.
 */
function findCharacterStem(worldData, characterName) {
    const parts = [];
    for (const entry of Object.values(worldData.entries || {})) {
        if (entry.comment === `Character: ${characterName}`
            || isUpdateCommentForCharacter(entry.comment || '', characterName)) {
            if (entry.content) parts.push(entry.content);
        }
    }
    return parts.join('\n');
}

/**
 * The connection profile used for decision requests: the configured profile,
 * or the currently selected profile of the Connection Manager.
 */
function getDecisionProfileId() {
    if (settings.decisionProfileId) return settings.decisionProfileId;
    return extension_settings?.connectionManager?.selectedProfile || null;
}

/**
 * The full profile object of the decision profile, when available.
 */
function getDecisionProfile() {
    const profileId = getDecisionProfileId();
    if (!profileId) return null;
    const profiles = extension_settings?.connectionManager?.profiles || [];
    return profiles.find(profile => profile.id === profileId) || null;
}

/**
 * Flattens an error and its `cause` chain into one readable message, e.g.
 * "API request failed: Not Found" (the host wraps request errors with a cause).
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
 * Resolves the host's ConnectionManagerRequestService lazily. The service is
 * reached through the extension context so the extension also loads on
 * SillyTavern versions where the named export of shared.js differs; a missing
 * service yields a clear error instead of a module-load failure.
 */
function getConnectionManagerRequestService() {
    try {
        const service = typeof getContext === 'function'
            ? getContext()?.ConnectionManagerRequestService
            : null;
        if (service) return service;
    } catch (error) {
        console.warn(`[${MODULE_NAME}] Could not resolve ConnectionManagerRequestService from context:`, error);
    }
    if (typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function') {
        return SillyTavern.getContext()?.ConnectionManagerRequestService ?? null;
    }
    return null;
}

/**
 * Builds the decision question messages (system + user) for a character.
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
        'Is the proposed update a relevant extension of the existing character, i.e. new and non-redundant information about this character? Answer only with YES or NO.',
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
 * Resolves how the decision request is sent for a profile:
 * - 'systemone' / 'decisions': call the Decisions/System One API directly
 *   (POST {base}/systemone or /decisions with typed questions + state), as
 *   used by decision models like Jev on OpenRouter or NanoGPT. A base URL
 *   that already ends in /systemone or /decisions is used as the endpoint.
 * - 'chat': chat completions via the host's ConnectionManagerRequestService.
 * 'auto' picks the Decisions API when the URL suffix says so, else chat.
 */
function resolveDecisionEndpoint(profile) {
    const url = String(profile?.['api-url'] || '').replace(/\/+$/, '');
    const modeSetting = settings.decisionApiMode || 'auto';
    if (!url) return { mode: 'chat', url: null };
    if (/\/systemone$/i.test(url)) return { mode: 'systemone', url };
    if (/\/decisions$/i.test(url)) return { mode: 'decisions', url };
    if (modeSetting === 'decisions' || modeSetting === 'systemone') {
        return { mode: modeSetting, url: `${url}/${modeSetting}` };
    }
    return { mode: 'chat', url: null };
}

/**
 * Builds the typed-question payload for the Decisions/System One APIs.
 * The question is a "noul": the probability that the statement is true.
 * System One takes `state` as an object, Decisions as a string.
 */
function buildDecisionsPayload(profile, mode, characterName, existingStem, updateContent) {
    const question = {
        type: 'noul',
        instructions: 'Is the proposed update a relevant extension of the existing character, i.e. new and non-redundant information about this character?',
    };
    if (mode === 'systemone') {
        question.criteria = {
            false: 'The update is redundant, off-character, or adds nothing new about the character.',
            true: 'The update is a relevant extension of the existing character.',
        };
    }
    const payload = {
        questions: { relevant_update: question },
        state: mode === 'systemone'
            ? {
                character: characterName,
                existing_stem: existingStem || '(none)',
                proposed_update: updateContent,
            }
            : [
                `Character: ${characterName}`,
                '',
                'Existing character (stem):',
                existingStem || '(none)',
                '',
                'Proposed update:',
                updateContent,
            ].join('\n'),
    };
    if (profile?.model) payload.model = profile.model;
    return payload;
}

/**
 * Parses a Decisions/System One response: answers.<question>.noul is the
 * probability that the statement holds; confirmed at or above the threshold.
 */
function parseDecisionsResponse(json) {
    const answer = json?.answers?.relevant_update;
    const noul = typeof answer?.noul === 'number' ? answer.noul : null;
    const threshold = typeof settings.decisionNoulThreshold === 'number'
        && settings.decisionNoulThreshold >= 0 && settings.decisionNoulThreshold <= 1
        ? settings.decisionNoulThreshold : 0.5;
    return {
        raw: JSON.stringify(json ?? null),
        noul,
        confirmed: noul !== null && noul >= threshold,
    };
}

/**
 * Reads the profile's API key via the host secret store. The server only
 * exposes key values when allowKeysExposure is enabled; otherwise null.
 */
async function findProfileSecretValue(profile) {
    const secretId = profile?.['secret-id'];
    if (!secretId) return null;
    for (const key of Object.values(SECRET_KEYS)) {
        const value = await findSecret(key, secretId);
        if (value) return value;
    }
    return null;
}

/**
 * Calls a Decisions/System One endpoint directly (decision models like Jev
 * are not reachable through the chat-completions route, which always appends
 * /chat/completions to the base URL).
 */
async function sendDecisionsRequest(endpoint, profile, characterName, existingStem, updateContent) {
    const apiKey = await findProfileSecretValue(profile);
    const headers = {
        'Content-Type': 'application/json',
        ...getRequestHeaders({ omitContentType: true }),
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildDecisionsPayload(profile, endpoint.mode, characterName, existingStem, updateContent)),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) {
        const message = String(json?.error?.message || `HTTP ${response.status}`);
        const authHint = (response.status === 401 || response.status === 403)
            ? ' (the API key could not be read client-side; enable allowKeysExposure in config.yaml or use chat mode)'
            : '';
        throw new Error(`${message}${authHint}`);
    }
    return { endpoint, ...parseDecisionsResponse(json) };
}

/**
 * Sends one decision request through the given profile and returns the raw
 * answer plus the parsed decision. Shared by the update gating and the
 * manual test hook.
 */
async function sendDecisionRequest(service, profileId, characterName, existingStem, updateContent) {
    const profile = getDecisionProfile();
    const endpoint = resolveDecisionEndpoint(profile);
    if (endpoint.mode !== 'chat') {
        return { profileId, mode: endpoint.mode, url: endpoint.url,
            ...await sendDecisionsRequest(endpoint, profile, characterName, existingStem, updateContent) };
    }

    const maxTokens = Number.isSafeInteger(settings.decisionMaxTokens) && settings.decisionMaxTokens > 0
        ? settings.decisionMaxTokens : 512;
    const messages = buildDecisionMessages(characterName, existingStem, updateContent);
    // constructPrompt converts the messages to a plain string for text
    // completion APIs and returns them unchanged for chat completion APIs.
    const prompt = typeof service.constructPrompt === 'function'
        ? service.constructPrompt(messages, profileId)
        : messages;
    const response = await service.sendRequest(
        profileId,
        prompt,
        maxTokens,
        { stream: false, extractData: true, includePreset: true, includeInstruct: false },
    );
    const raw = response && typeof response === 'object' && 'content' in response
        ? String(response.content ?? '') : String(response ?? '');
    return { profileId, mode: 'chat', raw, confirmed: parseDecisionAnswer(raw) };
}

/**
 * Asks the decision LLM whether the update is a relevant extension of the
 * existing character stem. Only an explicit YES confirms; errors and missing
 * profiles count as "not confirmed".
 */
async function askDecisionModel(characterName, existingStem, updateContent) {
    const profileId = getDecisionProfileId();
    if (!profileId) {
        console.warn(`[${MODULE_NAME}] Decision model enabled but no connection profile is selected`);
        if (typeof toastr !== 'undefined') {
            toastr.warning('Decision model is enabled but no connection profile is selected. The update entry stays deactivated.', MODULE_NAME);
        }
        return false;
    }
    const service = getConnectionManagerRequestService();
    if (!service) {
        console.error(`[${MODULE_NAME}] ConnectionManagerRequestService is not available (Connection Manager missing or unsupported SillyTavern version)`);
        if (typeof toastr !== 'undefined') {
            toastr.error('The decision model is unavailable: Connection Manager request service not found. The update entry stays deactivated.', MODULE_NAME);
        }
        return false;
    }

    try {
        const { raw, confirmed } = await sendDecisionRequest(service, profileId, characterName, existingStem, updateContent);
        console.log(`[${MODULE_NAME}] Decision model '${profileId}' for '${characterName}': ${confirmed ? 'YES' : 'NO'} (raw: ${raw.slice(0, 120)})`);
        return confirmed;
    } catch (error) {
        const message = formatDecisionError(error);
        console.error(`[${MODULE_NAME}] Decision model request failed: ${message}`, error);
        if (typeof toastr !== 'undefined') {
            toastr.warning(`The decision model request failed (${message}). The update entry stays deactivated.`, MODULE_NAME);
        }
        return false;
    }
}

// Shown when a decision request fails, to make profile misconfiguration
// (wrong base URL, model id, API key) obvious from the test button.
const DECISION_ERROR_HINT = 'Check the profile\'s API, Base URL, API key and Model ID. '
    + 'Chat-completion endpoints get "/chat/completions" appended automatically by SillyTavern. '
    + 'Decision models (e.g. Jev/System One, Decisions API on OpenRouter/NanoGPT) are called directly at '
    + '"/api/v1/systemone" or "/api/v1/decisions" — set the profile Base URL to the API root '
    + '(e.g. https://openrouter.ai/api/v1) or to the endpoint itself, and pick the matching API mode. '
    + 'Reading the profile\'s API key client-side may require allowKeysExposure in config.yaml.';

/**
 * Manual test hook for the decision model: sends a sample relevance question
 * to the configured connection profile and shows the raw answer plus the
 * parsed decision. Returns a result object for tests.
 */
async function testDecisionModel() {
    const profileId = getDecisionProfileId();
    const service = getConnectionManagerRequestService();
    const profile = getDecisionProfile();
    const profileInfo = {
        profileId: profileId || null,
        profileName: profile?.name || null,
        model: profile?.model || null,
        api: profile?.api || null,
        apiUrl: profile?.['api-url'] || null,
    };
    if (!profileId || !service) {
        const error = !profileId
            ? 'No connection profile selected (choose one above or in the Connection Manager).'
            : 'Connection Manager request service not available.';
        console.warn(`[${MODULE_NAME}] Decision model test failed: ${error}`);
        if (typeof toastr !== 'undefined') toastr.error(error, MODULE_NAME);
        return { ok: false, error, ...profileInfo };
    }

    const sampleStem = 'Name: Test Dummy\nRole: test subject\nDescription: A sample character used only to test the decision model.';
    const sampleUpdate = '<npc_update name="Test Dummy">Test Dummy learns a completely new skill.</npc_update>';

    const endpoint = resolveDecisionEndpoint(profile);
    const profileLine = `<p><b>Profile:</b> ${escapeHtml(profile?.name || String(profileId))} (${escapeHtml(String(profileId))})`
        + `${profile?.model ? ` — <b>Model:</b> ${escapeHtml(String(profile.model))}` : ''}`
        + `${profile?.api ? ` — <b>API:</b> ${escapeHtml(String(profile.api))}` : ''}`
        + `${profile?.['api-url'] ? ` — <b>Base URL:</b> ${escapeHtml(String(profile['api-url']))}` : ''}</p>`
        + `<p><b>Mode:</b> ${escapeHtml(endpoint.mode)}${endpoint.url ? ` — <b>Endpoint:</b> ${escapeHtml(endpoint.url)}` : ''}</p>`;

    try {
        const result = await sendDecisionRequest(service, profileId, 'Test Dummy', sampleStem, sampleUpdate);
        console.log(`[${MODULE_NAME}] Decision model test on '${profileId}' (${result.mode}): ${result.confirmed ? 'YES' : 'NO'} (raw: ${result.raw.slice(0, 200)})`);
        if (typeof toastr !== 'undefined') {
            toastr.info(`Decision model '${profile?.name || profileId}' answered ${result.confirmed ? 'YES' : 'NO'}.`, MODULE_NAME, { timeOut: 8000 });
        }
        await callGenericPopup(
            `<h3>Decision model test</h3>`
            + profileLine
            + `<p><b>Parsed answer:</b> ${result.confirmed ? 'YES (would activate an update entry)' : 'NO (entry would stay deactivated)'}`
            + (typeof result.noul === 'number' ? ` — noul ${result.noul}` : '') + `</p>`
            + `<p><b>Raw response:</b></p><pre style="white-space:pre-wrap;max-height:200px;overflow:auto">${escapeHtml(result.raw)}</pre>`,
            POPUP_TYPE.TEXT,
            '',
            { wide: true, large: true, okButton: 'Close' }
        );
        return { ok: true, ...profileInfo, mode: result.mode, url: result.url || null, raw: result.raw, noul: result.noul ?? null, confirmed: result.confirmed };
    } catch (error) {
        const message = formatDecisionError(error);
        console.error(`[${MODULE_NAME}] Decision model test request failed: ${message}`, error);
        if (typeof toastr !== 'undefined') toastr.error(`Decision model test failed: ${message}`, MODULE_NAME);
        await callGenericPopup(
            `<h3>Decision model test failed</h3>`
            + profileLine
            + `<p><b>Error:</b></p><pre style="white-space:pre-wrap;max-height:200px;overflow:auto">${escapeHtml(message)}</pre>`
            + `<p><small>${escapeHtml(DECISION_ERROR_HINT)}</small></p>`,
            POPUP_TYPE.TEXT,
            '',
            { wide: true, large: true, okButton: 'Close' }
        );
        return { ok: false, error: message, hint: DECISION_ERROR_HINT, ...profileInfo };
    }
}

/**
 * Records a captured entry in the recent-entries log (newest first, capped).
 */
function recordRecentEntry(entry) {
    if (!Array.isArray(settings.recentEntries)) settings.recentEntries = [];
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
        .find(item => item.worldName === worldName && item.uid === uid);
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
    settings.recentEntries = settings.recentEntries.filter(item => !(item.worldName === worldName && item.uid === uid));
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
 * Populates the decision-profile dropdown with "(currently selected profile)"
 * plus all connection profiles of the Connection Manager.
 */
function refreshDecisionProfileSelect(select) {
    if (!select) return;
    const profiles = extension_settings?.connectionManager?.profiles || [];
    const options = ['<option value="">(currently selected profile)</option>']
        .concat([...profiles].sort((a, b) => String(a.name).localeCompare(String(b.name)))
            .map(profile => `<option value="${escapeHtml(profile.id)}">${escapeHtml(profile.name)}</option>`));
    select.innerHTML = options.join('');
    select.value = settings.decisionProfileId || '';
}

/**
 * Renders the recent-entries list into the settings menu, with per-entry
 * deactivate/activate and delete buttons.
 */
function renderRecentEntries() {
    const container = document.getElementById('char_saver_recent_entries');
    if (!container) return;
    if (!recentEntriesVisible) {
        container.innerHTML = '';
        return;
    }
    const entries = Array.isArray(settings.recentEntries) ? settings.recentEntries : [];
    if (entries.length === 0) {
        container.innerHTML = '<small>No entries captured yet.</small>';
        return;
    }
    container.innerHTML = entries.map((entry, index) => `
<div class="char-saver-recent-entry marginBot5" data-index="${index}">
    <div>
        <b>${escapeHtml(entry.kind === 'update' ? 'Update' : 'Character')}</b>
        ${escapeHtml(entry.characterName || '')} — ${escapeHtml(entry.comment || '')}
        ${entry.disabled ? '<em>(deactivated)</em>' : ''}
    </div>
    <small>${escapeHtml(entry.preview || '')}</small>
    <div>
        <button class="menu_button char-saver-recent-toggle" data-index="${index}">${entry.disabled ? 'Activate' : 'Deactivate'}</button>
        <button class="menu_button char-saver-recent-delete" data-index="${index}">Delete</button>
    </div>
</div>`).join('');

    const buttons = typeof container.querySelectorAll === 'function'
        ? container.querySelectorAll('button[data-index]') : [];
    for (const button of buttons) {
        button.addEventListener('click', async () => {
            const entry = (Array.isArray(settings.recentEntries) ? settings.recentEntries : [])[Number(button.dataset.index)];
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
            renderRecentEntries();
        });
    }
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
        console.log(`[${MODULE_NAME}] User cancelled lorebook creation`);
        return null;
    }

    // Generate a name for the new lorebook using the character name
    const characterName = name2 || 'Chat';
    // Format: YYYY-MM-DD HH:MM (example: 2026-06-02 14:30)
    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    const timeStr = now.toTimeString().slice(0, 5); // HH:MM
    const newWorldName = sanitizeWorldName(`${characterName} Chat Lorebook ${dateStr} ${timeStr}`);
    if (!newWorldName) {
        console.error(`[${MODULE_NAME}] Could not build a valid lorebook name`);
        return null;
    }

    try {
        const created = await createAndSelectLorebook(newWorldName, selection);
        // A completed creation stays selected when paused, while entry writes
        // and delimiter cleanup remain cancelled by the processing context.
        return processing.canProcess() ? created : null;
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
            if (isDuplicateContent(worldData, description)) {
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

            newEntry.key = [characterName];
            newEntry.keysecondary = [];
            newEntry.content = description;
            newEntry.comment = `Character: ${characterName}`;
            newEntry.order = 99;
            newEntry.constant = false;
            newEntry.selective = false;
            newEntry.depth = 4;
            newEntry.probability = 100;
            newEntry.position = 0;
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
 */
async function createOrUpdateLorebookEntry(worldName, characterName, updateContent, processing = createProcessingContext()) {
    const separateUpdates = settings.separateUpdateEntries === true;
    return queueWorldWrite(worldName, async () => {
        try {
            if (!processing.canProcess()) return false;
            console.log(`[${MODULE_NAME}] Creating/updating entry for '${characterName}' in World Info: '${worldName}'`);

            const worldData = structuredClone(await loadWorldInfo(worldName));

            if (!processing.canProcess()) return false;

            if (!worldData) {
                console.error(`[${MODULE_NAME}] Failed to load World Info: ${worldName}`);
                return false;
            }

            // Word-identical updates are not taken over; the block still counts
            // as processed because its content is already stored.
            if (isDuplicateUpdate(worldData, characterName, updateContent)) {
                console.log(`[${MODULE_NAME}] Skipping word-identical update for '${characterName}' (already stored in '${worldName}')`);
                return true;
            }

            const duplicateUpdate = findUpdateEntries(worldData, characterName)
                .find(entry => contentContainsBlock(entry.content, updateContent));
            if (duplicateUpdate) {
                console.log(`[${MODULE_NAME}] Identical update already stored for '${characterName}', skipping`);
                return true;
            }

            const decisionMode = settings.useDecisionModel === true;
            // Capture the stem before this update is written, so the decision
            // question compares against the pre-existing character only.
            const existingStem = decisionMode ? findCharacterStem(worldData, characterName) : '';
            const number = separateUpdates ? nextUpdateNumber(worldData, worldName, characterName) : null;
            const existingEntry = separateUpdates ? null : findUpdateEntry(worldData, characterName);

            let targetEntry;
            if (existingEntry) {
                // Append to existing entry
                existingEntry.constant = false;
                existingEntry.vectorized = true;
                if (decisionMode) existingEntry.disable = true;
                existingEntry.content += '\n' + updateContent;
                targetEntry = existingEntry;
                console.log(`[${MODULE_NAME}] Appended to existing update entry for '${characterName}'`);
            } else {
                // Create new entry
                const newEntry = createWorldInfoEntry(worldName, worldData);
                newEntry.key = [characterName]; // Same trigger as character entries
                newEntry.keysecondary = [];
                newEntry.content = updateContent;
                newEntry.comment = separateUpdates ? `Update ${characterName} #${number}` : `Update for ${characterName}`;
                newEntry.order = 100;
                newEntry.constant = false;
                newEntry.vectorized = true;
                newEntry.selective = false;
                newEntry.depth = 4;
                newEntry.probability = 100;
                newEntry.position = 0;
                if (decisionMode) newEntry.disable = true;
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

            // The decision model gates activation: the update entry stays
            // deactivated unless the LLM confirms it extends the character stem.
            let activated = !decisionMode;
            if (decisionMode && processing.canProcess()) {
                const confirmed = await askDecisionModel(
                    characterName,
                    existingStem,
                    updateContent
                );
                if (confirmed && processing.canProcess()) {
                    const freshData = structuredClone(await loadWorldInfo(worldName));
                    const freshEntry = freshData && separateUpdates
                        ? Object.values(freshData.entries || {}).find(entry => entry.comment === `Update ${characterName} #${number}`)
                        : freshData && findUpdateEntry(freshData, characterName);
                    if (freshEntry) {
                        freshEntry.disable = false;
                        await saveWorldInfo(worldName, freshData, true);
                        activated = true;
                    }
                }
            }

            recordRecentEntry({
                worldName,
                uid: targetEntry.uid,
                kind: 'update',
                characterName,
                comment: targetEntry.comment,
                preview: previewText(updateContent),
                disabled: !activated,
            });

            console.log(`[${MODULE_NAME}] World Info saved successfully for update: ${characterName}`);
            return true;
        } catch (error) {
            console.error(`[${MODULE_NAME}] Error creating/updating lorebook entry:`, error);
            return false;
        }
    });
}

/**
 * Processes a newly received message for character introductions
 */
async function processMessage(messageId, processing = createProcessingContext()) {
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

        const worldName = await getOrCreateWorldInfoName(processing);

        if (!processing.canProcess()) return;

        if (!worldName) {
            console.warn(`[${MODULE_NAME}] Could not get or create World Info`);
            return;
        }

        const characterBlocks = detectCharacterBlocks(messageContent);

        if (characterBlocks.length === 0) {
            return;
        }

        console.log(`[${MODULE_NAME}] Found ${characterBlocks.length} character introduction(s)`);

        const createdCharacters = [];
        let remainingMessage = messageContent;

        for (const block of characterBlocks) {
            if (!processing.canProcess()) break;
            const characterData = parseCharacterBlock(block);

            if (characterData) {
                const success = await createLorebookEntry(
                    worldName,
                    characterData.name,
                    characterData.description,
                    processing
                );

                if (success) {
                    createdCharacters.push(characterData.name);
                    remainingMessage = remainingMessage.replace(new RegExp(`\\s*${escapeRegExp(block)}\\s*`), '').trim();
                }
            }
        }

        // Finish cleanup for completed saves, retaining any unsaved blocks for retry.
        if (createdCharacters.length > 0 && processing.isCurrentChat()) {
            console.log(`[${MODULE_NAME}] Message BEFORE edit:\n${messageContent}`);
            message.mes = remainingMessage;
            console.log(`[${MODULE_NAME}] Message AFTER edit:\n${message.mes}`);
            updateMessageBlock(messageId, message);
            await saveChatConditional();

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
            if (opening || /\/\s*$/.test(token[3])) malformed = true;
            if (!opening) opening = { index: token.index, tag: token[2].toLowerCase() };
        } else if (opening && opening.tag === token[2].toLowerCase()) {
            remainder += content.slice(end, opening.index);
            end = token.index + token[0].length;
            elements.push(content.slice(opening.index, end));
            opening = null;
        } else {
            malformed = true;
        }
    }
    if (openingCount <= 1) return [block];
    remainder += content.slice(end);
    if (malformed || opening || remainder.trim()) {
        console.warn(`[${MODULE_NAME}] Cannot safely split update block; leaving it in the message`);
        return [];
    }
    return elements.map(content => `${settings.updateStartDelimiter}\n${content}\n${settings.updateEndDelimiter}`);
}

/**
 * Processes a newly received message for character progression updates
 */
async function processUpdates(messageId, processing = createProcessingContext()) {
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

        const worldName = await getOrCreateWorldInfoName(processing);

        if (!processing.canProcess()) return;

        if (!worldName) {
            console.warn(`[${MODULE_NAME}] Could not get or create World Info for updates`);
            return;
        }

        const updateBlocks = detectUpdateBlocks(messageContent);

        if (updateBlocks.length === 0) {
            return;
        }

        console.log(`[${MODULE_NAME}] Found ${updateBlocks.length} character progression update(s)`);

        const updatedCharacters = [];
        let remainingMessage = messageContent;

        for (const block of updateBlocks) {
            const parts = splitUpdateBlock(block);
            const failedParts = [];
            let saved = 0;
            for (const part of parts) {
                const updateData = parseUpdateBlock(part);

                const success = processing.canProcess() && updateData && await createOrUpdateLorebookEntry(
                    worldName,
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
                if (failedParts.length) {
                    remainingMessage = remainingMessage.replace(block, () => failedParts.join('\n'));
                } else {
                    remainingMessage = remainingMessage.replace(new RegExp(`\\s*${escapeRegExp(block)}\\s*`), '').trim();
                }
            }
        }

        // A save already sent may finish after pausing; remove only its saved parts.
        if (updatedCharacters.length > 0 && processing.isCurrentChat()) {
            // Remove update blocks from message (same behavior as character creation)
            console.log(`[${MODULE_NAME}] Message BEFORE edit:\n${messageContent}`);
            message.mes = remainingMessage;
            console.log(`[${MODULE_NAME}] Message AFTER edit:\n${message.mes}`);
            updateMessageBlock(messageId, message);
            await saveChatConditional();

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
    } catch (error) {
        console.error(`[${MODULE_NAME}] Error processing updates:`, error);
    }
}

// Set up event listener
eventSource.on(event_types.MESSAGE_RECEIVED, async (chatId, type) => {
    console.log(`[${MODULE_NAME}] MESSAGE_RECEIVED event: chatId=${chatId}, type=${type}`);
    if (chatId >= 0 && chat[chatId] && !chat[chatId].is_user) {
        if (processingMessageIds.has(chatId)) {
            console.log(`[${MODULE_NAME}] Message ${chatId} already being processed, skipping duplicate event`);
            return;
        }
        processingMessageIds.add(chatId);
        try {
            const processing = createProcessingContext();
            await processMessage(chatId, processing);       // Character creation (removes blocks)
            await processUpdates(chatId, processing);        // Character updates (removes blocks)
        } finally {
            processingMessageIds.delete(chatId);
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
        removeUpdateBlocks,
        findUpdateEntry,
        isPausedForChat,
        setPausedForChat,
        sanitizeWorldName,
        getConfiguredLorebookName,
        setConfiguredLorebookName,
        createLorebookFromInput,
        refreshLorebookSelect,
        createOrUpdateLorebookEntry,
        processUpdates,
        normalizeForDuplicateCheck,
        isDuplicateContent,
        isDuplicateUpdate,
        isUpdateCommentForCharacter,
        findCharacterStem,
        getDecisionProfileId,
        getDecisionProfile,
        formatDecisionError,
        getConnectionManagerRequestService,
        resolveDecisionEndpoint,
        buildDecisionMessages,
        buildDecisionsPayload,
        parseDecisionAnswer,
        parseDecisionsResponse,
        sendDecisionRequest,
        sendDecisionsRequest,
        findProfileSecretValue,
        askDecisionModel,
        testDecisionModel,
        recordRecentEntry,
        deleteRecentEntry,
        setRecentEntryDisabled,
        renderRecentEntries,
        refreshDecisionProfileSelect,
    };
}
