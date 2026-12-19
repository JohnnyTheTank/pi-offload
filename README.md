# pi-dispatch

Eine Erweiterung für den [pi coding agent](https://github.com/earendil-works/pi). Der Hauptagent gibt Arbeit schnell an **Subagents im Hintergrund** ab und bleibt dadurch ansprechbar. Laufende Subagents kannst du jederzeit **umlenken, fortsetzen oder abbrechen**.

Die Subagents laufen **im selben Prozess über das pi SDK** (`createAgentSession`), ohne Subprozess und ohne RPC. Die Erweiterung funktioniert in der pi-TUI und genauso in einem eigenen SDK-Host.

```
 du ──► Hauptagent ──delegate──► Subagent t1 (eigene AgentSession)
         │  ▲                    Subagent t2 …
         │  └──── Ergebnis kommt von selbst als Nachricht zurück
         └─ bleibt frei für Rückfragen, neue Aufträge, Steuerung
```

## Wie es funktioniert

- **`delegate`** startet einen Subagent und kehrt **sofort** mit einer Task-ID zurück. Der Hauptagent antwortet kurz und beendet seinen Turn.
- Ist ein Subagent fertig, schickt die Erweiterung das Ergebnis als `dispatch-result`-Nachricht in den Hauptthread (`deliverAs: "steer"`, `triggerTurn: true`). Der Hauptagent fasst es dann von selbst zusammen.
- Der Hauptagent **behält alle Tools**. Ein Zusatz im System-Prompt legt ihm nahe, alles Größere zu delegieren und Kleinigkeiten selbst zu erledigen.
- Subagents erben Modell, Thinking-Level, Zugangsdaten (`ModelRuntime`) und Arbeitsverzeichnis des Hauptagenten. Sie laden `AGENTS.md` und Skills, aber **keine** Extensions, können also nicht selbst weiter delegieren.
- Es laufen höchstens 4 Subagents gleichzeitig (einstellbar), weitere warten in der Queue.

## Steuerung

| Über den Hauptagent (einfach weiterschreiben) | Direkt, ohne LLM (laufen auch während der Agent arbeitet) |
|---|---|
| `task_status` – Übersicht oder Details | `/tasks [id]` |
| `task_steer` – laufenden Task umlenken, fertigen fortsetzen | `/steer <id> <text>` |
| `task_cancel` – abbrechen | `/cancel <id\|all>` |

- **Steer bei laufendem Task:** Die Nachricht wird nach dem aktuellen Schritt eingespeist, also bevor der Subagent das Modell das nächste Mal fragt.
- **Steer bei fertigem Task:** Der Subagent macht mit seinem vollen Kontext weiter und meldet sich erneut.
- **Steer bei wartendem Task:** Der Text wird an den Auftrag angehängt.
- In der TUI zeigt ein Widget über dem Editor die laufenden Tasks mit ihrer aktuellen Aktivität. In der Fußzeile steht, wie viele laufen.

## Installation in pi

```bash
pi install git:github.com/JohnnyTheTank/pi-dispatch
```

Zum Ausprobieren ohne Installation:

```bash
pi -e /pfad/zu/pi-dispatch/src/index.ts
```

## Im eigenen SDK-Host

```ts
import { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { createDispatch } from "pi-dispatch";

const dispatch = createDispatch({ maxConcurrent: 3 });
const loader = new DefaultResourceLoader({ cwd, agentDir: getAgentDir(), extensionFactories: [dispatch.extension] });
await loader.reload();
const { session } = await createAgentSession({ cwd, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd) });

// Mit dem Hauptagent reden. Nicht awaiten: prompt() endet erst mit dem Lauf.
void session.prompt("Fix the failing tests");

// Direkte Steuerung, ohne LLM
dispatch.tasks.on("update", (task) => console.log(task.id, task.status, task.activity));
dispatch.tasks.on("finished", (task) => console.log(task.id, task.resultText));
await dispatch.tasks.steer("t1", "use pnpm instead of npm");
await dispatch.tasks.cancel("t1");
```

`dispatch.tasks` ist ein UI-freier `TaskManager` mit `start`, `steer`, `cancel`, `cancelAll`, `get`, `list`, `active`, `shutdown` und den Events `update` und `finished`.

### Optionen von `createDispatch`

| Option | Standard | |
|---|---|---|
| `maxConcurrent` | 4 | gleichzeitig laufende Subagents |
| `maxRetained` | 20 | fertige Tasks, deren Session für Fortsetzungen erhalten bleibt |
| `model`, `thinkingLevel` | wie Hauptagent | Modell der Subagents |
| `modelRuntime` | die des Hauptagenten | Zugangsdaten und Provider |
| `subagent.tools` | pi-Standard | Tool-Allowlist der Subagents |
| `subagent.appendSystemPrompt` / `systemPrompt` | – | Prompt der Subagents erweitern oder ersetzen |
| `subagent.extensions` | – | Inline-Extensions für die Subagents |
| `subagent.contextFiles`, `subagent.skills` | `true` | AGENTS.md und Skills laden |
| `delegationPrompt` | eingebaut | Zusatz zum Hauptprompt; `false` schaltet ihn ab |
| `resultMaxChars` | 8000 | maximale Länge eines Ergebnisses im Hauptkontext |
| `commands` | `true` | `/tasks`, `/steer`, `/cancel` registrieren |
| `createSession` | SDK | eigene Session-Fabrik, z. B. für Tests |

## Demo

Siehe [demo/README.md](demo/README.md). Kurz:

```bash
npm install
cp .env.example .env   # GEMINI_API_KEY eintragen
npm run demo:sdk       # eigener SDK-Host im Terminal
npm run demo:tui       # pi-TUI mit geladener Erweiterung
```

## Entwicklung

```bash
npm run typecheck
npm test
```

Die Tests in `test/integration.test.ts` laufen über das echte pi SDK und brauchen kein LLM: pi-ai's Faux-Provider spielt Hauptagent und Subagent. Sie prüfen, dass der Hauptagent während eines laufenden Subagents antwortet, dass Steer-Nachrichten ankommen, dass Abbrechen und Fortsetzen funktionieren und dass das Ergebnis von selbst einen Turn im Hauptthread auslöst.

Getestet mit `@earendil-works/pi-coding-agent` 1.10.0.

### Bekannte Grenze

Damit Subagents dieselben Zugangsdaten nutzen, liest die Erweiterung die `ModelRuntime` aus `ctx.modelRegistry`. Das ist ein in TypeScript privates Feld, weil `ExtensionContext` die Runtime nicht direkt anbietet. Fehlt das Feld in einer künftigen pi-Version, fällt die Erweiterung auf die Standard-Runtime aus `~/.pi/agent` zurück. Alternativ kannst du `modelRuntime` explizit übergeben. Der Integrationstest schlägt fehl, wenn dieser Weg bricht.
