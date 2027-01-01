import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// Exercise the real extension with SillyTavern imports replaced by host stubs.
const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[\s\S]*?\}\s*from\s*'[^']+';\s*/gm, '');

function setup(customSettings = {}, initialWorlds = {}) {
    const world = { entries: {} };
    const worlds = { Test: world, ...initialWorlds };
    const calls = { save: 0, chat: 0, settings: 0, metadata: 0, create: 0, delete: 0 };
    const handlers = {};
    const elements = new Map();
    const element = id => {
        if (!elements.has(id)) elements.set(id, { value: '', checked: false, innerHTML: '', dataset: {}, style: {}, listeners: {},
            classList: { toggle() {}, contains: () => false },
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener(type, handler) { this.listeners[type] = handler; } });
        return elements.get(id);
    };
    const context = vm.createContext({
        structuredClone,
        document: { querySelector: element, getElementById: element },
        saveSettingsDebounced() { calls.settings++; },
        console: { log() {}, warn() {}, debug() {}, error() {} },
        extension_settings: {
            characterSaver: customSettings,
            connectionManager: {
                profiles: [{ id: 'p1', name: 'JEV', api: 'custom', model: 'jev-latest', 'api-url': 'https://openrouter.ai/api/v1', 'secret-id': 'sec-1' }],
                selectedProfile: 'p1',
            },
        },
        POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
        callGenericPopup: async (...args) => { (context.__popupCalls ||= []).push(args); return true; },
        window: {
            open: (...args) => {
                (context.__windowOpens ||= []).push(args);
                if (context.__windowBlocked) return null;
                return context.__fakeWindow;
            },
        },
        fetch: async (url, options) => {
            (context.__fetchCalls ||= []).push({ url, options });
            const responder = context.__fetchResponder;
            if (responder) return responder(url, options);
            const body = JSON.parse(options.body);
            if (String(url).endsWith('/chat/completions')) {
                const contractChat = body.messages?.[0]?.content?.startsWith('NPC update contract filter.');
                let answer = context.__decisionAnswer;
                if (contractChat) {
                    const prompt = body.messages[1].content;
                    const marker = 'Candidates (JSON):\n';
                    const start = prompt.indexOf(marker) + marker.length;
                    const end = prompt.indexOf('\n\nReturn only JSON', start);
                    const candidates = JSON.parse(prompt.slice(start, end));
                    const all = JSON.stringify({ accepted: candidates.map(candidate => candidate.id) });
                    if (answer === undefined || answer === 'YES') answer = all;
                    if (answer === 'NO') answer = JSON.stringify({ accepted: [] });
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ choices: [{ message: { content: answer ?? 'NO' } }] }),
                };
            }
            const contractIds = Object.keys(body.questions || {}).filter(key => key.startsWith('candidate_'));
            if (contractIds.length) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ answers: Object.fromEntries(contractIds.map(id => [id, {
                        noul: context.__contractNouls?.[id]
                            ?? (context.__decisionAnswer === 'NO' ? 0.1 : context.__noul ?? 0.9),
                        type: 'noul',
                    }])) }),
                };
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({ answers: {
                    on_character: { noul: context.__noulOnCharacter ?? context.__noul ?? 0.9, type: 'noul' },
                    adds_new_information: { noul: context.__noulNewInfo ?? context.__noul ?? 0.9, type: 'noul' },
                    consistent_with_stem: { noul: context.__noulConsistent ?? context.__noul ?? 0.9, type: 'noul' },
                } }),
            };
        },
        deleteWorldInfoEntry: async (data, uid) => {
            if (!data || !data.entries || !(uid in data.entries)) return false;
            delete data.entries[uid];
            return true;
        },
        eventSource: { on(type, handler) { handlers[type] = handler; } },
        event_types: { APP_READY: 'ready', CHAT_CHANGED: 'chat', MESSAGE_RECEIVED: 'message' },
        chat: [], chat_metadata: { characterSaverWorld: 'Test', world_info: 'Test' }, METADATA_KEY: 'world_info', name2: 'Hero',
        characters: [{ name: 'Hero', avatar: 'Hero.png' }], this_chid: 0,
        world_names: ['Test'],
        loadWorldInfo: async name => worlds[name] || (worlds[name] = { entries: {} }),
        createWorldInfoEntry: (name, data) => {
            const uid = Math.max(-1, ...Object.keys(data.entries).map(Number)) + 1;
            return data.entries[uid] = { uid };
        },
        saveWorldInfo: async (name, data) => { calls.save++; worlds[name].entries = structuredClone(data.entries); },
        createNewWorldInfo: async name => {
            // Native creation returns false for case/accent-insensitive name
            // collisions, rather than throwing or overwriting an existing book.
            if (context.world_names.some(existing => existing.localeCompare(name, undefined, { sensitivity: 'base' }) === 0)) return false;
            calls.create++;
            worlds[name] = { entries: {} };
            context.world_names.push(name);
            await context.updateWorldInfoList();
            return true;
        },
        deleteWorldInfo: async name => {
            calls.delete++;
            delete worlds[name];
            context.world_names = context.world_names.filter(existing => existing !== name);
            return true;
        },
        updateMessageBlock() {},
        saveMetadata: async () => { calls.metadata++; },
        saveChatConditional: async () => { calls.chat++; },
        updateWorldInfoList() {},
    });
    // Fake standalone window: captures written documents, no real buttons.
    const fakeDoc = {
        written: '',
        open() {},
        write(html) { this.written = String(html); },
        close() {},
        querySelectorAll: () => [],
        getElementById: () => null,
    };
    context.__fakeWindow = { document: fakeDoc, focus() {} };
    vm.runInContext(source, context);
    return { api: context.CharacterSaver, context, world: worlds.Test, worlds, calls, element, handlers };
}

function wrap(content, update = false) {
    const kind = update ? 'update' : 'new';
    return `<!-- ${kind} character start\n${content}\n${kind} character end -->`;
}

const testDecisionConnection = { baseUrl: 'https://openrouter.ai/api/v1', model: 'jev-latest', apiKey: 'sk-test-key' };

for (const update of [false, true]) {
    const kind = update ? 'update' : 'character';
    const parse = (api, content) => update
        ? api.parseUpdateBlock(wrap(content, true))
        : api.parseCharacterBlock(wrap(content));
    const body = result => update ? result.content : result.description;

    for (const heading of ['Name: Alice', '**Name:** Alice', '**Name**: Alice', '**Alice**']) {
        test(`${kind}: legacy ${heading}`, () => {
            const { api } = setup();
            const content = `${heading}\nDescription.`;
            const result = parse(api, content);
            assert.equal(result.name, 'Alice');
            assert.equal(body(result), update ? content : 'Description.');
        });
    }

    for (const tag of ['npc', 'npc_update', 'NPC', 'NPC_UPDATE']) {
        for (const attrs of [
            'name="Alice"',
            "name='Alice' role='captain'",
            'role="captain" name="Alice" location="Harbor"',
            '\n role="captain"\n NAME \n = \n "Alice"\n',
            'note="rank > 2" name="Alice"',
            'name="Alice" note="rank > 2"',
            'note="name=\'Wrong\' > 2" data-name="Wrong" name="Alice"',
            'data-name="Wrong" surname="Wrong" name="Alice"',
            'name="  Alice  "',
        ]) {
            test(`${kind}: ${tag} ${attrs}`, () => {
                const { api } = setup();
                const content = `<${tag} ${attrs}>\n  Name: Wrong\n**Wrong**\n<nested>Text &amp; more</nested>\n</${tag}>`;
                const result = parse(api, content);
                assert.equal(result.name, 'Alice');
                assert.equal(body(result), content);
            });
        }
    }

    for (const attrs of ['role="captain"', 'name=""', "name='   '", 'data-name="Wrong"', 'surname="Wrong"', 'note="name=\'Wrong\'"']) {
        test(`${kind}: missing valid name: ${attrs}`, () => {
            const { api } = setup();
            const xml = `<npc ${attrs}>Description.</npc>`;
            assert.equal(parse(api, xml), null);
            const content = `${xml}\nName: Fallback`;
            const result = parse(api, content);
            assert.equal(result.name, 'Fallback');
            assert.equal(body(result), content);
        });
    }

    test(`${kind}: does not match similarly named tags`, () => {
        const { api } = setup();
        assert.equal(parse(api, '<npc_extra name="Wrong">Text</npc_extra>'), null);
    });
}

test('legacy name parsing does not mistake Surname or Username for Name', () => {
    const env = setup();
    for (const parse of [env.api.parseCharacterBlock, env.api.parseUpdateBlock]) {
        const update = parse === env.api.parseUpdateBlock;
        assert.equal(parse(wrap('Surname: Smith\nDescription.', update)), null);
        assert.equal(parse(wrap('Username: alice\nDescription.', update)), null);
        assert.equal(parse(wrap('Character Name: Alice\nDescription.', update)).name, 'Alice');
    }
});

test('processing preserves XML for new entries and appended updates and removes triggered blocks', async () => {
    const { api, context, world, calls } = setup();
    const npc = '<npc role="captain" name="Alice">\n  **Wrong**\n  Description.\n</npc>';
    const second = '<npc name="Bob">Description.</npc>';
    const update = '<npc_update time="1" name="Alice">\n  Name: Wrong\n  Update.\n</npc_update>';
    const next = '<npc_update name="Alice" time="2">Another update.</npc_update>';
    context.chat.push({ mes: `Before\n${wrap(npc)}\n${wrap(second)}\n${wrap(update, true)}\nAfter` });
    await api.processMessage(0);
    await api.processUpdates(0);
    assert.equal(world.entries[0].key[0], 'Alice');
    assert.equal(world.entries[0].content, npc);
    assert.equal(world.entries[1].comment, 'All NPC');
    assert.equal(world.entries[1].order, 98);
    assert.equal(world.entries[1].constant, true);
    assert.equal(world.entries[1].vectorized, false);
    assert.equal(world.entries[1].content, 'Known NPC=\nrole=captain, name=Alice\nname=Bob');
    assert.equal(world.entries[2].content, second);
    assert.equal(world.entries[3].comment, 'Update for Alice');
    assert.equal(world.entries[3].content, update);
    assert.equal(context.chat[0].mes, 'BeforeAfter');

    context.chat.push({ mes: wrap(next, true) });
    await api.processUpdates(1);
    assert.equal(world.entries[3].content, `${update}\n${next}`);
    assert.equal(world.entries[1].content, 'Known NPC=\nrole=captain, name=Alice\nname=Bob');
    assert.equal(Object.keys(world.entries).length, 4);
    assert.equal(context.chat[1].mes, '');
    assert.equal(calls.save, 4);
    assert.equal(calls.chat, 3);
});

test('activation keys are the full name plus every sensible name part', () => {
    const { api } = setup();
    // Spread into this realm: arrays returned from the VM context fail deepEqual's prototype check.
    const keys = name => [...api.buildActivationKeys(name)];
    assert.deepEqual(keys("Kira 'Kiki' Brandt"), ["Kira 'Kiki' Brandt", 'Kira', 'Kiki', 'Brandt']);
    assert.deepEqual(keys('Alice'), ['Alice']);
    assert.deepEqual(keys('  Mary-Jane   Smith '), ['Mary-Jane   Smith', 'Mary-Jane', 'Mary', 'Jane', 'Smith']);
    assert.deepEqual(keys("J. O'Brien, Jr."), ["J. O'Brien, Jr.", "O'Brien", 'Jr']);
    assert.deepEqual(keys('Kira kira KIRA'), ['Kira kira KIRA', 'Kira']);
    assert.deepEqual(keys('Agent 47'), ['Agent 47', 'Agent', '47']);
});

test('character and update entries activate on all name parts', async () => {
    const { api, context, world } = setup({ decisionConnection: testDecisionConnection });
    const name = "Kira 'Kiki' Brandt";
    context.chat.push({ mes: wrap(`<npc name="${name}">Description.</npc>`) });
    await api.processMessage(0);
    const characterEntry = Object.values(world.entries).find(e => e.comment === `Character: ${name}`);
    assert.deepEqual(characterEntry.key, [name, 'Kira', 'Kiki', 'Brandt']);

    const update = `<npc_update name="${name}" timestamp="2025-07-15T07:20">\n- Relationships=\n  - Nick= role=wildcard contestant; trust=tentative\n</npc_update>`;
    context.chat.push({ mes: wrap(update, true) });
    await api.processUpdates(1);
    const updateEntry = Object.values(world.entries).find(e => e.comment === `Update ${name} #1`);
    assert.deepEqual(updateEntry.key, [name, 'Kira', 'Kiki', 'Brandt']);
    assert.equal(context.chat[0].mes, '');
    assert.equal(context.chat[1].mes, '');
});

test('new character and update entries use their complete configured placement', async () => {
    const { api, context, world } = setup({
        characterEntryOrder: 12,
        characterEntryDepth: 7,
        characterEntryPosition: 7,
        characterEntryOutletName: 'characters',
        updateEntryOrder: 34,
        updateEntryDepth: 9,
        updateEntryPosition: 4,
        updateEntryRole: 2,
        separateUpdateEntries: true,
    });
    context.chat.push({ mes: wrap('<npc name="Alice">Description.</npc>') });
    await api.processMessage(0);
    context.chat.push({ mes: wrap('<npc_update name="Alice">Update.</npc_update>', true) });
    await api.processUpdates(1);
    const character = Object.values(world.entries).find(entry => entry.comment === 'Character: Alice');
    const update = Object.values(world.entries).find(entry => entry.comment === 'Update Alice #1');
    const allNpc = Object.values(world.entries).find(entry => entry.comment === 'All NPC');
    assert.equal(character.order, 12);
    assert.equal(character.depth, 7);
    assert.equal(character.position, 7);
    assert.equal(character.role, 0);
    assert.equal(character.outletName, 'characters');
    assert.equal(update.order, 34);
    assert.equal(update.depth, 9);
    assert.equal(update.position, 4);
    assert.equal(update.role, 2);
    assert.equal(update.outletName, '');
    assert.equal(allNpc.order, 98);
    assert.equal(allNpc.depth, 4);
    assert.equal(allNpc.position, 0);
});

test('appending an update preserves the existing complete placement', async () => {
    const previous = '<npc_update name="Alice" timestamp="2025-01-01T10:00">Previous.</npc_update>';
    const { api, context, world } = setup({ updateEntryOrder: 120, updateEntryDepth: 9,
        updateEntryPosition: 4, updateEntryRole: 2, updateEntryOutletName: 'new' }, { Test: { entries: {
        0: { uid: 0, comment: 'Update for Alice', content: previous, order: 100, depth: 4,
            position: 1, role: 1, outletName: 'keep', disable: false, key: ['Alice'] },
    } } });
    context.chat.push({ mes: wrap('<npc_update name="Alice" timestamp="2025-01-01T10:01">Next.</npc_update>', true) });
    await api.processUpdates(0);
    assert.equal(world.entries[0].order, 100);
    assert.equal(world.entries[0].depth, 4);
    assert.equal(world.entries[0].position, 1);
    assert.equal(world.entries[0].role, 1);
    assert.equal(world.entries[0].outletName, 'keep');
    assert.match(world.entries[0].content, /Next\./);
});

test('entry placement controls render and save', async () => {
    const env = setup({ characterEntryOrder: 12, characterEntryDepth: 7, characterEntryPosition: 7,
        characterEntryOutletName: 'characters', updateEntryOrder: 34, updateEntryDepth: 9,
        updateEntryPosition: 4, updateEntryRole: 2 });
    await vm.runInContext('renderSettings()', env.context);
    assert.equal(env.element('char_saver_character_entry_order').value, 12);
    assert.equal(env.element('char_saver_character_entry_depth').value, 7);
    assert.equal(env.element('char_saver_character_entry_position').value, 7);
    assert.equal(env.element('char_saver_character_entry_outlet').value, 'characters');
    assert.equal(env.element('char_saver_update_entry_order').value, 34);
    assert.equal(env.element('char_saver_update_entry_depth').value, 9);
    assert.equal(env.element('char_saver_update_entry_position').value, 4);
    assert.equal(env.element('char_saver_update_entry_role').value, 2);
    const input = env.element('char_saver_update_entry_order');
    input.valueAsNumber = 56;
    input.listeners.input();
    assert.equal(env.context.extension_settings.characterSaver.updateEntryOrder, 56);
    input.valueAsNumber = -1;
    input.listeners.input();
    assert.equal(env.context.extension_settings.characterSaver.updateEntryOrder, 56);
    const position = env.element('char_saver_update_entry_position');
    position.value = '1';
    position.listeners.change();
    assert.equal(env.context.extension_settings.characterSaver.updateEntryPosition, 1);
    const role = env.element('char_saver_update_entry_role');
    role.value = '1';
    role.listeners.change();
    assert.equal(env.context.extension_settings.characterSaver.updateEntryRole, 1);
    const outlet = env.element('char_saver_update_entry_outlet');
    outlet.value = 'updates';
    outlet.listeners.input();
    assert.equal(env.context.extension_settings.characterSaver.updateEntryOutletName, 'updates');
});

test('Outlet placement without a name fails without saving or consuming the update', async () => {
    const { api, world, calls } = setup({ updateEntryPosition: 7, updateEntryOutletName: ' ' });
    const result = await api.createOrUpdateLorebookEntry('Test', 'Alice', '<npc_update name="Alice">Update.</npc_update>');
    assert.equal(result, false);
    assert.equal(Object.keys(world.entries).length, 0);
    assert.equal(calls.save, 0);
});

test('All NPC appends every opening-tag attribute and preserves existing entry settings', async () => {
    const { api, context, world, calls } = setup({}, { Test: { entries: {
        0: { uid: 0, comment: 'All NPC', content: 'name=Existing', constant: true, key: ['custom'] },
    } } });
    context.chat.push({ mes: wrap('<npc name="Test" color="#fffff" sex="male">Text</npc>') });
    context.chat.push({ mes: wrap(`<NPC\n role='captain' NAME = "Other" empty="" note="rank > 2; name='Wrong'" data-id="42"/>`) });
    await Promise.all([api.processMessage(0), api.processMessage(1)]);
    assert.equal(world.entries[0].content,
        "Known NPC=\nname=Existing\nname=Test, color=#fffff, sex=male\nrole=captain, NAME=Other, empty=, note=rank > 2; name='Wrong', data-id=42");
    assert.equal(world.entries[0].constant, true);
    assert.deepEqual(world.entries[0].key, ['custom']);
    assert.equal(Object.values(world.entries).filter(entry => entry.comment === 'All NPC').length, 1);
    assert.equal(calls.save, 2);
});

for (const heading of ['Name: Alice', '**Name:** Alice', '**Name**: Alice', '**Alice**']) {
    test(`legacy introduction ${heading} appends only its name to All NPC`, async () => {
        const { api, context, world } = setup();
        const description = 'Description.\nColor: #fffff\nSex: female';
        context.chat.push({ mes: wrap(`${heading}\n${description}`) });
        await api.processMessage(0);
        assert.equal(world.entries[1].content, 'Known NPC=\nname=Alice');
        assert.equal(world.entries[0].content, description);
    });
}

test('failed character save preserves message and registry for retry', async () => {
    const { api, context, world } = setup();
    const original = wrap('<npc name="Test" color="#fffff" sex="male"/>');
    context.chat.push({ mes: original });
    const save = context.saveWorldInfo;
    context.saveWorldInfo = async () => { throw new Error('save'); };
    await api.processMessage(0);
    assert.equal(context.chat[0].mes, original);
    assert.equal(Object.keys(world.entries).length, 0);
    context.saveWorldInfo = save;
    await api.processMessage(0);
    assert.equal(world.entries[1].content, 'Known NPC=\nname=Test, color=#fffff, sex=male');
    assert.equal(context.chat[0].mes, '');
});

test('character cleanup preserves edits made while the save is pending', async () => {
    const env = setup();
    const save = env.context.saveWorldInfo;
    const saveStarted = deferred();
    const finishSave = deferred();
    env.context.saveWorldInfo = async (...args) => {
        saveStarted.resolve();
        await finishSave.promise;
        return save(...args);
    };
    const original = wrap('<npc name="Alice">Description.</npc>');
    env.context.chat.push({ mes: `Before\n${original}` });
    const pending = env.api.processMessage(0);
    await saveStarted.promise;
    env.context.chat[0].mes = `Edited\n${original}`;
    finishSave.resolve();
    await pending;
    assert.equal(env.context.chat[0].mes, 'Edited');
});

test('update cleanup does not overwrite a regeneration during the decision request', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1', model: 'jev-latest', apiKey: 'sk-test-key' } });
    const requestStarted = deferred();
    const answer = deferred();
    env.context.__fetchResponder = () => {
        requestStarted.resolve();
        return answer.promise;
    };
    const original = wrap('<npc_update name="Alice">Learns to fly.</npc_update>', true);
    env.context.chat.push({ mes: original });
    const pending = env.api.processUpdates(0);
    await requestStarted.promise;
    env.context.chat[0].mes = 'Regenerated text';
    answer.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    await pending;
    assert.equal(env.context.chat[0].mes, 'Regenerated text');
    assert.equal(env.calls.chat, 0);
    assert.equal(env.world.entries[0].comment, 'Update Alice #1');
    assert.equal(env.world.entries[0].disable, false);
});

test('cleanup does not remove the wrong occurrence of identical character blocks', async () => {
    const env = setup();
    const save = env.context.saveWorldInfo;
    let attempts = 0;
    env.context.saveWorldInfo = async (...args) => {
        attempts++;
        if (attempts === 1) throw new Error('first save failed');
        return save(...args);
    };
    const block = wrap('<npc name="Alice">Description.</npc>');
    const original = `${block}\n${block}`;
    env.context.chat.push({ mes: original });
    await env.api.processMessage(0);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(Object.values(env.world.entries).filter(e => e.comment === 'Character: Alice').length, 1);

    await env.api.processMessage(0);
    assert.equal(env.context.chat[0].mes, '');
    assert.equal(Object.values(env.world.entries).filter(e => e.comment === 'Character: Alice').length, 1);
});

test('cleanup preserves identical update occurrences until all are processed', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1', model: 'jev-latest', apiKey: 'sk-test-key' } });
    let requests = 0;
    env.context.__fetchResponder = () => {
        requests++;
        if (requests === 1) throw new Error('first decision failed');
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    };
    const block = wrap('<npc_update name="Alice">Same update.</npc_update>', true);
    const original = `${block}\n${block}`;
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(requests, 2);
    assert.equal(env.world.entries[0].disable, false);

    await env.api.processUpdates(0);
    assert.equal(env.context.chat[0].mes, '');
    assert.equal(requests, 2);
    assert.equal(Object.keys(env.world.entries).length, 1);
});

test('standalone XML does not trigger detection, saving, or removal', async () => {
    const { api, context, calls } = setup();
    const content = '<npc name="Alice">Text</npc>\n<npc_update name="Alice">Update</npc_update>';
    assert.equal(api.detectCharacterBlocks(content).length, 0);
    assert.equal(api.detectUpdateBlocks(content).length, 0);
    context.chat.push({ mes: content });
    await api.processMessage(0);
    await api.processUpdates(0);
    assert.equal(context.chat[0].mes, content);
    assert.equal(calls.save, 0);
    assert.equal(calls.chat, 0);
});

test('custom delimiters still control detection and processing', async () => {
    const { api, context, world } = setup({
        startDelimiter: '[new]', endDelimiter: '[/new]',
        updateStartDelimiter: '[update]', updateEndDelimiter: '[/update]',
    });
    const npc = '<npc name="Alice">Text</npc>';
    const update = '<npc_update name="Alice">Update</npc_update>';
    const message = `[new]${npc}[/new][update]${update}[/update]`;
    assert.equal(api.detectCharacterBlocks(message).length, 1);
    assert.equal(api.detectUpdateBlocks(message).length, 1);
    assert.equal(api.detectCharacterBlocks(wrap(npc)).length, 0);
    context.chat.push({ mes: message });
    await api.processMessage(0);
    await api.processUpdates(0);
    assert.equal(world.entries[0].content, npc);
    assert.equal(world.entries[2].content, update);
    assert.equal(context.chat[0].mes, '');
});

async function toggleSeparate(env, checked) {
    await vm.runInContext('renderSettings()', env.context);
    const checkbox = env.element('char_saver_separate_update_entries');
    checkbox.checked = checked;
    checkbox.listeners.change();
}

test('settings checkbox defaults off, persists immediately, and restores on render and reload', async () => {
    const env = setup();
    await vm.runInContext('renderSettings()', env.context);
    assert.equal(env.element('char_saver_separate_update_entries').checked, false);
    await toggleSeparate(env, true);
    assert.equal(env.calls.settings, 1);
    assert.equal(env.context.extension_settings.characterSaver.separateUpdateEntries, true);
    const reloaded = setup(structuredClone(env.context.extension_settings.characterSaver));
    await vm.runInContext('renderSettings()', reloaded.context);
    assert.equal(reloaded.element('char_saver_separate_update_entries').checked, true);
});

test('separate mode creates one entry per block with independent character counters', async () => {
    const env = setup({ separateUpdateEntries: true });
    const updates = ['Name: Alice\nFirst.', 'Name: Alice\nSecond.', 'Name: Bob\nFirst.'];
    env.context.chat.push({ mes: updates.map(text => wrap(text, true)).join('\n') });
    await env.api.processUpdates(0);
    const entries = Object.values(env.world.entries);
    assert.deepEqual(entries.map(entry => entry.comment), ['Update Alice #1', 'Update Alice #2', 'Update Bob #1']);
    assert.deepEqual(entries.map(entry => entry.content), updates);
    for (const entry of entries) {
        assert.equal(entry.constant, false);
        assert.equal(entry.vectorized, true);
        assert.equal(entry.order, 100);
        assert.equal(entry.depth, 4);
        assert.equal(entry.probability, 100);
        assert.equal(entry.position, 0);
        assert.equal(entry.selective, false);
        assert.equal(entry.keysecondary.length, 0);
    }
    assert.equal(entries[0].key[0], 'Alice');
    assert.equal(env.context.chat[0].mes, '');
    assert.equal(env.calls.save, 3);
});

test('concurrent writes use fresh lorebook data and separate lorebook counters', async () => {
    const env = setup({ separateUpdateEntries: true });
    env.context.chat.push({ mes: wrap('Name: Carol\nDescription.') });
    await Promise.all([
        env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'One'),
        env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Two'),
        env.api.createOrUpdateLorebookEntry('Other', 'Alice', 'Other'),
        env.api.processMessage(0),
    ]);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment),
        ['Update Alice #1', 'Update Alice #2', 'Character: Carol', 'All NPC']);
    assert.equal(env.worlds.Other.entries[0].comment, 'Update Alice #1');
});

