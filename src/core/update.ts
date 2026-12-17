import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { acquireLock, type Lock, readJsonLoose, swapPaths, writeJsonAtomic } from './fs.ts';
import { logEvent } from './log.ts';
import { appEnvironment, runningPid } from './menubar.ts';
import { hotseatHome } from './paths.ts';
import { loadSettings } from './settings.ts';
import { holdSwitch } from './switch-lock.ts';
import { PROVIDER_IDS } from './types.ts';

export const REPOSITORY = 'pouyarezvani/hotseat';
const LATEST_API = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
/** The page GitHub sends to the newest release, which is not held to the API's hourly limit. */
const LATEST_PAGE = `https://github.com/${REPOSITORY}/releases/latest`;
const ASSET = 'Hotseat.dmg';
/** The team every published build is signed by. */
export const RELEASE_TEAM = '34VQHJBU97';
const BUNDLE_ID = 'dev.hotseat.menubar';
const USER_AGENT = 'hotseat-updater';
/** How often a newer release is looked for. */
export const CHECK_EVERY_MS = 6 * 3_600_000;
/** How long a look that failed waits before the next, unless GitHub says. */
const RETRY_AFTER_FAILURE_MS = 3_600_000;
/** How long an install that failed waits before it is tried again by itself. */
export const INSTALL_RETRY_MS = 6 * 3_600_000;
const REQUEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
/** How long an install waits for a switch in progress before putting itself off. */
const SWITCH_WAIT_MS = 15_000;

/** A published build, as GitHub lists it. */
export interface Release {
	version: string;
	tag: string;
	url: string;
	size?: number;
	/** The image's sha256, when GitHub reports it. */
	sha256?: string;
	commit?: string;
	publishedAt?: string;
}

/** What hotseat last learned about releases, kept in ~/.hotseat/update.json. */
export interface UpdateState {
	/** When GitHub was last asked, whatever it said. */
	checkedAt?: string;
	/** After a failed look, when to look again. */
	retryAt?: string;
	etag?: string;
	latest?: Release;
	/** What the last look said when it failed. */
	error?: string;
	/** The last install hotseat started by itself, and why it failed when it did. */
	install?: { version: string; at: string; error?: string };
}

/** Where the board and the menu read what there is to update to. */
export interface UpdateSummary {
	current?: string;
	latest?: string;
	available: boolean;
	/** Updates are installed without being asked. */
	automatic: boolean;
	/** An automatic install should start now. */
	due: boolean;
	checkedAt?: string;
	error?: string;
	/** Why the last automatic install of the newest release failed. */
	installError?: string;
	app?: string;
}

export interface InstalledApp {
	path: string;
	version: string;
}

function statePath(): string {
	return join(hotseatHome(), 'update.json');
}

async function readState(): Promise<UpdateState> {
	return (await readJsonLoose<UpdateState>(statePath())) ?? {};
}

/** Adds to what is kept, over whatever another process kept meanwhile; undefined takes a key out. */
async function keep(
	patch: { [K in keyof UpdateState]?: UpdateState[K] | undefined },
): Promise<UpdateState> {
	const merged: Record<string, unknown> = { ...(await readState()), ...patch };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) delete merged[key];
	}
	const next = merged as UpdateState;
	await writeJsonAtomic(statePath(), next).catch(() => undefined);
	return next;
}

/** The numbers in a version such as "0.1.12" or "v0.1.12", or null for anything else. */
export function versionParts(value: string): number[] | null {
	const match = /^v?(\d+(?:\.\d+)*)$/.exec(value.trim());
	return match?.[1] ? match[1].split('.').map(Number) : null;
}

/** Whether `candidate` is a later version than `than`. Anything unreadable is not. */
export function isNewer(candidate: string, than: string): boolean {
	const a = versionParts(candidate);
	const b = versionParts(than);
	if (!a || !b) return false;
	for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
		const left = a[index] ?? 0;
		const right = b[index] ?? 0;
		if (left !== right) return left > right;
	}
	return false;
}

/** Whether a download address is one of this repository's own release files. */
function isReleaseDownload(address: string): boolean {
	try {
		const url = new URL(address);
		return (
			url.protocol === 'https:' &&
			url.hostname === 'github.com' &&
			url.pathname.startsWith(`/${REPOSITORY}/releases/download/`)
		);
	} catch {
		return false;
	}
}

