# AGENTS.md – Character Saver (SillyTavern Extension)

## Ziel

Character Saver ist eine Third-Party-Extension für SillyTavern. Sie erkennt in KI-Antworten
markierte Blöcke für **neue NPCs** und **NPC-Updates**, legt dafür automatisch Einträge im
Chat-Lorebook (World Info) an bzw. hängt Updates an und entfernt die Delimiter-Blöcke danach
aus der angezeigten Nachricht.

## Grundarchitektur

- **Kein Build-Step, kein Framework.** Reines JavaScript, geladen über `manifest.json`
  (`"js": "index.js"`). Einstiegspunkt ist `index.js` (~1300 Zeilen, alles in einer Datei).
- **SillyTavern-Host-APIs** werden per ES-Import aus `../../../../script.js`,
  `scripts/world-info.js`, `scripts/events.js`, `scripts/extensions.js`, `scripts/popup.js`
  bezogen. In Tests werden diese Importe per Regex entfernt und durch VM-Stubs ersetzt.
- **Event-getrieben:** `MESSAGE_RECEIVED` stößt `processMessage()` (Character Creation) und
  `processUpdates()` (Updates) an. `APP_READY` / `CHAT_CHANGED` rendern bzw. aktualisieren
  die Settings-UI und aktivieren das konfigurierte Lorebook.
- **Zentrale Datenflüsse:**
  1. `detectCharacterBlocks` / `detectUpdateBlocks` – Regex-Scan nach konfigurierbaren Delimitern.
  2. `parseCharacterBlock` / `parseUpdateBlock` – Name + Inhalt extrahieren (XML-Tag-Attribute
     haben Vorrang vor Legacy-Textformaten wie `Name: X` oder `**X**`).
  3. `createLorebookEntry` / `createOrUpdateLorebookEntry` – Lorebook-Eintrag schreiben
     (append an `Update for [Name]` oder nummerierte Einträge `Update [Name] #N`).
  4. erfolgreich verarbeitete Blöcke aus `message.mes` entfernen, `saveChatConditional()`.
- **Nebenläufigkeit:** Alle Schreibzugriffe auf ein Lorebook werden über `queueWorldWrite()`
  pro Lorebook-Namen serialisiert (frische Daten via `structuredClone(await loadWorldInfo(...))`).
  Der Decision-Request läuft außerhalb dieser Sperre (`createOrUpdateLorebookEntry`: Phase 1 schreibt
  den evtl. deaktivierten Eintrag in der Queue, Phase 2 fragt das Modell, die Aktivierung geht via
  `activateUpdateEntry` erneut durch die Queue mit frischen Daten). Im Append-Modus aktiviert eine
  Bestätigung nur, wenn der eigene Chunk noch der letzte im geteilten Eintrag ist — der jüngste
  Sibling-Entscheid gewinnt, wie im sequentiellen Ablauf.
- **Pause-/Chat-Wechsel-Sicherheit:** `createProcessingContext()` kapselt `pauseGeneration` und
  `chatGeneration`. Pausieren oder Chat-Wechsel invalidiert laufende Operationen; bereits laufende
  Saves dürfen fertig werden, aber es werden keine neuen Blöcke entfernt. Unpausen reviveled
  abgebrochene Arbeit nicht.

## Prinzipien

- **Delimiter bestimmen Semantik:** Die äußeren Delimiter entscheiden, ob ein Block eine
  Character-Erstellung oder ein Update ist – unabhängig vom verwendeten NPC-Tag innen.
- **Robustes Parsen, konservatives Aufräumen:** XML-Inhalte (inkl. Tags, Attribute, interne
  Formatierung) werden 1:1 gespeichert. Mehrere sibling `<npc_update>`-Elemente in einem Block
  werden einzeln pro Charakter gespeichert; mehrdeutige/malformierte Gruppen bleiben samt
  unspeichernter Elemente im Chat stehen (Retry-fähig).
- **Fehler konservativ behandeln:** Fehlgeschlagene Saves ändern weder Lorebook noch Nachricht;
  nur erfolgreich gespeicherte Blöcke werden entfernt. "All NPC" wird als geteilter
  Constant-Eintrag (order 98, vectorized aus) gepflegt.