test('mode changes preserve entries and resume counters after deletion and restart', async () => {
    const env = setup();
    await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Legacy');
    await toggleSeparate(env, true);
    await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'One');
    await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Two');
    delete env.world.entries[2];
    const restarted = setup(structuredClone(env.context.extension_settings.characterSaver), structuredClone(env.worlds));
    await toggleSeparate(restarted, false);
    await restarted.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Appended');
    assert.equal(restarted.world.entries[0].content, 'Legacy\nAppended');
    assert.equal(restarted.world.entries[1].content, 'One');
    await toggleSeparate(restarted, true);
    await restarted.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Three');
    assert.equal(restarted.world.entries[2].comment, 'Update Alice #3');
    assert.equal(restarted.world.entries[2].content, 'Three');
});

test('number selection uses exact names and maximum saved or existing number', async () => {
    const name = 'A.* [test]';
    const env = setup({ separateUpdateEntries: true, updateEntryCounters: [
        { worldName: 'Test', characterName: name, lastNumber: 5 },
    ] });
    for (const [i, comment] of ['Update #8 for A.* [test]', 'Update #99 for A.* [test] extra',
        'Update #80 for a.* [test]', 'Update for A.* [test]', 'Update #invalid for A.* [test]'].entries()) {
        env.world.entries[i] = { uid: i, comment };
    }
    await env.api.createOrUpdateLorebookEntry('Test', name, 'Nine');
    assert.equal(env.world.entries[5].comment, 'Update A.* [test] #9');
    env.world.entries = {};
    await env.api.createOrUpdateLorebookEntry('Test', name, 'Ten');
    assert.equal(env.world.entries[0].comment, 'Update A.* [test] #10');
});

for (const failure of ['load missing', 'load throws', 'save throws']) {
    test(`${failure}: reports failure without advancing counters or changing persisted entries`, async () => {
        const env = setup({ separateUpdateEntries: true });
        const load = env.context.loadWorldInfo;
        const save = env.context.saveWorldInfo;
        if (failure === 'load missing') env.context.loadWorldInfo = async () => null;
        if (failure === 'load throws') env.context.loadWorldInfo = async () => { throw new Error('load'); };
        if (failure === 'save throws') env.context.saveWorldInfo = async () => { throw new Error('save'); };
        assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Failed'), false);
        assert.equal(env.calls.settings, 0);
        assert.equal(Object.keys(env.world.entries).length, 0);
        env.context.chat.push({ mes: wrap('Name: Alice\nFailed', true) });
        const original = env.context.chat[0].mes;
        await env.api.processUpdates(0);
        assert.equal(env.context.chat[0].mes, original);
        assert.equal(env.calls.chat, 0);
        env.context.loadWorldInfo = load;
        env.context.saveWorldInfo = save;
        assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Retry'), true);
        assert.equal(env.world.entries[0].comment, 'Update Alice #1');
    });
}

for (const update of [false, true]) {
    for (const opener of ['', '<!-- ', '<!--\n  ']) {
        test(`closing marker: update=${update}, opener=${JSON.stringify(opener)}`, async () => {
            const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
            const kind = update ? 'update' : 'new';
            const tag = update ? 'npc_update' : 'npc';
            const content = `<${tag} name="Solene" timestamp="2024-07-08T12:19">\n<!-- Keep this comment. -->\n- Behaviour= Bound to Nick's voice-anchor.\n</${tag}>`;
            const block = `<!-- ${kind} character start\n${content}\n${opener}${kind} character end -->`;
            const parse = update ? env.api.parseUpdateBlock : env.api.parseCharacterBlock;
            const parsed = parse(block);
            assert.equal(update ? parsed.content : parsed.description, content);
            env.context.chat.push({ mes: `Before\n${block}\nAfter` });
            await (update ? env.api.processUpdates(0) : env.api.processMessage(0));
            const entry = Object.values(env.world.entries).find(e => e.key?.[0] === 'Solene');
            const expectedContent = update ? content.replace('<!-- Keep this comment. -->\n', '') : content;
            assert.equal(entry.content, expectedContent);
            assert.equal(env.context.chat[0].mes, 'BeforeAfter');
        });
    }
}

test('closing comment cleanup supports append mode and explicit comment delimiters', async () => {
    const env = setup({ updateEndDelimiter: '<!-- update character end -->' });
    const content = '<npc_update name="Solene">Update.</npc_update>';
    const block = `<!-- update character start\n${content}\n<!-- update character end -->`;
    for (let i = 0; i < 2; i++) {
        env.context.chat.push({ mes: block });
        await env.api.processUpdates(i);
    }
    // The identical block is stored only once; a different block still appends.
    assert.equal(env.world.entries[0].content, content);
    const other = '<npc_update name="Solene">Different update.</npc_update>';
    env.context.chat.push({ mes: `<!-- update character start\n${other}\n<!-- update character end -->` });
    await env.api.processUpdates(2);
    assert.equal(env.world.entries[0].content, `${content}\n${other}`);
});

test('custom non-comment delimiters preserve trailing comment openers and inner delimiter text', () => {
    const env = setup({ updateStartDelimiter: '[update]', updateEndDelimiter: '[/update]' });
    const content = '<npc_update name="Solene">Literal [update] text.</npc_update>\n<!--';
    assert.equal(env.api.parseUpdateBlock(`[update]${content}[/update]`).content, content);
});

for (const separateUpdateEntries of [false, true]) {
    test(`multiple NPC updates in one wrapper, separate=${separateUpdateEntries}`, async () => {
        const env = setup({ separateUpdateEntries, decisionConnection: testDecisionConnection });
        const names = ['Stella', 'Tamsin', 'Seraphine', 'Pip', 'Solene', 'Liora', 'Liris'];
        const parts = names.map((name, i) => `<npc_update name="${name}" timestamp="2024-07-08T12:29">\n- Trait= Persistent trait ${i}.\n  </npc_update>`);
        env.context.chat.push({ mes: `Before\n${wrap(parts.join('\n  '), true)}\nAfter` });
        await env.api.processUpdates(0);
        const entries = Object.values(env.world.entries);
        assert.equal(entries.length, 7);
        assert.deepEqual(entries.map(e => e.key[0]), names);
        assert.deepEqual(entries.map(e => e.content), parts);
        assert.deepEqual(entries.map(e => e.comment), names.map(name => `Update ${name} #1`));
        assert.equal(env.context.chat[0].mes, 'BeforeAfter');
    });
}

test('siblings support custom delimiters, mixed tag case, quoted angles and repeated names', async () => {
    const env = setup({ separateUpdateEntries: true, updateStartDelimiter: '[updates]', updateEndDelimiter: '[/updates]' });
    const parts = ['<NPC_UPDATE note="rank > 2" name="Alice"><detail>First</detail></NPC_UPDATE>',
        "<npc name='Alice'>Second <!-- <npc_update name=\"Ignored\"> --> </npc>"];
    env.context.chat.push({ mes: `[updates]${parts.join('\n')}[/updates]` });
    await env.api.processUpdates(0);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.content), parts);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment), ['Update Alice #1', 'Update Alice #2']);
});

test('self-closing NPC update siblings are saved individually', async () => {
    const env = setup({ separateUpdateEntries: true });
    const parts = ['<npc_update name="Alice"/>', '<npc_update name="Bob" role="scout"/>'];
    env.context.chat.push({ mes: wrap(parts.join('\n'), true) });
    await env.api.processUpdates(0);
    assert.deepEqual(Object.values(env.world.entries).map(entry => entry.content), parts);
    assert.deepEqual(Object.values(env.world.entries).map(entry => entry.comment), ['Update Alice #1', 'Update Bob #1']);
    assert.equal(env.context.chat[0].mes, '');
});

test('a malformed single update remains in the message and reports a failure', async () => {
    const env = setup();
    const warnings = [];
    env.context.toastr = { warning: (...args) => warnings.push(args) };
    const original = wrap('<npc_update name="Alice">Unclosed', true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][0], /Could not fully process 1 update block/);
});

test('legacy prose containing a literal NPC tag name remains supported', async () => {
    const env = setup();
    const content = 'Name: Alice\nLiteral <npc syntax is discussed here.';
    env.context.chat.push({ mes: wrap(content, true) });
    await env.api.processUpdates(0);
    assert.equal(env.world.entries[0].content, content);
    assert.equal(env.context.chat[0].mes, '');
});

test('a self-closing tag followed by a malformed NPC tag remains unprocessed', async () => {
    const env = setup();
    const warnings = [];
    env.context.toastr = { warning: (...args) => warnings.push(args) };
    const original = wrap('<npc_update name="Alice"/>\n<npc_update name="Bob"', true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(warnings.length, 1);
});

test('a bare malformed NPC tag after a self-closing element remains unprocessed', async () => {
    const env = setup();
    const warnings = [];
    env.context.toastr = { warning: (...args) => warnings.push(args) };
    const original = wrap('<npc_update name="Alice"/>\n<npc_update broken', true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(warnings.length, 1);
});

test('partial failure keeps only unsaved siblings for retry and preserves other failed blocks', async () => {
    const env = setup({ separateUpdateEntries: true });
    const save = env.context.saveWorldInfo;
    env.context.saveWorldInfo = async (name, data) => {
        if (Object.values(data.entries).some(e => e.key[0] === 'Bob')) throw new Error('save failed');
        await save(name, data);
    };
    const alice = '<npc_update name="Alice">First.</npc_update>';
    const bob = '<npc_update name="Bob">Second.</npc_update>';
    const invalid = wrap('No identifiable character.', true);
    env.context.chat.push({ mes: `${wrap(alice + '\n' + bob, true)}\n${invalid}` });
    await env.api.processUpdates(0);
    assert.equal(Object.keys(env.world.entries).length, 1);
    assert.ok(!env.context.chat[0].mes.includes(alice));
    assert.ok(env.context.chat[0].mes.includes(bob));
    assert.ok(env.context.chat[0].mes.includes(invalid));
    env.context.saveWorldInfo = save;
    await env.api.processUpdates(0);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment), ['Update Alice #1', 'Update Bob #1']);
    assert.equal(env.context.chat[0].mes, invalid);
});

for (const content of [
    '<npc_update name="Alice">One.</npc_update><npc_update name="Bob">Unclosed',
    '<npc_update name="Alice">One.<npc_update name="Bob">Nested.</npc_update></npc_update>',
    '<npc_update name="Alice">One.</npc_update>Unassigned text<npc_update name="Bob">Two.</npc_update>',
]) {
    test(`ambiguous sibling group remains unchanged: ${content}`, async () => {
        const env = setup();
        const original = wrap(content, true);
        env.context.chat.push({ mes: original });
        await env.api.processUpdates(0);
        assert.equal(env.calls.save, 0);
        assert.equal(env.context.chat[0].mes, original);
    });
}

test('numbering continues from both title formats and matches the entire character name', async () => {
    const env = setup({ separateUpdateEntries: true });
    const name = 'Alice #2';
    const comments = ['Update #7 for Alice #2', 'Update Alice #2 #9',
        'Update Alice #2 extra #80', 'Update alice #2 #90', 'Update Alice #99'];
    comments.forEach((comment, uid) => { env.world.entries[uid] = { uid, comment }; });
    await env.api.createOrUpdateLorebookEntry('Test', name, 'Next');
    assert.equal(env.world.entries[5].comment, 'Update Alice #2 #10');
    assert.deepEqual(Object.values(env.world.entries).slice(0, 5).map(e => e.comment), comments);
});

test('outer delimiters determine creation or update regardless of the NPC tag', async () => {
    const env = setup({ separateUpdateEntries: true });
    const content = '<npc_update name="Alice">Status changed.</npc_update>';
    env.context.chat.push({ mes: wrap(content) });
    await env.api.processMessage(0);
    await env.api.processUpdates(0);
    assert.equal(env.world.entries[0].comment, 'Character: Alice');
    env.context.chat.push({ mes: wrap(content, true) });
    await env.api.processMessage(1);
    await env.api.processUpdates(1);
    assert.ok(Object.values(env.world.entries).some(e => e.comment === 'Update Alice #1'));
    assert.equal(Object.values(env.world.entries).filter(e => e.comment === 'Character: Alice').length, 1);
});

test('pause for this chat persists to chat metadata, renders, and blocks processing', async () => {
    const env = setup();
    assert.equal(env.api.isPausedForChat(), false);
    await vm.runInContext('renderSettings()', env.context);
    const checkbox = env.element('char_saver_paused_for_chat');
    assert.equal(checkbox.checked, false);
    checkbox.checked = true;
    checkbox.listeners.change();
    assert.equal(env.api.isPausedForChat(), true);
    assert.equal(env.context.chat_metadata.characterSaverPaused, true);
    assert.equal(env.calls.metadata, 1);
    await vm.runInContext('renderSettings()', env.context);
    assert.equal(env.element('char_saver_paused_for_chat').checked, true);
    const message = wrap('<npc name="Alice">Text</npc>');
    env.context.chat.push({ mes: message });
    await env.api.processMessage(0);
    await env.api.processUpdates(0);
    assert.equal(Object.keys(env.world.entries).length, 0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, message);
    checkbox.checked = false;
    checkbox.listeners.change();
    assert.equal(env.api.isPausedForChat(), false);
    assert.equal('characterSaverPaused' in env.context.chat_metadata, false);
    await env.api.processMessage(0);
    assert.ok(Object.values(env.world.entries).some(e => e.comment === 'Character: Alice'));
});

function deferred() {
    let resolve;
    const promise = new Promise(accept => { resolve = accept; });
    return { promise, resolve };
}

for (const initiallyPaused of [false, true]) {
    test(`hidden settings reflect the new chat's pause state, initiallyPaused=${initiallyPaused}`, async () => {
        const env = setup();
        if (initiallyPaused) env.api.setPausedForChat(true);
        await vm.runInContext('renderSettings()', env.context);
        assert.equal(env.element('char_saver_paused_for_chat').checked, initiallyPaused);
        env.element('#extensions_settings #char-saver-settings').offsetParent = null;
        env.context.chat_metadata = { characterSaverWorld: 'Test', characterSaverPaused: !initiallyPaused };
        await env.handlers.chat();
        assert.equal(env.element('char_saver_paused_for_chat').checked, !initiallyPaused);
    });
}

test('pause state is restored from saved chat metadata after a reload', async () => {
    const env = setup();
    env.api.setPausedForChat(true);
    const savedMetadata = JSON.parse(JSON.stringify(env.context.chat_metadata));
    const reloaded = setup();
    reloaded.context.chat_metadata = savedMetadata;
    await vm.runInContext('renderSettings()', reloaded.context);
    assert.equal(reloaded.api.isPausedForChat(), true);
    assert.equal(reloaded.element('char_saver_paused_for_chat').checked, true);
});

for (const mode of ['creation', 'append', 'numbered']) {
    const update = mode !== 'creation';
    const messageFor = name => wrap(`<${update ? 'npc_update' : 'npc'} name="${name}">Text</${update ? 'npc_update' : 'npc'}>`, update);
    const process = (env, id) => update ? env.api.processUpdates(id) : env.api.processMessage(id);
    const makeEnv = () => setup({ separateUpdateEntries: mode === 'numbered' });

    test(`${mode}: pausing during lorebook loading cancels the write and preserves the message`, async () => {
        const env = makeEnv();
        const loadStarted = deferred();
        const finishLoad = deferred();
        const load = env.context.loadWorldInfo;
        env.context.loadWorldInfo = () => { loadStarted.resolve(); return finishLoad.promise; };
        const original = messageFor('Alice');
        env.context.chat.push({ mes: original });
        const pending = process(env, 0);
        await loadStarted.promise;
        env.api.setPausedForChat(true);
        finishLoad.resolve({ entries: {} });
        await pending;
        assert.equal(env.calls.save, 0);
        assert.equal(env.calls.chat, 0);
        assert.equal(env.calls.settings, 0);
        assert.equal(env.context.chat[0].mes, original);
        env.context.loadWorldInfo = load;
        env.api.setPausedForChat(false);
        await process(env, 0);
        assert.equal(env.calls.save, 1);
        assert.equal(env.context.chat[0].mes, '');
    });

    test(`${mode}: quickly unpausing does not revive a cancelled operation`, async () => {
        const env = makeEnv();
        const loadStarted = deferred();
        const finishLoad = deferred();
        env.context.loadWorldInfo = () => { loadStarted.resolve(); return finishLoad.promise; };
        const original = messageFor('Alice');
        env.context.chat.push({ mes: original });
        const pending = process(env, 0);
        await loadStarted.promise;
        env.api.setPausedForChat(true);
        env.api.setPausedForChat(false);
        finishLoad.resolve({ entries: {} });
        await pending;
        assert.equal(env.calls.save, 0);
        assert.equal(env.context.chat[0].mes, original);
    });

    test(`${mode}: pausing cancels queued writes and preserves their blocks`, async () => {
        const env = makeEnv();
        const saveStarted = deferred();
        const finishSave = deferred();
        const save = env.context.saveWorldInfo;
        env.context.saveWorldInfo = async (...args) => {
            saveStarted.resolve();
            await finishSave.promise;
            await save(...args);
        };
        env.context.chat.push({ mes: messageFor('Alice') }, { mes: messageFor('Bob') });
        const first = process(env, 0);
        await saveStarted.promise;
        const second = process(env, 1);
        // Allow the second operation to enter the lorebook's write queue.
        await new Promise(resolve => setImmediate(resolve));
        env.api.setPausedForChat(true);
        finishSave.resolve();
        await Promise.all([first, second]);
        assert.equal(env.calls.save, 1);
        assert.equal(env.context.chat[0].mes, '');
        assert.equal(env.context.chat[1].mes, messageFor('Bob'));
        assert.ok(!Object.values(env.world.entries).some(e => e.key?.[0] === 'Bob'));
    });

    test(`${mode}: cancelling after one save leaves subsequent blocks available for retry`, async () => {
        const env = makeEnv();
        const save = env.context.saveWorldInfo;
        env.context.saveWorldInfo = async (...args) => {
            await save(...args);
            env.api.setPausedForChat(true);
        };
        env.context.chat.push({ mes: messageFor('Alice') + '\n' + messageFor('Bob') });
        await process(env, 0);
        assert.equal(env.calls.save, 1);
        assert.equal(env.context.chat[0].mes, messageFor('Bob'));
        env.context.saveWorldInfo = save;
        env.api.setPausedForChat(false);
        await process(env, 0);
        assert.equal(env.calls.save, 2);
        assert.equal(env.context.chat[0].mes, '');
        assert.equal(Object.values(env.world.entries).filter(e => e.key?.[0] === 'Alice').length, 1);
    });

    test(`${mode}: a chat change during loading prevents writes to the previous chat`, async () => {
        const env = makeEnv();
        const loadStarted = deferred();
        const finishLoad = deferred();
        env.context.loadWorldInfo = () => { loadStarted.resolve(); return finishLoad.promise; };
        const original = messageFor('Alice');
        env.context.chat.push({ mes: original });
        const pending = process(env, 0);
        await loadStarted.promise;
        env.context.chat_metadata = { characterSaverWorld: 'Other' };
        env.context.chat = [{ mes: 'Another chat' }];
        await env.handlers.chat();
        finishLoad.resolve({ entries: {} });
        await pending;
        assert.equal(env.calls.save, 0);
        assert.equal(env.calls.chat, 0);
        assert.equal(env.context.chat[0].mes, 'Another chat');
    });
}

test('paused update blocks remain untouched and resume normally', async () => {
    const env = setup();
    const original = wrap('<npc_update name="Alice">Update</npc_update>', true);
    env.context.chat.push({ mes: original });
    env.api.setPausedForChat(true);
    await env.api.processUpdates(0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, original);
    env.api.setPausedForChat(false);
    await env.api.processUpdates(0);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.chat[0].mes, '');
});

test('pausing between sibling update saves preserves the unsaved siblings', async () => {
    const env = setup({ separateUpdateEntries: true });
    const alice = '<npc_update name="Alice">First</npc_update>';
    const bob = '<npc_update name="Bob">Second</npc_update>';
    const save = env.context.saveWorldInfo;
    env.context.saveWorldInfo = async (...args) => {
        await save(...args);
        env.api.setPausedForChat(true);
    };
    env.context.chat.push({ mes: wrap(alice + '\n' + bob, true) });
    await env.api.processUpdates(0);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.chat[0].mes, wrap(bob, true));
    env.context.saveWorldInfo = save;
    env.api.setPausedForChat(false);
    await env.api.processUpdates(0);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment), ['Update Alice #1', 'Update Bob #1']);
    assert.equal(env.context.chat[0].mes, '');
});

test('the message event does not resume cancelled work after a quick pause and unpause', async () => {
    const env = setup();
    const save = env.context.saveWorldInfo;
    env.context.saveWorldInfo = async (...args) => {
        await save(...args);
        env.api.setPausedForChat(true);
        env.api.setPausedForChat(false);
    };
    const update = wrap('<npc_update name="Alice">Update</npc_update>', true);
    env.context.chat.push({ mes: wrap('<npc name="Alice">Creation</npc>') + '\n' + update });
    await env.handlers.message(0);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.chat[0].mes, update);
});

test('pausing while lorebook confirmation is pending prevents lorebook creation', async () => {
    const env = setup();
    const popupStarted = deferred();
    const confirmation = deferred();
    env.context.chat_metadata = {};
    env.context.POPUP_TYPE = { CONFIRM: 1 };
    env.context.callGenericPopup = () => { popupStarted.resolve(); return confirmation.promise; };
    let created = 0;
    env.context.createNewWorldInfo = async () => { created++; };
    const original = wrap('<npc name="Alice">Creation</npc>');
    env.context.chat.push({ mes: original });
    const pending = env.api.processMessage(0);
    await popupStarted.promise;
    env.api.setPausedForChat(true);
    confirmation.resolve(true);
    await pending;
    assert.equal(created, 0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, original);
});

test('sanitizeWorldName strips ":" and whitespace from lorebook names only', () => {
    const { api } = setup();
    assert.equal(api.sanitizeWorldName('A: B \n C\tD'), 'A B C D');
    assert.equal(api.sanitizeWorldName(':::'), null);
    assert.equal(api.sanitizeWorldName('   '), null);
    assert.equal(api.sanitizeWorldName('My: Lorebook'), 'My Lorebook');
    assert.equal(api.sanitizeWorldName('Ok-Name_1'), 'Ok-Name_1');
});

test('lorebook scope defaults to chat and can be switched per character', async () => {
    const env = setup();
    await vm.runInContext('renderSettings()', env.context);
    const scope = env.element('char_saver_lorebook_scope');
    assert.equal(scope.value, 'chat');

    const select = env.element('char_saver_lorebook_select');
    assert.ok(select.innerHTML.includes('<option value="">(not set)</option>'));
    assert.ok(select.innerHTML.includes('<option value="Test">Test</option>'));
    assert.equal(select.value, 'Test');

    select.value = '';
    select.listeners.change();
    assert.equal('characterSaverWorld' in env.context.chat_metadata, false);

    select.value = 'Test';
    select.listeners.change();
    assert.equal(env.context.chat_metadata.characterSaverWorld, 'Test');

    scope.value = 'character';
    scope.listeners.change();
    assert.equal(env.context.extension_settings.characterSaver.lorebookScope, 'character');
    const characterSelect = env.element('char_saver_lorebook_select');
    assert.equal(characterSelect.value, '');

    characterSelect.value = 'Test';
    characterSelect.listeners.change();
    assert.equal(JSON.stringify(env.context.extension_settings.characterSaver.characterLorebooks), '{"avatar:Hero.png":"Test"}');
});

test('creating a lorebook from settings sanitizes the name and selects it', async () => {
    const env = setup();
    env.context.POPUP_TYPE = { CONFIRM: 1 };
    const created = [];
    env.context.createNewWorldInfo = async name => {
        created.push(name);
        env.context.world_names.push(name);
        await env.context.updateWorldInfoList();
        return true;
    };
    let listed = 0;
    env.context.updateWorldInfoList = () => { listed++; };

    await vm.runInContext('renderSettings()', env.context);
    const nameInput = env.element('char_saver_new_lorebook_name');
    const scope = env.element('char_saver_lorebook_scope');
    scope.value = 'chat';
    scope.listeners.change();

    nameInput.value = 'My: Fancy\nLorebook';
    await nameInput.listeners.change();
    assert.deepEqual(created, ['My Fancy Lorebook']);
    assert.equal(env.context.chat_metadata.characterSaverWorld, 'My Fancy Lorebook');
    assert.equal(nameInput.value, '');
    assert.equal(listed, 1);

    nameInput.value = 'Test';
    await nameInput.listeners.change();
    assert.equal(created.length, 1);
    assert.equal(env.context.chat_metadata.characterSaverWorld, 'Test');

    nameInput.value = ':::';
    await nameInput.listeners.change();
    assert.equal(created.length, 1);
});

test('unconfigured lorebook asks and stores the created book for the current scope', async () => {
    const env = setup();
    env.context.chat_metadata = {};
    env.context.POPUP_TYPE = { CONFIRM: 1 };
    env.context.callGenericPopup = async () => true;
    const created = [];
    const create = env.context.createNewWorldInfo;
    env.context.createNewWorldInfo = async name => { created.push(name); return create(name); };

    const original = wrap('<npc name="Alice">Creation</npc>');
    env.context.chat.push({ mes: original });
    await env.api.processMessage(0);

    assert.equal(created.length, 1);
    assert.ok(!created[0].includes(':'));
    assert.ok(created[0].startsWith('Hero Chat Lorebook '));
    assert.equal(env.context.chat_metadata.characterSaverWorld, created[0]);
    assert.equal(Object.keys(env.world.entries).length, 0);
    const newWorld = env.worlds[created[0]];
    assert.equal(newWorld.entries[0].key[0], 'Alice');
    assert.equal(env.context.chat[0].mes, '');
});

test('character scope persists the lorebook across chats of the same character', async () => {
    const first = setup({ lorebookScope: 'character', characterLorebooks: { Hero: 'Test' } });
    first.context.chat.push({ mes: wrap('<npc name="Alice">Creation</npc>') });
    await first.api.processMessage(0);
    assert.equal(first.world.entries[0].key[0], 'Alice');

    const second = setup({ lorebookScope: 'character', characterLorebooks: { Hero: 'Test' } });
    assert.equal(second.api.getConfiguredLorebookName(), 'Test');
});

