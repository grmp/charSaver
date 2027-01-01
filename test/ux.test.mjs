import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[\s\S]*?\}\s*from\s*'[^']+';\s*/gm, '');

function setupUx(customSettings = {}, initialWorlds = {}, options = {}) {
    const world = { entries: {} };
    const worlds = { Test: world, ...initialWorlds };
    const calls = { save: 0, chat: 0, settings: 0, metadata: 0, create: 0, delete: 0 };
    const toasts = { success: [], info: [], warning: [], error: [] };
    const handlers = {};
    const elements = new Map();
    const makeElement = id => ({
        id,
        value: '',
        type: 'text',
        checked: false,
        hidden: false,
        disabled: false,
        textContent: '',
        innerHTML: '',
        className: '',
        dataset: {},
        style: {},
        listeners: {},
        classList: { toggle() {}, contains: cls => String(this.className || '').split(/\s+/).includes(cls) },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener(type, handler) { this.listeners[type] = handler; },
    });
    const element = id => {
        if (!elements.has(id)) elements.set(id, makeElement(id));
        return elements.get(id);
    };

    const docStub = {
        querySelector: sel => sel.startsWith('#') ? element(sel.slice(1)) : null,
        getElementById: element,
    };
    if (options.interactiveDom) {
        docStub.createElement = tag => {
            const node = makeElement('');
            node.tagName = tag.toUpperCase();
            node.children = [];
            node._selectors = new Map();
            node.querySelector = sel => node._selectors.get(sel) || null;
            node.querySelectorAll = sel => node._selectors.get(`ALL:${sel}`) || [];
            node.appendChild = child => { node.children.push(child); return child; };
            node.remove = () => {};
            node.select = () => {};
            return node;
        };
        docStub.createTextNode = text => ({ textContent: text });
        docStub.querySelectorAll = () => [];
        docStub.body = { appendChild() {} };
        docStub.execCommand = () => true;
    }

    const context = vm.createContext({
        structuredClone,
        document: docStub,
        navigator: options.clipboard ? { clipboard: options.clipboard } : undefined,
        saveSettingsDebounced() { calls.settings++; },
        console: { log() {}, warn() {}, debug() {}, error() {} },
        toastr: {
            success: (...args) => toasts.success.push(args),
            info: (...args) => toasts.info.push(args),
            warning: (...args) => toasts.warning.push(args),
            error: (...args) => toasts.error.push(args),
        },
        extension_settings: { characterSaver: customSettings },
        POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
        callGenericPopup: async (...args) => { (context.__popupCalls ||= []).push(args); return true; },
        window: {
            open: (...args) => {
                (context.__windowOpens ||= []).push(args);
                if (context.__windowBlocked) return null;
                return context.__fakeWindow || null;
            },
            confirm: options.windowConfirm,
        },
        fetch: async (url, reqOptions) => {
            const responder = context.__fetchResponder;
            if (responder) return responder(url, reqOptions);
            return { ok: true, status: 200, json: async () => ({}) };
        },
        deleteWorldInfoEntry: async (data, uid) => {
            if (!data?.entries || !(uid in data.entries)) return false;
            delete data.entries[uid];
            return true;
        },
        eventSource: { on(type, handler) { handlers[type] = handler; } },
        event_types: { APP_READY: 'app_ready', MESSAGE_RECEIVED: 'message_received', CHAT_CHANGED: 'chat_changed' },
        chat: [],
        chat_metadata: { characterSaverWorld: 'Test', world_info: 'Test' },
        saveMetadata() { calls.metadata++; },
        saveChatConditional: async () => { calls.chat++; },
        updateMessageBlock() {},
        updateWorldInfoList() {},
        world_names: Object.keys(worlds),
        loadWorldInfo: async name => worlds[name] || null,
        saveWorldInfo: async (name, data) => { worlds[name] = data; calls.save++; },
        createNewWorldInfo: async name => {
            worlds[name] = { entries: {} };
            context.world_names.push(name);
            calls.create++;
            return true;
        },
        deleteWorldInfo: async name => {
            delete worlds[name];
            context.world_names = context.world_names.filter(item => item !== name);
            calls.delete++;
            return true;
        },
        createWorldInfoEntry: (_name, data) => {
            const uid = Object.keys(data.entries).length;
            const entry = { uid };
            data.entries[uid] = entry;
            return entry;
        },
        name2: 'Elena',
        characters: [{ name: 'Elena', avatar: 'elena.png' }],
        this_chid: 0,
        METADATA_KEY: 'world_info',
    });

    vm.runInContext(source, context);
    return { context, api: context.globalThis ? context.globalThis.CharacterSaver : context.CharacterSaver, element, toasts, calls, world, worlds, handlers };
}

