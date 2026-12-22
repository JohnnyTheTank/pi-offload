// The texts people read.

import { offloadPlugin } from "./plugin.ts";

export const messages = offloadPlugin.messages({
	en: {
		kindTitle: "Offload",
		hiddenLine: "Disabled here: agents here and below start no background tasks. Tasks already started go on.",
		tickUse: "Start and steer background tasks",
		tickRead: "See the settings",
		tickEdit: "Change the settings",
		note: "The agent hands work to background tasks and stays free. Turn off the built-in Subagents to have one way to delegate.",
		enabled: "Start and steer background tasks",
		maxConcurrent: "Tasks at once",
		maxConcurrentNote: "More wait in the queue.",
		timeout: "Time limit per run",
		timeoutNote: "Then the task is asked to wrap up.",
		noLimit: "None",
		minutes: (count: number) => `${count} min`,
		modelsNote: "The agent picks a tier for each task. A tier without a model runs on the agent's own model.",
		fast: "Fast: watching, lookups, mechanical edits",
		standard: "Standard: normal work",
		strong: "Strong: hard debugging, design, risky changes",
	},
	de: {
		kindTitle: "Offload",
		hiddenLine:
			"Hier deaktiviert: Agenten hier und darunter starten keine Hintergrundaufgaben. Laufende Aufgaben gehen weiter.",
		tickUse: "Hintergrundaufgaben starten und steuern",
		tickRead: "Einstellungen ansehen",
		tickEdit: "Einstellungen ändern",
		note: "Der Agent gibt Arbeit an Hintergrundaufgaben ab und bleibt frei. Schalte die eingebauten Subagents aus, damit es nur einen Weg zum Delegieren gibt.",
		enabled: "Hintergrundaufgaben starten und steuern",
		maxConcurrent: "Gleichzeitige Aufgaben",
		maxConcurrentNote: "Weitere warten in der Warteschlange.",
		timeout: "Zeitlimit pro Lauf",
		timeoutNote: "Danach wird die Aufgabe gebeten, zum Ende zu kommen.",
		noLimit: "Keines",
		minutes: (count: number) => `${count} Min.`,
		modelsNote:
			"Der Agent wählt für jede Aufgabe eine Stufe. Eine Stufe ohne Modell läuft auf dem Modell des Agenten.",
		fast: "Schnell: beobachten, nachschlagen, mechanische Änderungen",
		standard: "Standard: normale Arbeit",
		strong: "Stark: schwierige Fehlersuche, Entwurf, riskante Änderungen",
	},
});