test('existing native chat lorebooks remain usable after upgrading', async () => {
    const env = setup();
    env.context.chat_metadata = { world_info: 'Test' };
    let prompts = 0;
    env.context.callGenericPopup = async () => { prompts++; return false; };
    env.context.chat.push({ mes: wrap('<npc name="Alice">Text</npc>') });
    await env.api.processMessage(0);
    assert.equal(prompts, 0);
    assert.equal(env.calls.save, 1);
    assert.equal(env.world.entries[0].key[0], 'Alice');
    assert.equal(env.context.chat[0].mes, '');
});

test('clearing the chat selection also clears the native assignment without restoring it', () => {
    const env = setup();
    env.api.setConfiguredLorebookName(null);
    assert.equal(env.api.getConfiguredLorebookName(), null);
    assert.equal('world_info' in env.context.chat_metadata, false);
    assert.equal('characterSaverWorld' in env.context.chat_metadata, false);
    assert.equal(env.calls.metadata, 1);
});

test('selecting a book attaches it to native chat lore and updates the button', () => {
    const env = setup({}, { Other: { entries: {} } });
    env.context.world_names.push('Other');
    const classes = [];
    env.element('.chat_lorebook_button').classList.toggle = (...args) => classes.push(args);
    env.api.setConfiguredLorebookName('Other');
    assert.equal(env.context.chat_metadata.world_info, 'Other');
    assert.equal(env.context.chat_metadata.characterSaverWorld, 'Other');
    assert.deepEqual(classes, [['world_set', true]]);
    assert.equal(env.calls.metadata, 1);
});

test('legacy extension-only chat choices are activated on chat change', async () => {
    const env = setup();
    env.context.chat_metadata = { characterSaverWorld: 'Test' };
    await env.handlers.chat();
    assert.equal(env.context.chat_metadata.world_info, 'Test');
    assert.equal(env.calls.metadata, 1);
});

test('character choices are activated in each chat and after switching the scope', async () => {
    const env = setup({ lorebookScope: 'character', characterLorebooks: { 'avatar:Hero.png': 'Test' } });
    env.context.chat_metadata = {};
    await env.handlers.chat();
    assert.equal(env.context.chat_metadata.world_info, 'Test');
    assert.equal(env.api.getConfiguredLorebookName(), 'Test');
    env.context.chat_metadata = {};
    await env.handlers.chat();
    assert.equal(env.context.chat_metadata.world_info, 'Test');
    const scope = env.element('char_saver_lorebook_scope');
    scope.value = 'chat';
    scope.listeners.change();
    delete env.context.chat_metadata.world_info;
    scope.value = 'character';
    scope.listeners.change();
    assert.equal(env.context.chat_metadata.world_info, 'Test');
});

test('same-name cards keep separate choices and a display-name rename retains the choice', () => {
    const env = setup({ lorebookScope: 'character' });
    env.context.characters.push({ name: 'Hero', avatar: 'Hero_1.png' });
    env.context.world_names.push('Other');
    env.api.setConfiguredLorebookName('Test');
    env.context.this_chid = 1;
    assert.equal(env.api.getConfiguredLorebookName(), null);
    env.api.setConfiguredLorebookName('Other');
    env.context.this_chid = 0;
    assert.equal(env.api.getConfiguredLorebookName(), 'Test');
    env.context.characters[0].name = env.context.name2 = 'Renamed Hero';
    assert.equal(env.api.getConfiguredLorebookName(), 'Test');
    env.context.this_chid = 1;
    assert.equal(env.api.getConfiguredLorebookName(), 'Other');
});

test('unambiguous name-based character settings migrate once and can be cleared', () => {
    const env = setup({ lorebookScope: 'character', characterLorebooks: { Hero: 'Test' } });
    assert.equal(env.api.getConfiguredLorebookName(), 'Test');
    const saved = env.context.extension_settings.characterSaver.characterLorebooks;
    assert.equal(saved['avatar:Hero.png'], 'Test');
    assert.equal(Object.hasOwn(saved, 'Hero'), false);
    assert.equal(env.calls.settings, 1);
    assert.equal(env.api.getConfiguredLorebookName(), 'Test');
    assert.equal(env.calls.settings, 1);
    env.api.setConfiguredLorebookName(null);
    assert.equal(env.api.getConfiguredLorebookName(), null);
});

test('ambiguous legacy character names are never assigned to either card', () => {
    const env = setup({ lorebookScope: 'character', characterLorebooks: { Hero: 'Test' } });
    env.context.characters.push({ name: 'Hero', avatar: 'Hero_1.png' });
    assert.equal(env.api.getConfiguredLorebookName(), null);
    env.context.this_chid = 1;
    assert.equal(env.api.getConfiguredLorebookName(), null);
    assert.equal(env.calls.settings, 0);
});

for (const fromSettings of [false, true]) {
    const startCreation = env => fromSettings
        ? env.api.createLorebookFromInput('New book') : env.api.processMessage(0);
    const makeEnv = () => {
        const env = setup();
        env.context.chat_metadata = {};
        env.context.POPUP_TYPE = { CONFIRM: 1 };
        env.context.callGenericPopup = async () => true;
        env.context.chat.push({ mes: wrap('<npc name="Alice">Text</npc>') });
        return env;
    };

    test(`creation fromSettings=${fromSettings}: false never creates phantom selections or success notices`, async () => {
        const env = makeEnv();
        env.context.createNewWorldInfo = async () => false;
        let successes = 0;
        env.context.toastr = { success() { successes++; } };
        const original = env.context.chat[0].mes;
        await startCreation(env);
        assert.equal(env.api.getConfiguredLorebookName(), null);
        assert.deepEqual(Array.from(env.context.world_names), ['Test']);
        assert.equal(successes, 0);
        assert.equal(env.calls.save, 0);
        assert.equal(env.calls.delete, 0);
        assert.equal(env.context.chat[0].mes, original);
    });

    test(`creation fromSettings=${fromSettings}: switching chats rolls back the new empty book`, async () => {
        const env = makeEnv();
        const started = deferred();
        const finish = deferred();
        const create = env.context.createNewWorldInfo;
        env.context.createNewWorldInfo = async name => { started.resolve(); await finish.promise; return create(name); };
        const pending = startCreation(env);
        await started.promise;
        env.context.chat_metadata = { characterSaverWorld: 'Test', world_info: 'Test' };
        env.context.chat = [{ mes: 'Other chat' }];
        await env.handlers.chat();
        finish.resolve();
        await pending;
        assert.equal(env.calls.create, 1);
        assert.equal(env.calls.delete, 1);
        assert.equal(env.api.getConfiguredLorebookName(), 'Test');
        assert.equal(env.context.chat_metadata.world_info, 'Test');
        assert.equal(env.context.chat[0].mes, 'Other chat');
        assert.deepEqual(Object.keys(env.worlds), ['Test']);
        assert.deepEqual(Array.from(env.context.world_names), ['Test']);
        assert.equal(env.calls.save, 0);
    });

    test(`creation fromSettings=${fromSettings}: pausing retains the created book for future processing`, async () => {
        const env = makeEnv();
        const started = deferred();
        const finish = deferred();
        const create = env.context.createNewWorldInfo;
        env.context.createNewWorldInfo = async name => { started.resolve(); await finish.promise; return create(name); };
        const original = env.context.chat[0].mes;
        const pending = startCreation(env);
        await started.promise;
        env.api.setPausedForChat(true);
        finish.resolve();
        await pending;
        const selected = env.api.getConfiguredLorebookName();
        assert.ok(selected);
        assert.equal(env.context.chat_metadata.world_info, selected);
        assert.equal(env.calls.create, 1);
        assert.equal(env.calls.delete, 0);
        assert.equal(env.calls.save, 0);
        assert.equal(env.context.chat[0].mes, original);
        env.api.setPausedForChat(false);
        await env.api.processMessage(0);
        assert.equal(env.calls.create, 1);
        assert.equal(env.calls.save, 1);
        assert.equal(env.context.chat[0].mes, '');
    });
}

test('case-insensitive creation rejection preserves the existing book and selection', async () => {
    const env = setup();
    assert.equal(await env.api.createLorebookFromInput('test'), null);
    assert.equal(env.calls.create, 0);
    assert.equal(env.calls.delete, 0);
    assert.equal(env.api.getConfiguredLorebookName(), 'Test');
    assert.deepEqual(Array.from(env.context.world_names), ['Test']);
});

for (const change of ['scope', 'selection', 'character']) {
    test(`settings creation is cancelled when ${change} changes while awaiting the host`, async () => {
        const env = setup();
        const started = deferred();
        const finish = deferred();
        const create = env.context.createNewWorldInfo;
        env.context.createNewWorldInfo = async name => { started.resolve(); await finish.promise; return create(name); };
        const pending = env.api.createLorebookFromInput('New book');
        await started.promise;
        if (change === 'scope') {
            await vm.runInContext('renderSettings()', env.context);
            const scope = env.element('char_saver_lorebook_scope');
            scope.value = 'character';
            scope.listeners.change();
        } else if (change === 'selection') {
            env.api.setConfiguredLorebookName(null);
        } else {
            env.context.characters.push({ name: 'Other', avatar: 'Other.png' });
            env.context.this_chid = 1;
        }
        const before = JSON.stringify(env.context.chat_metadata);
        finish.resolve();
        assert.equal(await pending, null);
        assert.equal(JSON.stringify(env.context.chat_metadata), before);
        assert.equal(env.calls.delete, 1);
    });
}

test('rollback preserves a new book edited meanwhile and reports the retained book', async () => {
    const env = setup();
    const create = env.context.createNewWorldInfo;
    const warnings = [];
    env.context.toastr = { warning(message) { warnings.push(message); } };
    env.context.createNewWorldInfo = async name => {
        await create(name);
        env.worlds[name].entries[0] = { uid: 0, content: 'Edited elsewhere' };
        env.context.chat_metadata = {};
        return true;
    };
    assert.equal(await env.api.createLorebookFromInput('New book'), null);
    assert.equal(env.calls.delete, 0);
    assert.equal(env.worlds['New book'].entries[0].content, 'Edited elsewhere');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /New book/);
});

test('failed rollback is reported without modifying the destination chat', async () => {
    const env = setup();
    const create = env.context.createNewWorldInfo;
    const warnings = [];
    env.context.toastr = { warning(message) { warnings.push(message); } };
    env.context.deleteWorldInfo = async () => false;
    env.context.createNewWorldInfo = async name => {
        await create(name);
        env.context.chat_metadata = { world_info: 'Test' };
        return true;
    };
    assert.equal(await env.api.createLorebookFromInput('New book'), null);
    assert.equal(env.context.chat_metadata.world_info, 'Test');
    assert.equal(warnings.length, 1);
});

// --- Duplicate detection (word-identical entries are not taken over) --------

test('word-identical character block is not saved twice but is still removed from the message', async () => {
    const env = setup();
    const block = wrap('<npc name="Alice">Description.</npc>');
    env.context.chat.push({ mes: block });
    await env.api.processMessage(0);
    assert.equal(env.calls.save, 1);
    assert.equal(Object.keys(env.world.entries).length, 2);
    env.context.chat.push({ mes: `Intro\n${block}` });
    await env.api.processMessage(1);
    assert.equal(env.calls.save, 1);
    assert.equal(Object.keys(env.world.entries).length, 2);
    assert.equal(env.context.chat[1].mes, 'Intro');
});

test('whitespace-only differences still count as word-identical duplicates', async () => {
    const env = setup();
    assert.equal(env.api.normalizeForDuplicateCheck('  a \n b\tc '), 'a b c');
    env.world.entries[0] = { uid: 0, comment: 'Update for Alice', content: '<npc_update name="Alice">Line one.\nLine two.</npc_update>' };
    env.world.entries[1] = { uid: 1, comment: 'Character: Alice', content: 'Line one.\nLine two.' };
    assert.equal(env.api.isDuplicateUpdate(env.world, 'Alice', '<npc_update name="Alice">Line one. Line two.</npc_update>'), true);
    assert.equal(env.api.isDuplicateUpdate(env.world, 'Alice', '<npc_update name="Alice">Line one. Line three.</npc_update>'), false);
    assert.equal(env.api.isDuplicateUpdate(env.world, 'Bob', '<npc_update name="Alice">Line one.\nLine two.</npc_update>'), false);
    assert.equal(env.api.isDuplicateContent(env.world, 'Alice', 'unrelated'), false);
    assert.equal(env.api.isDuplicateContent(env.world, 'Alice', 'Line one. Line two.'), true);
    assert.equal(env.api.isDuplicateContent(env.world, 'Bob', 'Line one. Line two.'), false);
});

test('character duplicate checks do not discard a different name with the same description', async () => {
    const env = setup();
    env.context.chat.push({ mes: `${wrap('Name: Alice\nDescription.')}\n${wrap('Name: Bob\nDescription.')}` });
    await env.api.processMessage(0);
    const entries = Object.values(env.world.entries);
    assert.ok(entries.some(entry => entry.comment === 'Character: Alice'));
    assert.ok(entries.some(entry => entry.comment === 'Character: Bob'));
    assert.equal(entries.find(entry => entry.comment === 'All NPC').content, 'Known NPC=\nname=Alice\nname=Bob');
    assert.equal(env.context.chat[0].mes, '');
});

test('update duplicate checks reject arbitrary substrings but accept exact chunks', async () => {
    const env = setup();
    const existing = 'Name: Alice\nStatus: happy only temporarily';
    const distinct = 'Name: Alice\nStatus: happy';
    env.world.entries[0] = { uid: 0, comment: 'Update for Alice', content: existing };
    assert.equal(env.api.isDuplicateUpdate(env.world, 'Alice', distinct), false);
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', distinct), true);
    assert.equal(env.world.entries[0].content, `${existing}\n${distinct}`);
    assert.equal(env.calls.save, 1);
    assert.equal(env.api.isDuplicateUpdate(env.world, 'Alice', distinct), true);
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', distinct), true);
    assert.equal(env.calls.save, 1);
    env.world.entries[0].content = 'First.\nName: Alice\nStatus:  happy';
    assert.equal(env.api.isDuplicateUpdate(env.world, 'Alice', 'Name: Alice\nStatus: happy'), true);
});

test('word-identical update is stored only once and does not advance counters (separate mode)', async () => {
    const env = setup({ separateUpdateEntries: true });
    const block = wrap('<npc_update name="Alice">Learns to fly.</npc_update>', true);
    env.context.chat.push({ mes: block });
    await env.api.processUpdates(0);
    env.context.chat.push({ mes: block });
    await env.api.processUpdates(1);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment), ['Update Alice #1']);
    assert.equal(env.world.entries[0].content, '<npc_update name="Alice">Learns to fly.</npc_update>');
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.chat[1].mes, '');
    assert.equal(JSON.stringify(env.context.extension_settings.characterSaver.updateEntryCounters),
        JSON.stringify([{ worldName: 'Test', characterName: 'Alice', lastNumber: 1 }]));
});

// --- Decision model via connection profile ----------------------------------

const decisionConn = testDecisionConnection;

test('decision model YES activates the update entry; prompt contains stem and update', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn }, { Test: { entries: {
        0: { uid: 0, comment: 'Character: Alice', content: 'Alice stem.', key: ['Alice'] },
    } } });
    env.context.__decisionAnswer = 'YES';
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Learns to fly.</npc_update>', true) });
    await env.api.processUpdates(0);
    const updateEntry = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
    assert.equal(updateEntry.disable, false);
    assert.equal(Object.values(env.world.entries).some(e => e.comment === 'Update for Alice'), false);
    assert.equal(env.context.__fetchCalls.length, 1);
    const call = env.context.__fetchCalls[0];
    assert.equal(call.url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(call.options.headers.Authorization, 'Bearer sk-test-key');
    const body = JSON.parse(call.options.body);
    assert.equal(body.model, 'jev-latest');
    assert.equal(body.messages[0].role, 'system');
    assert.match(body.messages[1].content, /Alice stem\./);
    assert.match(body.messages[1].content, /Learns to fly\./);
    const recent = env.context.extension_settings.characterSaver.recentEntries;
    assert.equal(recent[0].kind, 'update');
    assert.equal(recent[0].disabled, false);
});

test('findCharacterStem collects only activated entries of the character', () => {
    const env = setup();
    const stem = env.api.findCharacterStem({ entries: {
        0: { uid: 0, comment: 'Character: Alice', content: 'Alice stem.', key: ['Alice'] },
        1: { uid: 1, comment: 'Update for Alice', content: 'Active update.' },
        2: { uid: 2, comment: 'Update Alice #2', content: 'Pending update.', disable: true },
        3: { uid: 3, comment: 'Update #3 for Alice', content: 'Legacy pending.', disable: true },
        4: { uid: 4, comment: 'Character: Bob', content: 'Bob stem.' },
    } }, 'Alice');
    assert.equal(stem, 'Alice stem.\nActive update.');
});

test('decision model prompt stem excludes deactivated entries', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn }, { Test: { entries: {
        0: { uid: 0, comment: 'Character: Alice', content: 'Alice stem.', key: ['Alice'] },
        1: { uid: 1, comment: 'Update for Alice', content: 'Pending update.', disable: true },
    } } });
    env.context.__decisionAnswer = 'YES';
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Learns to fly.</npc_update>', true) });
    await env.api.processUpdates(0);
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    const userContent = body.messages[1].content;
    assert.match(userContent, /Alice stem\./);
    assert.doesNotMatch(userContent, /Pending update\./);
    assert.match(userContent, /Learns to fly\./);
});

test('decision model clear NO is final and removes the block', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.__decisionAnswer = 'NO';
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Rejected update.</npc_update>', true) });
    await env.api.processUpdates(0);
    const updateEntry = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
    assert.equal(updateEntry.disable, true);
    assert.equal(env.context.extension_settings.characterSaver.recentEntries[0].disabled, true);
    assert.equal(env.context.chat[0].mes, '');
});

test('ambiguous answers and API errors keep the update block for retry', async () => {
    for (const answer of ['Maybe', 'error']) {
        const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
        if (answer === 'error') {
            env.context.__fetchResponder = async () => { throw new Error('api down'); };
        } else {
            env.context.__decisionAnswer = answer;
        }
        const original = wrap(`<npc_update name="Alice">Update ${answer}.</npc_update>`, true);
        env.context.chat.push({ mes: original });
        await env.api.processUpdates(0);
        const updateEntry = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
        assert.equal(updateEntry.disable, true);
        assert.equal(env.context.extension_settings.characterSaver.recentEntries[0].disabled, true);
        assert.equal(env.context.chat[0].mes, original);
        assert.equal(env.context.extension_settings.characterSaver.decisionLog[0].confirmed, false);
    }
});

test('decision model without a configured connection keeps the block for retry', async () => {
    const env = setup({ useDecisionModel: true });
    const original = wrap('<npc_update name="Alice">First.</npc_update>', true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1').disable, true);
    assert.equal(env.context.chat[0].mes, original);
    const result = await env.api.testDecisionModel();
    assert.equal(result.ok, false);
    assert.match(result.error, /Base URL/);
});

test('decision error retry reuses the deactivated entry without advancing its counter', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    const original = wrap('<npc_update name="Alice">Learns to fly.</npc_update>', true);
    env.context.__fetchResponder = async () => { throw new Error('temporary outage'); };
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    const pending = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
    assert.equal(pending.disable, true);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(env.context.__fetchCalls.length, 1);

    env.context.__fetchResponder = null;
    env.context.__decisionAnswer = 'YES';
    await env.api.processUpdates(0);
    const updates = Object.values(env.world.entries).filter(e => e.comment.startsWith('Update Alice'));
    assert.equal(updates.length, 1);
    assert.equal(updates[0].uid, pending.uid);
    assert.equal(updates[0].disable, false);
    assert.equal(env.context.__fetchCalls.length, 2);
    assert.equal(env.context.chat[0].mes, '');
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters[0].lastNumber, 1);
    assert.equal(env.context.extension_settings.characterSaver.recentEntries.filter(e => e.uid === pending.uid).length, 1);
});

test('identity-bound retry state survives a settings and lorebook reload', async () => {
    const first = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    first.context.__fetchResponder = async () => { throw new Error('temporary outage'); };
    assert.equal(await first.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Persistent retry.'), false);
    const pending = first.world.entries[0];
    const identity = pending.characterSaverIdentity;
    assert.equal(typeof identity, 'string');

    const restarted = setup(
        structuredClone(first.context.extension_settings.characterSaver),
        structuredClone(first.worlds)
    );
    restarted.context.__decisionAnswer = 'YES';
    assert.equal(await restarted.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Persistent retry.'), true);
    assert.equal(restarted.world.entries[0].uid, pending.uid);
    assert.equal(restarted.world.entries[0].characterSaverIdentity, identity);
    assert.equal(restarted.world.entries[0].disable, false);
    assert.equal(Object.keys(restarted.context.extension_settings.characterSaver.retryableUpdateEntries).length, 0);
});

test('legacy markers without an entry identity remain final', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn, retryableUpdateEntries: { '["Test","0"]': true } }, { Test: { entries: {
        0: { uid: 0, comment: 'Update for Alice', content: 'Rejected first.\nPending second.', disable: true },
    } } });
    env.context.__decisionAnswer = 'YES';
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Pending second.'), true);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(Object.keys(env.world.entries).length, 1);
    assert.equal(env.world.entries[0].disable, true);
});

test('a stale retry marker cannot authorize a replacement entry with another identity', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn, retryableUpdateEntries: {
        '["Test","0"]': { identity: 'deleted-old-entry' },
    } }, { Test: { entries: {
        0: { uid: 0, comment: 'Update Alice #1', content: 'Pending second.', disable: true, characterSaverIdentity: 'replacement-entry' },
    } } });
    env.context.__decisionAnswer = 'YES';
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Pending second.'), true);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(env.world.entries[0].disable, true);
    assert.equal(Object.keys(env.context.extension_settings.characterSaver.retryableUpdateEntries).length, 0);
});

test('duplicate selection prefers the identity-valid retry over an older final whole match', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn, retryableUpdateEntries: {
        '["Test","1"]': { identity: 'retry-current' },
    } }, { Test: { entries: {
        0: { uid: 0, comment: 'Update Alice #1', content: 'Same update.', disable: true, characterSaverIdentity: 'final-old' },
        1: { uid: 1, comment: 'Update Alice #2', content: 'Same update.', disable: true, characterSaverIdentity: 'retry-current' },
    } } });
    env.context.__decisionAnswer = 'YES';
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Same update.'), true);
    assert.equal(env.context.__fetchCalls.length, 1);
    assert.equal(Object.keys(env.world.entries).length, 2);
    assert.equal(env.world.entries[0].disable, true);
    assert.equal(env.world.entries[1].disable, false);
});

test('an identity-valid shared entry is left for manual review instead of activated as a whole', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn, retryableUpdateEntries: {
        '["Test","0"]': { identity: 'shared-current' },
    } }, { Test: { entries: {
        0: { uid: 0, comment: 'Update for Alice', content: 'Rejected first.\nPending second.', disable: true, characterSaverIdentity: 'shared-current' },
    } } });
    env.context.__decisionAnswer = 'YES';
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Pending second.'), false);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(env.world.entries[0].disable, true);
    assert.equal(Object.keys(env.context.extension_settings.characterSaver.retryableUpdateEntries).length, 1);
});

test('an unknown deactivated legacy entry remains final and is not reactivated', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn }, { Test: { entries: {
        0: { uid: 0, comment: 'Update for Alice', content: 'Pending second.', disable: true },
    } } });
    env.context.__decisionAnswer = 'YES';
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Pending second.'), true);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(Object.keys(env.world.entries).length, 1);
    assert.equal(env.world.entries[0].disable, true);
});

test('a clear NO remains final when the identical block reappears', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.__decisionAnswer = 'NO';
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Rejected update.'), true);
    assert.equal(env.world.entries[0].disable, true);
    assert.equal(Object.keys(env.context.extension_settings.characterSaver.retryableUpdateEntries).length, 0);

    env.context.__decisionAnswer = 'YES';
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Rejected update.'), true);
    assert.equal(env.context.__fetchCalls.length, 1);
    assert.equal(Object.keys(env.world.entries).length, 1);
    assert.equal(env.world.entries[0].disable, true);
});

test('manual deactivation during a decision cannot be overridden by a later YES', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    const requestStarted = deferred();
    const answer = deferred();
    env.context.__fetchResponder = () => {
        requestStarted.resolve();
        return answer.promise;
    };
    const pending = env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Manual kill switch.');
    await requestStarted.promise;
    const uid = Object.values(env.world.entries)[0].uid;
    assert.equal(await env.api.setRecentEntryDisabled('Test', uid, true), true);
    answer.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    assert.equal(await pending, true);
    assert.equal(env.world.entries[uid].disable, true);
    assert.equal(Object.keys(env.context.extension_settings.characterSaver.retryableUpdateEntries).length, 0);
});

test('concurrent identical reviews cannot overturn a clear NO', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    const load = env.context.loadWorldInfo;
    const firstRequestStarted = deferred();
    const secondRead = deferred();
    const firstAnswer = deferred();
    let loads = 0;
    let requests = 0;
    env.context.loadWorldInfo = async (...args) => {
        loads++;
        if (loads === 3) secondRead.resolve();
        return load(...args);
    };
    env.context.__fetchResponder = () => {
        requests++;
        if (requests === 1) {
            firstRequestStarted.resolve();
            return firstAnswer.promise;
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    };

    const first = env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Identical update.');
    await firstRequestStarted.promise;
    const second = env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Identical update.');
    await secondRead.promise;
    firstAnswer.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'NO' } }] }) });
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.equal(requests, 1);
    assert.equal(Object.keys(env.world.entries).length, 1);
    assert.equal(env.world.entries[0].disable, true);
});

test('activation save failure keeps the block and retries the same entry', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.__decisionAnswer = 'YES';
    const save = env.context.saveWorldInfo;
    let saves = 0;
    env.context.saveWorldInfo = async (...args) => {
        saves++;
        if (saves === 2) throw new Error('activation save failed');
        return save(...args);
    };
    const original = wrap('<npc_update name="Alice">Learns to swim.</npc_update>', true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    const pending = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
    assert.equal(pending.disable, true);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(saves, 2);

    env.context.saveWorldInfo = save;
    await env.api.processUpdates(0);
    const updates = Object.values(env.world.entries).filter(e => e.comment.startsWith('Update Alice'));
    assert.equal(updates.length, 1);
    assert.equal(updates[0].uid, pending.uid);
    assert.equal(updates[0].disable, false);
    assert.equal(env.context.chat[0].mes, '');
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters[0].lastNumber, 1);
});