const wrap = (body, update = false) => update
    ? `<!-- update character start\n${body}\nupdate character end -->`
    : `<!-- new character start\n${body}\nnew character end -->`;

test('renderSettings updates live status badges, retry count, and stem cap label', async () => {
    const env = setupUx({ useDecisionModel: true });
    env.context.chat.push({ mes: wrap('<npc name="Aria">A bard.</npc>') });
    await vm.runInContext('renderSettings()', env.context);

    assert.equal(env.element('char_saver_header_status').textContent, '1 open');
    assert.equal(env.element('char_saver_header_status').hidden, false);
    assert.equal(env.element('char_saver_retry_count').textContent, ' (1)');
    assert.equal(env.element('char_saver_decision_status').textContent, 'Missing setup');
    assert.equal(env.element('char_saver_stem_cap_label').textContent, '400000');

    env.element('char_saver_paused_for_chat').checked = true;
    env.element('char_saver_paused_for_chat').listeners.change();
    assert.equal(env.element('char_saver_header_status').textContent, 'Paused');
});

test('placement controls toggle conditional rows and show inline Outlet warning', async () => {
    const env = setupUx({ characterEntryPosition: 0, updateEntryPosition: 4 });
    await vm.runInContext('renderSettings()', env.context);

    assert.equal(env.element('char_saver_character_role_row').hidden, true);
    assert.equal(env.element('char_saver_character_outlet_row').hidden, true);
    assert.equal(env.element('char_saver_update_role_row').hidden, false);
    assert.equal(env.element('char_saver_update_outlet_row').hidden, true);
    assert.equal(env.element('char_saver_placement_warning').hidden, true);

    env.element('char_saver_character_entry_position').value = '7';
    env.element('char_saver_character_entry_position').listeners.change();
    assert.equal(env.element('char_saver_character_outlet_row').hidden, false);
    assert.equal(env.element('char_saver_placement_warning').hidden, false);
    assert.match(env.element('char_saver_placement_warning').textContent, /Outlet name is empty/);

    env.element('char_saver_character_entry_outlet').value = 'npcs';
    env.element('char_saver_character_entry_outlet').listeners.input();
    assert.equal(env.element('char_saver_placement_warning').hidden, true);
});

test('Create button creates lorebook and declined state can be reset', async () => {
    const env = setupUx();
    delete env.context.chat_metadata.characterSaverWorld;
    delete env.context.chat_metadata.world_info;
    env.context.chat_metadata.characterSaverLorebookDeclined = true;

    await vm.runInContext('renderSettings()', env.context);
    assert.equal(env.element('char_saver_lorebook_declined_notice').hidden, false);
    assert.equal(env.element('char_saver_header_status').textContent, 'Skipped');

    env.element('char_saver_reset_lorebook_decline_button').listeners.click();
    assert.equal(env.context.chat_metadata.characterSaverLorebookDeclined, undefined);
    assert.equal(env.element('char_saver_lorebook_declined_notice').hidden, true);
    assert.equal(env.element('char_saver_header_status').textContent, 'No lorebook');

    env.element('char_saver_new_lorebook_name').value = 'Campaign Book';
    await env.element('char_saver_create_lorebook_button').listeners.click();
    assert.equal(env.context.chat_metadata.characterSaverWorld, 'Campaign Book');
    assert.equal(env.element('char_saver_new_lorebook_name').value, '');
});

test('API key visibility toggle switches password/text input type', async () => {
    const env = setupUx({ decisionConnection: { baseUrl: 'https://api.test/v1', model: 'm', apiKey: 'sk-123' } });
    await vm.runInContext('renderSettings()', env.context);
    const keyInput = env.element('char_saver_decision_api_key');
    keyInput.type = 'password';
    const toggle = env.element('char_saver_toggle_api_key_button');
    toggle.listeners.click();
    assert.equal(keyInput.type, 'text');
    toggle.listeners.click();
    assert.equal(keyInput.type, 'password');
});