function downloadFor(tag: string): string {
	return `https://github.com/${REPOSITORY}/releases/download/${tag}/${ASSET}`;
}

interface GitHubRelease {
	tag_name?: unknown;
	draft?: unknown;
	prerelease?: unknown;
	target_commitish?: unknown;
	published_at?: unknown;
	assets?: {
		name?: unknown;
		browser_download_url?: unknown;
		size?: unknown;
		digest?: unknown;
		state?: unknown;
	}[];
}

/** The build a release offers, or null for a draft, a pre-release or one without the image. */
export function releaseFrom(payload: GitHubRelease): Release | null {
	if (payload.draft === true || payload.prerelease === true) return null;
	const tag = payload.tag_name;
	if (typeof tag !== 'string' || !versionParts(tag)) return null;
	const asset = (Array.isArray(payload.assets) ? payload.assets : []).find(
		(entry) => entry.name === ASSET && (entry.state === undefined || entry.state === 'uploaded'),
	);
	const url = asset?.browser_download_url;
	if (typeof url !== 'string' || !isReleaseDownload(url)) return null;
	const sha256 =
		typeof asset?.digest === 'string'
			? /^sha256:([0-9a-f]{64})$/i.exec(asset.digest)?.[1]
			: undefined;
	return {
		version: tag.replace(/^v/, ''),
		tag,
		url,
		...(typeof asset?.size === 'number' && asset.size > 0 ? { size: asset.size } : {}),
		...(sha256 ? { sha256: sha256.toLowerCase() } : {}),
		...(typeof payload.target_commitish === 'string' ? { commit: payload.target_commitish } : {}),
		...(typeof payload.published_at === 'string' ? { publishedAt: payload.published_at } : {}),
	};
}

function isCheckDue(state: UpdateState, now: number): boolean {
	const retry = Date.parse(state.retryAt ?? '');
	if (Number.isFinite(retry)) return now >= retry;
	const checked = Date.parse(state.checkedAt ?? '');
	return !Number.isFinite(checked) || checked > now || now - checked >= CHECK_EVERY_MS;
}

/** A look GitHub turned away, with when it said to come back. */
class TurnedAway extends Error {
	readonly retryAt: number | undefined;

	constructor(message: string, retryAt?: number) {
		super(message);
		this.retryAt = retryAt;
	}
}

/** The newest release as the release page names it, for when the API will not answer. */
async function askReleasePage(ask: typeof fetch): Promise<Release | null> {
	const response = await ask(LATEST_PAGE, {
		method: 'HEAD',
		redirect: 'manual',
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		headers: { 'user-agent': USER_AGENT },
	});
	const location = response.headers.get('location') ?? '';
	const tag = /\/releases\/tag\/(v?\d+(?:\.\d+)*)$/.exec(location)?.[1];
	return tag ? { version: tag.replace(/^v/, ''), tag, url: downloadFor(tag) } : null;
}

async function askGitHub(state: UpdateState, ask: typeof fetch, now: number): Promise<UpdateState> {
	const response = await ask(LATEST_API, {
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		headers: {
			accept: 'application/vnd.github+json',
			'x-github-api-version': '2022-11-28',
			'user-agent': USER_AGENT,
			...(state.etag && state.latest ? { 'if-none-match': state.etag } : {}),
		},
	});
	const checkedAt = new Date(now).toISOString();
	if (response.status === 304 && state.latest) {
		return { latest: state.latest, ...(state.etag ? { etag: state.etag } : {}), checkedAt };
	}
	if (response.ok) {
		const release = releaseFrom((await response.json()) as GitHubRelease);
		if (!release) throw new Error('the newest release on GitHub offers no Hotseat.dmg');
		const etag = response.headers.get('etag');
		return { latest: release, ...(etag ? { etag } : {}), checkedAt };
	}
	if (response.status === 403 || response.status === 429) {
		const named = await askReleasePage(ask).catch(() => null);
		if (named) {
			const same = state.latest?.tag === named.tag ? state.latest : named;
			return { latest: same, checkedAt };
		}
		const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
		throw new TurnedAway(
			'GitHub is limiting how often this Mac may ask for releases',
			Number.isFinite(reset) && reset > now && reset - now < 2 * RETRY_AFTER_FAILURE_MS
				? reset
				: undefined,
		);
	}
	throw new Error(`GitHub answered ${response.status} when asked for the newest release`);
}