test('decision model gates separate numbered update entries individually', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn, separateUpdateEntries: true });
    env.context.__decisionAnswer = 'YES';
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">One.</npc_update>', true) });
    await env.api.processUpdates(0);
    env.context.__decisionAnswer = 'NO';
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Two.</npc_update>', true) });
    await env.api.processUpdates(1);
    assert.equal(env.world.entries[0].comment, 'Update Alice #1');
    assert.equal(env.world.entries[0].disable, false);
    assert.equal(env.world.entries[1].comment, 'Update Alice #2');
    assert.equal(env.world.entries[1].disable, true);
});

test('decision model is off by default and entries stay active without any LLM call', async () => {
    const env = setup();
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Plain.</npc_update>', true) });
    await env.api.processUpdates(0);
    const updateEntry = Object.values(env.world.entries).find(e => e.comment === 'Update for Alice');
    assert.ok(!updateEntry.disable);
    assert.equal(env.context.__fetchCalls, undefined);
});

// --- Recent entries menu: list, deactivate, delete ---------------------------

test('captured character and update entries are logged and can be deactivated and deleted', async () => {
    const env = setup();
    env.context.chat.push({ mes: wrap('<npc name="Alice">Description.</npc>') + '\n' + wrap('<npc_update name="Alice">Grows.</npc_update>', true) });
    await env.api.processMessage(0);
    await env.api.processUpdates(0);
    const saved = () => env.context.extension_settings.characterSaver.recentEntries;
    assert.equal(saved().length, 2);
    assert.equal(saved()[0].kind, 'update');
    assert.equal(saved()[0].characterName, 'Alice');
    assert.equal(saved()[1].kind, 'character');
    const updateUid = saved()[0].uid;

    assert.equal(await env.api.setRecentEntryDisabled('Test', updateUid, true), true);
    assert.equal(env.world.entries[updateUid].disable, true);
    assert.equal(saved().find(e => e.uid === updateUid).disabled, true);
    assert.equal(await env.api.setRecentEntryDisabled('Test', updateUid, false), true);
    assert.equal(env.world.entries[updateUid].disable, false);

    assert.equal(await env.api.deleteRecentEntry('Test', updateUid), true);
    assert.equal(updateUid in env.world.entries, false);
    assert.equal(saved().some(e => e.uid === updateUid), false);
    assert.equal(saved().length, 1);

    assert.equal(await env.api.deleteRecentEntry('Test', 999), false);
    assert.equal(await env.api.setRecentEntryDisabled('Test', 999, true), false);
});

test('recent entries log is capped and newest first', async () => {
    const env = setup();
    for (let i = 0; i < 60; i++) {
        env.context.chat.push({ mes: wrap(`<npc name="N${i}">D${i}</npc>`) });
        await env.api.processMessage(i);
    }
    const saved = env.context.extension_settings.characterSaver.recentEntries;
    assert.equal(saved.length, 50);
    assert.equal(saved[0].characterName, 'N59');
    assert.equal(saved[49].characterName, 'N10');
});

test('settings render exposes the decision connection fields and the recent entries menu entry', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-x' } });
    await vm.runInContext('renderSettings()', env.context);
    const drawer = env.element('#char-saver-settings');
    assert.ok(drawer.innerHTML.includes('char_saver_test_decision_model'));
    assert.ok(drawer.innerHTML.includes('char_saver_recent_entries_button'));
    assert.ok(drawer.innerHTML.includes('char_saver_decision_base_url'));
    const toggle = env.element('char_saver_use_decision_model');
    assert.equal(toggle.checked, true);
    const separate = env.element('char_saver_separate_update_entries');
    assert.equal(separate.checked, true);
    assert.equal(separate.disabled, true);
    const baseUrl = env.element('char_saver_decision_base_url');
    assert.equal(baseUrl.value, 'https://openrouter.ai/api/v1/systemone');
    assert.equal(env.element('char_saver_decision_model').value, 'jev-latest');
    assert.equal(env.element('char_saver_decision_api_key').value, 'sk-x');
    assert.equal(env.element('char_saver_decision_api_mode').value, 'auto');
    assert.equal(env.element('char_saver_decision_max_tokens').value, 512);

    baseUrl.value = 'https://api.nano-gpt.com/api/v1';
    baseUrl.listeners.input();
    assert.equal(env.context.extension_settings.characterSaver.decisionConnection.baseUrl, 'https://api.nano-gpt.com/api/v1');
    const mode = env.element('char_saver_decision_api_mode');
    mode.value = 'decisions';
    mode.listeners.change();
    assert.equal(env.context.extension_settings.characterSaver.decisionApiMode, 'decisions');
    toggle.checked = false;
    toggle.listeners.change();
    assert.equal(env.context.extension_settings.characterSaver.useDecisionModel, false);
    assert.equal(separate.checked, false);
    assert.equal(separate.disabled, false);

    assert.ok(drawer.innerHTML.includes('char_saver_decision_log_button'));

    env.context.chat.push({ mes: wrap('<npc name="Alice">Text</npc>') });
    await env.api.processMessage(0);
    const button = env.element('char_saver_recent_entries_button');
    button.listeners.click();
    assert.equal(env.context.__windowOpens.length, 1);
    assert.equal(env.context.__windowOpens[0][1], 'charSaverRecentEntries');
    const written = env.context.__fakeWindow.document.written;
    assert.ok(written.includes('History'));
    assert.ok(written.includes('Alice'));

    // decision log button opens its own window
    const logButton = env.element('char_saver_decision_log_button');
    logButton.listeners.click();
    assert.equal(env.context.__windowOpens[1][1], 'charSaverDecisionLog');
    assert.ok(env.context.__fakeWindow.document.written.includes('Decision Log'));

    // popup-blocked fallback shows the history in an in-app popup instead
    env.context.__windowBlocked = true;
    button.listeners.click();
    assert.equal(env.context.__windowOpens.length, 3);
    assert.ok(env.context.__popupCalls.at(-1)[0].includes('Alice'));
});

test('duplicate MESSAGE_RECEIVED events for one message save each block only once', async () => {
    const env = setup();
    const update = '<npc_update name="Alice">Update</npc_update>';
    env.context.chat.push({ mes: wrap('<npc name="Alice">Creation</npc>') + '\n' + wrap(update, true) });
    await Promise.all([env.handlers.message(0), env.handlers.message(0), env.handlers.message(0)]);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment),
        ['Character: Alice', 'All NPC', 'Update for Alice']);
    assert.equal(env.world.entries[1].content, 'Known NPC=\nname=Alice');
    assert.equal(env.world.entries[2].content, update);
    assert.equal(env.calls.save, 2);
    assert.equal(env.context.chat[0].mes, '');
});

test('an old chat completion cannot clear a new chat’s duplicate-event guard', async () => {
    const env = setup({}, { Old: { entries: {} }, New: { entries: {} } });
    env.context.world_names.push('Old', 'New');
    const load = env.context.loadWorldInfo;
    const save = env.context.saveWorldInfo;
    const oldSaveStarted = deferred();
    const finishOldSave = deferred();
    const newSaveStarted = deferred();
    const finishNewSave = deferred();
    let newLoads = 0;
    env.context.loadWorldInfo = async name => {
        if (name === 'New') newLoads++;
        return load(name);
    };
    env.context.saveWorldInfo = async (name, ...args) => {
        if (name === 'Old') {
            oldSaveStarted.resolve();
            await finishOldSave.promise;
        }
        if (name === 'New') {
            newSaveStarted.resolve();
            await finishNewSave.promise;
        }
        return save(name, ...args);
    };

    env.context.chat_metadata = { characterSaverWorld: 'Old', world_info: 'Old' };
    env.context.chat = [{ mes: wrap('<npc name="OldNPC">Old</npc>') }];
    const oldPending = env.handlers.message(0);
    await oldSaveStarted.promise;

    env.context.chat_metadata = { characterSaverWorld: 'New', world_info: 'New' };
    env.context.chat = [{ mes: wrap('<npc name="NewNPC">New</npc>') }];
    await env.handlers.chat();
    const newPending = env.handlers.message(0);
    await newSaveStarted.promise;

    finishOldSave.resolve();
    await oldPending;
    const duplicate = env.handlers.message(0);
    finishNewSave.resolve();
    await Promise.all([newPending, duplicate]);

    assert.equal(newLoads, 1);
    assert.deepEqual(Object.values(env.worlds.New.entries).map(entry => entry.comment), ['Character: NewNPC', 'All NPC']);
    assert.equal(env.context.chat[0].mes, '');
});

test('a changed regeneration during processing triggers a rerun with the latest content', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    const firstRequestStarted = deferred();
    const firstAnswer = deferred();
    let requests = 0;
    env.context.__fetchResponder = () => {
        requests++;
        if (requests === 1) {
            firstRequestStarted.resolve();
            return firstAnswer.promise;
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    };
    const alice = wrap('<npc_update name="Alice">Alice update.</npc_update>', true);
    const bob = wrap('<npc_update name="Bob">Bob update.</npc_update>', true);
    env.context.chat.push({ mes: alice });
    const first = env.handlers.message(0);
    await firstRequestStarted.promise;

    env.context.chat[0].mes = `${alice}\n${bob}`;
    await env.handlers.message(0);
    firstAnswer.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    await first;

    assert.deepEqual(Object.values(env.world.entries).map(entry => entry.comment), ['Update Alice #1', 'Update Bob #1']);
    assert.equal(env.world.entries[0].disable, false);
    assert.equal(env.world.entries[1].disable, false);
    assert.equal(env.context.chat[0].mes, '');
    assert.equal(requests, 2);
});

test('quick pause and unpause does not revive a queued regeneration rerun', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    const firstRequestStarted = deferred();
    const firstAnswer = deferred();
    let requests = 0;
    env.context.__fetchResponder = () => {
        requests++;
        if (requests === 1) {
            firstRequestStarted.resolve();
            return firstAnswer.promise;
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    };
    const alice = wrap('<npc_update name="Alice">Alice update.</npc_update>', true);
    const bob = wrap('<npc_update name="Bob">Bob update.</npc_update>', true);
    env.context.chat.push({ mes: alice });
    const first = env.handlers.message(0);
    await firstRequestStarted.promise;
    env.context.chat[0].mes = `${alice}\n${bob}`;
    await env.handlers.message(0);

    env.api.setPausedForChat(true);
    env.api.setPausedForChat(false);
    firstAnswer.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    await first;

    assert.equal(requests, 1);
    assert.equal(env.context.chat[0].mes, `${alice}\n${bob}`);
    assert.equal(Object.keys(env.world.entries).length, 1);
    assert.equal(env.world.entries[0].comment, 'Update Alice #1');
    assert.equal(env.world.entries[0].disable, true);
});

test('separate mode: duplicate concurrent events create only one numbered entry', async () => {
    const env = setup({ separateUpdateEntries: true });
    const update = 'Name: Alice\nPromoted.';
    env.context.chat.push({ mes: wrap(update, true) });
    await Promise.all([env.handlers.message(0), env.handlers.message(0)]);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment), ['Update Alice #1']);
    assert.equal(env.world.entries[0].content, update);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.chat[0].mes, '');
});

test('identical update block twice in one message is appended only once', async () => {
    const env = setup();
    const update = 'Name: Alice\nPromoted to Captain.';
    env.context.chat.push({ mes: `${wrap(update, true)}\n${wrap(update, true)}` });
    await env.handlers.message(0);
    const entries = Object.values(env.world.entries).filter(e => (e.comment || '').startsWith('Update'));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].content, update);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.chat[0].mes, '');
});

test('separate mode: identical update block twice in one message creates only one entry', async () => {
    const env = setup({ separateUpdateEntries: true });
    const update = 'Name: Alice\nPromoted to Captain.';
    env.context.chat.push({ mes: `${wrap(update, true)}\n${wrap(update, true)}` });
    await env.handlers.message(0);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment), ['Update Alice #1']);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.chat[0].mes, '');
});

test('regenerated message with an identical update block does not append it again', async () => {
    const env = setup();
    const update = 'Name: Alice\nPromoted to Captain.';
    env.context.chat.push({ mes: wrap(update, true) });
    await env.handlers.message(0);
    env.context.chat[0].mes = wrap(update, true);
    await env.handlers.message(0);
    const entries = Object.values(env.world.entries).filter(e => (e.comment || '').startsWith('Update'));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].content, update);
    assert.equal(env.calls.save, 1);
});

test('regenerated message in separate mode with identical block does not create a second entry', async () => {
    const env = setup({ separateUpdateEntries: true });
    const update = 'Name: Alice\nPromoted to Captain.';
    env.context.chat.push({ mes: wrap(update, true) });
    await env.handlers.message(0);
    env.context.chat[0].mes = wrap(update, true);
    await env.handlers.message(0);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment), ['Update Alice #1']);
    assert.equal(env.calls.save, 1);
});

test('identical character creation twice (duplicate event) creates one entry and one All NPC line', async () => {
    const env = setup();
    const npc = '<npc name="Alice" role="captain">Description.</npc>';
    env.context.chat.push({ mes: wrap(npc) });
    await Promise.all([env.handlers.message(0), env.handlers.message(0)]);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment), ['Character: Alice', 'All NPC']);
    assert.equal(env.world.entries[1].content, 'Known NPC=\nname=Alice, role=captain');
    assert.equal(env.calls.save, 1);
});

test('distinct updates still append and numbered entries still increment', async () => {
    const env = setup({ separateUpdateEntries: true });
    env.context.chat.push({ mes: wrap('Name: Alice\nFirst.', true) });
    await env.handlers.message(0);
    env.context.chat.push({ mes: wrap('Name: Alice\nSecond.', true) });
    await env.handlers.message(1);
    // Similar-but-different content must not be treated as duplicate.
    env.context.chat.push({ mes: wrap('Name: Alice\nFirst. Extra line.', true) });
    await env.handlers.message(2);
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment),
        ['Update Alice #1', 'Update Alice #2', 'Update Alice #3']);
    assert.equal(env.calls.save, 3);
});

test('append mode: distinct updates still append to the same entry', async () => {
    const env = setup();
    env.context.chat.push({ mes: wrap('Name: Alice\nFirst.', true) });
    await env.handlers.message(0);
    env.context.chat.push({ mes: wrap('Name: Alice\nSecond.', true) });
    await env.handlers.message(1);
    const entries = Object.values(env.world.entries).filter(e => (e.comment || '').startsWith('Update'));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].content, 'Name: Alice\nFirst.\nName: Alice\nSecond.');
    assert.equal(env.calls.save, 2);
});

test('duplicate detection also matches legacy numbered entries', async () => {
    const env = setup({ separateUpdateEntries: true }, { Test: { entries: {
        0: { uid: 0, comment: 'Update #4 for Alice', content: 'Name: Alice\nOld.' },
    } } });
    await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Name: Alice\nOld.');
    assert.deepEqual(Object.values(env.world.entries).map(e => e.comment), ['Update #4 for Alice']);
    assert.equal(env.calls.save, 0);
    await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Name: Alice\nNew.');
    assert.equal(env.world.entries[1].comment, 'Update Alice #5');
    assert.equal(env.calls.save, 1);
});

// --- Decision model: event path and test hook -------------------------------

test('decision model works through the real MESSAGE_RECEIVED event path (chat mode)', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.__decisionAnswer = 'YES';
    env.context.chat.push({ mes: wrap('<npc name="Alice">Stem.</npc>') + '\n' + wrap('<npc_update name="Alice">Learns to fly.</npc_update>', true) });
    await env.handlers.message(0);
    const updateEntry = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
    assert.equal(updateEntry.disable, false);
    assert.equal(env.context.__fetchCalls.length, 1);
    assert.equal(env.context.__fetchCalls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(env.context.chat[0].mes, '');
});

test('chat mode posts OpenAI-style messages to {baseUrl}/chat/completions', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.__decisionAnswer = 'YES';
    const result = await env.api.testDecisionModel();
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'chat');
    assert.equal(result.url, 'https://openrouter.ai/api/v1/chat/completions');
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.ok(Array.isArray(body.messages));
    assert.equal(body.messages[0].role, 'system');
    assert.match(body.messages[1].content, /Test Dummy/);
    assert.equal(body.max_tokens, 512);
});

test('testDecisionModel hook sends a sample question and reports the parsed answer', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.__decisionAnswer = 'YES';
    const result = await env.api.testDecisionModel();
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'chat');
    assert.equal(result.confirmed, true);
    assert.equal(result.raw, 'YES');
    assert.equal(result.baseUrl, 'https://openrouter.ai/api/v1');
    assert.equal(result.model, 'jev-latest');
    assert.equal(result.hasApiKey, true);
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    const userContent = body.messages[1].content;
    assert.match(userContent, /Test Dummy/);
    assert.match(userContent, /sample character/);
    assert.match(userContent, /learns a completely new skill/);

    env.context.__decisionAnswer = 'NO';
    const negative = await env.api.testDecisionModel();
    assert.equal(negative.ok, true);
    assert.equal(negative.confirmed, false);
});

test('testDecisionModel reports errors instead of throwing; missing key sends no Authorization header', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.__fetchResponder = async () => { throw new Error('api down'); };
    const failed = await env.api.testDecisionModel();
    assert.equal(failed.ok, false);
    assert.match(failed.error, /api down/);
    assert.equal(failed.baseUrl, 'https://openrouter.ai/api/v1');

    const noKey = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1', model: 'm', apiKey: '' } });
    noKey.context.__decisionAnswer = 'YES';
    const okNoKey = await noKey.api.testDecisionModel();
    assert.equal(okNoKey.ok, true);
    assert.equal(okNoKey.hasApiKey, false);
    assert.equal(noKey.context.__fetchCalls[0].options.headers.Authorization, undefined);
});

test('decision answer parsing only accepts an explicit YES', async () => {
    const env = setup();
    assert.equal(env.api.parseDecisionAnswer('YES'), true);
    assert.equal(env.api.parseDecisionAnswer('  yes, it is'), true);
    assert.equal(env.api.parseDecisionAnswer('Yes.'), true);
    assert.equal(env.api.parseDecisionAnswer('NO'), false);
    assert.equal(env.api.parseDecisionAnswer('yesterday'), false);
    assert.equal(env.api.parseDecisionAnswer(''), false);
    assert.equal(env.api.parseDecisionAnswer(undefined), false);
});

test('formatDecisionError flattens the host error cause chain (e.g. 404 Not Found)', () => {
    const env = setup();
    const wrapped = new Error('API request failed', { cause: new Error('Not Found') });
    assert.equal(env.api.formatDecisionError(wrapped), 'API request failed: Not Found');
    assert.equal(env.api.formatDecisionError(new Error('plain')), 'plain');
    assert.equal(env.api.formatDecisionError('string error'), 'string error');
    assert.equal(env.api.formatDecisionError(null), 'Unknown error');
});

test('testDecisionModel reports connection details and HTTP errors with status', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' } });
    env.context.__fetchResponder = async () => ({
        ok: false, status: 404,
        json: async () => ({ error: { code: 404, message: 'Not Found' } }),
    });
    const result = await env.api.testDecisionModel();
    assert.equal(result.ok, false);
    assert.match(result.error, /Not Found/);
    assert.equal(result.mode, 'systemone');
    assert.equal(result.url, 'https://openrouter.ai/api/v1/systemone');
    assert.equal(result.model, 'jev-latest');
    assert.match(result.hint, /chat\/completions/);
});

test('resolveDecisionEndpoint resolves from the own base URL and API mode', () => {
    const conn = baseUrl => ({ decisionConnection: { baseUrl, model: 'm', apiKey: 'k' } });
    const resolve = e => JSON.stringify(e.api.resolveDecisionEndpoint());
    assert.equal(resolve(setup(conn('https://openrouter.ai/api/v1/systemone'))),
        JSON.stringify({ mode: 'systemone', url: 'https://openrouter.ai/api/v1/systemone' }));
    assert.equal(resolve(setup(conn('https://api.nano-gpt.com/api/v1/decisions'))),
        JSON.stringify({ mode: 'decisions', url: 'https://api.nano-gpt.com/api/v1/decisions' }));
    assert.equal(resolve(setup(conn('https://openrouter.ai/api/v1'))),
        JSON.stringify({ mode: 'chat', url: 'https://openrouter.ai/api/v1/chat/completions' }));
    assert.equal(resolve(setup(conn('https://openrouter.ai/api/v1/'))),
        JSON.stringify({ mode: 'chat', url: 'https://openrouter.ai/api/v1/chat/completions' }));
    assert.equal(resolve(setup(conn(''))), JSON.stringify({ mode: 'chat', url: null }));
    assert.equal(resolve(setup({ ...conn('https://openrouter.ai/api/v1'), decisionApiMode: 'decisions' })),
        JSON.stringify({ mode: 'decisions', url: 'https://openrouter.ai/api/v1/decisions' }));
    assert.equal(resolve(setup({ ...conn('https://api.nano-gpt.com/api/v1'), decisionApiMode: 'systemone' })),
        JSON.stringify({ mode: 'systemone', url: 'https://api.nano-gpt.com/api/v1/systemone' }));
    // an already-explicit endpoint URL wins over the mode
    assert.equal(resolve(setup({ ...conn('https://openrouter.ai/api/v1/systemone'), decisionApiMode: 'decisions' })),
        JSON.stringify({ mode: 'systemone', url: 'https://openrouter.ai/api/v1/systemone' }));
});

test('systemone base URL is called directly with a typed noul question and Bearer key', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' } });
    env.context.__noul = 0.96;
    const result = await env.api.testDecisionModel();
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'systemone');
    assert.equal(result.url, 'https://openrouter.ai/api/v1/systemone');
    assert.equal(result.noul, 0.96);
    assert.equal(result.confirmed, true);

    assert.equal(env.context.__fetchCalls.length, 1);
    const call = env.context.__fetchCalls[0];
    assert.equal(call.url, 'https://openrouter.ai/api/v1/systemone');
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.headers.Authorization, 'Bearer sk-test-key');
    const body = JSON.parse(call.options.body);
    assert.equal(body.model, 'jev-latest');
    assert.equal(body.questions.on_character.type, 'noul');
    assert.equal(body.questions.adds_new_information.type, 'noul');
    assert.equal(body.questions.consistent_with_stem.type, 'noul');
    assert.match(body.questions.on_character.instructions, /`proposed_update`/);
    assert.match(body.questions.on_character.instructions, /`character`/);
    assert.match(body.questions.adds_new_information.instructions, /`existing_stem`/);
    assert.match(body.questions.consistent_with_stem.instructions, /`existing_stem`/);
    assert.match(body.questions.on_character.criteria.true, /other people, factions, objects, or topics/);
    assert.doesNotMatch(body.questions.on_character.criteria.true, /Every statement/);
    assert.ok(body.questions.on_character.criteria.false);
    assert.ok(body.questions.adds_new_information.criteria.true);
    assert.ok(body.questions.adds_new_information.criteria.false);
    assert.doesNotMatch(body.questions.adds_new_information.criteria.true, /contradict/);
    assert.ok(body.questions.consistent_with_stem.criteria.true);
    assert.ok(body.questions.consistent_with_stem.criteria.false);
    assert.equal(body.state.character, 'Test Dummy');
    assert.match(body.state.proposed_update, /new skill/);
});

test('decisions mode appends /decisions to the base URL and uses a string state', async () => {
    const env = setup({ useDecisionModel: true, decisionApiMode: 'decisions', decisionConnection: { baseUrl: 'https://api.nano-gpt.com/api/v1', model: 'liquid/d1.2', apiKey: 'sk-nano' } });
    env.context.__noul = 0.8;
    const result = await env.api.testDecisionModel();
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'decisions');
    assert.equal(result.url, 'https://api.nano-gpt.com/api/v1/decisions');
    assert.equal(result.confirmed, true);
    assert.equal(env.context.__fetchCalls[0].options.headers.Authorization, 'Bearer sk-nano');
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.equal(typeof body.state, 'string');
    assert.match(body.state, /character: Test Dummy/);
    assert.match(body.state, /existing_stem:/);
    assert.match(body.state, /proposed_update:/);
    assert.ok(body.questions.on_character.criteria.true);
    assert.ok(body.questions.on_character.criteria.false);
    assert.ok(body.questions.adds_new_information.criteria.true);
    assert.ok(body.questions.consistent_with_stem.criteria.false);
    for (const question of Object.values(body.questions)) {
        for (const text of [question.instructions, question.criteria.true, question.criteria.false]) {
            assert.ok(!text.includes('`'), `string-state question must not contain field references: ${text}`);
        }
    }
    assert.match(body.questions.on_character.instructions, /the proposed update/);
    assert.match(body.questions.on_character.instructions, /the named character/);
    assert.match(body.questions.adds_new_information.instructions, /the existing character stem/);
    assert.equal(body.model, 'liquid/d1.2');
});