test('prompt templates use configured delimiters and copy to clipboard', async () => {
    const copied = [];
    const env = setupUx(
        { startDelimiter: '[[NEW', endDelimiter: 'END_NEW]]', updateStartDelimiter: '[[UPD', updateEndDelimiter: 'END_UPD]]' },
        {},
        { clipboard: { writeText: async text => copied.push(text) } }
    );
    const classic = env.api.buildPromptTemplate('classic');
    const contract = env.api.buildPromptTemplate('contract');
    assert.ok(classic.includes('[[NEW') && classic.includes('END_UPD]]'));
    assert.ok(contract.includes('<npc_update') && contract.includes('[[UPD'));

    await env.api.copyPromptTemplate('contract');
    assert.equal(copied.length, 1);
    assert.equal(copied[0], contract);
    assert.match(env.toasts.success[0][0], /Copied XML \/ contract prompt/);
});

test('history filtering, reason badges, full content, and same-window delete confirm work', async () => {
    const env = setupUx({
        retryableUpdateEntries: { [JSON.stringify(['Test', '1'])]: { identity: 'id-1' } },
        decisionLog: [{
            timestamp: Date.now(),
            kind: 'update',
            characterName: 'Bob',
            update: 'Line 1\nLine 2',
            confirmed: false,
            noul: 0.2,
        }],
    });
    env.api.recordRecentEntry({ worldName: 'Test', uid: 2, kind: 'character', characterName: 'Alice', comment: 'Character: Alice', preview: 'Tall', content: 'Line A\nLine B', disabled: false });
    env.api.recordRecentEntry({ worldName: 'Test', uid: 1, kind: 'update', characterName: 'Bob', comment: 'Update Bob #1', preview: 'Line 1 Line 2', content: 'Line 1\nLine 2', disabled: true });

    const filtered = env.api.filterRecentEntries(env.api.getRecentEntries(), { query: 'bob', kind: 'update', status: 'deactivated' });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].entry.characterName, 'Bob');

    assert.equal(env.api.getRecentEntryReasonInfo({ worldName: 'Test', uid: 1, characterName: 'Bob', disabled: true, content: 'Line 1\nLine 2' }).label, 'Retry pending');
    assert.equal(env.api.getRecentEntryReasonInfo({ worldName: 'Test', uid: 9, characterName: 'Bob', disabled: true, content: 'Line 1\nLine 2' }).label, 'Rejected by AI (0.2)');
    assert.equal(env.api.getRecentEntryReasonInfo({ worldName: 'Test', uid: 99, characterName: 'Zoe', disabled: true, content: 'Other' }).label, 'Manual');

    const rowsHtml = env.api.renderRecentEntriesRows(env.api.getRecentEntries());
    assert.ok(rowsHtml.includes('Full saved text'));
    assert.ok(rowsHtml.includes('Line 1\nLine 2'));
    assert.ok(rowsHtml.includes('Delete (Undo)'));

    let confirmedInWindow = 0;
    const fakeBtn = {
        dataset: { index: '0' },
        classList: { contains: cls => cls === 'char-saver-recent-delete' },
        listeners: {},
        addEventListener(type, fn) { this.listeners[type] = fn; },
    };
    env.context.__fakeWindow = {
        confirm: () => { confirmedInWindow++; return false; },
        document: {
            written: '',
            open() { this.written = ''; },
            write(html) { this.written += html; },
            close() {},
            querySelector: () => null,
            querySelectorAll: () => [fakeBtn],
        },
        focus() {},
    };
    env.api.openRecentEntriesWindow();
    await fakeBtn.listeners.click();
    assert.equal(confirmedInWindow, 1);
    assert.equal(env.context.__popupCalls, undefined, 'must confirm inside the standalone window, not background popup');
});

