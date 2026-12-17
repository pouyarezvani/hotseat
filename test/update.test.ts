import { afterEach, describe, expect, test } from 'bun:test';
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readEvents } from '../src/core/log.ts';
import { setSetting } from '../src/core/settings.ts';
import { holdSwitch } from '../src/core/switch-lock.ts';
import {
	CHECK_EVERY_MS,
	checkForUpdate,
	INSTALL_RETRY_MS,
	installedApp,
	installUpdate,
	isNewer,
	RELEASE_TEAM,
	releaseFrom,
	summarize,
	type ToolResult,
	type UpdateTools,
	updateCandidates,
	updateNotice,
} from '../src/core/update.ts';
import { withHome } from './helpers.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

const API = 'https://api.github.com/repos/pouyarezvani/hotseat/releases/latest';
const PAGE = 'https://github.com/pouyarezvani/hotseat/releases/latest';
const download = (tag: string): string =>
	`https://github.com/pouyarezvani/hotseat/releases/download/${tag}/Hotseat.dmg`;

/** What GitHub answered for the real latest release, trimmed. */
function githubRelease(tag: string, extra: { size?: number; digest?: string } = {}): unknown {
	return {
		tag_name: tag,
		name: `Hotseat ${tag.slice(1)}`,
		draft: false,
		prerelease: false,
		target_commitish: '5ddeee9eb16a3d3f13c72b66642edd18f07c7930',
		published_at: '2026-12-09T23:03:34Z',
		assets: [
			{
				name: 'Hotseat.dmg',
				state: 'uploaded',
				size: extra.size ?? 29778302,
				digest:
					extra.digest ?? 'sha256:e4bea25b0dfd9b05b0c418bf35be3f10b752f173fd7d898cc57d7df2b3e83f7a',
				browser_download_url: download(tag),
			},
		],
	};
}

type Call = { url: string; method: string; headers: Record<string, string> };

function answering(answer: (call: Call) => Response): { fetch: typeof fetch; calls: Call[] } {
	const calls: Call[] = [];
	const fake = Object.assign(
		async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const call = {
				url: String(input),
				method: init?.method ?? 'GET',
				headers: (init?.headers ?? {}) as Record<string, string>,
			};
			calls.push(call);
			return answer(call);
		},
		{ preconnect: () => undefined },
	) as unknown as typeof fetch;
	return { fetch: fake, calls };
}

const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(value), {
		status,
		headers: { 'content-type': 'application/json', ...headers },
	});

describe('versions', () => {
	test('a later build number is newer, compared as numbers rather than text', () => {
		expect(isNewer('0.1.10', '0.1.9')).toBe(true);
		expect(isNewer('v0.1.8', '0.1.7')).toBe(true);
		expect(isNewer('0.2.0', '0.1.99')).toBe(true);
	});

	test('the same or an earlier one is not, so nothing is ever put back to an older build', () => {
		expect(isNewer('0.1.7', '0.1.7')).toBe(false);
		expect(isNewer('0.1.6', '0.1.7')).toBe(false);
		expect(isNewer('0.1', '0.1.0')).toBe(false);
	});

	test('anything that is not a version is never newer', () => {
		expect(isNewer('latest', '0.1.7')).toBe(false);
		expect(isNewer('0.1.8', '')).toBe(false);
		expect(isNewer('0.1.8-beta', '0.1.7')).toBe(false);
	});
});