/**
 * Asks GitHub for the newest release when a look is due, or when `force`
 * says so, and keeps what it said. A failed look keeps the release it knew
 * and waits before the next one.
 */
export async function checkForUpdate(
	options: { force?: boolean; now?: number; fetch?: typeof fetch } = {},
): Promise<UpdateState> {
	const now = options.now ?? Date.now();
	const state = await readState();
	if (!options.force && !isCheckDue(state, now)) return state;
	try {
		const found = await askGitHub(state, options.fetch ?? fetch, now);
		return await keep({
			...found,
			error: undefined,
			retryAt: undefined,
			...(found.etag ? {} : { etag: undefined }),
		});
	} catch (error) {
		const retryAt =
			error instanceof TurnedAway && error.retryAt ? error.retryAt : now + RETRY_AFTER_FAILURE_MS;
		return keep({
			checkedAt: new Date(now).toISOString(),
			retryAt: new Date(retryAt).toISOString(),
			error: plain(error),
		});
	}
}

function plain(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (/timed? ?out|abort/i.test(message)) return 'GitHub took too long to answer';
	if (/fetch failed|ENOTFOUND|ECONNREFUSED|network/i.test(message)) return 'could not reach GitHub';
	return message;
}

/** The values a bundle's Info.plist gives these keys. */
async function bundleInfo(app: string): Promise<{ id?: string; version?: string } | null> {
	const path = join(app, 'Contents', 'Info.plist');
	const file = Bun.file(path);
	if (!(await file.exists())) return null;
	let text = await file.text();
	if (text.startsWith('bplist')) {
		const converted = await runTool(['/usr/bin/plutil', '-convert', 'xml1', '-o', '-', path]);
		if (converted.code !== 0) return null;
		text = converted.stdout;
	}
	const value = (key: string): string | undefined =>
		new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(text)?.[1]?.trim();
	const id = value('CFBundleIdentifier');
	const version = value('CFBundleShortVersionString');
	return { ...(id ? { id } : {}), ...(version ? { version } : {}) };
}

/**
 * Where the installed app may be, in order: where HOTSEAT_APP says, and
 * nowhere else; the app this command is carried inside, when that is in an
 * Applications folder; then the Applications folders themselves.
 */
export async function updateCandidates(
	execPath = process.execPath,
	home = homedir(),
	override = process.env.HOTSEAT_APP,
): Promise<string[]> {
	if (override) return [override];
	const real = await realpath(execPath).catch(() => execPath);
	const near = dirname(real);
	const carried =
		basename(near) === 'Helpers' && basename(dirname(near)) === 'Contents'
			? dirname(dirname(near))
			: undefined;
	const folders = ['/Applications', join(home, 'Applications')];
	return [
		...(carried && folders.includes(dirname(carried)) ? [carried] : []),
		...folders.map((folder) => join(folder, 'Hotseat.app')),
	].filter((path, index, all) => all.indexOf(path) === index);
}

/** The installed Hotseat that updates go to, with its version, or null when there is none. */
export async function installedApp(candidates?: string[]): Promise<InstalledApp | null> {
	for (const path of candidates ?? (await updateCandidates())) {
		const info = await bundleInfo(path).catch(() => null);
		if (info?.id === BUNDLE_ID && info.version) return { path, version: info.version };
	}
	return null;
}

/** What the board says about updates, from what was last learned and what is installed. */
export function summarize(
	state: UpdateState,
	app: InstalledApp | null,
	automatic: boolean,
	now: number,
): UpdateSummary {
	const latest = state.latest?.version;
	const current = app?.version;
	const available = latest !== undefined && current !== undefined && isNewer(latest, current);
	const failed =
		state.install?.error && state.install.version === latest ? state.install : undefined;
	const failedAt = Date.parse(failed?.at ?? '');
	const waiting =
		failed !== undefined && Number.isFinite(failedAt) && now - failedAt < INSTALL_RETRY_MS;
	return {
		...(current ? { current } : {}),
		...(latest ? { latest } : {}),
		available,
		automatic,
		due: automatic && available && !waiting,
		...(state.checkedAt ? { checkedAt: state.checkedAt } : {}),
		...(state.error ? { error: state.error } : {}),
		...(failed?.error ? { installError: failed.error } : {}),
		...(app ? { app: app.path } : {}),
	};
}