- **Duplikatprüfung vor dem Speichern:** `isDuplicateContent` / `isDuplicateUpdate`
  vergleichen whitespace-normalisierte Inhalte; wortgleiche Einträge werden nicht erneut
  gespeichert, ihr Block gilt aber als verarbeitet (Inhalt ist ja bereits persistiert).
- **Decision Model — eigene Connection, keine ST-Abhängigkeit:** `settings.decisionConnection`
  (`baseUrl`, `model`, `apiKey` in den Extension-Settings gespeichert; Key als `Authorization: Bearer`).
  Keine SillyTavern-Connection-Profile, kein Secret-Store (`findSecret` braucht `allowKeysExposure`),
  kein `ConnectionManagerRequestService`. Zwei Modi (`settings.decisionApiMode`, default `auto`):
  - `chat`: POST `{baseUrl}/chat/completions` mit OpenAI-Messages; nur explizites YES aktiviert.
  - `decisions`/`systemone`: POST `{baseUrl}/decisions|systemone` (OpenRouter System One/Jev, NanoGPT)
    mit `{model, questions:{on_character, adds_new_information}, state}` — zwei atomare
    `noul`-Fragen (eine Judgment pro Frage, `instructions` referenzieren die State-Felder per
    Backtick) mit `criteria:{true, false}` in **beiden** Modi; `state` ist bei `systemone` ein
    Objekt (`character`/`existing_stem`/`proposed_update`), bei `decisions` (NanoGPT-Format) ein
    String mit gleichnamigen Labels. Der Stem wird vor dem Senden auf `MAX_STEM_PROMPT_CHARS`
    (4000, Tail mit Truncation-Marker) gekappt, das Decision-Log hält den vollen Stem. `auto`
    erkennt am URL-Suffix `/decisions`/`/systemone`. Chat-Route würde `/chat/completions` anhängen
    → 404. Antwort: alle `answers.<frage>.noul` >= `decisionNoulThreshold` (default 0.5)
    bestätigen — reported `noul` ist das Minimum (Binding-Question), `nouls` die Einzelwerte.
  - Alte `decisionProfileId`-Einstellung wird beim Laden migriert (Base-URL + Model; Key nicht lesbar).
  Update-Einträge werden bei aktivem Decision Model mit `disable: true` gespeichert und nur bei
  Bestätigung aktiviert (Feld `disable` ist der Kill-Switch in `world-info.js`); der Stem wird vor
  dem Schreiben des Updates erfasst. Decision-Requests laufen mit konfigurierbarem Timeout
  (`decisionTimeoutSeconds`, default 30, clamped 5..300, via AbortController); Abbruch zählt wie
  Fehler als „nicht bestätigt". Testmöglichkeit: Button „Test decision model" bzw.
  `CharacterSaver.testDecisionModel()`.
- **Recent Entries / History:** Jeder erfolgreiche Save wird in `settings.recentEntries`
  (max. 50, neuste zuerst) protokolliert. Der Button „History" öffnet die History in einem
  **eigenen Fenster** (`window.open` + `document.write`, Fallback: großes In-App-Popup bei
  Popup-Blocker); dort kann pro Eintrag deaktiviert (`setRecentEntryDisabled`) bzw. gelöscht
  (`deleteRecentEntry` via `deleteWorldInfoEntry`) werden.
- **Decision-Log:** Jede Decision-Anfrage wird in `settings.decisionLog` (max. 50, neuste
  zuerst) mitgeschrieben: Timestamp, kind (`update`/`test`), Charakter, gesendeter Stem + Update,
  Modus/Endpoint, Roh-Antwort, noul, confirmed, error. Fenster via Button „Decision log" (mit
  Clear-Button); `recordDecisionLog` in `askDecisionModel`/`testDecisionModel`.