describe('the release GitHub names as newest', () => {
	test('is read with its image, size, checksum and commit', () => {
		expect(releaseFrom(githubRelease('v0.1.7') as never)).toEqual({
			version: '0.1.7',
			tag: 'v0.1.7',
			url: download('v0.1.7'),
			size: 29778302,
			sha256: 'e4bea25b0dfd9b05b0c418bf35be3f10b752f173fd7d898cc57d7df2b3e83f7a',
			commit: '5ddeee9eb16a3d3f13c72b66642edd18f07c7930',
			publishedAt: '2026-12-09T23:03:34Z',
		});
	});

	test('a draft, a pre-release or one without the image offers nothing', () => {
		const base = githubRelease('v0.1.8') as Record<string, unknown>;
		expect(releaseFrom({ ...base, draft: true } as never)).toBeNull();
		expect(releaseFrom({ ...base, prerelease: true } as never)).toBeNull();
		expect(releaseFrom({ ...base, assets: [] } as never)).toBeNull();
		expect(releaseFrom({ ...base, tag_name: 'nightly' } as never)).toBeNull();
	});

	test('an image that would come from anywhere but this repository is not taken', () => {
		const base = githubRelease('v0.1.8') as { assets: Record<string, unknown>[] };
		const elsewhere = {
			...base,
			assets: [
				{
					...base.assets[0],
					browser_download_url:
						'https://github.com/someone/else/releases/download/v0.1.8/Hotseat.dmg',
				},
			],
		};
		expect(releaseFrom(elsewhere as never)).toBeNull();
	});
});