test('noul below the threshold does not confirm; HTTP errors are reported with status', async () => {
    const env = setup({ useDecisionModel: true, decisionNoulThreshold: 0.7, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' } });
    env.context.__noul = 0.6;
    const low = await env.api.testDecisionModel();
    assert.equal(low.ok, true);
    assert.equal(low.noul, 0.6);
    assert.equal(low.confirmed, false);

    env.context.__fetchResponder = async () => ({
        ok: false, status: 404,
        json: async () => ({ error: { code: 404, message: 'Not Found' } }),
    });
    const failed = await env.api.testDecisionModel();
    assert.equal(failed.ok, false);
    assert.match(failed.error, /Not Found/);

    env.context.__fetchResponder = async () => ({ ok: false, status: 401, json: async () => ({}) });
    const unauthorized = await env.api.testDecisionModel();
    assert.equal(unauthorized.ok, false);
    assert.match(unauthorized.error, /HTTP 401/);
    assert.match(unauthorized.error, /API key/);
});

test('confirmation requires every noul question to reach the threshold (AND); reported noul is the minimum', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' } });
    env.context.__noulOnCharacter = 0.99;
    env.context.__noulNewInfo = 0.3;
    env.context.__noulConsistent = 0.99;
    const result = await env.api.testDecisionModel();
    assert.equal(result.ok, true);
    assert.equal(result.confirmed, false);
    assert.equal(result.noul, 0.3);
    assert.equal(result.nouls.on_character, 0.99);
    assert.equal(result.nouls.adds_new_information, 0.3);

    env.context.__noulNewInfo = 0.99;
    env.context.__noulConsistent = 0.2;
    const inconsistent = await env.api.testDecisionModel();
    assert.equal(inconsistent.confirmed, false);
    assert.equal(inconsistent.noul, 0.2);
    assert.equal(inconsistent.nouls.consistent_with_stem, 0.2);

    env.context.__noulConsistent = 0.99;
    const allConfirmed = await env.api.testDecisionModel();
    assert.equal(allConfirmed.confirmed, true);
    assert.equal(allConfirmed.noul, 0.99);

    // a missing answer for one question means no confirmation
    env.context.__fetchResponder = async () => ({
        ok: true, status: 200,
        json: async () => ({ answers: { on_character: { noul: 0.99, type: 'noul' } } }),
    });
    const partial = await env.api.testDecisionModel();
    assert.equal(partial.confirmed, false);
    assert.equal(partial.noul, null);
});

test('long stems are capped in the sent prompt but logged in full', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' } });
    const longStem = 'discarded prefix' + 'x'.repeat(400_000);
    const confirmed = await env.api.askDecisionModel('Alice', longStem, 'Learns to fly.');
    assert.equal(confirmed, true);
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.match(body.state.existing_stem, /earlier entries truncated/);
    assert.equal(body.state.existing_stem, '\n[... earlier entries truncated ...]\n' + 'x'.repeat(400_000));
    const log = env.context.extension_settings.characterSaver.decisionLog;
    assert.equal(log[0].stem, longStem);

    // short stems pass through unchanged
    const env2 = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' } });
    await env2.api.askDecisionModel('Alice', 'short stem', 'Learns to fly.');
    const body2 = JSON.parse(env2.context.__fetchCalls[0].options.body);
    assert.equal(body2.state.existing_stem, 'short stem');
    assert.equal(env2.api.truncateStemForPrompt('abc', 10), 'abc');
    assert.equal(env2.api.truncateStemForPrompt('abcdef', 3), '\n[... earlier entries truncated ...]\ndef');
});

test('chat mode asks the positive, concrete relevance question', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.__decisionAnswer = 'YES';
    await env.api.testDecisionModel();
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.match(body.messages[1].content, /not already present in the existing character stem/);
    assert.match(body.messages[1].content, /Answer only with YES or NO/);
});

test('decision gating through the event path uses the systemone endpoint and threshold', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' } });
    env.context.__noul = 0.9;
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Learns to fly.</npc_update>', true) });
    await env.handlers.message(0);
    let updateEntry = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
    assert.equal(updateEntry.disable, false);
    assert.equal(env.context.__fetchCalls.length, 1);
    assert.equal(env.context.__fetchCalls[0].url, 'https://openrouter.ai/api/v1/systemone');
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.match(body.state.existing_stem, /\(none\)/);
    assert.match(body.state.proposed_update, /Learns to fly/);

    const env2 = setup({ useDecisionModel: true, decisionNoulThreshold: 0.95, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' } });
    env2.context.__noul = 0.9;
    env2.context.chat.push({ mes: wrap('<npc_update name="Alice">Learns to swim.</npc_update>', true) });
    await env2.handlers.message(0);
    updateEntry = Object.values(env2.world.entries).find(e => e.comment === 'Update Alice #1');
    assert.equal(updateEntry.disable, true);
});

test('old decisionProfileId setting migrates base URL and model from the connection profile', () => {
    const env = setup({ useDecisionModel: true, decisionProfileId: 'p1' });
    const conn = env.context.extension_settings.characterSaver.decisionConnection;
    assert.equal(conn.baseUrl, 'https://openrouter.ai/api/v1');
    assert.equal(conn.model, 'jev-latest');
    assert.equal('decisionProfileId' in env.context.extension_settings.characterSaver, false);
});

// --- History window + decision log -------------------------------------------

test('history opens in a new window and contains the captured entries', async () => {
    const env = setup();
    env.context.chat.push({ mes: wrap('<npc name="Alice">Desc.</npc>') + '\n' + wrap('<npc_update name="Alice">Grows.</npc_update>', true) });
    await env.api.processMessage(0);
    await env.api.processUpdates(0);
    const win = env.api.openRecentEntriesWindow();
    assert.ok(win);
    assert.equal(env.context.__windowOpens[0][1], 'charSaverRecentEntries');
    const html = env.context.__fakeWindow.document.written;
    assert.ok(html.includes('Character Saver'));
    assert.ok(html.includes('History'));
    assert.ok(html.includes('Alice'));
    assert.ok(html.includes('Update for Alice'));
    assert.ok(html.includes('char-saver-recent-delete'));
    assert.ok(html.includes('char-saver-recent-toggle'));
    const doc = env.api.buildRecentEntriesDocument(env.api.getRecentEntries());
    assert.ok(doc.startsWith('<!DOCTYPE html>'));
});

test('history entries carry the capture timestamp and render it, not the window-open time', async () => {
    const env = setup();
    const before = Date.now();
    env.context.chat.push({ mes: wrap('<npc name="Alice">Desc.</npc>') + '\n' + wrap('<npc_update name="Alice">Grows.</npc_update>', true) });
    await env.api.processMessage(0);
    await env.api.processUpdates(0);
    const after = Date.now();
    const saved = env.context.extension_settings.characterSaver.recentEntries;
    assert.equal(saved.length, 2);
    for (const entry of saved) {
        assert.equal(typeof entry.timestamp, 'number');
        assert.ok(entry.timestamp >= before && entry.timestamp <= after);
    }
    const html = env.api.renderRecentEntriesRows(saved);
    for (const entry of saved) {
        assert.ok(html.includes(new Date(entry.timestamp).toLocaleString()));
    }
    // legacy entries persisted without a timestamp must not show the render time
    const legacy = env.api.renderRecentEntriesRows([{ worldName: 'Test', uid: 7, kind: 'update', characterName: 'Old', comment: 'Update Old #1', preview: '' }]);
    assert.ok(legacy.includes('unknown'));
});

test('recent entries saved before timestamps were stored are backfilled once at load', () => {
    const before = Date.now();
    const env = setup({ recentEntries: [
        { worldName: 'Test', uid: 1, kind: 'update', characterName: 'Old', comment: 'Update Old #1', preview: '', disabled: true },
        { worldName: 'Test', uid: 2, kind: 'character', characterName: 'Older', comment: 'Character: Older', preview: '' },
    ] });
    const after = Date.now();
    const saved = env.context.extension_settings.characterSaver.recentEntries;
    assert.equal(saved.length, 2);
    for (const entry of saved) {
        assert.equal(typeof entry.timestamp, 'number');
        assert.ok(entry.timestamp >= before && entry.timestamp <= after);
    }
    // the history renders the backfilled date, not 'unknown'
    const html = env.api.renderRecentEntriesRows(env.api.getRecentEntries());
    assert.ok(!html.includes('unknown'));
    assert.ok(html.includes(new Date(saved[0].timestamp).toLocaleString()));

    // new captures keep their exact capture time and are not re-backfilled
    env.context.chat.push({ mes: wrap('<npc name="Alice">Desc.</npc>') });
    return env.api.processMessage(0).then(() => {
        const fresh = env.context.extension_settings.characterSaver.recentEntries[0];
        assert.equal(fresh.characterName, 'Alice');
        assert.equal(typeof fresh.timestamp, 'number');
        assert.ok(fresh.timestamp >= after);
        assert.equal(env.context.extension_settings.characterSaver.recentEntries[1].timestamp, saved[1].timestamp);
    });
});

test('decision log records requests with sent data, raw answer and outcome', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn }, { Test: { entries: {
        0: { uid: 0, comment: 'Character: Alice', content: 'Alice stem.', key: ['Alice'] },
    } } });
    env.context.__decisionAnswer = 'YES';
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Learns to fly.</npc_update>', true) });
    await env.api.processUpdates(0);
    env.context.__decisionAnswer = 'NO';
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Learns to swim.</npc_update>', true) });
    await env.api.processUpdates(1);
    env.context.__fetchResponder = async () => { throw new Error('api down'); };
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Breaks.</npc_update>', true) });
    await env.api.processUpdates(2);

    const log = () => env.context.extension_settings.characterSaver.decisionLog;
    assert.equal(log().length, 3);
    // newest first: error, NO, YES
    assert.equal(log()[0].confirmed, false);
    assert.match(log()[0].error, /api down/);
    assert.equal(log()[1].confirmed, false);
    assert.equal(log()[1].raw, 'NO');
    assert.equal(log()[2].confirmed, true);
    assert.equal(log()[2].raw, 'YES');
    assert.equal(log()[2].kind, 'update');
    assert.equal(log()[2].mode, 'chat');
    assert.equal(log()[2].url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.match(log()[2].update, /Learns to fly/);
    assert.match(log()[2].stem, /Alice stem\./);
    assert.equal(typeof log()[2].timestamp, 'number');

    // the test hook is logged as kind 'test'
    env.context.__fetchResponder = null;
    env.context.__decisionAnswer = 'YES';
    await env.api.testDecisionModel();
    assert.equal(log().length, 4);
    assert.equal(log()[0].kind, 'test');
    assert.equal(log()[0].characterName, 'Test Dummy');
    assert.equal(log()[0].confirmed, true);

    // the log is capped and can be cleared
    const env2 = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    for (let i = 0; i < 60; i++) await env2.api.testDecisionModel();
    assert.equal(env2.context.extension_settings.characterSaver.decisionLog.length, 50);
    env2.api.clearDecisionLog();
    assert.equal(env2.context.extension_settings.characterSaver.decisionLog.length, 0);
});

test('decision log window renders entries with raw answer and sent data', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk' } });
    env.context.__noul = 0.9;
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Flies.</npc_update>', true) });
    await env.api.processUpdates(0);
    const win = env.api.openDecisionLogWindow();
    assert.ok(win);
    assert.equal(env.context.__windowOpens[0][1], 'charSaverDecisionLog');
    const html = env.context.__fakeWindow.document.written;
    assert.ok(html.includes('Decision Log'));
    assert.ok(html.includes('CONFIRMED'));
    assert.ok(html.includes('noul 0.9'));
    assert.ok(html.includes('systemone'));
    assert.ok(html.includes('Flies.'));
    assert.ok(html.includes('Sent stem'));
    assert.ok(html.includes('Raw answer'));
    assert.ok(html.includes('char-saver-clear-decision-log'));

    // popup fallback when the window is blocked
    env.context.__windowBlocked = true;
    const blocked = env.api.openDecisionLogWindow();
    assert.equal(blocked, null);
    assert.ok(env.context.__popupCalls.at(-1)[0].includes('Decision Log'));
});

// --- Stage 0: log redaction, delimiter validation, failed-save toasts ------

test('settings logs never contain the decision API key', async () => {
    const env = setup({ decisionConnection: { baseUrl: 'https://api.test/v1', model: 'm', apiKey: 'sk-first-secret' } });
    await vm.runInContext('renderSettings()', env.context);
    const logs = [];
    env.context.console = { log: (...args) => logs.push(args), warn() {}, error() {}, debug() {} };
    const key = env.element('char_saver_decision_api_key');
    key.value = 'sk-second-secret';
    key.listeners.input();
    assert.ok(logs.length > 0);
    const dumped = JSON.stringify(logs);
    assert.ok(!dumped.includes('sk-second-secret'), 'logged settings must not contain the new key');
    assert.ok(!dumped.includes('sk-first-secret'), 'logged settings must not contain the old key');
    assert.ok(dumped.includes('(set)'), 'the redaction placeholder must be visible');
    assert.equal(env.context.extension_settings.characterSaver.decisionConnection.apiKey, 'sk-second-secret');
});

test('empty delimiters disable detection instead of matching everywhere', () => {
    const env = setup({ startDelimiter: '', endDelimiter: '' });
    assert.equal(env.api.detectCharacterBlocks('any text').length, 0);
    assert.equal(env.api.detectUpdateBlocks(wrap('Name: Alice', true)).length, 1);
    const other = setup({ updateStartDelimiter: '', updateEndDelimiter: '' });
    assert.equal(other.api.detectUpdateBlocks('any text').length, 0);
    assert.equal(other.api.detectCharacterBlocks(wrap('Name: Alice')).length, 1);
});

test('delimiter validation warns about empty, identical and overlapping delimiters', async () => {
    const env = setup();
    await vm.runInContext('renderSettings()', env.context);
    const warning = env.element('char_saver_delimiter_warning');
    assert.equal(warning.hidden, true);
    assert.equal(warning.textContent, '');

    const start = env.element('char_saver_start_delimiter');
    start.value = '';
    start.listeners.input();
    assert.equal(warning.hidden, false);
    assert.ok(warning.textContent.includes('Character start delimiter is empty'));

    start.value = '<!-- new character start';
    start.listeners.input();
    const updateStart = env.element('char_saver_update_start_delimiter');
    updateStart.value = '<!-- new character start';
    updateStart.listeners.input();
    assert.ok(warning.textContent.includes('start delimiters are identical'));

    updateStart.value = '<!-- update character start';
    updateStart.listeners.input();
    assert.equal(warning.hidden, true);

    updateStart.value = '<!-- new character start extra';
    updateStart.listeners.input();
    assert.ok(warning.textContent.includes('start delimiters overlap'));
});

test('a failed character save warns via toast and keeps the block', async () => {
    const env = setup();
    const warnings = [];
    env.context.toastr = { warning: (...args) => warnings.push(args), success() {}, info() {} };
    const save = env.context.saveWorldInfo;
    env.context.saveWorldInfo = async () => { throw new Error('save failed'); };
    const original = wrap('<npc name="Alice">Description.</npc>');
    env.context.chat.push({ mes: original });
    await env.api.processMessage(0);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][0], /Could not save 1 character block/);

    env.context.saveWorldInfo = save;
    warnings.length = 0;
    env.context.chat.push({ mes: wrap('<npc name="Bob">Description.</npc>') });
    await env.api.processMessage(1);
    assert.equal(warnings.length, 0);
    assert.ok(Object.values(env.world.entries).some(e => e.comment === 'Character: Bob'));
});

test('a failed update save warns via toast and keeps the block', async () => {
    const env = setup();
    const warnings = [];
    env.context.toastr = { warning: (...args) => warnings.push(args), success() {}, info() {} };
    env.context.saveWorldInfo = async () => { throw new Error('save failed'); };
    const original = wrap('<npc_update name="Alice">Update.</npc_update>', true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][0], /Could not fully process 1 update block/);
});

// --- Stage 1: ask timing, decline memory, decision timeout, name collisions -

test('the lorebook ask happens only for messages with blocks, at most once', async () => {
    const env = setup();
    env.context.chat_metadata = {};
    env.context.POPUP_TYPE = { CONFIRM: 1 };
    let popups = 0;
    env.context.callGenericPopup = async () => { popups++; return false; }; // decline
    const notes = [];
    env.context.toastr = { warning() {}, success() {}, info: (...args) => notes.push(args) };

    // No blocks: no popup at all, even without a configured lorebook.
    env.context.chat.push({ mes: 'Just a normal reply.' });
    await env.handlers.message(0);
    assert.equal(popups, 0);

    // Blocks of both kinds: exactly one popup, which is declined.
    const message = wrap('<npc name="Alice">Creation</npc>') + '\n' + wrap('<npc_update name="Alice">Grows</npc_update>', true);
    env.context.chat.push({ mes: message });
    await env.handlers.message(1);
    assert.equal(popups, 1);
    assert.equal(env.context.chat[1].mes, message);
    assert.ok(notes.some(([text]) => /No lorebook set/.test(text)));

    // The decline is remembered: later messages do not ask again.
    env.context.chat.push({ mes: wrap('<npc name="Bob">Later</npc>') });
    await env.handlers.message(2);
    assert.equal(popups, 1);
    assert.equal(env.context.chat[2].mes, wrap('<npc name="Bob">Later</npc>'));
    assert.equal(env.context.chat_metadata.characterSaverLorebookDeclined, true);

    // Selecting a lorebook clears the decline and re-enables saving.
    env.api.setConfiguredLorebookName('Test');
    assert.equal('characterSaverLorebookDeclined' in env.context.chat_metadata, false);
    await env.handlers.message(2);
    assert.equal(popups, 1);
    assert.ok(Object.values(env.world.entries).some(e => e.comment === 'Character: Bob'));
    assert.equal(env.context.chat[2].mes, '');
});

test('decision requests time out and keep the update block for retry', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.AbortController = class {
        constructor() { this.signal = { aborted: false }; }
        abort() { this.signal.aborted = true; }
    };
    env.context.setTimeout = fn => { fn(); return 1; };
    env.context.clearTimeout = () => {};
    env.context.fetch = async (url, options) => {
        if (options?.signal?.aborted) {
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            throw error;
        }
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) };
    };
    const original = wrap('<npc_update name="Alice">Slow.</npc_update>', true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    const entry = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
    assert.equal(entry.disable, true);
    const log = env.context.extension_settings.characterSaver.decisionLog;
    assert.match(log[0].error, /timed out after 30s/);
    assert.equal(log[0].confirmed, false);
    assert.equal(env.context.chat[0].mes, original);
});

test('the decision timeout setting renders and clamps to 5..300 seconds', async () => {
    const env = setup();
    await vm.runInContext('renderSettings()', env.context);
    const input = env.element('char_saver_decision_timeout');
    assert.equal(input.value, 30);
    input.value = '500';
    input.listeners.input();
    assert.equal(env.context.extension_settings.characterSaver.decisionTimeoutSeconds, 300);
    input.value = '1';
    input.listeners.input();
    assert.equal(env.context.extension_settings.characterSaver.decisionTimeoutSeconds, 5);
    input.value = '20';
    input.listeners.input();
    assert.equal(env.context.extension_settings.characterSaver.decisionTimeoutSeconds, 20);
});

test('auto-created lorebook names avoid same-minute collisions', async () => {
    const env = setup();
    env.context.chat_metadata = {};
    env.context.POPUP_TYPE = { CONFIRM: 1 };
    env.context.callGenericPopup = async () => true;
    const now = new Date();
    // The generated name runs through sanitizeWorldName: ":" becomes a space.
    const time = now.toTimeString().slice(0, 5).replace(':', ' ');
    const base = `Hero Chat Lorebook ${now.toISOString().slice(0, 10)} ${time}`;
    env.worlds[base] = { entries: {} };
    env.context.world_names.push(base);

    env.context.chat.push({ mes: wrap('<npc name="Alice">Creation</npc>') });
    await env.api.processMessage(0);

    const created = env.context.world_names.find(name => name !== 'Test' && name !== base);
    assert.equal(created, `${base} 2`);
    assert.equal(env.context.chat_metadata.characterSaverWorld, created);
    assert.equal(env.worlds[created].entries[0].key[0], 'Alice');
    assert.equal(env.context.chat[0].mes, '');
});

// --- Stage 2: decision outside the write queue, cleanup, log fallback -------

test('a pending decision request does not block other lorebook writes', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    const gate = deferred();
    env.context.__fetchResponder = () => gate.promise;   // decision hangs
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Slow.</npc_update>', true) });
    const pending = env.api.processUpdates(0);
    await new Promise(resolve => setImmediate(resolve));

    // The update entry is already saved (deactivated) while the decision hangs.
    const entry = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
    assert.ok(entry, 'the entry must be saved before the decision answers');
    assert.equal(entry.disable, true);

    // Another write to the same lorebook completes while the decision pends.
    env.context.chat.push({ mes: wrap('<npc name="Bob">Bob stem.</npc>') });
    await env.api.processMessage(1);
    assert.ok(Object.values(env.world.entries).some(e => e.comment === 'Character: Bob'));
    assert.equal(env.world.entries[entry.uid].disable, true);

    gate.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    await pending;
    assert.equal(env.world.entries[entry.uid].disable, false);
    assert.equal(env.context.chat[0].mes, '');
});

test('pausing during a decision preserves the block and allows a clean retry', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    const requestStarted = deferred();
    const answer = deferred();
    env.context.__fetchResponder = () => {
        requestStarted.resolve();
        return answer.promise;
    };
    const original = wrap('<npc_update name="Alice">Slow update.</npc_update>', true);
    env.context.chat.push({ mes: original });
    const pending = env.api.processUpdates(0);
    await requestStarted.promise;
    env.api.setPausedForChat(true);
    answer.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    await pending;
    const entry = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
    assert.equal(entry.disable, true);
    assert.equal(env.context.chat[0].mes, original);

    env.api.setPausedForChat(false);
    env.context.__fetchResponder = null;
    env.context.__decisionAnswer = 'YES';
    await env.api.processUpdates(0);
    const updates = Object.values(env.world.entries).filter(e => e.comment.startsWith('Update Alice'));
    assert.equal(updates.length, 1);
    assert.equal(updates[0].uid, entry.uid);
    assert.equal(updates[0].disable, false);
    assert.equal(env.context.chat[0].mes, '');
});

test('decision-reviewed updates stay isolated when the append preference is off', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.__decisionAnswer = 'NO';
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'First update.'), true);
    env.context.__decisionAnswer = 'YES';
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Second update.'), true);

    const first = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #1');
    const second = Object.values(env.world.entries).find(e => e.comment === 'Update Alice #2');
    assert.equal(first.content, 'First update.');
    assert.equal(first.disable, true);
    assert.equal(second.content, 'Second update.');
    assert.equal(second.disable, false);
    assert.equal(Object.values(env.world.entries).some(e => e.comment === 'Update for Alice'), false);
});

test('changing settings during a decision does not change its activation target', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    await vm.runInContext('renderSettings()', env.context);
    const requestStarted = deferred();
    const answer = deferred();
    env.context.__fetchResponder = () => {
        requestStarted.resolve();
        return answer.promise;
    };
    const pending = env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Pending update.');
    await requestStarted.promise;
    const toggle = env.element('char_saver_use_decision_model');
    toggle.checked = false;
    toggle.listeners.change();
    answer.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) });
    assert.equal(await pending, true);
    assert.equal(env.context.extension_settings.characterSaver.useDecisionModel, false);
    assert.equal(env.world.entries[0].comment, 'Update Alice #1');
    assert.equal(env.world.entries[0].disable, false);
});

test('concurrent decisions activate only their own numbered entries', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    const firstGate = deferred();
    const answers = [
        firstGate.promise,
        Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) }),
    ];
    let call = 0;
    env.context.__fetchResponder = () => answers[call++];

    const first = env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'First update.');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'Second update.'), true);
    assert.equal(env.world.entries[1].comment, 'Update Alice #2');
    assert.equal(env.world.entries[1].disable, false);
    assert.equal(env.world.entries[0].disable, true);

    firstGate.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'NO' } }] }) });
    assert.equal(await first, true);
    assert.equal(env.world.entries[0].comment, 'Update Alice #1');
    assert.equal(env.world.entries[0].disable, true);
    assert.equal(env.world.entries[1].disable, false);
});

test('separate mode: decisions activate their own numbered entry', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn, separateUpdateEntries: true });
    env.context.__decisionAnswer = 'YES';
    assert.equal(await env.api.createOrUpdateLorebookEntry('Test', 'Alice', 'One.'), true);
    assert.equal(env.world.entries[0].disable, false);
    assert.equal(env.world.entries[0].comment, 'Update Alice #1');
});

test('the decision-log fallback popup reuses the rendered rows', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: decisionConn });
    env.context.__decisionAnswer = 'YES';
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">Flies.</npc_update>', true) });
    await env.api.processUpdates(0);
    env.context.__windowBlocked = true;
    assert.equal(env.api.openDecisionLogWindow(), null);
    const popup = env.context.__popupCalls.at(-1)[0];
    assert.ok(popup.includes('Decision Log'));
    assert.ok(popup.includes('CONFIRMED'));
    assert.ok(!popup.includes('<!DOCTYPE'), 'the fallback shows rows, not the whole window document');
});

// --- NPC intro/evolve contract ---------------------------------------------

function contractXml(body, attributes = 'name="Alice" timestamp="2025-01-02T03:04"') {
    return `<npc_update ${attributes}>\n${body}\n</npc_update>`;
}

function chatJsonResponse(content) {
    return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content } }] }),
    };
}

function candidateIdsFromChatOptions(options) {
    const body = JSON.parse(options.body);
    const prompt = body.messages[1].content;
    const marker = 'Candidates (JSON):\n';
    const start = prompt.indexOf(marker) + marker.length;
    const end = prompt.indexOf('\n\nReturn only JSON', start);
    return JSON.parse(prompt.slice(start, end)).map(candidate => candidate.id);
}

function acceptedAllChatResponse(options) {
    return chatJsonResponse(JSON.stringify({ accepted: candidateIdsFromChatOptions(options) }));
}

