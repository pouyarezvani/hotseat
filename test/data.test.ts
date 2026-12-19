import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateHistory, readHistory, recordSwitch } from '../src/core/history.ts';
import { dayFile, logEvent } from '../src/core/log.ts';
import { listMappings, mappingFor, removeMapping, setMapping } from '../src/core/mappings.ts';
import { hotseatHome } from '../src/core/paths.ts';
import {
	accountsFor,
	findAccount,
	loadRegistry,
	updateRegistry,
	upsertAccount,
} from '../src/core/registry.ts';
import { holdRenewal } from '../src/core/renew.ts';
import {
	exportAccounts,
	importAccounts,
	moveSlot,
	purge,
	swapSlots,
} from '../src/core/transfer.ts';
import type { AccountRecord, Registry } from '../src/core/types.ts';
import { loadCredential, storeCredential } from '../src/core/vault.ts';
import { CREDENTIAL_EXPIRY, credential, withHome } from './helpers.ts';

async function add(email: string, provider: 'claude' | 'codex' = 'claude') {
	return updateRegistry((registry) => upsertAccount(registry, { provider, email }));
}

const scratch: string[] = [];

/** A path in a fresh folder of its own, removed once the test ends. */
async function scratchFile(name: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'hotseat-export-'));
	scratch.push(dir);
	return join(dir, name);
}

