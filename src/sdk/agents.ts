/** Agent discovery for the pi SDK engine: the core's, plus the pi packages the user has installed. */
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
	type AgentCatalog,
	type AgentPackage,
	type DiscoverOptions,
	discoverAgents as discover,
} from "../core/agents.ts";

/**
 * Discovers built-in, package, user and (if trusted) project agents. `packages` defaults to the
 * packages pi has configured (user, and project when trusted); `[]` skips packages.
 */
export function discoverAgents(options: DiscoverOptions): AgentCatalog {
	return discover({ ...options, packages: options.packages ?? configuredPackages(options) });
}

/** The installed pi packages, as pi's settings list them. */
function configuredPackages(options: DiscoverOptions): AgentPackage[] {
	try {
		const settingsManager = SettingsManager.create(options.cwd, options.agentDir, {
			projectTrusted: options.projectTrusted,
		});
		const manager = new DefaultPackageManager({ cwd: options.cwd, agentDir: options.agentDir, settingsManager });
		return manager
			.listConfiguredPackages()
			.filter((p) => p.installedPath)
			.map((p) => ({ root: p.installedPath!, scope: p.scope }));
	} catch {
		return [];
	}
}