test('contract parser removes unknown attributes, extra XML attributes and invalid formats', () => {
    const env = setup();
    const prepared = env.api.prepareContractUpdate(contractXml([
        '- Age= 34',
        '- Apparent age= early thirties',
        '- Role= captain of the guard',
        '- head= Short black hair',
        '- Color= #12aBcF',
        '- Color= #xyz',
        '- Status= Promoted',
        '- Trait= Patient',
    ].join('\n'), 'name="Alice" timestamp="2025-01-02T03:04" location="Harbor" color="#fff"'));
    assert.equal(prepared.contract, true);
    assert.equal(prepared.retryable, false);
    assert.deepEqual(Array.from(prepared.candidates, candidate => candidate.attribute),
        ['Age', 'head', 'Color', 'Trait']);
    assert.match(prepared.content, /- Age= 34/);
    assert.match(prepared.content, /- head= Short black hair/);
    assert.match(prepared.content, /- Color= #12aBcF/);
    assert.match(prepared.content, /- Trait= Patient/);
    assert.doesNotMatch(prepared.content, /location=|color=#fff|early thirties|captain of the guard|#xyz|Status/);
    const subset = env.api.buildContractContent(prepared, ['candidate_0', 'candidate_3']);
    assert.match(subset, /- Age= 34/);
    assert.match(subset, /- Trait= Patient/);
    assert.doesNotMatch(subset, /- head=|- Color=/);
});

test('contract parser filters relationship properties independently and rejects malformed envelopes', () => {
    const env = setup();
    const prepared = env.api.prepareContractUpdate(contractXml([
        '- Relationships=',
        '  - Bob= role=friend; trust=high; =bad; role=too many words here',
        '  - not a relationship line',
        '  - Carol= role=sister; affection=',
    ].join('\n')));
    assert.equal(prepared.candidates.length, 3);
    assert.match(prepared.content, /Bob= role=friend; trust=high/);
    assert.match(prepared.content, /Carol= role=sister/);
    assert.doesNotMatch(prepared.content, /=bad|too many words|not a relationship|affection/);

    assert.equal(env.api.prepareContractUpdate('<npc_update name="Alice">Legacy prose.</npc_update>').contract, false);
    assert.equal(env.api.prepareContractUpdate(contractXml('- Trait= Calm', 'name="Alice"')).retryable, true);
    assert.equal(env.api.prepareContractUpdate(contractXml('- Trait= Calm', 'name="Alice" timestamp="yesterday"')).retryable, true);
    assert.equal(env.api.prepareContractUpdate('<npc name="Alice" timestamp="2025-01-02T03:04">\n- Trait= Calm\n</npc>').retryable, true);
});

test('an update with no structurally valid fields is finally rejected without a write or LLM call', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    const original = wrap(contractXml('- Status= Promoted\n- Role= too many words here'), true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(Object.keys(env.world.entries).length, 0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(env.context.chat[0].mes, '');
});

test('a valid contract update without a decision connection stays retryable and is not saved', async () => {
    const env = setup();
    const original = wrap(contractXml('- Trait= Calm'), true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(Object.keys(env.world.entries).length, 0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(env.context.extension_settings.characterSaver.decisionLog[0].retryable, true);
});

test('chat contract review saves only accepted facts and sends the full stem without the story', async () => {
    const env = setup({ decisionConnection: testDecisionConnection }, { Test: { entries: {
        0: { uid: 0, comment: 'Character: Alice', content: 'Existing calm stem.', key: ['Alice'] },
    } } });
    env.context.__decisionAnswer = JSON.stringify({ accepted: ['candidate_0', 'candidate_2'] });
    const update = contractXml([
        '- Behaviour= Habitual patience',
        '- Intimacy= explicit scene reaction',
        '- Goals= no longer seeks revenge',
    ].join('\n'));
    env.context.chat.push({ mes: `Alice repeatedly practices patience.\n${wrap(update, true)}` });
    await env.api.processUpdates(0);
    const saved = Object.values(env.world.entries).find(entry => entry.comment === 'Update Alice #1');
    assert.ok(saved);
    assert.equal(saved.disable, false);
    assert.match(saved.content, /- Behaviour= Habitual patience/);
    assert.match(saved.content, /- Goals= no longer seeks revenge/);
    assert.doesNotMatch(saved.content, /Intimacy|explicit scene reaction/);
    assert.equal(env.context.chat[0].mes, 'Alice repeatedly practices patience.');
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.match(body.messages[0].content, /Intimacy never contains sexual acts/);
    assert.doesNotMatch(body.messages[0].content, /current in-story date and time/);
    assert.match(body.messages[1].content, /Envelope timestamp: 2025-01-02T03:04/);
    assert.match(body.messages[1].content, /Existing calm stem\./);
    assert.doesNotMatch(JSON.stringify(body), /Alice repeatedly practices patience\./);
    const log = env.context.extension_settings.characterSaver.decisionLog[0];
    assert.equal(log.kind, 'contract');
    assert.equal('story' in log, false);
    assert.equal(log.confirmed, true);
    assert.doesNotMatch(log.acceptedUpdate, /Intimacy/);
    assert.doesNotMatch(env.context.extension_settings.characterSaver.recentEntries[0].preview, /Intimacy/);
});

test('ambiguous chat contract answers and unknown fact IDs never save partial content', async () => {
    for (const answer of ['Maybe', '{"accepted":["candidate_99"]}', '{"accepted":"candidate_0"}', '{"accepted":["candidate_0"]} trailing']) {
        const env = setup({ decisionConnection: testDecisionConnection });
        env.context.__decisionAnswer = answer;
        const original = wrap(contractXml('- Trait= Calm\n- Goals= Find answers'), true);
        env.context.chat.push({ mes: original });
        await env.api.processUpdates(0);
        assert.equal(Object.keys(env.world.entries).length, 0);
        assert.equal(env.calls.save, 0);
        assert.equal(env.context.chat[0].mes, original);
        assert.equal(env.context.extension_settings.characterSaver.decisionLog[0].retryable, true);
    }
});

test('a clear semantic contract rejection removes the block without creating an entry', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    env.context.__decisionAnswer = JSON.stringify({ accepted: [] });
    env.context.chat.push({ mes: wrap(contractXml('- Behaviour= Temporary panic'), true) });
    await env.api.processUpdates(0);
    assert.equal(Object.keys(env.world.entries).length, 0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, '');
    const log = env.context.extension_settings.characterSaver.decisionLog[0];
    assert.equal(log.confirmed, false);
    assert.equal(log.rejected, true);
    assert.equal(log.retryable, false);
});

test('systemone contract review filters per noul and sends the complete stem at the limit', async () => {
    const stem = 'x'.repeat(400_000);
    const env = setup({
        decisionNoulThreshold: 0.7,
        decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' },
    }, { Test: { entries: {
        0: { uid: 0, comment: 'Character: Alice', content: stem, key: ['Alice'] },
    } } });
    env.context.__contractNouls = { candidate_0_quality: 0.9, candidate_1_durability: 0.2, candidate_2_novelty: 0.8 };
    const update = contractXml('- Trait= Patient\n- Behaviour= Scene-only panic\n- Goals= Find her brother');
    env.context.chat.push({ mes: `The story establishes lasting facts.\n${wrap(update, true)}` });
    await env.api.processUpdates(0);
    const saved = Object.values(env.world.entries).find(entry => entry.comment === 'Update Alice #1');
    assert.match(saved.content, /- Trait= Patient/);
    assert.match(saved.content, /- Goals= Find her brother/);
    assert.doesNotMatch(saved.content, /Behaviour|Scene-only panic/);
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.equal(Object.keys(body.questions).length, 15);
    assert.equal(body.state.existing_stem, stem);
    assert.equal(body.state.timestamp, '2025-01-02T03:04');
    assert.equal('story' in body.state, false);
    assert.doesNotMatch(JSON.stringify(body), /The story establishes lasting facts\./);
    assert.ok(body.questions.candidate_0_novelty.criteria.true);
    assert.ok(body.questions.candidate_0_novelty.criteria.false);
});

test('an overlong contract stem stays retryable without a request or silent truncation', async () => {
    const longStem = 'x'.repeat(400_001);
    const env = setup({
        decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' },
    }, { Test: { entries: {
        0: { uid: 0, comment: 'Character: Alice', content: longStem, key: ['Alice'] },
    } } });
    const original = wrap(contractXml('- Trait= Patient'), true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(Object.keys(env.world.entries).length, 1);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(env.context.chat[0].mes, original);
    const log = env.context.extension_settings.characterSaver.decisionLog[0];
    assert.equal(log.retryable, true);
    assert.match(log.error, /400000-character/);
    assert.equal(log.stem, longStem);
});

test('a missing systemone fact answer keeps the whole update retryable', async () => {
    const env = setup({ decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk-test-key' } });
    env.context.__fetchResponder = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ answers: { candidate_0: { noul: 0.99, type: 'noul' } } }),
    });
    const original = wrap(contractXml('- Trait= Calm\n- Goals= Find answers'), true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(Object.keys(env.world.entries).length, 0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(env.context.extension_settings.characterSaver.decisionLog[0].retryable, true);
});

test('canonical final content is duplicate-checked after filtering', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    env.context.__decisionAnswer = JSON.stringify({ accepted: ['candidate_0'] });
    const update = contractXml('- Trait= Calm\n- Intimacy= rejected scene detail');
    env.context.chat.push({ mes: wrap(update, true) }, { mes: wrap(update, true) });
    await env.api.processUpdates(0);
    await env.api.processUpdates(1);
    assert.equal(Object.values(env.world.entries).filter(entry => entry.comment.startsWith('Update Alice')).length, 1);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.__fetchCalls.length, 2);
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters[0].lastNumber, 1);
    assert.equal(env.context.chat[0].mes, '');
    assert.equal(env.context.chat[1].mes, '');
});

test('a stem change during contract review causes a fresh review before commit', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection }, { Test: { entries: {
        0: { uid: 0, comment: 'Character: Alice', content: 'Old stem.', key: ['Alice'] },
    } } });
    const started = deferred();
    const firstAnswer = deferred();
    let requests = 0;
    const bodies = [];
    env.context.__fetchResponder = (url, options) => {
        requests++;
        bodies.push(JSON.parse(options.body));
        if (requests === 1) {
            started.resolve();
            return firstAnswer.promise;
        }
        return acceptedAllChatResponse(options);
    };
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Patient'), true) });
    const pending = env.api.processUpdates(0);
    await started.promise;
    env.world.entries[1] = { uid: 1, comment: 'Update Alice #1', content: 'New active fact.', disable: false };
    firstAnswer.resolve(acceptedAllChatResponse(env.context.__fetchCalls[0].options));
    await pending;
    assert.equal(requests, 2);
    assert.match(bodies[1].messages[1].content, /New active fact\./);
    assert.equal(env.calls.save, 1);
    assert.ok(Object.values(env.world.entries).some(entry => entry.comment === 'Update Alice #2'));
});

test('pausing during contract review prevents the write and allows a clean retry', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    const started = deferred();
    const answer = deferred();
    env.context.__fetchResponder = (url, options) => {
        started.resolve();
        return answer.promise;
    };
    const original = wrap(contractXml('- Trait= Calm'), true);
    env.context.chat.push({ mes: original });
    const pending = env.api.processUpdates(0);
    await started.promise;
    env.api.setPausedForChat(true);
    answer.resolve(acceptedAllChatResponse(env.context.__fetchCalls[0].options));
    await pending;
    assert.equal(Object.keys(env.world.entries).length, 0);
    assert.equal(env.context.chat[0].mes, original);
    env.api.setPausedForChat(false);
    env.context.__fetchResponder = null;
    await env.api.processUpdates(0);
    assert.equal(Object.values(env.world.entries).filter(entry => entry.comment === 'Update Alice #1').length, 1);
    assert.equal(env.context.chat[0].mes, '');
});

test('same-reply contract updates merge into creation without an update entry or counter', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    const creation = `<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n- Role= merchant\n- Relationships=\n  - Bob= role=friend; trust=low\n- Trait= Calm\n</npc>`;
    const update = contractXml([
        '- Age= 31',
        '- Goals= Find her brother',
        '- Relationships=',
        '  - Bob= trust=high; affection=warm',
        '  - Carol= role=sister',
        '- Status= remove me',
    ].join('\n'));
    env.context.chat.push({ mes: `Story: Alice grows.\n${wrap(creation)}\n${wrap(update, true)}` });
    await env.handlers.message(0);
    const entries = Object.values(env.world.entries);
    assert.deepEqual(entries.map(entry => entry.comment), ['Character: Alice', 'All NPC']);
    const character = entries[0];
    assert.match(character.content, /- Age= 31/);
    assert.doesNotMatch(character.content, /- Age= 30/);
    assert.match(character.content, /- Goals= Find her brother/);
    assert.match(character.content, /- Trait= Calm/);
    assert.match(character.content, /Bob= role=friend; trust=high; affection=warm/);
    assert.match(character.content, /Carol= role=sister/);
    assert.doesNotMatch(character.content, /Status|remove me|trust=low/);
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters.length, 0);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.chat[0].mes, 'Story: Alice grows.');
    assert.equal(env.context.extension_settings.characterSaver.decisionLog[0].kind, 'contract-merge');
});

test('a failed same-reply merge keeps both blocks and never falls back to a standalone update', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    const creation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n- Trait= Calm\n</npc>';
    const update = contractXml('- Goals= Find her brother');
    const original = `Story.\n${wrap(creation)}\n${wrap(update, true)}`;
    env.context.chat.push({ mes: original });
    env.context.__fetchResponder = async () => { throw new Error('temporary outage'); };
    await env.handlers.message(0);
    assert.equal(Object.keys(env.world.entries).length, 0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, original);

    env.context.__fetchResponder = null;
    await env.handlers.message(0);
    const entries = Object.values(env.world.entries);
    assert.deepEqual(entries.map(entry => entry.comment), ['Character: Alice', 'All NPC']);
    assert.match(entries[0].content, /- Goals= Find her brother/);
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters.length, 0);
    assert.equal(env.context.chat[0].mes, 'Story.');
});

test('the contract schema covers every mandatory and optional intro attribute', () => {
    const env = setup();
    const prepared = env.api.prepareContractUpdate(contractXml([
        '- Age= 30',
        '- Apparent age= 32',
        '- Role= merchant',
        '- head= Short hair',
        '- body= Tall',
        '- attire= Cloak',
        '- Behaviour= Habitual calm',
        '- Speech= Terse sentences',
        '- Color= #AABBCC',
        '- Background= Former soldier',
        '- Goals= Find family',
        '- Beliefs= Value loyalty',
        '- Preferences= Drink tea',
        '- Dislikes= Cruelty',
        '- Intimacy= Clear boundaries',
        '- Skills= Swordsmanship',
        '- Trait= Kind',
        '- Relationships=',
        '  - Bob= role=friend',
    ].join('\n')));
    const expected = ['Age', 'Apparent age', 'Role', 'head', 'body', 'attire', 'Behaviour', 'Speech',
        'Color', 'Background', 'Relationships', 'Goals', 'Beliefs', 'Preferences', 'Dislikes',
        'Intimacy', 'Skills', 'Trait'];
    assert.deepEqual(Array.from(prepared.candidates, candidate => candidate.attribute).sort(), expected.sort());
});

test('invalid calendar timestamps, nested elements, and non-finite nouls fail closed', () => {
    const env = setup();
    assert.equal(env.api.prepareContractUpdate(contractXml('- Trait= Calm', 'name="Alice" timestamp="2025-02-29T10:00"')).retryable, true);
    assert.equal(env.api.prepareContractUpdate(contractXml('- Trait= Calm', 'name="Alice" timestamp="2024-02-29T10:00"')).retryable, false);
    const nested = '<npc_update name="Alice" timestamp="2025-01-02T03:04">\n- Trait= Calm\n'
        + '<npc_update name="Bob" timestamp="2025-01-02T03:04">\n- Trait= Bold\n</npc_update>\n</npc_update>';
    assert.equal(env.api.prepareContractUpdate(nested).retryable, true);
    const prepared = env.api.prepareContractUpdate(contractXml('- Trait= Calm'));
    const parsed = env.api.parseContractDecisionsResponse({ answers: { candidate_0_relevance: { noul: 2 }, candidate_0_character_specificity: { noul: 1 }, candidate_0_quality: { noul: 1 },
        candidate_0_novelty: { noul: 1 }, candidate_0_durability: { noul: 1 } } }, prepared);
    assert.equal(parsed.retryable, true);
    assert.deepEqual(Array.from(parsed.acceptedIds), []);
});

test('exact duplicate facts are removed before semantic review', () => {
    const env = setup();
    const prepared = env.api.prepareContractUpdate(contractXml([
        '- Trait= Calm',
        '- Trait= Calm',
        '- Relationships=',
        '  - Bob= role=friend; trust=high',
        '  - Bob= role=friend; trust=high',
    ].join('\n')));
    assert.equal(prepared.candidates.length, 3);
    assert.equal((prepared.content.match(/- Trait=/g) || []).length, 1);
    assert.equal((prepared.content.match(/- Bob=/g) || []).length, 1);
    assert.match(prepared.content, /Bob= role=friend; trust=high/);
});

test('systemone contract questions reference the exact candidate array entry', () => {
    const env = setup({ decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk' } });
    const prepared = env.api.prepareContractUpdate(contractXml('- Trait= Calm'));
    const body = env.api.buildContractDecisionsPayload('systemone', 'Alice', 'Existing stem.', prepared);
    assert.match(body.questions.candidate_0_novelty.instructions, /`candidates\[0\]`/);
    assert.doesNotMatch(body.questions.candidate_0_novelty.instructions, /`candidate_0`/);
    assert.equal(body.state.candidates[0].id, 'candidate_0');
    assert.match(body.questions.candidate_0_novelty.criteria.true, /agreements/);
});

test('decisions mode uses a labeled string state and filters by candidate noul', async () => {
    const env = setup({
        decisionApiMode: 'decisions',
        decisionConnection: { baseUrl: 'https://api.nano-gpt.com/api/v1', model: 'liquid/d1.2', apiKey: 'sk-nano' },
    });
    env.context.__contractNouls = { candidate_0_relevance: 0.9, candidate_1_quality: 0.1 };
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Patient\n- Behaviour= Temporary panic'), true) });
    await env.api.processUpdates(0);
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.equal(typeof body.state, 'string');
    assert.match(body.state, /contract_rules:/);
    assert.match(body.state, /timestamp: 2025-01-02T03:04/);
    assert.match(body.state, /candidates:/);
    for (const question of Object.values(body.questions)) {
        assert.ok(!question.instructions.includes('`'), question.instructions);
        assert.ok(question.criteria.true && question.criteria.false);
    }
    assert.match(body.questions.candidate_0_novelty.instructions, /candidate candidate_0 from the candidates JSON/);
    assert.match(body.questions.candidate_0_novelty.instructions, /the named character/);
    assert.match(body.questions.candidate_0_novelty.instructions, /the complete existing character stem/);
    const saved = Object.values(env.world.entries).find(entry => entry.comment === 'Update Alice #1');
    assert.match(saved.content, /- Trait= Patient/);
    assert.doesNotMatch(saved.content, /Behaviour|Temporary panic/);
});

test('clear contract rejection can be activated from its decision log button', async () => {
    const env = setup({
        decisionApiMode: 'decisions',
        decisionConnection: { baseUrl: 'https://api.nano-gpt.com/api/v1', model: 'liquid/d1.2', apiKey: 'sk-nano' },
    });
    env.context.__contractNouls = { candidate_0_durability: 0.03 };
    const content = contractXml(
        '- Background= Signs a lasting contract with the Harbour Guild',
        `name="Kira 'Kiki' Brandt" timestamp="2026-12-30T21:23"`
    );
    env.context.chat.push({ mes: wrap(content, true) });
    await env.api.processUpdates(0);

    assert.equal(Object.keys(env.world.entries).length, 0);
    assert.equal(env.context.chat[0].mes, '');
    const log = env.api.getDecisionLog()[0];
    assert.equal(log.kind, 'contract');
    assert.equal(log.rejected, true);
    assert.equal(log.confirmed, false);
    assert.equal(log.noul, 0.03);
    assert.equal(log.worldName, 'Test');
    assert.ok(env.api.renderDecisionLogRows(env.api.getDecisionLog()).includes('char-saver-decision-approve'));

    const button = {
        dataset: { index: '0' },
        disabled: false,
        listeners: {},
        addEventListener(type, handler) { this.listeners[type] = handler; },
    };
    const list = {
        innerHTML: '',
        querySelectorAll: selector => selector === 'button.char-saver-decision-approve' ? [button] : [],
    };
    const container = {
        querySelector: selector => selector === '#char-saver-decision-log' ? list : null,
    };
    const wire = vm.runInContext('wireDecisionLogContainer', env.context);
    wire(container, {});
    await button.listeners.click();

    assert.equal(button.disabled, false);
    assert.equal(env.context.__fetchCalls.length, 1, 'manual override must not call the decision model again');
    const saved = Object.values(env.world.entries).find(entry => entry.comment.startsWith('Update '));
    assert.ok(saved);
    assert.equal(saved.disable, false);
    assert.match(saved.content, /lasting contract with the Harbour Guild/);
    assert.equal(env.api.getRecentEntries()[0].disabled, false);
    assert.equal(env.api.getDecisionLog()[0].manualOverride, 'activated');
    assert.equal(env.api.getDecisionLog()[0].uid, saved.uid);
    assert.ok(list.innerHTML.includes('Current entry:'));
    assert.ok(list.innerHTML.includes('ACTIVE'));
    assert.ok(!list.innerHTML.includes('char-saver-decision-approve'));
});

test('legacy rejection log keeps world and uid for manual activation', async () => {
    const env = setup({
        useDecisionModel: true,
        decisionConnection: { baseUrl: 'https://openrouter.ai/api/v1/systemone', model: 'jev-latest', apiKey: 'sk' },
    });
    env.context.__noul = 0.03;
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">A new lasting fact.</npc_update>', true) });
    await env.api.processUpdates(0);

    const log = env.api.getDecisionLog()[0];
    assert.equal(log.worldName, 'Test');
    assert.equal(typeof log.uid, 'number');
    assert.equal(env.world.entries[log.uid].disable, true);
    assert.ok(env.api.renderDecisionLogRows(env.api.getDecisionLog()).includes('char-saver-decision-approve'));
    assert.ok(env.api.openDecisionLogWindow());
    assert.ok(env.context.__fakeWindow.document.written.includes('char-saver-decision-approve'));

    assert.equal(await env.api.activateDecisionLogEntry(log), true);
    assert.equal(env.world.entries[log.uid].disable, false);
    assert.equal(log.manualOverride, 'activated');
    const html = env.api.renderDecisionLogRows(env.api.getDecisionLog());
    assert.ok(html.includes('Current entry:'));
    assert.ok(html.includes('ACTIVE'));
    assert.ok(!html.includes('char-saver-decision-approve'));
    assert.ok(env.context.__fakeWindow.document.written.includes('ACTIVE'));
    assert.ok(!env.context.__fakeWindow.document.written.includes('char-saver-decision-approve'));
});

test('pause immediately after a merged creation save cannot leave a standalone update behind', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    const creation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n- Trait= Calm\n</npc>';
    const update = contractXml('- Goals= Find her brother');
    env.context.chat.push({ mes: `Story.\n${wrap(creation)}\n${wrap(update, true)}` });
    const save = env.context.saveWorldInfo;
    env.context.saveWorldInfo = async (...args) => {
        await save(...args);
        env.api.setPausedForChat(true);
    };
    await env.handlers.message(0);
    assert.equal(env.context.chat[0].mes, 'Story.');
    assert.deepEqual(Object.values(env.world.entries).map(entry => entry.comment), ['Character: Alice', 'All NPC']);
    env.api.setPausedForChat(false);
    await env.handlers.message(0);
    assert.equal(Object.values(env.world.entries).filter(entry => entry.comment.startsWith('Update')).length, 0);
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters.length, 0);
});

test('standalone processing also defers a failed same-reply merge instead of saving it separately', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    const creation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n</npc>';
    const update = contractXml('- Goals= Find her brother');
    const original = `Story.\n${wrap(creation)}\n${wrap(update, true)}`;
    env.context.chat.push({ mes: original });
    env.context.__fetchResponder = async () => { throw new Error('temporary outage'); };
    await env.api.processMessage(0);
    await env.api.processUpdates(0);
    assert.equal(Object.keys(env.world.entries).length, 0);
    assert.equal(env.context.chat[0].mes, original);
});

test('a mixed sibling wrapper merges the new NPC and saves only the independent update', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    const creation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n</npc>';
    const aliceUpdate = contractXml('- Goals= Find her brother');
    const bobUpdate = contractXml('- Trait= Bold', 'name="Bob" timestamp="2025-01-02T03:04"');
    env.context.chat.push({ mes: `Story.\n${wrap(creation)}\n${wrap(`${aliceUpdate}\n${bobUpdate}`, true)}` });
    await env.handlers.message(0);
    const entries = Object.values(env.world.entries);
    assert.deepEqual(entries.map(entry => entry.comment), ['Character: Alice', 'All NPC', 'Update Bob #1']);
    assert.match(entries[0].content, /- Goals= Find her brother/);
    assert.match(entries[2].content, /- Trait= Bold/);
    assert.equal(env.context.chat[0].mes, 'Story.');
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters.length, 1);
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters[0].characterName, 'Bob');
});

test('a contract duplicate reuses an identity-valid retry entry with fresh activation checks', async () => {
    const finalContent = '<npc_update name="Alice" timestamp="2025-01-02T03:04">\n- Trait= Calm\n</npc_update>';
    const env = setup({
        separateUpdateEntries: true,
        decisionConnection: testDecisionConnection,
        retryableUpdateEntries: { '["Test","1"]': { identity: 'retry-current' } },
    }, { Test: { entries: {
        0: { uid: 0, comment: 'Character: Alice', content: 'Existing stem.', key: ['Alice'] },
        1: { uid: 1, comment: 'Update Alice #1', content: finalContent, disable: true, characterSaverIdentity: 'retry-current' },
    } } });
    env.context.__decisionAnswer = JSON.stringify({ accepted: ['candidate_0'] });
    const update = contractXml('- Trait= Calm\n- Intimacy= rejected detail');
    env.context.chat.push({ mes: wrap(update, true) });
    await env.api.processUpdates(0);
    assert.equal(env.world.entries[1].disable, false);
    assert.equal(Object.keys(env.world.entries).length, 2);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters.length, 0);
    assert.equal(env.context.chat[0].mes, '');
});

test('an ambiguous creation relationship layout fails the merge instead of dropping content', () => {
    const env = setup();
    const creation = '<npc name="Alice">\n- Relationships=\n  - Bob= role=friend\norphan text\n- Trait= Calm\n</npc>';
    const merged = env.api.mergeContractFieldsIntoCreation(creation, [{
        attribute: 'Relationships',
        relationships: [{ name: 'Carol', properties: [{ name: 'role', value: 'sister' }] }],
    }]);
    assert.equal(merged, null);
});

test('an edited creation aborts before save and keeps both source blocks', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    const creation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n</npc>';
    const update = contractXml('- Goals= Find her brother');
    const original = `Story.\n${wrap(creation)}\n${wrap(update, true)}`;
    env.context.chat.push({ mes: original });
    const started = deferred();
    const answer = deferred();
    env.context.__fetchResponder = () => {
        started.resolve();
        return answer.promise;
    };
    const pending = env.handlers.message(0);
    await started.promise;
    const edited = original.replace('- Age= 30', '- Age= 99');
    env.context.chat[0].mes = edited;
    answer.resolve(acceptedAllChatResponse(env.context.__fetchCalls[0].options));
    await pending;
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, edited);
    assert.equal(Object.keys(env.world.entries).length, 0);
});