afterEach(async () => {
	await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('per-folder rules', () => {
	test('rules set and removed at the same moment all take effect', async () => {
		await withHome(async () => {
			const account = await add('one@example.com');
			const rule = (path: string) => ({
				path,
				provider: 'claude' as const,
				accountId: account.id,
				email: account.email,
			});
			await setMapping(rule('/tmp/gone'));
			await Promise.all([
				setMapping(rule('/tmp/one')),
				setMapping(rule('/tmp/two')),
				removeMapping('/tmp/gone'),
			]);
			expect((await listMappings()).map((mapping) => mapping.path).sort()).toEqual([
				'/tmp/one',
				'/tmp/two',
			]);
		});
	});

	test('a rule applies to the folder it was set on', async () => {
		await withHome(async () => {
			const account = await add('one@example.com');
			await setMapping({
				path: '/tmp/project',
				provider: 'claude',
				accountId: account.id,
				email: account.email,
			});
			expect((await mappingFor('/tmp/project', 'claude'))?.email).toBe('one@example.com');
		});
	});

	test('a rule covers everything beneath the folder', async () => {
		await withHome(async () => {
			const account = await add('one@example.com');
			await setMapping({
				path: '/tmp/project',
				provider: 'claude',
				accountId: account.id,
				email: account.email,
			});
			expect((await mappingFor('/tmp/project/src/deep', 'claude'))?.email).toBe('one@example.com');
		});
	});

	test('the nearest rule wins over one further up', async () => {
		await withHome(async () => {
			const outer = await add('outer@example.com');
			const inner = await add('inner@example.com');
			await setMapping({
				path: '/tmp/project',
				provider: 'claude',
				accountId: outer.id,
				email: outer.email,
			});
			await setMapping({
				path: '/tmp/project/api',
				provider: 'claude',
				accountId: inner.id,
				email: inner.email,
			});
			expect((await mappingFor('/tmp/project/api/src', 'claude'))?.email).toBe('inner@example.com');
		});
	});

	test('a rule for one service does not answer for the other', async () => {
		await withHome(async () => {
			const account = await add('one@example.com');
			await setMapping({
				path: '/tmp/project',
				provider: 'claude',
				accountId: account.id,
				email: account.email,
			});
			expect(await mappingFor('/tmp/project', 'codex')).toBeUndefined();
		});
	});

	test('setting a rule twice on one folder replaces it rather than stacking', async () => {
		await withHome(async () => {
			const first = await add('one@example.com');
			const second = await add('two@example.com');
			await setMapping({
				path: '/tmp/project',
				provider: 'claude',
				accountId: first.id,
				email: first.email,
			});
			await setMapping({
				path: '/tmp/project',
				provider: 'claude',
				accountId: second.id,
				email: second.email,
			});
			expect(await listMappings()).toHaveLength(1);
			expect((await mappingFor('/tmp/project', 'claude'))?.email).toBe('two@example.com');
		});
	});

	test('removing a rule reports how many it removed', async () => {
		await withHome(async () => {
			const account = await add('one@example.com');
			await setMapping({
				path: '/tmp/project',
				provider: 'claude',
				accountId: account.id,
				email: account.email,
			});
			expect(await removeMapping('/tmp/project')).toBe(1);
			expect(await removeMapping('/tmp/project')).toBe(0);
			expect(await mappingFor('/tmp/project', 'claude')).toBeUndefined();
		});
	});

	test('an unmapped folder has no rule', async () => {
		await withHome(async () => {
			expect(await mappingFor('/tmp/elsewhere', 'claude')).toBeUndefined();
		});
	});
});

describe('account order', () => {
	test('moving to a free number just takes it', async () => {
		await withHome(async () => {
			const account = await add('one@example.com');
			await moveSlot('claude', account.id, 7);
			expect(accountsFor(await loadRegistry(), 'claude')[0]?.slot).toBe(7);
		});
	});

	test('moving onto a taken number trades places rather than colliding', async () => {
		await withHome(async () => {
			await add('one@example.com');
			const second = await add('two@example.com');
			await moveSlot('claude', second.id, 1);
			const byEmail = new Map(
				accountsFor(await loadRegistry(), 'claude').map((entry) => [entry.email, entry.slot]),
			);
			expect(byEmail.get('two@example.com')).toBe(1);
			expect(byEmail.get('one@example.com')).toBe(2);
		});
	});

	test('swapping exchanges two numbers', async () => {
		await withHome(async () => {
			const first = await add('one@example.com');
			const second = await add('two@example.com');
			await swapSlots('claude', first.id, second.id);
			const byEmail = new Map(
				accountsFor(await loadRegistry(), 'claude').map((entry) => [entry.email, entry.slot]),
			);
			expect(byEmail.get('one@example.com')).toBe(2);
			expect(byEmail.get('two@example.com')).toBe(1);
		});
	});

	test('swapping across services is refused', async () => {
		await withHome(async () => {
			const claude = await add('one@example.com', 'claude');
			const codex = await add('one@example.com', 'codex');
			await expect(swapSlots('claude', claude.id, codex.id)).rejects.toThrow(/same provider/);
		});
	});

	test('numbers stay unique after a move', async () => {
		await withHome(async () => {
			const a = await add('a@example.com');
			await add('b@example.com');
			await add('c@example.com');
			await moveSlot('claude', a.id, 3);
			const slots = accountsFor(await loadRegistry(), 'claude').map((entry) => entry.slot);
			expect(new Set(slots).size).toBe(slots.length);
		});
	});
});

/** A login whose age is `generation`: a higher one is a later sign-in. */
function aged(token: string, generation: number): Record<string, unknown> {
	const login = credential(token);
	const oauth = login.claudeAiOauth as Record<string, unknown>;
	return { ...login, claudeAiOauth: { ...oauth, refreshTokenExpiresAt: generation * 86_400_000 } };
}

describe('moving between machines', () => {
	test('an export carries every account and its login back in', async () => {
		const file = await scratchFile('accounts.json');
		await withHome(async () => {
			const account = await add('one@example.com');
			await storeCredential(account, credential('abc'));
			expect(await exportAccounts(file)).toBe(1);
		});
		await withHome(async () => {
			expect(await importAccounts(file)).toBe(1);
			const [imported] = accountsFor(await loadRegistry(), 'claude');
			if (!imported) throw new Error('nothing imported');
			expect(imported.email).toBe('one@example.com');
			expect(await loadCredential(imported)).toEqual(credential('abc'));
		});
	});

	test('a login the export recorded as held comes back held, until the agents running now are known', async () => {
		const file = await scratchFile('accounts.json');
		await withHome(async () => {
			const account = await add('one@example.com');
			await storeCredential(account, credential('abc'));
			await updateRegistry((registry) => {
				const record = registry.accounts.find((entry) => entry.id === account.id);
				if (record) record.heldBy = [7310];
			});
			await exportAccounts(file);
		});
		await withHome(async () => {
			await importAccounts(file);
			const [imported] = (await loadRegistry()).accounts;
			expect(imported?.holdUnsettled).toBe(true);
			expect(imported?.heldBy).toBeUndefined();
		});
	});

	test.each([
		['a list of the sessions holding it', { heldBy: [7310] }],
		['a hold not yet settled', { holdUnsettled: true }],
	])(
		'a held login imported over an older one of an account already here comes back held (%s)',
		async (_, hold) => {
			const file = await scratchFile('accounts.json');
			await withHome(async () => {
				const account = await add('one@example.com');
				await storeCredential(account, aged('newer', 2));
				await updateRegistry((registry) => {
					const record = registry.accounts.find((entry) => entry.id === account.id);
					if (record) Object.assign(record, hold);
				});
				await exportAccounts(file);
			});
			await withHome(async () => {
				const account = await add('one@example.com');
				await storeCredential(account, aged('older', 1));
				await importAccounts(file);
				const [here] = (await loadRegistry()).accounts;
				expect(here?.login).toEqual(aged('newer', 2));
				expect(here?.holdUnsettled).toBe(true);
				expect(here?.heldBy).toBeUndefined();
			});
		},
	);

	test('an account here whose login is newer than the export keeps its login and its own hold', async () => {
		const file = await scratchFile('accounts.json');
		await withHome(async () => {
			const account = await add('one@example.com');
			await storeCredential(account, aged('older', 1));
			await updateRegistry((registry) => {
				const record = registry.accounts.find((entry) => entry.id === account.id);
				if (record) record.heldBy = [7310];
			});
			await exportAccounts(file);
		});
		await withHome(async () => {
			const account = await add('one@example.com');
			await storeCredential(account, aged('newer', 2));
			await importAccounts(file);
			const [here] = (await loadRegistry()).accounts;
			expect(here?.login).toEqual(aged('newer', 2));
			expect(here?.holdUnsettled).toBeUndefined();
		});
	});

	test('an import waits for a renewal of the same service under way, so neither undoes the other', async () => {
		const file = await scratchFile('accounts.json');
		await withHome(async () => {
			await storeCredential(await add('one@example.com'), aged('newer', 2));
			await exportAccounts(file);
		});
		await withHome(async () => {
			const renewing = await holdRenewal('claude');
			const importing = importAccounts(file);
			await Bun.sleep(30);
			expect((await loadRegistry()).accounts).toEqual([]);
			await renewing.release();
			expect(await importing).toBe(1);
			expect((await loadRegistry()).accounts).toHaveLength(1);
		});
	});

	test('a login the export did not record as held comes back as it was', async () => {
		const file = await scratchFile('accounts.json');
		await withHome(async () => {
			await storeCredential(await add('one@example.com'), credential('abc'));
			await exportAccounts(file);
		});
		await withHome(async () => {
			await importAccounts(file);
			expect((await loadRegistry()).accounts[0]?.holdUnsettled).toBeUndefined();
		});
	});

	test('an export holds live logins, so it is written owner-only', async () => {
		const file = await scratchFile('accounts.json');
		await withHome(async () => {
			await storeCredential(await add('one@example.com'), credential('abc'));
			await exportAccounts(file);
			expect((await stat(file)).mode & 0o777).toBe(0o600);
		});
	});

	test('an account keeps a limit of its own across machines', async () => {
		const file = await scratchFile('accounts.json');
		await withHome(async () => {
			const account = await add('one@example.com');
			await updateRegistry((registry) => {
				const record = registry.accounts.find((entry) => entry.id === account.id);
				if (record) record.switchAt = 75;
			});
			await storeCredential(account, credential('abc'));
			await exportAccounts(file);
		});
		await withHome(async () => {
			await importAccounts(file);
			expect(accountsFor(await loadRegistry(), 'claude')[0]?.switchAt).toBe(75);
		});
	});

	test('importing twice does not duplicate an account', async () => {
		const file = await scratchFile('accounts.json');
		await withHome(async () => {
			await storeCredential(await add('one@example.com'), credential('abc'));
			await exportAccounts(file);
		});
		await withHome(async () => {
			await importAccounts(file);
			await importAccounts(file);
			expect((await loadRegistry()).accounts).toHaveLength(1);
		});
	});

	test('importing something that is not an export is refused', async () => {
		const file = await scratchFile('junk.json');
		await Bun.write(file, JSON.stringify({ hello: 'world' }));
		await withHome(async () => {
			await expect(importAccounts(file)).rejects.toThrow(/not a hotseat export/);
		});
	});
});

describe('history', () => {
	test('a switch is recorded and read back newest first', async () => {
		await withHome(async () => {
			await recordSwitch({
				at: '2026-09-16T10:00:00Z',
				provider: 'claude',
				to: 'first@example.com',
				reason: 'manual',
			});
			await recordSwitch({
				at: '2026-09-16T11:00:00Z',
				provider: 'claude',
				to: 'second@example.com',
				reason: 'auto',
			});
			const entries = await readHistory();
			expect(entries[0]?.to).toBe('second@example.com');
			expect(entries[1]?.to).toBe('first@example.com');
		});
	});

	test('the limit caps how many come back', async () => {
		await withHome(async () => {
			for (let index = 0; index < 8; index += 1) {
				await recordSwitch({
					at: new Date(index).toISOString(),
					provider: 'claude',
					to: `a${index}@x.com`,
					reason: 'auto',
				});
			}
			expect(await readHistory(3)).toHaveLength(3);
		});
	});

	test('no history yet reads as empty, not an error', async () => {
		await withHome(async () => {
			expect(await readHistory()).toEqual([]);
		});
	});

	test('a torn final line is skipped rather than losing the whole log', async () => {
		await withHome(async (home) => {
			await recordSwitch({
				at: '2026-09-16T10:00:00Z',
				provider: 'claude',
				to: 'good@example.com',
				reason: 'manual',
			});
			const file = join(home, 'logs', dayFile(Date.parse('2026-09-16T10:00:00Z')));
			await Bun.write(file, `${await Bun.file(file).text()}{"at":"broken`);
			const entries = await readHistory();
			expect(entries).toHaveLength(1);
			expect(entries[0]?.to).toBe('good@example.com');
		});
	});

	test('switches live only in the logs, one timeline with everything else', async () => {
		await withHome(async (home) => {
			await logEvent(
				'brake-trip',
				{ provider: 'claude', points: 30 },
				Date.parse('2026-09-16T09:00:00Z'),
			);
			await recordSwitch({
				at: '2026-09-16T10:00:00Z',
				provider: 'claude',
				to: 'one@example.com',
				reason: 'auto',
			});
			expect(await Bun.file(join(home, 'history.jsonl')).exists()).toBe(false);
			const day = await Bun.file(
				join(home, 'logs', dayFile(Date.parse('2026-09-16T10:00:00Z'))),
			).text();
			expect(
				day
					.split('\n')
					.filter(Boolean)
					.map((line) => JSON.parse(line).kind),
			).toEqual(['brake-trip', 'switch']);
			const switches = await readHistory();
			expect(switches).toHaveLength(1);
			expect(switches[0]?.to).toBe('one@example.com');
		});
	});

	test('an old history file is moved into the logs once, then removed', async () => {
		await withHome(async (home) => {
			const now = Date.now();
			const lines = [
				{
					at: new Date(now - 3_600_000).toISOString(),
					provider: 'claude',
					to: 'a@x.com',
					reason: 'auto',
				},
				{
					at: new Date(now - 60_000).toISOString(),
					provider: 'claude',
					from: 'a@x.com',
					to: 'b@x.com',
					reason: 'manual',
				},
			];
			await Bun.write(
				join(home, 'history.jsonl'),
				`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
			);
			await migrateHistory();
			await migrateHistory();
			expect(await Bun.file(join(home, 'history.jsonl')).exists()).toBe(false);
			const entries = await readHistory();
			expect(entries.map((entry) => entry.to)).toEqual(['b@x.com', 'a@x.com']);
			expect(entries[0]).not.toHaveProperty('kind');
		});
	});

	test('an import cut short is finished without duplicating what already moved', async () => {
		await withHome(async (home) => {
			const at = new Date(Date.now() - 60_000).toISOString();
			const entry = { at, provider: 'claude', to: 'a@x.com', reason: 'auto' } as const;
			await recordSwitch(entry);
			await Bun.write(join(home, 'history.jsonl.importing'), `${JSON.stringify(entry)}\n`);
			await migrateHistory();
			expect(await readHistory()).toHaveLength(1);
			expect(await Bun.file(join(home, 'history.jsonl.importing')).exists()).toBe(false);
		});
	});

	test('what an account was at when it was left is kept', async () => {
		await withHome(async () => {
			await recordSwitch({
				at: '2026-09-16T10:00:00Z',
				provider: 'claude',
				from: 'old@example.com',
				to: 'new@example.com',
				reason: 'auto',
				leftAtPercent: 93,
			});
			expect((await readHistory())[0]?.leftAtPercent).toBe(93);
		});
	});
});

describe('purge', () => {
	test('removes everything hotseat stores', async () => {
		await withHome(async () => {
			await storeCredential(await add('one@example.com'), credential('abc'));
			await recordSwitch({
				at: '2026-09-16T10:00:00Z',
				provider: 'claude',
				to: 'one@example.com',
				reason: 'manual',
			});
			const home = hotseatHome();
			await purge();
			expect(await Bun.file(join(home, 'accounts.json')).exists()).toBe(false);
			expect(await Bun.file(join(home, 'history.jsonl')).exists()).toBe(false);
			expect(
				await Bun.file(join(home, 'logs', dayFile(Date.parse('2026-09-16T10:00:00Z')))).exists(),
			).toBe(false);
			expect((await loadRegistry()).accounts).toEqual([]);
		});
	});
});

describe('naming an account', () => {
	test('a prefix that fits two accounts is refused rather than guessed', async () => {
		await withHome(async () => {
			await add('alice@example.com');
			await add('adam@example.com');
			const registry = await loadRegistry();
			expect(() => findAccount(registry, 'claude', 'a')).toThrow(
				/could be alice@example.com or adam@example.com/,
			);
			expect(findAccount(registry, 'claude', 'al')?.email).toBe('alice@example.com');
		});
	});

	test('an exact address wins over a longer one it prefixes', async () => {
		await withHome(async () => {
			await add('a@example.com');
			await add('a@example.com.au');
			expect(findAccount(await loadRegistry(), 'claude', 'a@example.com')?.email).toBe(
				'a@example.com',
			);
		});
	});
});

describe('importing', () => {
	async function bundle(accounts: Record<string, unknown>[]): Promise<string> {
		const file = await scratchFile('accounts.json');
		await Bun.write(file, JSON.stringify({ version: 1, exportedAt: 'x', accounts }));
		return file;
	}

	test('an account whose id is already used here gets an id of its own, and leaves the other login alone', async () => {
		await withHome(async () => {
			const mine = await add('one@example.com');
			await storeCredential(mine, credential('mine'));
			const file = await bundle([
				{
					id: mine.id,
					provider: 'claude',
					email: 'two@example.com',
					slot: 1,
					login: credential('theirs'),
				},
			]);
			expect(await importAccounts(file)).toBe(1);
			const registry = await loadRegistry();
			expect(new Set(registry.accounts.map((account) => account.id)).size).toBe(2);
			expect(await loadCredential(mine)).toEqual(credential('mine'));
			const theirs = findAccount(registry, 'claude', 'two@example.com');
			if (!theirs) throw new Error('not imported');
			expect(await loadCredential(theirs)).toEqual(credential('theirs'));
		});
	});

	test('an account with no id is brought in with its login', async () => {
		await withHome(async () => {
			const file = await bundle([
				{ provider: 'claude', email: 'one@example.com', slot: 1, login: credential('abc') },
			]);
			expect(await importAccounts(file)).toBe(1);
			const [account] = (await loadRegistry()).accounts;
			if (!account) throw new Error('not imported');
			expect(await loadCredential(account)).toEqual(credential('abc'));
		});
	});

	test('a file refused part-way through changes nothing', async () => {
		await withHome(async () => {
			const file = await bundle([
				{ provider: 'claude', email: 'one@example.com', slot: 1, login: credential('abc') },
				{ provider: 'claude', email: 'x@example.com' },
			]);
			await expect(importAccounts(file)).rejects.toThrow(/not a hotseat account/);
			expect((await loadRegistry()).accounts).toEqual([]);
		});
	});

	test('an older login for an account already here does not replace the newer one', async () => {
		await withHome(async () => {
			const mine = await add('one@example.com');
			const newer = credential('newer');
			(newer.claudeAiOauth as Record<string, unknown>).expiresAt = CREDENTIAL_EXPIRY + 3_600_000;
			await storeCredential(mine, newer);
			const file = await bundle([
				{ provider: 'claude', email: 'one@example.com', slot: 1, login: credential('older') },
			]);
			expect(await importAccounts(file)).toBe(1);
			expect(await loadCredential(mine)).toEqual(newer);
		});
	});

	test('an entry that is not an account is refused before anything is written', async () => {
		await withHome(async () => {
			const file = await scratchFile('accounts.json');
			await Bun.write(
				file,
				JSON.stringify({
					version: 1,
					exportedAt: 'x',
					accounts: [{ provider: 'claude', email: 'x@example.com' }],
				}),
			);
			await expect(importAccounts(file)).rejects.toThrow(/not a hotseat account/);
			expect((await loadRegistry()).accounts).toEqual([]);
		});
	});
});

describe('naming an account by its id', () => {
	test('finds that account and no other, whatever the others are called or numbered', () => {
		const record = (
			id: string,
			slot: number,
			extra: Partial<AccountRecord> = {},
		): AccountRecord => ({
			id,
			provider: 'claude',
			email: `${id}@example.com`,
			slot,
			disabled: false,
			addedAt: 'x',
			...extra,
		});
		const wanted = record('6b0f3a52-1c2d-4e5f-8a9b-0c1d2e3f4a5b', 3);
		const registry: Registry = {
			version: 1,
			accounts: [
				record('2', 1),
				record('other', 2, { alias: '6b0f3a52-1c2d-4e5f-8a9b-0c1d2e3f4a5b' }),
				wanted,
				record('fourth', 4),
			],
			active: {},
			unreadable: [],
		};
		expect(findAccount(registry, 'claude', `id:${wanted.id}`)?.id).toBe(wanted.id);
		expect(findAccount(registry, 'claude', 'id:2')?.id).toBe('2');
		expect(findAccount(registry, 'claude', 'id:missing')).toBeUndefined();
		expect(findAccount(registry, 'claude', 'id:6b0f')).toBeUndefined();
	});
});
