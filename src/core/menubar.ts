import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Finds the menu bar app. It sits beside the installed binary in a normal
 * install, and inside the checkout when run from source.
 */
export async function findApp(): Promise<string | null> {
	// The running binary is often reached through a symlink on PATH, so the
	// checkout it belongs to is found from its real location, not the link.
	const real = await realpath(process.execPath).catch(() => process.execPath);
	const candidates = appCandidates(real, homedir(), process.env.HOTSEAT_APP);
	for (const candidate of candidates) {
		if (await Bun.file(join(candidate, 'Contents', 'MacOS', 'Hotseat')).exists()) return candidate;
	}
	return null;
}

/**
 * Where the menu bar app may be, in order: where HOTSEAT_APP says; the app
 * this CLI is carried inside, whatever it is called and wherever it was put;
 * the usual install folders; then beside a checkout's build.
 */
export function appCandidates(
	realExecPath: string,
	home: string,
	override: string | undefined,
): string[] {
	const near = dirname(realExecPath);
	const carriedBy =
		basename(near) === 'Helpers' && basename(dirname(near)) === 'Contents'
			? [dirname(dirname(near))]
			: [];
	return [
		...(override ? [override] : []),
		...carriedBy,
		join(home, 'Applications', 'Hotseat.app'),
		'/Applications/Hotseat.app',
		resolve(near, '..', 'macos', 'build', 'Hotseat.app'),
		resolve(near, 'Hotseat.app'),
	];
}

const BUNDLE_ID = 'dev.hotseat.menubar';

/** The process id of the running menu bar app, found by its bundle id, or nothing. */
export async function runningPid(): Promise<number | undefined> {
	const proc = Bun.spawn(['lsappinfo', 'info', '-only', 'pid', '-app', BUNDLE_ID], {
		stdout: 'pipe',
		stderr: 'ignore',
	});
	const [text] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	const pid = /\bpid = (\d+)/.exec(text)?.[1];
	return pid ? Number.parseInt(pid, 10) : undefined;
}

export async function isRunning(): Promise<boolean> {
	return (await runningPid()) !== undefined;
}

export async function stopMenuBar(): Promise<void> {
	const pid = await runningPid();
	if (pid === undefined) return;
	try {
		process.kill(pid, 'SIGTERM');
	} catch {
		// It has already gone.
	}
}

/** What a login gives the app, and the settings Hotseat itself reads. */
const KEPT_FOR_APP = new Set([
	'HOME',
	'USER',
	'LOGNAME',
	'SHELL',
	'PATH',
	'TMPDIR',
	'LANG',
	'LC_ALL',
	'LC_CTYPE',
	'__CF_USER_TEXT_ENCODING',
	'CLAUDE_CONFIG_DIR',
	'CODEX_HOME',
	'GROK_HOME',
]);

/**
 * The environment the app is opened with. `open` hands its own environment to
 * the app, so everything else, such as the variables an agent host uses to
 * find and stop what its session started, is left behind.
 */
export function appEnvironment(env: Record<string, string | undefined>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(env).filter(
			(entry): entry is [string, string] =>
				entry[1] !== undefined && (KEPT_FOR_APP.has(entry[0]) || entry[0].startsWith('HOTSEAT_')),
		),
	);
}

export async function startMenuBar(app: string): Promise<void> {
	const proc = Bun.spawn(['open', '-a', app], {
		env: appEnvironment(process.env),
		stdout: 'ignore',
		stderr: 'pipe',
	});
	const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(stderr.trim() || `could not open ${app}`);
}

/** The launch agent earlier versions wrote loose into ~/Library/LaunchAgents. */
const LEGACY_AGENT_LABEL = 'dev.hotseat.menubar';

function legacyAgentPath(): string {
	return join(homedir(), 'Library', 'LaunchAgents', `${LEGACY_AGENT_LABEL}.plist`);
}

/** Unloads and deletes the loose launch agent, and says whether there was one. */
async function removeLegacyAgent(): Promise<boolean> {
	const path = legacyAgentPath();
	if (!(await Bun.file(path).exists())) return false;
	await Bun.spawn(
		['launchctl', 'bootout', `gui/${process.getuid?.() ?? 501}/${LEGACY_AGENT_LABEL}`],
		{
			stdout: 'ignore',
			stderr: 'ignore',
		},
	).exited;
	await rm(path, { force: true });
	return true;
}

/**
 * The launch agent hotseat writes itself when macOS will not take the login
 * item the app carries, so Hotseat still starts at login.
 */
const FALLBACK_AGENT_LABEL = 'dev.hotseat.login-fallback';

export function fallbackAgentPath(): string {
	return join(homedir(), 'Library', 'LaunchAgents', `${FALLBACK_AGENT_LABEL}.plist`);
}