- **Konfiguration pro Chat oder pro Charakterkarte:** Lorebook-Auswahl via
  `chat_metadata.characterSaverWorld` (Scope `chat`) oder
  `extension_settings.characterSaver.characterLorebooks` keyed by `avatar:<datei>`
  (Scope `character`, namensbasierte Legacy-Einträge nur bei eindeutiger Zuordnung migriert).
  Die native `world_info`-Metadaten-Zuweisung bleibt kompatibel und wird mit synchronisiert.
  Ohne konfiguriertes Lorebook fragt die Extension nur, wenn die Nachricht tatsächlich Blöcke
  enthält, und nur einmal pro Nachricht (`resolveWorldNameForContent` im Event-Handler); eine
  Ablehnung wird pro Chat gemerkt (`chat_metadata.characterSaverLorebookDeclined`) und durch
  Auswahl eines Lorebooks zurückgesetzt. Auto-Namen hängen bei Kollision (gleiche Minute,
  case-insensitive) einen numerischen Suffix an statt zu scheitern.
- **Delimiter-Validierung:** Leere Delimiter werden bei der Erkennung ignoriert
  (`hasDelimiterPair`); identische oder überlappende Erstellungs-/Update-Delimiter werden in
  der Settings-UI als Warnung angezeigt (`validateDelimiterSettings`/`refreshDelimiterWarning`).
  Fehlgeschlagene Saves zeigen einen toastr-Warnhinweis (Blöcke bleiben zur Wiederholung stehen).
- **Lorebook-Namen** dürfen kein `:` enthalten (`sanitizeWorldName`). Auto-erstellte Bücher
  heißen `{Character} Chat Lorebook YYYY-MM-DD HH:MM`. Rollback löscht nur neu erstellte, leere
  Bücher bei Zielwechsel; extern editierte Bücher bleiben mit Warnung erhalten.

## Vorhaben / Roadmap (aus README & Code ersichtlich)

- Nummerierte Update-Einträge mit persistenten Zählern (`updateEntryCounters`), die auch nach
  Löschen von Einträgen nicht wiederverwendet werden; beide Titelformate
  (`Update [Name] #N` und Legacy `Update #N for [Name]`) zählen mit.
- Flexible Delimiter (auch Nicht-Kommentar-Formen), korrekte Behandlung von
  `<!-- ... end -->`-Sonderfällen beim Schließen.
- Umfangreiche Regression-Tests für Pause-, Rollback- und Nebenläufigkeitsszenarien.

## Entwicklungs-Workflow

- **Tests:** `node --test test/*.test.mjs` (Node-Test-Runner, VM-basierte Host-Stubs, kein DOM nötig).
- **Lokale Struktur:** `index.js` (gesamte Logik), `index.html` (Settings-Markup, gespiegelt in
  `renderSettings()` in `index.js` — Sync wird durch `test/settings-ui.test.mjs` erzwungen),
  `style.css` (reines Layout-Styling der Settings, via `manifest.json` `css`/`dark_css` geladen),
  `manifest.json`, `test/parser.test.mjs`, `test/settings-ui.test.mjs`.
- **Debugging in SillyTavern:** Konsole filtern auf `[CharacterSaver]`; Test-Hooks über
  `globalThis.CharacterSaver` (siehe Export am Ende von `index.js`).
- **Keine neuen Dependencies** einführen; Extension bleibt plain JS ohne Build.

## Konventionen

- Console-Logging mit Präfix `[CharacterSaver]`; `toastr` für Nutzerhinweise (nur wenn definiert).
- Settings-Defaults in `defaultSettings` in `index.js`; Persistenz über `extension_settings.characterSaver`.
- Settings-UI: Pause-Toggle, „History" und „Decision log" oben immer sichtbar; der Rest in
  aufklappbaren Abschnitten (verschachtelte `inline-drawer`s). Beim Umstrukturieren darf keine
  Funktion verschwinden: `test/settings-ui.test.mjs` prüft Spiegelung und alle Control-IDs.
- Entry-Defaults: Character-Einträge order 99 / vectorized an; Update-Einträge order 100 /
  vectorized an, depth 4, probability 100, position 0; "All NPC" constant, order 98, vectorized aus.