/**
 * What there is to update to. With `check`, GitHub is asked first when a look
 * is due, or at once with `force`; only while a Hotseat is installed to update.
 */
export async function updateSummary(
	options: { check?: boolean; force?: boolean; now?: number; fetch?: typeof fetch } = {},
): Promise<UpdateSummary> {
	const now = options.now ?? Date.now();
	const settings = await loadSettings();
	const app = await installedApp();
	const state =
		options.check && app
			? await checkForUpdate({
					now,
					...(options.force ? { force: true } : {}),
					...(options.fetch ? { fetch: options.fetch } : {}),
				})
			: await readState();
	return summarize(state, app, settings.autoUpdate, now);
}

/** One line about an update, for the board, or nothing when there is none to tell. */
export function updateNotice(summary: UpdateSummary): string | undefined {
	if (!summary.available || !summary.latest) return undefined;
	const have = summary.current ? ` (you have ${summary.current})` : '';
	if (summary.installError) {
		return `Hotseat ${summary.latest} is available${have}, but installing it failed: ${summary.installError} - run: hotseat update`;
	}
	return summary.automatic
		? `Hotseat ${summary.latest} is available${have} and will be installed by itself, or now with: hotseat update`
		: `Hotseat ${summary.latest} is available${have} - run: hotseat update`;
}

export interface ToolResult {
	code: number;
	stdout: string;
	stderr: string;
}