function xmlText(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A launch agent that opens the app once, at login, in the desktop session. */
export function fallbackAgentPlist(app: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${FALLBACK_AGENT_LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${xmlText(join(app, 'Contents', 'MacOS', 'Hotseat'))}</string>
	</array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><false/>
	<key>ProcessType</key><string>Interactive</string>
	<key>LimitLoadToSessionType</key><string>Aqua</string>
</dict>
</plist>
`;
}

/** Unloads and deletes the fallback launch agent, and says whether there was one. */
async function removeFallbackAgent(): Promise<boolean> {
	const path = fallbackAgentPath();
	if (!(await Bun.file(path).exists())) return false;
	await Bun.spawn(
		['launchctl', 'bootout', `gui/${process.getuid?.() ?? 501}/${FALLBACK_AGENT_LABEL}`],
		{ stdout: 'ignore', stderr: 'ignore' },
	).exited;
	await rm(path, { force: true });
	return true;
}

/** How long the app gets to answer a login-item request. */
const ANSWER_WITHIN_MS = 20_000;

interface AskOptions {
	answerWithinMs?: number;
}

/**
 * Has the app turn the launch agent inside its bundle on or off, or report it,
 * and returns the state it reports: enabled, requires approval, off or not found.
 * An app built before it carried that agent is refused, and an app that does
 * not answer in time is stopped.
 */
async function askApp(
	app: string,
	request: 'on' | 'off' | 'status',
	options: AskOptions,
): Promise<string> {
	const proc = Bun.spawn([join(app, 'Contents', 'MacOS', 'Hotseat'), '--login-item', request], {
		stdout: 'pipe',
		stderr: 'pipe',
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const gaveUp = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), options.answerWithinMs ?? ANSWER_WITHIN_MS);
	});
	try {
		const answer = await Promise.race([
			Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]),
			gaveUp,
		]);
		if (answer === null) {
			proc.kill('SIGKILL');
			throw new Error('the menu bar app did not answer - rebuild it with: bash macos/build.sh');
		}
		const [out, err, code] = answer;
		if (code !== 0) {
			throw new Error(err.trim() || `the menu bar app could not change its login item (${code})`);
		}
		return out.trim();
	} finally {
		clearTimeout(timer);
	}
}

async function assertCurrent(app: string): Promise<void> {
	const agent = join(app, 'Contents', 'Library', 'LaunchAgents', 'dev.hotseat.login.plist');
	if (!(await Bun.file(agent).exists())) {
		throw new Error(
			'this Hotseat.app is too old to start at login - rebuild it with: bash macos/build.sh',
		);
	}
}

/**
 * Starts the app at every login. A loose launch agent left by an earlier
 * version is removed only once the app has answered, so a failed attempt
 * leaves Hotseat starting at login as before.
 */
export async function installLoginItem(app: string, options: AskOptions = {}): Promise<string> {
	await assertCurrent(app);
	const state = await askApp(app, 'on', options);
	await removeLegacyAgent();
	return state;
}

/** How Hotseat was set to start at login, and why not through its login item when it was not. */
export interface AtLogin {
	status: string;
	/** What macOS said when it would not take the login item, and a launch agent was written instead. */
	fallback?: string;
}

/**
 * Starts the app at every login: through the login item the app carries, or,
 * when macOS will not take that, through a launch agent in
 * ~/Library/LaunchAgents that opens the app. An app too old to answer is
 * refused before anything is written.
 */
export async function startAtLogin(app: string, options: AskOptions = {}): Promise<AtLogin> {
	await assertCurrent(app);
	try {
		const status = await installLoginItem(app, options);
		await removeFallbackAgent();
		return { status };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const path = fallbackAgentPath();
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, fallbackAgentPlist(app), { mode: 0o644 });
		await removeLegacyAgent();
		return { status: 'enabled', fallback: reason };
	}
}

/** Whether the app answered that its login item is set up, or waits for approval. */
function isOn(status: string): boolean {
	return status === 'enabled' || status === 'requires approval';
}

/**
 * Stops the app starting at login, and says whether it had been set to. A
 * loose launch agent left by an earlier version, or one written in place of
 * the login item, is removed only once the app has answered.
 */
export async function removeLoginItem(app: string, options: AskOptions = {}): Promise<boolean> {
	await assertCurrent(app);
	const before = await askApp(app, 'status', options);
	if (isOn(before)) await askApp(app, 'off', options);
	const legacy = await removeLegacyAgent();
	const fallback = await removeFallbackAgent();
	return legacy || fallback || isOn(before);
}

export async function loginItemStatus(app: string, options: AskOptions = {}): Promise<string> {
	await assertCurrent(app);
	const status = await askApp(app, 'status', options);
	if (isOn(status)) return status;
	if (await Bun.file(fallbackAgentPath()).exists()) {
		return `enabled through a launch agent, ${fallbackAgentPath()}, since macOS would not take the login item`;
	}
	if (await Bun.file(legacyAgentPath()).exists()) {
		return 'enabled by an older launch agent - run hotseat menubar install to update it';
	}
	return status;
}
