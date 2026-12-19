# Demo

Zwei Wege zum Ausprobieren. Beide arbeiten im Ordner [`playground/`](playground/): ein kleines JS-Projekt mit absichtlich kaputten Funktionen und fehlschlagenden Tests (`npm test` dort).

## Vorbereitung

```bash
npm install
cp .env.example .env    # GEMINI_API_KEY=… eintragen (die Datei ist git-ignoriert)
```

Modelle wählst du im Format `provider/id[:thinking]`, entweder in `.env` oder direkt vor dem Befehl:

| Variable                     | für                                   | Standard                         |
| ---------------------------- | ------------------------------------- | -------------------------------- |
| `PI_DISPATCH_MODEL`          | Hauptagent (`demo:sdk`)               | `google/gemini-flash-latest:low` |
| `PI_DISPATCH_SUBAGENT_MODEL` | Subagents (`demo:sdk` und `demo:tui`) | wie Hauptagent                   |

```bash
PI_DISPATCH_MODEL=google/gemini-4-neon:high PI_DISPATCH_SUBAGENT_MODEL=anthropic/claude-sonnet-5-5:medium npm run demo:sdk
```

Jeder Provider braucht seinen Key in `.env` (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY` …) oder ein `pi /login`.

## 1. Eigener SDK-Host (`npm run demo:sdk`)

[`sdk-host.ts`](sdk-host.ts) ist ein Mini-Terminal um eine pi-`AgentSession`, ganz ohne pi-TUI. Er zeigt, wie man die Erweiterung über `extensionFactories` einbindet und `dispatch.tasks` direkt steuert.

| Eingabe              | Wirkung                                                                           |
| -------------------- | --------------------------------------------------------------------------------- |
| normaler Text        | an den Hauptagent; läuft er gerade, wird der Text als Steer-Nachricht eingespeist |
| `/tasks [id]`        | Liste bzw. Details mit Ergebnis                                                   |
| `/steer <id> <text>` | Task umlenken bzw. fortsetzen                                                     |
| `/cancel <id\|all>`  | abbrechen                                                                         |
| `/stop`              | aktuellen Turn des Hauptagenten abbrechen                                         |
| `/quit`              | beenden                                                                           |

## 2. pi-TUI (`npm run demo:tui`)

Startet die normale pi-Oberfläche im Playground mit `-e ../../src/index.ts`. Das Modell des Hauptagenten setzt du dort mit der Shell-Variable `PI_DISPATCH_MODEL`. Die Variable aus `.env` greift hier nicht, weil die Shell sie vor dem Laden der Datei auswertet. Das Subagent-Modell kommt aus `PI_DISPATCH_SUBAGENT_MODEL` in `.env`.

```bash
PI_DISPATCH_MODEL=google/gemini-4-neon:high npm run demo:tui
# oder als pi-Flags:
npm run demo:tui -- --subagent-model anthropic/claude-sonnet-5-5:medium
```

Über dem Editor erscheint ein Widget mit den laufenden Tasks. `/tasks`, `/steer` und `/cancel` funktionieren auch, während der Agent arbeitet.

## Szenario zum Durchspielen

1. `Fix the failing tests in this project. Do not change the tests.`
   → Der Hauptagent ruft `delegate` auf, meldet „t1 gestartet“ und ist sofort wieder frei.
2. Gleich danach: `Was macht topWords eigentlich?`
   → Der Hauptagent antwortet, während t1 weiterarbeitet.
3. `/tasks`, dann `/tasks t1`
   → Status, aktuelles Tool, Tokens.
4. `/steer t1 Füge auch JSDoc-Kommentare zu jeder Funktion hinzu.`
   → t1 übernimmt die Anweisung beim nächsten Schritt.
5. Ein zweiter Auftrag: `Add a CLI bin/textstats.js that prints all stats for a file, with a test.`
   → t2 läuft parallel.
6. `/cancel t2`, oder dem Hauptagent sagen: „Brich die CLI ab.“
7. Wenn t1 fertig ist, kommt das Ergebnis von selbst, und der Hauptagent fasst es zusammen.
8. `/steer t1 Jetzt noch ein Test für leere Eingaben` → t1 macht mit seinem bisherigen Kontext weiter.

Danach setzt `npm run demo:reset` das Playground zurück.
