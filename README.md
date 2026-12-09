# Cookie-Pilot-Regeln

Dieses Repository erzeugt die Regel-Liste `rules.json` für das Firefox-Add-on „Cookie Pilot“.

| Datei | Wer pflegt sie | Inhalt |
| --- | --- | --- |
| `meine-regeln.json` | du oder das Add-on | deine eigenen Regeln – lädt das Add-on automatisch hoch, wenn du in den Einstellungen unter „Zu GitHub hochladen“ den Schalter einschaltest; sonst Export aus den Add-on-Einstellungen |
| `rules.json` | automatisch | deine Regeln + öffentliche Regeln von DuckDuckGo Autoconsent – **nicht von Hand bearbeiten** |
| `scripts/build-rules.mjs` | – | das Umwandlungs-Skript |
| `.github/workflows/update-rules.yml` | – | startet das Skript wöchentlich und bei jeder Änderung an `meine-regeln.json` |

Im Add-on abonnierst du die Raw-Adresse von `rules.json`:

```
https://raw.githubusercontent.com/DEIN-NAME/DEIN-REPO/main/rules.json
```

Jede Regel in `rules.json` trägt ihre Herkunft im Feld `origin`: `meine` für deine Regeln,
`autoconsent: <Name>` für öffentliche Regeln. Deine Regeln stehen immer zuerst und haben damit Vorrang.

## Automatisch hochladen aus dem Add-on

Das Add-on kann deine Regeln selbst in `meine-regeln.json` schreiben – auf dem Desktop und auf dem Handy.
Dafür braucht es einen **Fine-grained Token** (einer für alle Geräte genügt), der nur für dieses Repository gilt und nur
„Contents: Read and write“ darf. Das Add-on lädt nur Änderungen seit dem letzten Mal hoch; Regeln von anderen Geräten
und Änderungen, die du hier von Hand machst, bleiben erhalten. Jede Änderung startet den Ablauf, der `rules.json` neu erzeugt.

## Lokal ausprobieren (optional)

```sh
git clone --depth 1 --filter=blob:none --sparse https://github.com/duckduckgo/autoconsent.git
git -C autoconsent sparse-checkout set rules/autoconsent
node scripts/build-rules.mjs --autoconsent ./autoconsent
```

## Lizenz der öffentlichen Regeln

Die aus DuckDuckGo Autoconsent übernommenen Selektoren stehen unter der
[Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/).
Quelle: https://github.com/duckduckgo/autoconsent