describe('looking for a newer release', () => {
	const now = Date.parse('2026-12-17T12:00:00Z');

	test('asks GitHub once, and not again until six hours have passed', async () => {
		await withHome(async () => {
			const github = answering(() => json(githubRelease('v0.1.8'), 200, { etag: '"abc"' }));
			const first = await checkForUpdate({ now, fetch: github.fetch });
			expect(first.latest?.version).toBe('0.1.8');
			expect(github.calls.map((call) => call.url)).toEqual([API]);
			expect(github.calls[0]?.headers['user-agent']).toBe('hotseat-updater');
			await checkForUpdate({ now: now + CHECK_EVERY_MS - 1, fetch: github.fetch });
			expect(github.calls.length).toBe(1);
		});
	});

	test('asks again once a look is due, and an unchanged answer keeps what it knew', async () => {
		await withHome(async () => {
			await checkForUpdate({
				now,
				fetch: answering(() => json(githubRelease('v0.1.8'), 200, { etag: '"abc"' })).fetch,
			});
			const unchanged = answering(() => new Response(null, { status: 304 }));
			const later = now + CHECK_EVERY_MS;
			const state = await checkForUpdate({ now: later, fetch: unchanged.fetch });
			expect(unchanged.calls[0]?.headers['if-none-match']).toBe('"abc"');
			expect(state.latest?.version).toBe('0.1.8');
			expect(state.checkedAt).toBe(new Date(later).toISOString());
		});
	});

	test('asks at once when asked to, however recent the last look', async () => {
		await withHome(async () => {
			await checkForUpdate({ now, fetch: answering(() => json(githubRelease('v0.1.8'))).fetch });
			const github = answering(() => json(githubRelease('v0.1.9')));
			const state = await checkForUpdate({ now: now + 1, force: true, fetch: github.fetch });
			expect(github.calls.length).toBe(1);
			expect(state.latest?.version).toBe('0.1.9');
		});
	});

	test("when GitHub limits this Mac's asking, the release page still names the newest", async () => {
		await withHome(async () => {
			await checkForUpdate({ now, fetch: answering(() => json(githubRelease('v0.1.8'))).fetch });
			const limited = answering((call) =>
				call.url === API
					? json({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0' })
					: new Response(null, {
							status: 302,
							headers: { location: 'https://github.com/pouyarezvani/hotseat/releases/tag/v0.1.9' },
						}),
			);
			const state = await checkForUpdate({ now: now + 1, force: true, fetch: limited.fetch });
			expect(limited.calls.map((call) => [call.url, call.method])).toEqual([
				[API, 'GET'],
				[PAGE, 'HEAD'],
			]);
			expect(state.latest).toEqual({ version: '0.1.9', tag: 'v0.1.9', url: download('v0.1.9') });
			expect(state.error).toBeUndefined();
		});
	});

	test('a failed look keeps the release it knew, says why, and waits an hour', async () => {
		await withHome(async () => {
			await checkForUpdate({ now, fetch: answering(() => json(githubRelease('v0.1.8'))).fetch });
			const down = answering(() => {
				throw new Error('fetch failed');
			});
			const later = now + CHECK_EVERY_MS;
			const state = await checkForUpdate({ now: later, fetch: down.fetch });
			expect(state.latest?.version).toBe('0.1.8');
			expect(state.error).toBe('could not reach GitHub');
			expect(Date.parse(state.retryAt ?? '')).toBe(later + 3_600_000);
			await checkForUpdate({ now: later + 3_599_999, fetch: down.fetch });
			expect(down.calls.length).toBe(1);
			const back = answering(() => json(githubRelease('v0.1.9')));
			const fixed = await checkForUpdate({ now: later + 3_600_000, fetch: back.fetch });
			expect(fixed.latest?.version).toBe('0.1.9');
			expect(fixed.error).toBeUndefined();
			expect(fixed.retryAt).toBeUndefined();
		});
	});

	test('a limit GitHub says lifts sooner is waited out to then', async () => {
		await withHome(async () => {
			const reset = Math.floor((now + 20 * 60_000) / 1000);
			const limited = answering((call) =>
				call.url === API
					? json({}, 403, { 'x-ratelimit-reset': String(reset) })
					: new Response(null, { status: 500 }),
			);
			const state = await checkForUpdate({ now, fetch: limited.fetch });
			expect(Date.parse(state.retryAt ?? '')).toBe(reset * 1000);
			expect(state.error).toContain('limiting');
		});
	});
});

describe('what the board says about updates', () => {
	const now = Date.parse('2026-12-17T12:00:00Z');
	const app = { path: '/Applications/Hotseat.app', version: '0.1.7' };
	const latest = { version: '0.1.8', tag: 'v0.1.8', url: download('v0.1.8') };

	test('a newer release is available, and due to install by itself when that is on', () => {
		expect(summarize({ latest }, app, true, now)).toMatchObject({
			current: '0.1.7',
			latest: '0.1.8',
			available: true,
			automatic: true,
			due: true,
		});
		expect(summarize({ latest }, app, false, now)).toMatchObject({ available: true, due: false });
	});

	test('an older or equal release is never offered', () => {
		expect(summarize({ latest }, { ...app, version: '0.1.8' }, true, now).available).toBe(false);
		expect(summarize({ latest }, { ...app, version: '0.1.9' }, true, now).available).toBe(false);
		expect(summarize({ latest }, null, true, now).available).toBe(false);
	});

	test('an install that failed waits before it is tried again by itself, and says why', () => {
		const failed = {
			latest,
			install: { version: '0.1.8', at: new Date(now - 60_000).toISOString(), error: 'no disk' },
		};
		expect(summarize(failed, app, true, now)).toMatchObject({
			due: false,
			installError: 'no disk',
		});
		expect(summarize(failed, app, true, now + INSTALL_RETRY_MS).due).toBe(true);
		const older = { ...failed, latest: { ...latest, version: '0.1.9', tag: 'v0.1.9' } };
		expect(summarize(older, app, true, now)).toMatchObject({ due: true });
		expect(summarize(older, app, true, now).installError).toBeUndefined();
	});

	test('the notice names both versions and how it will be installed', () => {
		expect(updateNotice(summarize({ latest }, app, true, now))).toBe(
			'Hotseat 0.1.8 is available (you have 0.1.7) and will be installed by itself, or now with: hotseat update',
		);
		expect(updateNotice(summarize({ latest }, app, false, now))).toBe(
			'Hotseat 0.1.8 is available (you have 0.1.7) - run: hotseat update',
		);
		expect(
			updateNotice(summarize({ latest }, { ...app, version: '0.1.8' }, true, now)),
		).toBeUndefined();
	});
});

describe('the app an update goes to', () => {
	test('is the one this command is carried in, when that is in Applications', async () => {
		const carried = '/Applications/Hotseat.app/Contents/Helpers/hotseat';
		expect(await updateCandidates(carried, '/Users/me', undefined)).toEqual([
			'/Applications/Hotseat.app',
			'/Users/me/Applications/Hotseat.app',
		]);
		const mine = '/Users/me/Applications/Other.app/Contents/Helpers/hotseat';
		expect((await updateCandidates(mine, '/Users/me', undefined))[0]).toBe(
			'/Users/me/Applications/Other.app',
		);
	});

	test('a copy run from anywhere else, such as the disk image, is not the one updated', async () => {
		const mounted = '/Volumes/Hotseat/Hotseat.app/Contents/Helpers/hotseat';
		expect(await updateCandidates(mounted, '/Users/me', undefined)).toEqual([
			'/Applications/Hotseat.app',
			'/Users/me/Applications/Hotseat.app',
		]);
	});

	test('HOTSEAT_APP names the only place looked', async () => {
		expect(await updateCandidates('/x/hotseat', '/Users/me', '/tmp/Hotseat.app')).toEqual([
			'/tmp/Hotseat.app',
		]);
	});

	test('is read from its own bundle, and only a Hotseat bundle counts', async () => {
		await withHome(async (home) => {
			await makeApp(join(home, 'Hotseat.app'), '0.1.7');
			await makeApp(join(home, 'Other.app'), '9.9.9', 'dev.other.app');
			expect(await installedApp([join(home, 'Other.app'), join(home, 'Hotseat.app')])).toEqual({
				path: join(home, 'Hotseat.app'),
				version: '0.1.7',
			});
			expect(await installedApp([join(home, 'Missing.app')])).toBeNull();
		});
	});
});

/** A bundle as macos/build.sh writes one, with a file saying which build it is. */
async function makeApp(path: string, version: string, id = 'dev.hotseat.menubar'): Promise<void> {
	await mkdir(join(path, 'Contents', 'Helpers'), { recursive: true });
	await writeFile(
		join(path, 'Contents', 'Info.plist'),
		`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key><string>${id}</string>
	<key>CFBundleShortVersionString</key><string>${version}</string>
</dict>
</plist>
`,
	);
	await writeFile(join(path, 'Contents', 'Helpers', 'hotseat'), `build ${version}\n`);
}

interface Rig {
	apps: string;
	app: string;
	image: string;
	bytes: Uint8Array;
	tools: UpdateTools;
	commands: string[][];
	relaunched: string[];
	/** The team each signature check reports, by whether the path is the installed app. */
	teams: { installed: string; offered: string; helper: string };
	signatures: { offered: boolean; staged: boolean };
	attach: { works: boolean };
}

/**
 * An Applications folder holding Hotseat 0.1.7, a disk image of `offered`,
 * and stand-ins for GitHub and the tools an install runs.
 */
async function rig(home: string, offered = '0.1.8', tag = `v${offered}`): Promise<Rig> {
	const apps = join(home, 'Applications');
	const app = join(apps, 'Hotseat.app');
	await makeApp(app, '0.1.7');
	const image = join(home, 'image-contents');
	await makeApp(join(image, 'Hotseat.app'), offered);
	const bytes = new TextEncoder().encode(`disk image of ${offered}`);
	const digest = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
	const commands: string[][] = [];
	const relaunched: string[] = [];
	const teams = { installed: RELEASE_TEAM, offered: RELEASE_TEAM, helper: RELEASE_TEAM };
	const signatures = { offered: true, staged: true };
	const attach = { works: true };
	const github = answering((call) =>
		call.url === API
			? json(githubRelease(tag, { size: bytes.byteLength, digest: `sha256:${digest}` }))
			: call.url === download(tag)
				? new Response(bytes)
				: new Response(null, { status: 404 }),
	);
	const run = async (command: string[]): Promise<ToolResult> => {
		commands.push(command);
		const [program, ...args] = command;
		const done = (code = 0, stderr = ''): ToolResult => ({ code, stdout: '', stderr });
		if (program === '/usr/bin/hdiutil' && args[0] === 'attach') {
			if (!attach.works) return done(1);
			const mountpoint = args[args.indexOf('-mountpoint') + 1] ?? '';
			await cp(image, mountpoint, { recursive: true });
			return done();
		}
		if (program === '/usr/bin/hdiutil' && args[0] === 'detach') {
			await rm(args[1] ?? '', { recursive: true, force: true });
			return done();
		}
		if (program === '/usr/bin/codesign' && args[0] === '-dv') {
			const path = args[1] ?? '';
			const team = path.startsWith(app)
				? teams.installed
				: path.endsWith('/Helpers/hotseat')
					? teams.helper
					: teams.offered;
			return done(0, `Identifier=dev.hotseat.menubar\nTeamIdentifier=${team}\n`);
		}
		if (program === '/usr/bin/codesign' && args[0] === '--verify') {
			const path = args.at(-1) ?? '';
			return done(
				path.includes('.hotseat-update-')
					? signatures.staged
						? 0
						: 1
					: signatures.offered
						? 0
						: 1,
			);
		}
		if (program === '/usr/bin/ditto') {
			await cp(args[0] ?? '', args[1] ?? '', { recursive: true });
			return done();
		}
		return done(127, `unexpected ${program}`);
	};
	const tools: UpdateTools = {
		fetch: github.fetch,
		run,
		swap: async (a, b) => {
			const { swapPaths } = await import('../src/core/fs.ts');
			swapPaths(a, b);
		},
		relaunch: async (path) => {
			relaunched.push(path);
			return true;
		},
	};
	return { apps, app, image, bytes, tools, commands, relaunched, teams, signatures, attach };
}

async function installedVersion(app: string): Promise<string | undefined> {
	return (await installedApp([app]))?.version;
}

async function leftovers(apps: string): Promise<string[]> {
	return (await readdir(apps)).filter((name) => name !== 'Hotseat.app');
}

describe('installing an update', () => {
	test('puts the newer app in place of the old one, removes the old one, and restarts the menu bar', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			const outcome = await installUpdate({ tools: setup.tools, candidates: [setup.app] });
			expect(outcome).toEqual({
				result: 'installed',
				detail: 'updated Hotseat 0.1.7 to 0.1.8',
				from: '0.1.7',
				to: '0.1.8',
				relaunched: true,
			});
			expect(await installedVersion(setup.app)).toBe('0.1.8');
			expect(await Bun.file(join(setup.app, 'Contents', 'Helpers', 'hotseat')).text()).toBe(
				'build 0.1.8\n',
			);
			expect(await leftovers(setup.apps)).toEqual([]);
			expect(setup.relaunched).toEqual([setup.app]);
			const attach = setup.commands.find((command) => command[1] === 'attach') ?? [];
			expect(attach).toContain('-readonly');
			expect(attach).toContain('-nobrowse');
			const events = await readEvents(1);
			expect(events.map(({ kind, from, to }) => ({ kind, from, to }))).toEqual([
				{ kind: 'update', from: '0.1.7', to: '0.1.8' },
			]);
		});
	});

	test('refuses an app signed by another team, and leaves the installed one as it was', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			setup.teams.offered = 'ABCDE12345';
			await expect(installUpdate({ tools: setup.tools, candidates: [setup.app] })).rejects.toThrow(
				'signed by team ABCDE12345',
			);
			expect(await installedVersion(setup.app)).toBe('0.1.7');
			expect(await leftovers(setup.apps)).toEqual([]);
			expect(setup.relaunched).toEqual([]);
		});
	});

	test('refuses one whose command line inside is signed by another team', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			setup.teams.helper = 'ABCDE12345';
			await expect(installUpdate({ tools: setup.tools, candidates: [setup.app] })).rejects.toThrow(
				'not installed',
			);
			expect(await installedVersion(setup.app)).toBe('0.1.7');
		});
	});

	test('refuses one whose signature does not hold', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			setup.signatures.offered = false;
			await expect(installUpdate({ tools: setup.tools, candidates: [setup.app] })).rejects.toThrow(
				'signature',
			);
			expect(await installedVersion(setup.app)).toBe('0.1.7');
			expect(await leftovers(setup.apps)).toEqual([]);
		});
	});

	test('does not replace a copy that was not signed by the release team, such as a build of your own', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			setup.teams.installed = 'not set';
			await expect(installUpdate({ tools: setup.tools, candidates: [setup.app] })).rejects.toThrow(
				'not the release team',
			);
			expect(setup.commands.some((command) => command[1] === 'attach')).toBe(false);
		});
	});

	test('never goes back to an older build', async () => {
		await withHome(async (home) => {
			const setup = await rig(home, '0.1.6');
			const outcome = await installUpdate({ tools: setup.tools, candidates: [setup.app] });
			expect(outcome.result).toBe('current');
			expect(await installedVersion(setup.app)).toBe('0.1.7');
			expect(setup.commands).toEqual([]);
		});
	});

	test('refuses an image whose app is not the version the release names', async () => {
		await withHome(async (home) => {
			const setup = await rig(home, '0.1.8', 'v0.1.9');
			await expect(installUpdate({ tools: setup.tools, candidates: [setup.app] })).rejects.toThrow(
				'not 0.1.9',
			);
			expect(await installedVersion(setup.app)).toBe('0.1.7');
		});
	});

	test('refuses a download that does not match the checksum GitHub lists, before opening it', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			const real = setup.tools.fetch;
			setup.tools.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
				String(input).endsWith('.dmg')
					? new Response(new Uint8Array(setup.bytes.byteLength))
					: real(input, init)) as typeof fetch;
			await expect(installUpdate({ tools: setup.tools, candidates: [setup.app] })).rejects.toThrow(
				'checksum',
			);
			expect(setup.commands).toEqual([['/usr/bin/codesign', '-dv', setup.app]]);
			expect(await installedVersion(setup.app)).toBe('0.1.7');
		});
	});

	test('waits while an account switch is underway, rather than installing in the middle of it', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			const switching = await holdSwitch('codex');
			try {
				const outcome = await installUpdate({
					tools: setup.tools,
					candidates: [setup.app],
					switchWaitMs: 50,
				});
				expect(outcome.result).toBe('postponed');
				expect(outcome.detail).toContain('switch');
			} finally {
				await switching.release();
			}
			expect(await installedVersion(setup.app)).toBe('0.1.7');
			expect(await leftovers(setup.apps)).toEqual([]);
			expect(setup.relaunched).toEqual([]);
		});
	});

	test('steps aside while another installer is putting a copy in place', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			await makeApp(`${setup.app}.new`, '0.1.8');
			const outcome = await installUpdate({ tools: setup.tools, candidates: [setup.app] });
			expect(outcome.result).toBe('postponed');
			expect(await installedVersion(setup.app)).toBe('0.1.7');
			expect(await leftovers(setup.apps)).toEqual(['Hotseat.app.new']);
		});
	});

	test('one update runs at a time', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			const { acquireLock } = await import('../src/core/fs.ts');
			const running = await acquireLock(home, 1000, 'update.lock');
			try {
				const outcome = await installUpdate({ tools: setup.tools, candidates: [setup.app] });
				expect(outcome).toEqual({
					result: 'postponed',
					detail: 'another update is already running',
				});
			} finally {
				await running.release();
			}
		});
	});

	test('by itself, it does nothing while automatic updates are off', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			await setSetting('autoUpdate', 'false');
			const outcome = await installUpdate({
				automatic: true,
				tools: setup.tools,
				candidates: [setup.app],
			});
			expect(outcome.result).toBe('off');
			expect(await installedVersion(setup.app)).toBe('0.1.7');
		});
	});

	test('by itself, a failed install is remembered and not tried again straight away', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			setup.attach.works = false;
			const now = Date.parse('2026-12-17T12:00:00Z');
			await expect(
				installUpdate({
					automatic: true,
					tools: setup.tools,
					candidates: [setup.app],
					now: () => now,
				}),
			).rejects.toThrow('could not be opened');
			setup.attach.works = true;
			const again = await installUpdate({
				automatic: true,
				tools: setup.tools,
				candidates: [setup.app],
				now: () => now + 60_000,
			});
			expect(again.result).toBe('postponed');
			const later = await installUpdate({
				automatic: true,
				tools: setup.tools,
				candidates: [setup.app],
				now: () => now + INSTALL_RETRY_MS,
			});
			expect(later.result).toBe('installed');
			expect(await installedVersion(setup.app)).toBe('0.1.8');
		});
	});

	test('a copy that does not hold its signature once in place next to the app is not swapped in', async () => {
		await withHome(async (home) => {
			const setup = await rig(home);
			setup.signatures.staged = false;
			await expect(installUpdate({ tools: setup.tools, candidates: [setup.app] })).rejects.toThrow(
				'could not be copied',
			);
			expect(await installedVersion(setup.app)).toBe('0.1.7');
			expect(await leftovers(setup.apps)).toEqual([]);
		});
	});
});
