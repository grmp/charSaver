# HANDOFF.md – Character Saver

## Was ist das Projekt?

SillyTavern-Extension (plain JS, kein Build), die KI-generierte NPC-Blöcke zwischen
konfigurierbaren Delimitern erkennt und als Lorebook-Einträge speichert.
Repo: `grmp/charSaver`, Branch `main`, Dateien: `index.js`, `index.html`, `style.css`,
`manifest.json`, `test/parser.test.mjs`, `test/settings-ui.test.mjs`, `README.md`.

## Kernlogik in `index.js`

| Bereich | Funktion(en) | Hinweis |
|---|---|---|
| Settings | `defaultSettings`, `loadSettings`, `saveSettings`, `renderSettings` | UI-HTML steht inline in `renderSettings()` und gespiegelt in `index.html` (Sync + Control-ID-Check via `test/settings-ui.test.mjs`); Struktur: Pause/History/Decision log oben, Rest in aufklappbaren `inline-drawer`-Abschnitten; Layout-Feinschliff in `style.css` |
| Delimiter-Erkennung | `detectCharacterBlocks`, `detectUpdateBlocks`, `stripBlockDelimiters` | Regex via `escapeRegExp` aus den Settings |
| Parsing | `parseCharacterBlock`, `parseUpdateBlock`, `extractNpcName`, `splitUpdateBlock` | `name`-Attribut aus `<npc>`/`<npc_update>` schlägt Legacy-Formate (`Name:`, `**Name**`) |
| Schreiben | `createLorebookEntry`, `createOrUpdateLorebookEntry`, `queueWorldWrite`, `nextUpdateNumber` | Serialisiert pro Lorebook; Counter in `settings.updateEntryCounters`; Duplikat-Check + Decision-Model-Gating + Recent-Entry-Log im selben Write |
| Duplikate | `normalizeForDuplicateCheck`, `isDuplicateContent`, `isDuplicateUpdate` | Whitespace-normalisierter Vergleich; wortgleiche Einträge werden nicht erneut gespeichert, Block trotzdem entfernt |
| Decision Model | `askDecisionModel`, `getDecisionConnection`, `resolveDecisionEndpoint`, `sendDecisionRequest`, `postDecisionRequest`, `testDecisionModel`, `findCharacterStem` | Eigene Connection in `settings.decisionConnection` (`baseUrl`/`model`/`apiKey`, Key als Bearer-Header) — unabhängig von ST-Profilen/Secrets. Modi: `chat` (POST `{baseUrl}/chat/completions`, nur YES aktiviert) und `decisions`/`systemone` (POST `{baseUrl}/decisions|systemone`, `noul`-Frage + `state`, auto am URL-Suffix; `answers.relevant_update.noul >= decisionNoulThreshold`). Alte `decisionProfileId`-Einstellung wird migriert (URL/Model). Update-Eintrag nur bei Bestätigung aktiviert. Manueller Test: Button „Test decision model" bzw. `CharacterSaver.testDecisionModel()` |
| Recent Entries / History | `recordRecentEntry`, `openRecentEntriesWindow`, `buildRecentEntriesDocument`, `setRecentEntryDisabled`, `deleteRecentEntry` | Log in `settings.recentEntries` (max. 50); History öffnet sich in einem eigenen Fenster (`window.open`, Fallback In-App-Popup); Deaktivieren = `entry.disable` toggeln, Löschen = `deleteWorldInfoEntry(data, uid, {silent:true})` + `saveWorldInfo` |
| Decision-Log | `recordDecisionLog`, `getDecisionLog`, `clearDecisionLog`, `buildDecisionLogDocument`, `openDecisionLogWindow` | Log in `settings.decisionLog` (max. 50): Timestamp, kind, Charakter, gesendeter Stem/Update, Modus/Endpoint, raw, noul, confirmed, error; eigenes Fenster mit Clear-Button; Aufzeichnung in `askDecisionModel` und `testDecisionModel` |
| Lorebook-Verwaltung | `getOrCreateWorldInfoName`, `createLorebookFromInput`, `setConfiguredLorebookName`, `getConfiguredLorebookName`, `activateConfiguredLorebook`, `discardCreatedLorebook` | Scope chat (`chat_metadata.characterSaverWorld`) vs. character (`characterLorebooks['avatar:...']`); native `world_info` wird mit synchronisiert |
| Pause/Chat-Wechsel | `createProcessingContext`, `isPausedForChat`, `setPausedForChat` | Generations-Zähler invalidieren hängende Operationen |
| Events | `MESSAGE_RECEIVED`, `APP_READY`, `CHAT_CHANGED` | `processMessage` + `processUpdates` pro empfangener Nachricht |

## Wichtige Regeln beim Weiterentwickeln

1. Tests vor/nach Änderungen: `node --test test/*.test.mjs`.
2. Niemals Blöcke aus dem Chat entfernen, deren Save fehlgeschlagen ist (Retry bleibt möglich).
3. Schreibzugriffe auf ein Lorebook immer über `queueWorldWrite` mit frischem `loadWorldInfo`.
4. `processing.canProcess()` vor jedem asynchronen Schritt prüfen (Pause/Chat-Wechsel).
5. "All NPC"-Eintrag: beginnt mit `Known NPC=`, eine Zeile pro Charakter, Attribute als `k=v, k=v`.
6. Lorebook-Namen ohne `:` (`sanitizeWorldName`); case-insensitive Kollisionen respektieren.
7. Debug-API: `globalThis.CharacterSaver` am Ende von `index.js`.

## Bekannte Design-Entscheidungen

- Äußere Delimiter entscheiden Erstellung vs. Update, egal welcher Tag innen steht.
- Mehrere sibling `<npc_update>` in einem Block werden pro Charakter einzeln gespeichert;
  malformierte Gruppen bleiben unverändert im Chat.
- Pause beendet keine bereits laufenden Saves, aber entfernt deren Blöcke nur bei Erfolg.
- Auto-Lorebook-Erstellung fragt per Popup, wenn keines konfiguriert ist; Rollback löscht nur
  leere, neu erstellte Bücher.

## Nützliche Kommandos

```bash
node --test test/*.test.mjs   # Regressionstests
```
