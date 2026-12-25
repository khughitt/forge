// CLI dispatch for the forgemaster. Commands write JSON to stdout and send runtime stacks to stderr.
import { castCommand, gridCommand } from "./cast-commands";
import { type Command, type Emit, UsageError } from "./command";
import { packCommand } from "./pack-command";
import { applyCommand, serveCommand, stopCommand, waitCommand } from "./page-commands";
import { profileTakesCommand, profilesCommand } from "./profile-commands";
import {
	adoptCommand,
	constraintsCommand,
	limitCommand,
	logCommand,
	newCommand,
	reportCommand,
	specializeCommand,
} from "./session-commands";
import { statesCommand, takesCommand } from "./state-commands";

const commands: Record<string, Command> = {
	new: newCommand,
	adopt: adoptCommand,
	limit: limitCommand,
	constraints: constraintsCommand,
	grid: gridCommand,
	cast: castCommand,
	specialize: specializeCommand,
	states: statesCommand,
	takes: takesCommand,
	profiles: profilesCommand,
	"profile-takes": profileTakesCommand,
	serve: serveCommand,
	stop: stopCommand,
	wait: waitCommand,
	apply: applyCommand,
	log: logCommand,
	pack: packCommand,
	report: reportCommand,
};

export async function main(argv: string[]): Promise<number> {
	let emitted = false;
	const emit: Emit = (out) => {
		if (emitted) throw new Error("a command printed twice");
		emitted = true;
		process.stdout.write(`${JSON.stringify(out)}\n`);
	};
	const [name, ...args] = argv;
	const command = name === undefined ? undefined : commands[name];
	try {
		if (command === undefined) {
			throw new UsageError(`usage: forge <${Object.keys(commands).join("|")}> ...`);
		}
		const out = await command.run(args, emit);
		if (out !== null) emit(out);
		return 0;
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		const error = e instanceof UsageError && command !== undefined ? `${message} (usage: ${command.usage})` : message;
		if (!emitted) emit({ error });
		if (!(e instanceof UsageError)) console.error(e instanceof Error ? e.stack : e);
		return 1;
	}
}