async function runTool(command: string[]): Promise<ToolResult> {
	const proc = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

/** What an install needs from outside itself, which the tests stand in for. */
export interface UpdateTools {
	fetch: typeof fetch;
	run(command: string[]): Promise<ToolResult>;
	/** Exchanges what is at two paths in one step. */
	swap(a: string, b: string): Promise<void>;
	/** Starts the new menu bar app in place of the running one, and says whether one was running. */
	relaunch(app: string): Promise<boolean>;
}

/**
 * Closes the running menu bar app and opens the one now installed. It is done
 * by a process of its own, started apart from this one and from the app, so
 * it outlives both: this command may be one the app itself is running.
 */
export async function relaunchMenuBar(app: string): Promise<boolean> {
	const pid = await runningPid();
	if (pid === undefined) return false;
	const script = [
		'sleep 1',
		'kill -TERM "$1" 2>/dev/null',
		'n=0',
		'while kill -0 "$1" 2>/dev/null && [ "$n" -lt 100 ]; do sleep 0.1; n=$((n + 1)); done',
		'kill -KILL "$1" 2>/dev/null',
		'exec /usr/bin/open -a "$2"',
	].join('; ');
	const child = spawn('/bin/sh', ['-c', script, 'hotseat-relaunch', String(pid), app], {
		detached: true,
		stdio: 'ignore',
		env: appEnvironment(process.env),
	});
	child.unref();
	return true;
}

export type InstallResult = 'installed' | 'current' | 'postponed' | 'off' | 'unavailable';

export interface InstallOutcome {
	result: InstallResult;
	detail: string;
	from?: string;
	to?: string;
	relaunched?: boolean;
}

export interface InstallOptions {
	/** Started by hotseat itself: it follows the setting, and waits after a failure. */
	automatic?: boolean;
	tools?: Partial<UpdateTools>;
	now?: () => number;
	/** Where the installed app is looked for, in place of the usual places. */
	candidates?: string[];
	switchWaitMs?: number;
	/** Says what it is doing, a line at a time. */
	progress?: (line: string) => void;
}

async function teamOf(path: string, tools: UpdateTools): Promise<string | undefined> {
	const shown = await tools.run(['/usr/bin/codesign', '-dv', path]);
	if (shown.code !== 0) return undefined;
	const team = /^TeamIdentifier=(.+)$/m.exec(`${shown.stdout}\n${shown.stderr}`)?.[1]?.trim();
	return team && team !== 'not set' ? team : undefined;
}

async function signatureHolds(path: string, tools: UpdateTools): Promise<boolean> {
	return (
		(await tools.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', path])).code === 0
	);
}

/** Downloads the image, and checks it is whole when GitHub said what whole is. */
async function download(release: Release, to: string, tools: UpdateTools): Promise<void> {
	const response = await tools.fetch(release.url, {
		redirect: 'follow',
		signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		headers: { 'user-agent': USER_AGENT, accept: 'application/octet-stream' },
	});
	if (!response.ok)
		throw new Error(`the download of Hotseat ${release.version} failed with ${response.status}`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (release.size !== undefined && bytes.byteLength !== release.size) {
		throw new Error(
			`the download of Hotseat ${release.version} came to ${bytes.byteLength} bytes, not the ${release.size} GitHub lists`,
		);
	}
	if (release.sha256 !== undefined) {
		const digest = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
		if (digest !== release.sha256) {
			throw new Error(
				`the download of Hotseat ${release.version} does not match the checksum GitHub lists`,
			);
		}
	}
	await Bun.write(to, bytes);
}

/** Takes every service's switch lock, or none when one stays taken past `waitMs`. */
async function holdEverySwitch(waitMs: number): Promise<Lock[] | null> {
	const held: Lock[] = [];
	for (const provider of PROVIDER_IDS) {
		try {
			held.push(await holdSwitch(provider, waitMs));
		} catch {
			for (const lock of held) await lock.release();
			return null;
		}
	}
	return held;
}

async function exists(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null)) !== null;
}

/**
 * Puts `fresh` where `target` is, keeping the old app until the new one is in
 * place: in one step where the volume allows, otherwise by moving the old one
 * aside and back again should the new one not go in. Afterwards `fresh` holds
 * the old app.
 */
async function putInPlace(fresh: string, target: string, tools: UpdateTools): Promise<void> {
	try {
		await tools.swap(fresh, target);
		return;
	} catch {
		const aside = `${fresh}.old`;
		await rename(target, aside);
		try {
			await rename(fresh, target);
		} catch (error) {
			await rename(aside, target);
			throw error;
		}
		await rename(aside, fresh);
	}
}

/**
 * Updates the installed Hotseat to the newest release. The image is
 * downloaded and mounted read-only; its app must be a newer version, carry a
 * valid signature, and be signed by the same team as the app it replaces,
 * which must be the release team. It is copied next to the installed app and
 * swapped in while no account switch is underway, and the old app is removed
 * only once the new one is in place. The menu bar app, if running, is started
 * again from the new one.
 */
export async function installUpdate(options: InstallOptions = {}): Promise<InstallOutcome> {
	const tools: UpdateTools = {
		fetch: options.tools?.fetch ?? fetch,
		run: options.tools?.run ?? runTool,
		swap: options.tools?.swap ?? (async (a, b) => swapPaths(a, b)),
		relaunch: options.tools?.relaunch ?? relaunchMenuBar,
	};
	const now = options.now ?? Date.now;
	const say = options.progress ?? (() => undefined);
	const automatic = options.automatic === true;
	if (automatic && !(await loadSettings()).autoUpdate) {
		return {
			result: 'off',
			detail: 'automatic updates are off (hotseat config set autoUpdate true)',
		};
	}
	let lock: Lock;
	try {
		lock = await acquireLock(hotseatHome(), 0, 'update.lock');
	} catch {
		return { result: 'postponed', detail: 'another update is already running' };
	}
	try {
		const app = await installedApp(options.candidates);
		if (!app) {
			return {
				result: 'unavailable',
				detail:
					'Hotseat.app is not installed in an Applications folder, so there is nothing to update',
			};
		}
		const state = await checkForUpdate({ force: !automatic, now: now(), fetch: tools.fetch });
		const release = state.latest;
		if (!release) {
			throw new Error(state.error ?? 'GitHub did not say which release is the newest');
		}
		if (!isNewer(release.version, app.version)) {
			return {
				result: 'current',
				detail: `Hotseat ${app.version} is the newest`,
				from: app.version,
			};
		}
		if (automatic) {
			const summary = summarize(state, app, true, now());
			if (!summary.due) {
				return {
					result: 'postponed',
					detail: `installing Hotseat ${release.version} failed earlier; it is tried again later`,
				};
			}
		}
		try {
			return await install(app, release, tools, options, now, say);
		} catch (error) {
			if (automatic) {
				await keep({
					install: {
						version: release.version,
						at: new Date(now()).toISOString(),
						error: plain(error),
					},
				});
			}
			throw error;
		}
	} finally {
		await lock.release();
	}
}

async function install(
	app: InstalledApp,
	release: Release,
	tools: UpdateTools,
	options: InstallOptions,
	now: () => number,
	say: (line: string) => void,
): Promise<InstallOutcome> {
	const team = await teamOf(app.path, tools);
	if (team !== RELEASE_TEAM) {
		throw new Error(
			`the installed Hotseat is signed by ${team ? `team ${team}` : 'no team'}, not the release team ${RELEASE_TEAM}, so it is not replaced`,
		);
	}
	const work = await mkdtemp(join(tmpdir(), 'hotseat-update-'));
	const folder = dirname(app.path);
	const stage = join(folder, `.hotseat-update-${crypto.randomUUID()}`);
	let mounted: string | undefined;
	try {
		say(`downloading Hotseat ${release.version}`);
		const image = join(work, ASSET);
		await download(release, image, tools);
		mounted = join(work, 'image');
		await mkdir(mounted);
		const attached = await tools.run([
			'/usr/bin/hdiutil',
			'attach',
			'-nobrowse',
			'-readonly',
			'-noautoopen',
			'-mountpoint',
			mounted,
			image,
		]);
		if (attached.code !== 0) {
			mounted = undefined;
			throw new Error(`the image of Hotseat ${release.version} could not be opened`);
		}
		const offered = join(mounted, 'Hotseat.app');
		say('checking its signature');
		const info = await bundleInfo(offered);
		if (info?.id !== BUNDLE_ID) throw new Error('the image holds no Hotseat app');
		if (!info.version || info.version !== release.version) {
			throw new Error(
				`the image holds Hotseat ${info.version ?? 'of no version'}, not ${release.version}`,
			);
		}
		if (!isNewer(info.version, app.version)) {
			throw new Error(
				`Hotseat ${info.version} is not newer than ${app.version}, so it is not installed`,
			);
		}
		if (!(await signatureHolds(offered, tools))) {
			throw new Error(`the signature of Hotseat ${release.version} does not hold`);
		}
		for (const part of [offered, join(offered, 'Contents', 'Helpers', 'hotseat')]) {
			const signer = await teamOf(part, tools);
			if (signer !== team) {
				throw new Error(
					`Hotseat ${release.version} is signed by ${signer ? `team ${signer}` : 'no team'}, not ${team}, so it is not installed`,
				);
			}
		}
		say(`copying it next to ${app.path}`);
		await mkdir(stage);
		const staged = join(stage, 'Hotseat.app');
		const copied = await tools.run(['/usr/bin/ditto', offered, staged]);
		if (copied.code !== 0 || !(await signatureHolds(staged, tools))) {
			throw new Error(`Hotseat ${release.version} could not be copied next to ${app.path}`);
		}
		await tools.run(['/usr/bin/hdiutil', 'detach', mounted, '-quiet']);
		mounted = undefined;

		const held = await holdEverySwitch(options.switchWaitMs ?? SWITCH_WAIT_MS);
		if (!held) {
			return {
				result: 'postponed',
				detail: 'an account switch is underway; the update waits for it',
			};
		}
		try {
			if (await exists(`${app.path}.new`)) {
				return { result: 'postponed', detail: 'another install of Hotseat is underway' };
			}
			const before = await bundleInfo(app.path);
			if (before?.version && !isNewer(release.version, before.version)) {
				return {
					result: 'current',
					detail: `Hotseat ${before.version} was installed meanwhile`,
					from: before.version,
				};
			}
			say(`putting Hotseat ${release.version} in place of ${app.version}`);
			await putInPlace(staged, app.path, tools);
			const after = await bundleInfo(app.path);
			if (after?.version !== release.version) {
				await putInPlace(staged, app.path, tools);
				throw new Error(`Hotseat ${release.version} did not go in place; ${app.version} is kept`);
			}
		} finally {
			for (const lock of held) await lock.release();
		}
		await logEvent('update', { from: app.version, to: release.version }, now());
		await keep({ install: { version: release.version, at: new Date(now()).toISOString() } });
		const relaunched = await tools.relaunch(app.path).catch(() => false);
		return {
			result: 'installed',
			detail: `updated Hotseat ${app.version} to ${release.version}`,
			from: app.version,
			to: release.version,
			relaunched,
		};
	} finally {
		if (mounted) {
			const detached = await tools.run(['/usr/bin/hdiutil', 'detach', mounted, '-quiet']);
			if (detached.code !== 0) await tools.run(['/usr/bin/hdiutil', 'detach', mounted, '-force']);
		}
		await rm(stage, { recursive: true, force: true }).catch(() => undefined);
		await rm(work, { recursive: true, force: true }).catch(() => undefined);
	}
}