test('decision log filters, summary text, and clear confirmation work', () => {
    const env = setupUx({ decisionNoulThreshold: 0.6 });
    env.api.recordDecisionLog({ timestamp: Date.now(), characterName: 'Alice', confirmed: true, noul: 0.8 });
    env.api.recordDecisionLog({ timestamp: Date.now(), characterName: 'Bob', confirmed: false, noul: 0.3 });
    env.api.recordDecisionLog({ timestamp: Date.now(), characterName: 'Cara', confirmed: false, error: 'Timeout' });

    assert.equal(env.api.filterDecisionLogEntries(env.api.getDecisionLog(), { outcome: 'confirmed' }).length, 1);
    assert.equal(env.api.filterDecisionLogEntries(env.api.getDecisionLog(), { outcome: 'rejected' }).length, 1);
    assert.equal(env.api.filterDecisionLogEntries(env.api.getDecisionLog(), { outcome: 'error' }).length, 1);
    assert.match(env.api.decisionSummaryText({ confirmed: true, noul: 0.8 }), /Passed \(score 0.8 ≥ threshold 0.6\)/);
    assert.match(env.api.decisionSummaryText({ confirmed: false, noul: 0.3 }), /Rejected \(score 0.3 < threshold 0.6\)/);

    const clearBtn = { listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } };
    let clearedConfirm = 0;
    env.context.__fakeWindow = {
        confirm: () => { clearedConfirm++; return true; },
        document: {
            written: '',
            open() { this.written = ''; },
            write(html) { this.written += html; },
            close() {},
            getElementById: id => id === 'char-saver-clear-decision-log' ? clearBtn : null,
            querySelector: () => null,
        },
        focus() {},
    };
    env.api.openDecisionLogWindow();
    clearBtn.listeners.click();
    assert.equal(clearedConfirm, 1);
    assert.equal(env.api.getDecisionLog().length, 0);
});

test('decision rejection and partial contract filtering show clear user toasts', async () => {
    const env = setupUx({
        useDecisionModel: true,
        decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk' },
    });
    env.context.__fetchResponder = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ answers: { on_character: { noul: 0.1 }, adds_new_information: { noul: 0.1 }, consistent_with_stem: { noul: 0.1 } } }),
    });
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Already known.</npc_update>', true) });
    await env.api.processUpdates(0);
    assert.ok(env.toasts.info.some(([msg]) => /rejected update for Alice/.test(msg)));

    const env2 = setupUx({
        decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk' },
    });
    env2.context.__fetchResponder = async (url, options) => ({
        ok: true,
        status: 200,
        json: async () => ({ answers: Object.fromEntries(Object.keys(JSON.parse(options.body).questions)
            .map(id => [id, { noul: id.startsWith('candidate_0_') ? 0.9 : 0.1 }])) }),
    });
    env2.context.chat.push({ mes: wrap('<npc_update name="Bob" timestamp="2026-05-01T12:00">\n- Trait= Calm\n- Goals= Explore the coast\n</npc_update>', true) });
    await env2.api.processUpdates(0);
    assert.ok(env2.toasts.success.some(([msg]) => /Bob \(1\/2 facts\)/.test(msg)));
});

test('decorateChatBlocks folds open blocks visually without mutating message text', () => {
    const env = setupUx({ collapseBlocksInChat: true }, {}, { interactiveDom: true });
    const raw = wrap('<npc_update name="Alice">New trait.</npc_update>', true);
    const originalMes = `Story text.\n${raw}`;
    env.context.chat.push({ mes: originalMes });

    const textEl = { innerHTML: originalMes, querySelectorAll: () => [] };
    const mesNode = { getAttribute: attr => attr === 'mesid' ? '0' : null, querySelector: sel => sel === '.mes_text' ? textEl : null };
    env.context.document.querySelectorAll = sel => sel === '.mes' ? [mesNode] : [];

    env.api.decorateChatBlocks();
    assert.ok(textEl.innerHTML.includes('char_saver_inline_block'));
    assert.ok(textEl.innerHTML.includes('Update: Alice'));
    assert.equal(env.context.chat[0].mes, originalMes, 'raw message text must never be mutated');
});

test('interactive lorebook popup lets user select an existing lorebook', async () => {
    const env = setupUx({}, { Campaign: { entries: {} } }, { interactiveDom: true });
    delete env.context.chat_metadata.characterSaverWorld;
    delete env.context.chat_metadata.world_info;
    env.context.callGenericPopup = async wrapper => {
        wrapper._selectors.set('#char_saver_popup_existing_lorebook', { value: 'Campaign' });
        return true;
    };
    const chosen = await env.api.getOrCreateWorldInfoName();
    assert.equal(chosen, 'Campaign');
    assert.equal(env.context.chat_metadata.characterSaverWorld, 'Campaign');
    assert.equal(env.calls.create, 0);
});
