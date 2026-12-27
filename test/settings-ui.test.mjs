import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Guards the settings UI: index.html must mirror the inline template in
// renderSettings(), every wired control must stay rendered, and every
// label must point at an existing control. This keeps restructuring the
// panel from silently dropping a function.

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

const templateMatch = source.match(/container\.innerHTML = `([\s\S]*?)`;/);
assert.ok(templateMatch, 'renderSettings() must build its HTML inline via container.innerHTML');
const template = templateMatch[1];

// One entry per control or button that renderSettings() wires a listener to.
const CONTROL_IDS = [
    'char_saver_header_status',
    'char_saver_paused_for_chat',
    'char_saver_collapse_blocks_in_chat',
    'char_saver_retry_open_blocks_button',
    'char_saver_retry_count',
    'char_saver_recent_entries_button',
    'char_saver_decision_log_button',
    'char_saver_stem_cap_label',
    'char_saver_delimiter_warning',
    'char_saver_placement_warning',
    'char_saver_lorebook_scope',
    'char_saver_lorebook_select',
    'char_saver_lorebook_status',
    'char_saver_lorebook_declined_notice',
    'char_saver_reset_lorebook_decline_button',
    'char_saver_new_lorebook_name',
    'char_saver_create_lorebook_button',
    'char_saver_start_delimiter',
    'char_saver_end_delimiter',
    'char_saver_character_entry_order',
    'char_saver_character_entry_depth',
    'char_saver_character_entry_position',
    'char_saver_character_role_row',
    'char_saver_character_entry_role',
    'char_saver_character_outlet_row',
    'char_saver_character_entry_outlet',
    'char_saver_separate_update_entries',
    'char_saver_update_start_delimiter',
    'char_saver_update_end_delimiter',
    'char_saver_update_entry_order',
    'char_saver_update_entry_depth',
    'char_saver_update_entry_position',
    'char_saver_update_role_row',
    'char_saver_update_entry_role',
    'char_saver_update_outlet_row',
    'char_saver_update_entry_outlet',
    'char_saver_decision_status',
    'char_saver_use_decision_model',
    'char_saver_decision_base_url',
    'char_saver_decision_model',
    'char_saver_decision_api_key',
    'char_saver_toggle_api_key_button',
    'char_saver_decision_api_mode',
    'char_saver_decision_noul_threshold',
    'char_saver_decision_max_tokens',
    'char_saver_decision_timeout',
    'char_saver_test_decision_model',
    'char_saver_copy_prompt_classic_button',
    'char_saver_copy_prompt_contract_button',
];

const normalize = value => value.replace(/\s+/g, ' ').trim();
const ids = value => [...value.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);

test('settings UI: index.html mirrors the inline template in renderSettings()', () => {
    assert.equal(normalize(html), normalize(template));
});

test('settings UI: every wired control is rendered', () => {
    for (const id of CONTROL_IDS) {
        assert.ok(html.includes(`id="${id}"`), `missing control: ${id}`);
    }
    assert.deepEqual(
        [...new Set(ids(template))].sort(),
        [...new Set(ids(html))].sort(),
        'inline template and index.html must render the same elements',
    );
});

test('settings UI: every label points at an existing control', () => {
    const rendered = new Set(ids(html));
    for (const match of html.matchAll(/\bfor="([^"]+)"/g)) {
        assert.ok(rendered.has(match[1]), `label without matching control: ${match[1]}`);
    }
});