test('a real regeneration rerun processes the edited creation once without duplicates', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    const creation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n</npc>';
    const update = contractXml('- Goals= Find her brother');
    const original = `Story.\n${wrap(creation)}\n${wrap(update, true)}`;
    env.context.chat.push({ mes: original });
    const started = deferred();
    const answer = deferred();
    let requests = 0;
    env.context.__fetchResponder = (url, options) => {
        requests++;
        if (requests === 1) {
            started.resolve();
            return answer.promise;
        }
        return acceptedAllChatResponse(options);
    };
    const pending = env.handlers.message(0);
    await started.promise;
    env.context.chat[0].mes = original.replace('- Age= 30', '- Age= 99');
    const regenerationEvent = env.handlers.message(0);
    answer.resolve(acceptedAllChatResponse(env.context.__fetchCalls[0].options));
    await Promise.all([pending, regenerationEvent]);
    const characters = Object.values(env.world.entries).filter(entry => entry.comment === 'Character: Alice');
    assert.equal(characters.length, 1);
    assert.match(characters[0].content, /- Age= 99/);
    assert.match(characters[0].content, /- Goals= Find her brother/);
    assert.equal(env.calls.save, 1);
    assert.equal(requests, 2);
    assert.equal(env.context.chat[0].mes, 'Story.');
});

test('an unrelated edited creation does not block an independent merge cleanup', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    const aliceCreation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n</npc>';
    const bobCreation = '<npc name="Bob" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 40\n</npc>';
    const aliceUpdate = contractXml('- Goals= Find her brother');
    const bobUpdate = contractXml('- Skills= Swordsmanship', 'name="Bob" timestamp="2025-01-02T03:04"');
    const original = `Story.\n${wrap(aliceCreation)}\n${wrap(aliceUpdate, true)}\n${wrap(bobCreation)}\n${wrap(bobUpdate, true)}`;
    env.context.chat.push({ mes: original });
    const bobReviewStarted = deferred();
    const bobAnswer = deferred();
    let requests = 0;
    env.context.__fetchResponder = (url, options) => {
        requests++;
        if (requests === 2) {
            bobReviewStarted.resolve();
            return bobAnswer.promise;
        }
        return acceptedAllChatResponse(options);
    };
    const pending = env.handlers.message(0);
    await bobReviewStarted.promise;
    env.context.chat[0].mes = original.replace('- Age= 40', '- Age= 99');
    bobAnswer.resolve(acceptedAllChatResponse(env.context.__fetchCalls[1].options));
    await pending;
    assert.equal(env.calls.save, 1);
    assert.deepEqual(Object.values(env.world.entries).map(entry => entry.comment), ['Character: Alice', 'All NPC']);
    assert.ok(!env.context.chat[0].mes.includes(aliceCreation));
    assert.ok(!env.context.chat[0].mes.includes(aliceUpdate));
    assert.ok(env.context.chat[0].mes.includes('- Age= 99'));
    assert.ok(env.context.chat[0].mes.includes(bobUpdate));
});

test('a fixed-point truncation marker stem still fails the length cap', async () => {
    const stem = `\n[... earlier entries truncated ...]\n${'x'.repeat(400_000)}`;
    const env = setup({ decisionConnection: testDecisionConnection });
    assert.equal(env.api.truncateStemForPrompt(stem), stem);
    env.world.entries[0] = { uid: 0, comment: 'Character: Alice', content: stem, key: ['Alice'] };
    const original = wrap(contractXml('- Trait= Calm'), true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(env.context.extension_settings.characterSaver.decisionLog[0].retryable, true);
});

test('regeneration from contract-plus-legacy to duplicate legacy uses only the fresh plan', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    const creation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n</npc>';
    const contractUpdate = contractXml('- Goals= Find her brother');
    const legacyUpdate = '<npc name="Alice">Legacy prose.</npc>';
    const original = `Story.\n${wrap(creation)}\n${wrap(contractUpdate, true)}\n${wrap(legacyUpdate, true)}`;
    const regenerated = `Story.\n${wrap(creation)}\n${wrap(legacyUpdate, true)}\n${wrap(legacyUpdate, true)}`;
    env.context.chat.push({ mes: original });
    const started = deferred();
    const answer = deferred();
    env.context.__fetchResponder = () => {
        started.resolve();
        return answer.promise;
    };
    const pending = env.handlers.message(0);
    await started.promise;
    env.context.chat[0].mes = regenerated;
    const regenerationEvent = env.handlers.message(0);
    answer.resolve(acceptedAllChatResponse(env.context.__fetchCalls[0].options));
    await Promise.all([pending, regenerationEvent]);
    const entries = Object.values(env.world.entries);
    assert.deepEqual(entries.map(entry => entry.comment), ['Character: Alice', 'All NPC', 'Update for Alice']);
    assert.doesNotMatch(entries[0].content, /Find her brother/);
    assert.equal(entries[2].content, legacyUpdate);
    assert.equal(env.calls.save, 2);
    assert.equal(env.context.chat[0].mes, 'Story.');
});

test('malformed body markup stays retryable instead of being saved or finally cleaned', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    const malformed = contractXml('- Trait= Calm\n  <broken');
    assert.equal(env.api.prepareContractUpdate(malformed).retryable, true);
    assert.equal(env.api.prepareContractUpdate(contractXml('<!-- a -- b -->\n- Trait= Calm')).retryable, true);
    const original = wrap(malformed, true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    assert.equal(env.context.chat[0].mes, original);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.__fetchCalls, undefined);
});

test('conflicting values for one fact identity stay retryable', () => {
    const env = setup();
    assert.equal(env.api.prepareContractUpdate(contractXml('- Age= 30\n- Age= 31')).retryable, true);
    assert.equal(env.api.prepareContractUpdate(contractXml('- Relationships=\n  - Bob= role=friend; role=enemy')).retryable, true);
    assert.equal(env.api.prepareContractUpdate(contractXml('- Relationships=\n  - Bob= role=friend; Role=enemy')).retryable, true);
});

test('legacy prose with a field-like line remains on the legacy path', async () => {
    const env = setup();
    const content = 'Name: Alice\n- Trait= Calm';
    assert.equal(env.api.prepareContractUpdate(content).contract, false);
    env.context.chat.push({ mes: wrap(content, true) });
    await env.api.processUpdates(0);
    assert.equal(env.world.entries[0].comment, 'Update for Alice');
    assert.equal(env.world.entries[0].content, content);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(env.context.chat[0].mes, '');
});

test('an original legacy update beside a same-reply merge is processed in the first event', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    const creation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n</npc>';
    const contractUpdate = contractXml('- Goals= Find her brother');
    const legacyUpdate = '<npc name="Alice">Legacy prose.</npc>';
    env.context.chat.push({ mes: `Story.\n${wrap(creation)}\n${wrap(contractUpdate, true)}\n${wrap(legacyUpdate, true)}` });
    await env.handlers.message(0);
    const entries = Object.values(env.world.entries);
    assert.deepEqual(entries.map(entry => entry.comment), ['Character: Alice', 'All NPC', 'Update for Alice']);
    assert.equal(entries[2].content, legacyUpdate);
    assert.equal(env.context.chat[0].mes, 'Story.');
    assert.equal(env.context.__fetchCalls.length, 1);
});

test('multiline canonical values keep continuation indentation when reparsed and merged', () => {
    const env = setup();
    const prepared = env.api.prepareContractUpdate(contractXml('- Background= first\n  second\n- Status= drop'));
    assert.match(prepared.content, /- Background= first\n  second/);
    const reparsed = env.api.prepareContractUpdate(prepared.content);
    assert.equal(reparsed.retryable, false);
    assert.equal(reparsed.candidates.length, 1);
    assert.equal(reparsed.candidates[0].value, 'first\nsecond');
    const merged = env.api.mergeContractFieldsIntoCreation('<npc name="Alice">\n- Trait= Calm\n</npc>', [
        { attribute: 'Background', value: 'first\nsecond' },
    ]);
    assert.match(merged, /- Background= first\n  second/);
});

test('creation merging accepts both NPC tags and preserves the original closing tag', () => {
    const env = setup();
    const upper = env.api.mergeContractFieldsIntoCreation('<NPC name="Alice">\n- Age= 30\n</NPC>', [
        { attribute: 'Age', value: '31' },
    ]);
    assert.ok(upper.startsWith('<NPC'));
    assert.ok(upper.endsWith('</NPC>'));
    assert.doesNotMatch(upper, /<\/npc>/);
    const updateTag = env.api.mergeContractFieldsIntoCreation('<npc_update name="Alice">\n- Age= 30\n</npc_update>', [
        { attribute: 'Age', value: '31' },
    ]);
    assert.ok(updateTag.startsWith('<npc_update'));
    assert.ok(updateTag.endsWith('</npc_update>'));
    assert.match(updateTag, /- Age= 31/);
});

test('contract updates are numbered even when legacy append and decision gating are off', async () => {
    const env = setup({ separateUpdateEntries: false, useDecisionModel: false, decisionConnection: testDecisionConnection });
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Calm'), true) });
    await env.api.processUpdates(0);
    assert.equal(env.world.entries[0].comment, 'Update Alice #1');
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters[0].lastNumber, 1);
});

test('a creation edit during saveWorldInfo rolls back the stale write before rerun', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    const creation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n</npc>';
    const update = contractXml('- Goals= Find her brother');
    const original = `Story.\n${wrap(creation)}\n${wrap(update, true)}`;
    env.context.chat.push({ mes: original });
    const saveStarted = deferred();
    const finishSave = deferred();
    const save = env.context.saveWorldInfo;
    let saves = 0;
    env.context.saveWorldInfo = async (...args) => {
        saves++;
        if (saves === 1) {
            saveStarted.resolve();
            await finishSave.promise;
        }
        return save(...args);
    };
    const pending = env.handlers.message(0);
    await saveStarted.promise;
    env.context.chat[0].mes = original.replace('- Age= 30', '- Age= 99');
    const regenerationEvent = env.handlers.message(0);
    finishSave.resolve();
    await Promise.all([pending, regenerationEvent]);
    const characters = Object.values(env.world.entries).filter(entry => entry.comment === 'Character: Alice');
    assert.equal(characters.length, 1);
    assert.match(characters[0].content, /- Age= 99/);
    assert.match(characters[0].content, /- Goals= Find her brother/);
    assert.equal(env.calls.save, 3);
    assert.equal(env.context.chat[0].mes, 'Story.');
    const recent = env.context.extension_settings.characterSaver.recentEntries.filter(entry => entry.kind === 'character');
    assert.equal(recent.length, 1);
    assert.doesNotMatch(recent[0].preview, /Age= 30/);
});

test('a save-await X-to-L regeneration rolls back the stale merge and uses the fresh plan', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    const creation = '<npc name="Alice" timestamp="2025-01-02T03:04" color="#AABBCC">\n- Age= 30\n</npc>';
    const contractUpdate = contractXml('- Goals= Find her brother');
    const legacyUpdate = '<npc name="Alice">Legacy prose.</npc>';
    const original = `Story.\n${wrap(creation)}\n${wrap(contractUpdate, true)}\n${wrap(legacyUpdate, true)}`;
    const regenerated = `Story.\n${wrap(creation)}\n${wrap(legacyUpdate, true)}\n${wrap(legacyUpdate, true)}`;
    env.context.chat.push({ mes: original });
    const saveStarted = deferred();
    const finishSave = deferred();
    const save = env.context.saveWorldInfo;
    let saves = 0;
    env.context.saveWorldInfo = async (...args) => {
        saves++;
        if (saves === 1) {
            saveStarted.resolve();
            await finishSave.promise;
        }
        return save(...args);
    };
    const pending = env.handlers.message(0);
    await saveStarted.promise;
    env.context.chat[0].mes = regenerated;
    const regenerationEvent = env.handlers.message(0);
    finishSave.resolve();
    await Promise.all([pending, regenerationEvent]);
    const entries = Object.values(env.world.entries);
    assert.deepEqual(entries.map(entry => entry.comment), ['Character: Alice', 'All NPC', 'Update for Alice']);
    assert.doesNotMatch(entries[0].content, /Find her brother/);
    assert.equal(entries[2].content, legacyUpdate);
    assert.equal(env.calls.save, 4);
    assert.equal(env.context.chat[0].mes, 'Story.');
});

test('a contract update edit during saveWorldInfo rolls back before counter and recent-log effects', async () => {
    const env = setup({ separateUpdateEntries: true, decisionConnection: testDecisionConnection });
    const originalUpdate = contractXml('- Trait= Calm');
    const regeneratedUpdate = contractXml('- Trait= Bold');
    env.context.chat.push({ mes: `Story.\n${wrap(originalUpdate, true)}` });
    const saveStarted = deferred();
    const finishSave = deferred();
    const save = env.context.saveWorldInfo;
    let saves = 0;
    env.context.saveWorldInfo = async (...args) => {
        saves++;
        if (saves === 1) {
            saveStarted.resolve();
            await finishSave.promise;
        }
        return save(...args);
    };
    const pending = env.handlers.message(0);
    await saveStarted.promise;
    env.context.chat[0].mes = `Story.\n${wrap(regeneratedUpdate, true)}`;
    const regenerationEvent = env.handlers.message(0);
    finishSave.resolve();
    await Promise.all([pending, regenerationEvent]);
    const updates = Object.values(env.world.entries).filter(entry => entry.comment === 'Update Alice #1');
    assert.equal(updates.length, 1);
    assert.match(updates[0].content, /- Trait= Bold/);
    assert.doesNotMatch(updates[0].content, /- Trait= Calm/);
    assert.equal(env.calls.save, 3);
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters[0].lastNumber, 1);
    assert.equal(env.context.extension_settings.characterSaver.recentEntries.length, 1);
    assert.match(env.context.extension_settings.characterSaver.recentEntries[0].preview, /Bold/);
    assert.equal(env.context.chat[0].mes, 'Story.');
});

test('a chat switch during saveWorldInfo keeps the completed creation write', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    env.context.chat.push({ mes: wrap('<npc name="Alice">\n- Age= 30\n</npc>') });
    const saveStarted = deferred();
    const finishSave = deferred();
    const save = env.context.saveWorldInfo;
    let saves = 0;
    env.context.saveWorldInfo = async (...args) => {
        saves++;
        if (saves === 1) {
            saveStarted.resolve();
            await finishSave.promise;
        }
        return save(...args);
    };
    const pending = env.handlers.message(0);
    await saveStarted.promise;
    env.context.chat_metadata = { characterSaverWorld: 'Test', world_info: 'Test' };
    env.context.chat = [{ mes: 'Other chat' }];
    await env.handlers.chat();
    finishSave.resolve();
    await pending;
    const characters = Object.values(env.world.entries).filter(entry => entry.comment === 'Character: Alice');
    assert.equal(characters.length, 1);
    assert.match(characters[0].content, /- Age= 30/);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.extension_settings.characterSaver.recentEntries.length, 1);
    assert.equal(env.context.chat[0].mes, 'Other chat');
});

test('a chat switch during saveWorldInfo keeps the contract write, counter, and recent entry', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Calm'), true) });
    const saveStarted = deferred();
    const finishSave = deferred();
    const save = env.context.saveWorldInfo;
    let saves = 0;
    env.context.saveWorldInfo = async (...args) => {
        saves++;
        if (saves === 1) {
            saveStarted.resolve();
            await finishSave.promise;
        }
        return save(...args);
    };
    const pending = env.handlers.message(0);
    await saveStarted.promise;
    env.context.chat_metadata = { characterSaverWorld: 'Test', world_info: 'Test' };
    env.context.chat = [{ mes: 'Other chat' }];
    await env.handlers.chat();
    finishSave.resolve();
    await pending;
    const updates = Object.values(env.world.entries).filter(entry => entry.comment === 'Update Alice #1');
    assert.equal(updates.length, 1);
    assert.match(updates[0].content, /- Trait= Calm/);
    assert.equal(env.calls.save, 1);
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters[0].lastNumber, 1);
    assert.equal(env.context.extension_settings.characterSaver.recentEntries.length, 1);
    assert.equal(env.context.chat[0].mes, 'Other chat');
});

test('a source edit with a chat switch during saveWorldInfo still rolls back creation', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    const original = wrap('<npc name="Alice">\n- Age= 30\n</npc>');
    env.context.chat.push({ mes: original });
    const sourceChat = env.context.chat;
    const saveStarted = deferred();
    const finishSave = deferred();
    const save = env.context.saveWorldInfo;
    let saves = 0;
    env.context.saveWorldInfo = async (...args) => {
        saves++;
        if (saves === 1) {
            saveStarted.resolve();
            await finishSave.promise;
        }
        return save(...args);
    };
    const pending = env.handlers.message(0);
    await saveStarted.promise;
    sourceChat[0].mes = original.replace('- Age= 30', '- Age= 99');
    env.context.chat_metadata = { characterSaverWorld: 'Test', world_info: 'Test' };
    env.context.chat = [{ mes: 'Other chat' }];
    await env.handlers.chat();
    finishSave.resolve();
    await pending;
    const characters = Object.values(env.world.entries).filter(entry => entry.comment === 'Character: Alice');
    assert.equal(characters.length, 0);
    assert.equal(env.calls.save, 2);
    assert.equal(env.context.extension_settings.characterSaver.recentEntries?.length || 0, 0);
    assert.match(sourceChat[0].mes, /- Age= 99/);
    assert.equal(env.context.chat[0].mes, 'Other chat');
});

test('a source edit with a chat switch during saveWorldInfo still rolls back the contract write', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    const original = wrap(contractXml('- Trait= Calm'), true);
    env.context.chat.push({ mes: original });
    const sourceChat = env.context.chat;
    const saveStarted = deferred();
    const finishSave = deferred();
    const save = env.context.saveWorldInfo;
    let saves = 0;
    env.context.saveWorldInfo = async (...args) => {
        saves++;
        if (saves === 1) {
            saveStarted.resolve();
            await finishSave.promise;
        }
        return save(...args);
    };
    const pending = env.handlers.message(0);
    await saveStarted.promise;
    sourceChat[0].mes = original.replace('- Trait= Calm', '- Trait= Bold');
    env.context.chat_metadata = { characterSaverWorld: 'Test', world_info: 'Test' };
    env.context.chat = [{ mes: 'Other chat' }];
    await env.handlers.chat();
    finishSave.resolve();
    await pending;
    const updates = Object.values(env.world.entries).filter(entry => entry.comment === 'Update Alice #1');
    assert.equal(updates.length, 0);
    assert.equal(env.calls.save, 2);
    assert.equal(env.context.extension_settings.characterSaver.updateEntryCounters?.length || 0, 0);
    assert.equal(env.context.extension_settings.characterSaver.recentEntries?.length || 0, 0);
    assert.match(sourceChat[0].mes, /- Trait= Bold/);
    assert.equal(env.context.chat[0].mes, 'Other chat');
});

test('retry button saves a contract update after an overlong stem is shortened', async () => {
    const longStem = 'x'.repeat(400_001);
    const env = setup({ decisionConnection: testDecisionConnection }, { Test: { entries: {
        0: { uid: 0, comment: 'Character: Alice', content: longStem, key: ['Alice'] },
    } } });
    const original = wrap(contractXml('- Trait= Patient'), true);
    env.context.chat.push({ mes: original });
    await env.handlers.message(0);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.__fetchCalls, undefined);
    assert.equal(env.context.chat[0].mes, original);

    await vm.runInContext('renderSettings()', env.context);
    env.world.entries[0].content = 'Short stem';
    const button = env.element('char_saver_retry_open_blocks_button');
    await button.listeners.click();

    const saved = Object.values(env.world.entries).find(entry => entry.comment === 'Update Alice #1');
    assert.ok(saved);
    assert.match(saved.content, /- Trait= Patient/);
    assert.equal(env.context.__fetchCalls.length, 1);
    assert.equal(env.context.chat[0].mes, '');
});

test('retryOpenBlocks processes open messages oldest first', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    env.context.chat.push(
        { mes: wrap('<npc name="Alice">\n- Trait= Calm\n</npc>') },
        { mes: wrap(contractXml('- Goals= Find her brother'), true) },
    );
    let creationSavedBeforeDecision = false;
    const fetch = env.context.fetch;
    env.context.fetch = async (...args) => {
        creationSavedBeforeDecision ||= Object.values(env.world.entries)
            .some(entry => entry.comment === 'Character: Alice');
        return fetch(...args);
    };

    const result = await env.api.retryOpenBlocks();
    assert.equal(result.attempted, 2);
    assert.equal(result.remaining, 0);
    assert.equal(result.cancelled, false);
    assert.equal(creationSavedBeforeDecision, true);
    assert.ok(Object.values(env.world.entries).some(entry => entry.comment === 'Character: Alice'));
    assert.ok(Object.values(env.world.entries).some(entry => entry.comment === 'Update Alice #1'));
    assert.equal(env.context.chat[0].mes, '');
    assert.equal(env.context.chat[1].mes, '');
});

test('manual retry queues a rerun when a decision is already running', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    env.context.__decisionAnswer = 'not-json';
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Calm'), true) });
    const firstFetchStarted = deferred();
    const finishFirstFetch = deferred();
    const fetch = env.context.fetch;
    let fetches = 0;
    env.context.fetch = async (...args) => {
        fetches++;
        if (fetches === 1) {
            firstFetchStarted.resolve();
            await finishFirstFetch.promise;
        } else {
            env.context.__decisionAnswer = undefined;
        }
        return fetch(...args);
    };

    const first = env.handlers.message(0);
    await firstFetchStarted.promise;
    const manualPromise = env.api.retryOpenBlocks();
    finishFirstFetch.resolve();
    const [manual] = await Promise.all([manualPromise, first]);
    assert.equal(manual.attempted, 1);
    assert.equal(manual.remaining, 0);
    assert.equal(manual.cancelled, false);

    assert.equal(fetches, 2);
    const updates = Object.values(env.world.entries).filter(entry => entry.comment === 'Update Alice #1');
    assert.equal(updates.length, 1);
    assert.match(updates[0].content, /- Trait= Calm/);
    assert.equal(env.context.chat[0].mes, '');
});

test('a second manual retry click queues another pass', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    env.context.__decisionAnswer = 'not-json';
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Calm'), true) });
    const firstFetchStarted = deferred();
    const finishFirstFetch = deferred();
    const fetch = env.context.fetch;
    let fetches = 0;
    env.context.fetch = async (...args) => {
        fetches++;
        if (fetches === 1) {
            firstFetchStarted.resolve();
            await finishFirstFetch.promise;
        } else {
            env.context.__decisionAnswer = undefined;
        }
        return fetch(...args);
    };

    const first = env.api.retryOpenBlocks();
    await firstFetchStarted.promise;
    const second = await env.api.retryOpenBlocks();
    assert.equal(second.running, true);
    assert.equal(second.queued, true);
    assert.equal(second.cancelled, false);
    finishFirstFetch.resolve();
    const firstResult = await first;

    assert.equal(fetches, 2);
    assert.equal(firstResult.attempted, 2);
    assert.equal(firstResult.remaining, 0);
    assert.equal(firstResult.cancelled, false);
    assert.equal(Object.values(env.world.entries).filter(entry => entry.comment === 'Update Alice #1').length, 1);
    assert.equal(env.context.chat[0].mes, '');
});

test('a manual retry in a new chat is independent of an active retry in the old chat', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    env.context.__decisionAnswer = 'not-json';
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Calm'), true) });
    const sourceChat = env.context.chat;
    const firstFetchStarted = deferred();
    const finishFirstFetch = deferred();
    const fetch = env.context.fetch;
    let fetches = 0;
    env.context.fetch = async (...args) => {
        fetches++;
        if (fetches === 1) {
            firstFetchStarted.resolve();
            await finishFirstFetch.promise;
        } else {
            env.context.__decisionAnswer = undefined;
        }
        return fetch(...args);
    };

    const oldRetry = env.api.retryOpenBlocks();
    await firstFetchStarted.promise;
    env.context.chat_metadata = { characterSaverWorld: 'Test', world_info: 'Test' };
    env.context.chat = [{ mes: wrap(contractXml('- Trait= Bold', 'name="Bob" timestamp="2025-01-02T03:04"'), true) }];
    await env.handlers.chat();

    const newResult = await env.api.retryOpenBlocks();
    assert.equal(newResult.remaining, 0);
    assert.equal(newResult.cancelled, false);
    assert.ok(Object.values(env.world.entries).some(entry => entry.comment === 'Update Bob #1'));
    assert.equal(Object.values(env.world.entries).some(entry => entry.comment === 'Update Alice #1'), false);
    assert.equal(env.context.chat[0].mes, '');

    finishFirstFetch.resolve();
    const oldResult = await oldRetry;
    assert.equal(oldResult.cancelled, true);
    assert.equal(oldResult.remaining, 1);
    assert.match(sourceChat[0].mes, /- Trait= Calm/);
    assert.equal(Object.values(env.world.entries).some(entry => entry.comment === 'Update Alice #1'), false);
    assert.equal(fetches, 2);
});

test('manual retry after unpause starts fresh instead of attaching to a cancelled state', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    env.context.__decisionAnswer = 'not-json';
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Calm'), true) });
    const firstFetchStarted = deferred();
    const finishFirstFetch = deferred();
    const fetch = env.context.fetch;
    let fetches = 0;
    env.context.fetch = async (...args) => {
        fetches++;
        if (fetches === 1) {
            firstFetchStarted.resolve();
            await finishFirstFetch.promise;
        } else {
            env.context.__decisionAnswer = undefined;
        }
        return fetch(...args);
    };

    const first = env.handlers.message(0);
    await firstFetchStarted.promise;
    env.api.setPausedForChat(true);
    env.api.setPausedForChat(false);
    const manualPromise = env.api.retryOpenBlocks();
    finishFirstFetch.resolve();
    const [manual] = await Promise.all([manualPromise, first]);

    assert.equal(fetches, 2);
    assert.equal(manual.remaining, 0);
    assert.equal(manual.cancelled, false);
    assert.equal(Object.values(env.world.entries).filter(entry => entry.comment === 'Update Alice #1').length, 1);
    assert.equal(env.context.chat[0].mes, '');
});

test('a manual retry click while paused is cancelled and works after unpause', async () => {
    const env = setup({ decisionConnection: testDecisionConnection });
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Calm'), true) });
    const firstFetchStarted = deferred();
    const finishFirstFetch = deferred();
    const fetch = env.context.fetch;
    let fetches = 0;
    env.context.fetch = async (...args) => {
        fetches++;
        if (fetches === 1) {
            firstFetchStarted.resolve();
            await finishFirstFetch.promise;
        }
        return fetch(...args);
    };

    const first = env.api.retryOpenBlocks();
    await firstFetchStarted.promise;
    env.api.setPausedForChat(true);
    const second = await env.api.retryOpenBlocks();
    assert.equal(second.cancelled, true);
    assert.notEqual(second.queued, true);
    assert.equal(second.remaining, 1);

    finishFirstFetch.resolve();
    const firstResult = await first;
    assert.equal(firstResult.cancelled, true);
    assert.equal(firstResult.remaining, 1);
    assert.equal(fetches, 1);
    assert.equal(Object.keys(env.world.entries).length, 0);

    env.api.setPausedForChat(false);
    const retry = await env.api.retryOpenBlocks();
    assert.equal(retry.remaining, 0);
    assert.equal(retry.cancelled, false);
    assert.equal(fetches, 2);
    assert.equal(Object.values(env.world.entries).filter(entry => entry.comment === 'Update Alice #1').length, 1);
    assert.equal(env.context.chat[0].mes, '');
});

const bisonConnection = { baseUrl: 'https://api.neuralwatt.com/v1/systemone', model: 'bison-1' };
const contractChecks = ['relevance', 'novelty', 'durability', 'character_specificity', 'quality'];

test('Selin incident with no story: require evidence of lasting impact and reject a scene recap', async () => {
    const env = setup({ decisionConnection: bisonConnection });
    const incident = contractXml('- Background= A customer repeatedly pressed her to join him. Security removed him and she finished her shift.',
        'name="Selin Aydın" timestamp="2025-07-20T17:11"');
    env.context.__contractNouls = { candidate_0_durability: 0.3, candidate_0_quality: 0.2 };
    env.context.chat.push({ mes: wrap(incident, true) });
    await env.api.processUpdates(0);
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.equal(body.model, 'bison-1');
    assert.equal('story' in body.state, false);
    assert.match(body.state.contract_rules, /Never infer lasting consequences from missing context/);
    assert.match(body.state.contract_rules, /Repetition within one encounter or by another person/);
    assert.match(body.state.candidates[0].attribute_format, /Seriousness alone is insufficient/);
    assert.match(body.questions.candidate_0_durability.criteria.false, /another person’s behavior/);
    assert.match(body.questions.candidate_0_quality.criteria.false, /scene recap/);
    assert.deepEqual(Object.keys(body.questions), contractChecks.map(check => 'candidate_0_' + check));
    for (const question of Object.values(body.questions)) {
        assert.match(question.instructions, /`candidates\[0\]` \(ID candidate_0\)/);
        assert.ok(question.criteria.true && question.criteria.false);
    }
    const log = env.context.extension_settings.characterSaver.decisionLog[0];
    assert.equal(log.rejected, true);
    assert.equal(log.nouls.candidate_0_durability, 0.3);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes.trim(), '');
    const messages = env.api.buildContractDecisionMessages('Selin Aydın', '', env.api.prepareContractUpdate(incident));
    assert.match(messages[0].content, /missing context/);
    assert.match(messages[1].content, /Seriousness alone is insufficient/);
});

test('each check independently vetoes a fact below 0.5, missing scores block the entire review', () => {
    const env = setup();
    const prepared = env.api.prepareContractUpdate(contractXml('- Background= Former soldier\n- Trait= Patient'));
    for (const check of contractChecks) {
        const answers = Object.fromEntries(prepared.candidates.flatMap(({ id }) =>
            contractChecks.map(key => [id + '_' + key, { noul: 0.5 }])));
        const parse = () => env.api.parseContractDecisionsResponse({ answers }, prepared);
        assert.deepEqual([...parse().acceptedIds], ['candidate_0', 'candidate_1']);
        const key = 'candidate_0_' + check;
        answers[key].noul = 0.499;
        assert.deepEqual([...parse().acceptedIds], ['candidate_1']);
        assert.equal(parse().noul, 0.5);
        delete answers[key];
        assert.equal(parse().retryable, true);
        assert.deepEqual([...parse().acceptedIds], []);
    }
});

test('Bison splits 13 facts into batches of 12 and 1 and never commits an incomplete second batch', async () => {
    for (const incomplete of [false, true]) {
        const env = setup({ decisionConnection: bisonConnection });
        const original = wrap(contractXml('- Relationships=\n' + Array.from({ length: 13 },
            (_, i) => '  - Friend' + i + '= role=friend').join('\n')), true);
        env.context.chat.push({ mes: original });
        env.context.__fetchResponder = async (url, options) => {
            const ids = Object.keys(JSON.parse(options.body).questions);
            const answers = Object.fromEntries(ids.map(id => [id, { noul: 0.8 }]));
            if (incomplete) delete answers.candidate_12_character_specificity;
            return { ok: true, status: 200, json: async () => ({ answers }) };
        };
        await env.api.processUpdates(0);
        const requests = env.context.__fetchCalls.map(call => JSON.parse(call.options.body));
        assert.deepEqual(requests.map(body => Object.keys(body.questions).length), [60, 5]);
        assert.equal(requests[1].state.candidates[0].id, 'candidate_12');
        for (const question of Object.values(requests[1].questions)) {
            assert.match(question.instructions, /`candidates\[0\]` \(ID candidate_12\)/);
        }
        assert.equal(env.calls.save, incomplete ? 0 : 1);
        assert.equal(env.context.chat[0].mes.trim(), incomplete ? original.trim() : '');
        if (!incomplete) assert.match(Object.values(env.world.entries)[0].content, /Friend12/);
    }
});

test('Bison keeps endpoint, key, model and threshold together across a settings change', async () => {
    const env = setup({ decisionConnection: { ...bisonConnection, apiKey: 'mock-first' } });
    const prepared = env.api.prepareContractUpdate(contractXml('- Relationships=\n' +
        Array.from({ length: 17 }, (_, i) => '  - Friend' + i + '= role=friend').join('\n')));
    env.context.__fetchResponder = async (url, options) => {
        vm.runInContext(`settings.decisionConnection = { baseUrl: 'https://other.example', model: 'other', apiKey: 'mock-second' };
            settings.decisionNoulThreshold = 0.95;`, env.context);
        const ids = Object.keys(JSON.parse(options.body).questions);
        return { ok: true, json: async () => ({ answers: Object.fromEntries(ids.map(id =>
            [id, { type: 'noul', noul: 0.6, confidence: 0.1 }])) }) };
    };
    const result = await env.api.sendContractDecisionRequest('Alice', '', prepared);
    assert.equal(result.acceptedIds.length, 17);
    assert.equal(result.threshold, 0.5);
    assert.equal(env.context.__fetchCalls.length, 2);
    for (const { url, options } of env.context.__fetchCalls) {
        assert.equal(url, bisonConnection.baseUrl);
        assert.equal(options.headers.Authorization, 'Bearer mock-first');
        assert.equal(JSON.parse(options.body).model, 'bison-1');
    }
});

test('Bison HTTP 400 preserves the provider token limit detail and keeps the original block', async () => {
    const env = setup({ decisionConnection: bisonConnection });
    env.context.__fetchResponder = async () => ({
        ok: false, status: 400, json: async () => ({ detail: 'limit of 65536 tokens per question; nothing is truncated' }),
    });
    const original = wrap(contractXml('- Trait= Calm'), true);
    env.context.chat.push({ mes: original });
    await env.api.processUpdates(0);
    const log = env.context.extension_settings.characterSaver.decisionLog[0];
    assert.match(log.error, /HTTP 400.*65536 tokens/);
    assert.equal(log.retryable, true);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes, original);
});

test('Bison treats unknown IDs and mismatched answer types as retryable', () => {
    const env = setup();
    const prepared = env.api.prepareContractUpdate(contractXml('- Trait= Patient'));
    const answers = Object.fromEntries(contractChecks.map(key => ['candidate_0_' + key, { type: 'noul', noul: 1 }]));
    for (const invalid of [
        { ...answers, candidate_1_quality: { type: 'noul', noul: 1 } },
        { ...answers, candidate_0_quality: { type: 'choice', noul: 1 } },
    ]) {
        const result = env.api.parseContractDecisionsResponse({ answers: invalid }, prepared);
        assert.equal(result.retryable, true);
        assert.equal(result.acceptedIds.length, 0);
    }
});

test('Re-check button follows the rendered rejection after index shifts and applies only approved facts once', async () => {
    const env = setup({ decisionConnection: bisonConnection });
    env.context.__noul = 0.1;
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Calm\n- Goals= Find her brother'), true) });
    await env.api.processUpdates(0);
    const original = env.api.getDecisionLog()[0];
    assert.match(env.api.buildDecisionLogDocument([original]), /char-saver-decision-recheck/);
    const button = { dataset: { index: '0' }, addEventListener(type, handler) { this[type] = handler; } };
    const list = { querySelectorAll: selector => selector === 'button.char-saver-decision-recheck' ? [button] : [] };
    vm.runInContext('wireDecisionLogContainer', env.context)({
        querySelector: selector => selector === '.char-saver-decision-log-list' ? list : null,
    });
    env.api.recordDecisionLog({ kind: 'test', characterName: 'Different NPC', confirmed: true });
    env.world.entries[0] = { uid: 0, comment: 'Character: Alice', content: 'Fresh stem', key: ['Alice'] };
    env.context.__noul = 0.9;
    env.context.__contractNouls = { candidate_0_quality: 0.2 };
    await Promise.all([button.click(), button.click()]);
    assert.equal(env.context.__fetchCalls.length, 2);
    const body = JSON.parse(env.context.__fetchCalls[1].options.body);
    assert.equal(body.state.existing_stem, 'Fresh stem');
    assert.equal('story' in body.state, false);
    const saved = env.world.entries[original.uid];
    assert.match(saved.content, /Find her brother/);
    assert.doesNotMatch(saved.content, /Calm/);
    assert.equal(env.api.getDecisionLog()[0].recheck, true);
    assert.ok(original.recheckedAt);
    assert.doesNotMatch(list.innerHTML, /char-saver-decision-approve/);
    assert.equal(list.innerHTML.match(/char-saver-decision-recheck/g).length, 1, 'new confirmation allows a preview');
    assert.doesNotMatch(env.api.renderDecisionLogRows([original]), /char-saver-decision-recheck/);
    assert.equal(env.context.chat[0].mes, '');
});

test('failed Re-check stays actionable and a fresh rejection moves actions to the newest decision', async () => {
    const env = setup({ decisionConnection: bisonConnection });
    env.context.__noul = 0.1;
    env.context.chat.push({ mes: wrap(contractXml('- Trait= Patient'), true) });
    await env.api.processUpdates(0);
    const original = env.api.getDecisionLog()[0];
    env.context.__fetchResponder = async () => { throw new Error('offline'); };
    assert.equal(await env.api.recheckDecisionLogEntry(original), 'failed');
    assert.match(env.api.renderDecisionLogRows([original]), /char-saver-decision-recheck/);
    env.context.__fetchResponder = null;
    assert.equal(await env.api.recheckDecisionLogEntry(original), 'rejected');
    assert.equal(env.calls.save, 0);
    assert.equal(env.api.getDecisionLog()[0].rejected, true);
    assert.equal(env.api.renderDecisionLogRows(env.api.getDecisionLog()).match(/char-saver-decision-recheck/g).length, 1);
    assert.equal(await env.api.activateDecisionLogEntry(original), false);
});

test('legacy Re-check activates the same UID and respects a concurrent History decision', async () => {
    for (const manual of [false, true]) {
        const env = setup({ useDecisionModel: true, decisionConnection: bisonConnection });
        env.context.__noul = 0.1;
        env.context.chat.push({ mes: wrap('<npc_update name="Alice">A lasting fact.</npc_update>', true) });
        await env.api.processUpdates(0);
        const original = env.api.getDecisionLog()[0];
        assert.match(env.api.renderDecisionLogRows([original]), /char-saver-decision-recheck/);
        const started = deferred(), release = deferred();
        env.context.__fetchResponder = async (url, options) => {
            started.resolve();
            await release.promise;
            return { ok: true, json: async () => ({ answers: Object.fromEntries(
                Object.keys(JSON.parse(options.body).questions).map(id => [id, { noul: 0.9 }])) }) };
        };
        const pending = env.api.recheckDecisionLogEntry(original);
        await started.promise;
        if (manual) await env.api.setRecentEntryDisabled('Test', original.uid, true);
        release.resolve();
        assert.equal(await pending, manual ? 'failed' : 'active');
        assert.equal(env.world.entries[original.uid].disable, manual);
        assert.equal(Object.keys(env.world.entries).length, 1);
        assert.equal(env.api.getRecentEntries()[0].disabled, manual);
    }
});

test('legacy Re-check refuses a reused UID before requesting a decision', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: bisonConnection });
    env.context.__noul = 0.1;
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">A lasting fact.</npc_update>', true) });
    await env.api.processUpdates(0);
    const original = env.api.getDecisionLog()[0];
    assert.ok(original.identity);
    env.world.entries[original.uid].characterSaverIdentity = 'replacement';
    assert.equal(await env.api.recheckDecisionLogEntry(original), 'failed');
    assert.equal(env.context.__fetchCalls.length, 1);
    assert.equal(env.world.entries[original.uid].disable, true);
});

test('Celeste: character specificity can reject both an isolated decision and game rules despite four passing scores', async () => {
    const env = setup({ decisionConnection: bisonConnection });
    const update = contractXml([
        '- Behaviour= Retroactively replaces the voting stakes and admits the deception when challenged.',
        '- Goals= Operate an open-pairing phase. At the next firepit each woman names a man. Unpaired women enter the next vote.',
    ].join('\n'), 'name="Celeste Arendt" timestamp="2025-07-21T22:08"');
    env.context.__contractNouls = {
        candidate_0_relevance: 0.999, candidate_0_novelty: 0.994, candidate_0_durability: 0.783, candidate_0_quality: 0.590,
        candidate_1_relevance: 0.928, candidate_1_novelty: 0.996, candidate_1_durability: 0.874, candidate_1_quality: 0.653,
        // Simulated new answers; the original review only had the four checks above.
        candidate_0_character_specificity: 0.49, candidate_1_character_specificity: 0.1,
    };
    env.context.chat.push({ mes: 'Private surrounding text.\n' + wrap(update, true) });
    await env.api.processUpdates(0);
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.equal(Object.keys(body.questions).length, 10);
    assert.doesNotMatch(JSON.stringify(body), /Private surrounding text/);
    assert.match(body.state.candidates[0].attribute_format, /isolated decisions/);
    assert.match(body.state.candidates[1].attribute_format, /competition rules/);
    for (const index of [0, 1]) {
        const question = body.questions['candidate_' + index + '_character_specificity'];
        assert.equal(question.type, 'noul');
        assert.ok(question.instructions.includes('`candidates[' + index + ']` (ID candidate_' + index + ')'));
        assert.match(question.instructions, /NPC as a person/);
        assert.match(question.criteria.false, /isolated decision.*competition rules/);
        assert.match(question.criteria.true, /time-limited/);
    }
    const log = env.api.getDecisionLog()[0];
    assert.equal(log.threshold, 0.5);
    assert.equal(log.noul, 0.49);
    assert.equal(log.rejected, true);
    assert.equal(log.nouls.candidate_1_character_specificity, 0.1);
    assert.equal(env.calls.save, 0);
    assert.equal(env.context.chat[0].mes.trim(), 'Private surrounding text.');
    const messages = env.api.buildContractDecisionMessages('Celeste Arendt', '', env.api.prepareContractUpdate(update));
    assert.match(messages[0].content, /Require character-specific information/);
    assert.match(messages[1].content, /isolated decisions/);
    assert.match(messages[1].content, /competition rules/);
});

test('Decisions keeps a time-limited personal goal at 0.5 while filtering out an isolated action', async () => {
    const env = setup({ decisionConnection: { baseUrl: 'https://example.com/v1/decisions', model: 'test' } });
    env.context.__contractNouls = { candidate_0_character_specificity: 0.49, candidate_1_character_specificity: 0.5 };
    env.context.chat.push({ mes: wrap(contractXml('- Behaviour= Changes the vote today.\n- Goals= Find her brother before the ferry leaves tomorrow.'), true) });
    await env.api.processUpdates(0);
    const body = JSON.parse(env.context.__fetchCalls[0].options.body);
    assert.equal(typeof body.state, 'string');
    assert.match(body.questions.candidate_1_character_specificity.instructions, /candidate candidate_1 from the candidates JSON/);
    const saved = Object.values(env.world.entries).find(entry => entry.comment === 'Update Alice #1');
    assert.match(saved.content, /Find her brother/);
    assert.doesNotMatch(saved.content, /Behaviour/);
});

test('confirmed Celeste button previews five checks per accepted fact without self-comparison or writes', async () => {
    const env = setup({ decisionConnection: bisonConnection });
    const update = contractXml('- Behaviour= Changes announced stakes.\n- Goals= Run the pairing round.\n- Trait= Patient',
        'name="Celeste Arendt" timestamp="2025-07-21T22:08"');
    env.context.__contractNouls = { candidate_2_quality: 0.1 };
    env.context.chat.push({ mes: wrap(update, true) });
    await env.api.processUpdates(0);
    const original = env.api.getDecisionLog()[0];
    assert.equal(original.confirmed, true);
    assert.equal(original.uid, undefined);
    const html = env.api.buildDecisionLogDocument([original]);
    assert.match(html, /char-saver-decision-recheck/);
    assert.doesNotMatch(html, /Activate anyway/);
    env.world.entries[99] = { uid: 99, comment: 'Character: Celeste Arendt', content: 'Current character facts.' };
    const before = JSON.stringify(env.world);
    const saves = env.calls.save;
    const history = JSON.stringify(env.api.getRecentEntries());
    const button = { dataset: { index: '0' }, addEventListener(type, fn) { this[type] = fn; } };
    const list = { querySelectorAll: selector => selector === 'button.char-saver-decision-recheck' ? [button] : [] };
    vm.runInContext('wireDecisionLogContainer', env.context)({
        querySelector: selector => selector === '#char-saver-decision-log' ? list : null,
    });
    env.context.__contractNouls = { candidate_0_character_specificity: 0.1, candidate_1_character_specificity: 0.2 };
    await Promise.all([button.click(), button.click()]);
    assert.equal(env.context.__fetchCalls.length, 2);
    const body = JSON.parse(env.context.__fetchCalls[1].options.body);
    assert.equal(body.state.existing_stem, 'Current character facts.');
    assert.equal(Object.keys(body.questions).length, 10);
    assert.doesNotMatch(JSON.stringify(body), /Patient/);
    const preview = env.api.getDecisionLog()[0];
    assert.equal(preview.previewStem, 'current');
    assert.equal(preview.rejected, true);
    assert.match(list.innerHTML, /0\/2 facts accepted/);
    assert.doesNotMatch(env.api.renderDecisionLogRows([preview]), /Activate anyway|char-saver-decision-recheck/);
    assert.equal(await env.api.activateDecisionLogEntry(preview), false);
    assert.equal(original.confirmed, true);
    assert.equal(env.calls.save, saves);
    assert.equal(JSON.stringify(env.world), before);
    assert.equal(JSON.stringify(env.api.getRecentEntries()), history);
    env.context.__contractNouls = { candidate_1_character_specificity: 0.2 };
    assert.equal(await env.api.recheckDecisionLogEntry(original), 'preview');
    assert.match(env.api.renderDecisionLogRows([env.api.getDecisionLog()[0]]), /1\/2 facts accepted/);
    assert.equal(JSON.stringify(env.world), before);
});

test('confirmed legacy update preview excludes its own UID without deactivating it', async () => {
    const env = setup({ useDecisionModel: true, decisionConnection: bisonConnection });
    env.context.chat.push({ mes: wrap('<npc_update name="Alice">A lasting fact.</npc_update>', true) });
    await env.api.processUpdates(0);
    const entry = env.api.getDecisionLog()[0];
    assert.equal(entry.confirmed, true);
    env.context.__noul = 0.1;
    const before = JSON.stringify(env.world);
    assert.equal(await env.api.recheckDecisionLogEntry(entry), 'preview');
    const preview = env.api.getDecisionLog()[0];
    assert.equal(preview.stem, '');
    assert.equal(preview.confirmed, false);
    assert.equal(preview.previewStem, 'current');
    assert.equal(JSON.stringify(env.world), before);
});

test('historical, merged and ambiguous confirmations use the logged stem for read-only review', async () => {
    const env = setup({ decisionConnection: bisonConnection });
    const update = contractXml('- Trait= Patient');
    for (const uid of [1, 2]) env.world.entries[uid] = { uid, comment: 'Update Alice #' + uid, content: update };
    for (const source of [{ kind: 'contract' }, { kind: 'contract-merge', worldName: 'Test' }, { kind: 'contract', worldName: 'Test' }]) {
        const entry = { ...source, confirmed: true, characterName: 'Alice', stem: 'Original stem', acceptedUpdate: update };
        assert.equal(await env.api.recheckDecisionLogEntry(entry), 'preview');
        const preview = env.api.getDecisionLog()[0];
        assert.equal(preview.stem, entry.stem);
        assert.match(env.api.renderDecisionLogRows([preview]), /Original logged stem/);
    }
    assert.equal(env.calls.save, 0);
});

async function createApplyPreview(scores, legacy = false) {
    const env = setup({ useDecisionModel: true, decisionConnection: bisonConnection });
    const text = legacy ? '<npc_update name="Alice">Find her brother.</npc_update>'
        : contractXml('- Behaviour= Changes the rules.\n- Goals= Find her brother.');
    env.context.chat.push({ mes: wrap(text, true) });
    await env.api.processUpdates(0);
    const original = env.api.getDecisionLog()[0];
    if (legacy) env.context.__noul = scores;
    else env.context.__contractNouls = scores;
    assert.equal(await env.api.recheckDecisionLogEntry(original), 'preview');
    return { env, preview: env.api.getDecisionLog()[0], text };
}

test('Übernehmen applies only accepted facts to the same entry once without a new decision', async () => {
    const { env, preview } = await createApplyPreview({ candidate_0_character_specificity: 0.1 });
    const uid = preview.previewTarget.uid;
    const target = env.world.entries[uid];
    target.order = 234;
    const before = env.calls.save;
    const counters = JSON.stringify(env.context.extension_settings.characterSaver.updateEntryCounters);
    assert.match(env.api.buildDecisionLogDocument([preview]), /Übernehmen/);
    const button = { dataset: { index: '0' }, addEventListener(type, fn) { this[type] = fn; } };
    const list = { querySelectorAll: selector => selector === 'button.char-saver-decision-apply' ? [button] : [] };
    vm.runInContext('wireDecisionLogContainer', env.context)({
        querySelector: selector => selector === '.char-saver-decision-log-list' ? list : null,
    });
    await Promise.all([button.click(), button.click()]);
    assert.equal(env.calls.save, before + 1);
    assert.equal(env.context.__fetchCalls.length, 2);
    assert.equal(Object.keys(env.world.entries).length, 1);
    const saved = env.world.entries[uid];
    assert.equal(saved.order, 234);
    assert.equal(saved.comment, target.comment);
    assert.equal(saved.disable, false);
    assert.equal(saved.content, preview.acceptedUpdate);
    assert.doesNotMatch(saved.content, /Behaviour/);
    assert.match(saved.content, /Find her brother/);
    assert.equal(env.api.getRecentEntries().length, 1);
    assert.equal(env.api.getRecentEntries()[0].content, saved.content);
    assert.equal(JSON.stringify(env.context.extension_settings.characterSaver.updateEntryCounters), counters);
    assert.ok(preview.appliedAt);
    assert.doesNotMatch(list.innerHTML, /Übernehmen/);
    assert.equal(await env.api.applyDecisionPreview(preview), false);
    assert.equal(await env.api.recheckDecisionLogEntry(preview), 'preview');
    assert.equal(env.api.getDecisionLog()[0].totalFacts, 1);
});

test('applying full rejection deactivates both structured and legacy entries without deleting text', async () => {
    for (const legacy of [false, true]) {
        const { env, preview, text } = await createApplyPreview(legacy ? 0.1 : {
            candidate_0_character_specificity: 0.1, candidate_1_character_specificity: 0.2,
        }, legacy);
        const uid = preview.previewTarget.uid;
        assert.equal(env.world.entries[uid].disable, false);
        assert.match(env.api.renderDecisionLogRows([preview]), /Deactivate and keep the original text/);
        assert.equal(await env.api.applyDecisionPreview(preview), true);
        assert.equal(env.world.entries[uid].content, text);
        assert.equal(env.world.entries[uid].disable, true);
        assert.equal(env.api.getRecentEntries()[0].disabled, true);
        assert.doesNotMatch(env.api.renderDecisionLogRows([preview]), /Übernehmen|Activate anyway/);
        assert.equal(env.context.__fetchCalls.length, 2);
    }
});

test('applying full approval leaves an active entry intact without adding a copy', async () => {
    const { env, preview } = await createApplyPreview({});
    const before = JSON.stringify(env.world);
    const saves = env.calls.save;
    assert.equal(await env.api.applyDecisionPreview(preview), true);
    assert.equal(JSON.stringify(env.world), before);
    assert.equal(env.calls.save, saves);
});

test('preview application refuses changed targets, new stem facts and ambiguous outcomes', async () => {
    for (const change of ['content', 'status', 'identity', 'deleted', 'stem', 'error', 'historical']) {
        const { env, preview } = await createApplyPreview({ candidate_0_quality: 0.2 });
        const uid = preview.previewTarget.uid;
        if (change === 'content') env.world.entries[uid].content = 'Manually edited';
        if (change === 'status') env.world.entries[uid].disable = true;
        if (change === 'identity') env.world.entries[uid].characterSaverIdentity = 'replacement';
        if (change === 'deleted') delete env.world.entries[uid];
        if (change === 'stem') env.world.entries[50] = { uid: 50, comment: 'Character: Alice', content: 'New fact' };
        if (change === 'error') preview.error = 'Request failed';
        if (change === 'historical') delete preview.previewTarget;
        const before = JSON.stringify(env.world);
        assert.equal(await env.api.applyDecisionPreview(preview), false, change);
        assert.equal(JSON.stringify(env.world), before);
        assert.equal(preview.appliedAt, undefined);
    }
});

test('a failed preview save keeps the lorebook, history and apply button intact for retry', async () => {
    const { env, preview } = await createApplyPreview({ candidate_0_quality: 0.2 });
    const before = JSON.stringify([env.world, env.api.getRecentEntries()]);
    const save = env.context.saveWorldInfo;
    env.context.saveWorldInfo = async () => { throw new Error('offline'); };
    await assert.rejects(env.api.applyDecisionPreview(preview), /offline/);
    assert.equal(JSON.stringify([env.world, env.api.getRecentEntries()]), before);
    assert.match(env.api.renderDecisionLogRows([preview]), /Übernehmen/);
    env.context.saveWorldInfo = save;
    assert.equal(await env.api.applyDecisionPreview(preview), true);
});
