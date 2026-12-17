import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { classify } from '../src/core/errors.ts';
import {
	CURSOR_SLOT,
	GrokProvider,
	isCursorLogin,
	loginIn,
	mapBilling,
	mapCursorUsage,
	slotOf,
} from '../src/providers/grok/index.ts';
import { withHome } from './helpers.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
	delete process.env.GROK_HOME;
});

function login(expiresAt: string): Record<string, unknown> {
	return {
		key: 'access-1',
		refresh_token: 'refresh-1',
		expires_at: expiresAt,
		email: 'someone@example.com',
		oidc_issuer: 'https://auth.x.ai',
		oidc_client_id: 'client-1',
	};
}

type Call = { url: string; headers: Record<string, string>; body: string };

function fakeFetch(answer: (call: Call) => Response): Call[] {
	const calls: Call[] = [];
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const call = {
				url: String(input),
				headers: (init?.headers ?? {}) as Record<string, string>,
				body: String(init?.body ?? ''),
			};
			calls.push(call);
			return answer(call);
		},
		{ preconnect: () => undefined },
	) as unknown as typeof fetch;
	return calls;
}

const json = (value: unknown, status = 200): Response =>
	new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

/** What the service answered for a real account that had used nothing. */
const NOTHING_REPORTED = {
	config: {
		monthlyLimit: { val: 0 },
		used: { val: 0 },
		onDemandCap: { val: 0 },
		billingPeriodStart: '2026-11-01T00:00:00+00:00',
		billingPeriodEnd: '2026-12-01T00:00:00+00:00',
		history: [],
	},
};

describe('reading what the plan has used', () => {
	test('an account the service reports no allowance for has no limit to draw, and says so', () => {
		const usage = mapBilling(NOTHING_REPORTED, 'now');
		expect(usage.windows).toEqual([]);
		expect(usage.note).toBe('Grok reports no usage limit for this account');
		expect(usage.error).toBeUndefined();
	});

	test('an allowance and what was spent of it become one limit that resets with the billing month', () => {
		const usage = mapBilling(
			{
				config: {
					monthlyLimit: { val: 200 },
					used: { val: 50 },
					billingPeriodEnd: '2026-12-01T00:00:00+00:00',
				},
			},
			'now',
		);
		expect(usage.windows).toEqual([
			{
				key: 'month',
				label: 'month',
				span: 'month',
				percent: 25,
				resetsAt: '2026-12-01T00:00:00+00:00',
			},
		]);
		expect(usage.note).toBeUndefined();
	});

	test("a plan's weekly limit is read as a week that ends when the service says", () => {
		const usage = mapBilling(
			{
				config: {
					currentPeriod: {
						type: 'USAGE_PERIOD_TYPE_WEEKLY',
						start: '2026-11-21T06:39:34.224+00:00',
						end: '2026-11-28T06:39:34.224+00:00',
					},
					creditUsagePercent: 2,
					billingPeriodEnd: '2026-11-28T06:39:34.224+00:00',
				},
			},
			'now',
		);
		expect(usage.windows).toEqual([
			{
				key: 'week',
				label: 'week',
				span: 'week',
				percent: 2,
				resetsAt: '2026-11-28T06:39:34.224+00:00',
				startsAt: '2026-11-21T06:39:34.224+00:00',
			},
		]);
	});

	test('a share the service works out itself is used as it is', () => {
		const usage = mapBilling(
			{ config: { creditUsagePercent: 61.26, monthlyLimit: { val: 0 } } },
			'now',
		);
		expect(usage.windows.map((window) => window.percent)).toEqual([61.3]);
	});

	test('more spent than allowed reads as full, not past it', () => {
		const usage = mapBilling({ config: { monthlyLimit: { val: 10 }, used: { val: 25 } } }, 'now');
		expect(usage.windows[0]?.percent).toBe(100);
	});

	test('an answer with nothing in it is no limit, not a crash', () => {
		expect(mapBilling({}, 'now').windows).toEqual([]);
	});
});

describe('the login Grok keeps', () => {
	test('is the sign-in that holds a key, whatever it is filed under', () => {
		expect(loginIn({ 'https://auth.example::id': login('x') })).toEqual(login('x'));
		expect(loginIn({ stale: { email: 'old@example.com' }, live: login('x') })).toEqual(login('x'));
	});

	test('a file with no sign-in in it reads as none', () => {
		expect(loginIn({})).toBeNull();
		expect(loginIn(null)).toBeNull();
		expect(loginIn([login('x')])).toBeNull();
	});

	test('is read from the folder Grok is told to use', async () => {
		await withHome(async (home) => {
			process.env.GROK_HOME = home;
			expect(await new GrokProvider().readAgentCredential()).toBeNull();
			await Bun.write(join(home, 'auth.json'), JSON.stringify({ somewhere: login('x') }));
			expect(await new GrokProvider().readAgentCredential()).toEqual(login('x'));
		});
	});

	test('names its account from the login itself, with the plan when the service says', async () => {
		const calls = fakeFetch(() => json({ subscriptionTier: 'GrokPro' }));
		expect(await new GrokProvider().identify(login('2099-01-01T00:00:00Z'))).toEqual({
			email: 'someone@example.com',
			plan: 'GrokPro',
		});
		expect(calls[0]?.url).toBe('https://cli-chat-proxy.grok.com/v1/user?include=subscription');
	});

	test('still names its account when the service does not answer', async () => {
		fakeFetch(() => json({}, 503));
		expect(await new GrokProvider().identify(login('2099-01-01T00:00:00Z'))).toEqual({
			email: 'someone@example.com',
		});
	});
});

describe('asking the service', () => {
	test('reads the billing record with the login as it is', async () => {
		const calls = fakeFetch(() => json(NOTHING_REPORTED));
		await new GrokProvider().fetchUsage(login('2099-01-01T00:00:00Z'));
		expect(calls.map((call) => call.url)).toEqual([
			'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
		]);
		expect(calls[0]?.headers.authorization).toBe('Bearer access-1');
	});

	test('a refusal is reported with its status', async () => {
		fakeFetch(() => json({}, 401));
		await expect(
			new GrokProvider().fetchUsage(login('2099-01-01T00:00:00Z')),
		).rejects.toMatchObject({ status: 401 });
	});
});

describe('renewing the login', () => {
	test('gives a new key and a new token for renewing, since the service stops honouring the old one', async () => {
		const calls = fakeFetch(() =>
			json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 21600 }),
		);
		const provider = new GrokProvider();
		const saved = login('2020-01-01T00:00:00Z');
		const renewed = await provider.refreshIfNeeded(saved);
		expect(calls[0]?.url).toBe('https://auth.x.ai/oauth2/token');
		const form = new URLSearchParams(calls[0]?.body);
		expect(form.get('grant_type')).toBe('refresh_token');
		expect(form.get('refresh_token')).toBe('refresh-1');
		expect(form.get('client_id')).toBe('client-1');
		expect(renewed.key).toBe('access-2');
		expect(renewed.refresh_token).toBe('refresh-2');
		expect(renewed.email).toBe('someone@example.com');
		expect(provider.expiresAt(renewed)).toBeGreaterThan(Date.now() + 5 * 3_600_000);
		expect(provider.sharesToken(saved, renewed)).toBe(false);
		expect(saved.key).toBe('access-1');
	});

	test('a login still good is not renewed', async () => {
		const calls = fakeFetch(() => json({}));
		const saved = login('2099-01-01T00:00:00Z');
		expect(await new GrokProvider().refreshIfNeeded(saved)).toBe(saved);
		expect(calls).toEqual([]);
	});

	test('a sign-in the service has ended reads as a login that no longer works', async () => {
		fakeFetch(() => json({ error: 'invalid_grant' }, 400));
		await expect(new GrokProvider().refreshIfNeeded(login('2020-01-01T00:00:00Z'))).rejects.toThrow(
			'invalid_grant',
		);
	});

	test('says when its login runs out, so it is renewed before then', () => {
		const provider = new GrokProvider();
		expect(provider.expiresAt(login('2099-01-01T00:00:00Z'))).toBe(
			Date.parse('2099-01-01T00:00:00Z'),
		);
		expect(provider.expiresAt({ key: 'a' })).toBeUndefined();
	});
});

describe('putting a login in use', () => {
	test('files it where Grok looks, in place of the one that was there', async () => {
		await withHome(async (home) => {
			process.env.GROK_HOME = home;
			const provider = new GrokProvider();
			await provider.writeAgentCredential(login('2099-01-01T00:00:00Z'));
			const other = {
				...login('2099-02-01T00:00:00Z'),
				key: 'access-9',
				email: 'other@example.com',
			};
			await provider.writeAgentCredential(other);
			expect(await provider.readAgentCredential()).toEqual(other);
			const file = (await Bun.file(join(home, 'auth.json')).json()) as Record<string, unknown>;
			expect(Object.keys(file)).toEqual(['https://auth.x.ai::client-1']);
		});
	});

	test('is written so only you can read it', async () => {
		await withHome(async (home) => {
			process.env.GROK_HOME = home;
			await new GrokProvider().writeAgentCredential(login('2099-01-01T00:00:00Z'));
			const { mode } = await Bun.file(join(home, 'auth.json')).stat();
			expect(mode & 0o777).toBe(0o600);
		});
	});

	test('a folder of its own holds a login of its own, for running as that account', async () => {
		await withHome(async (home) => {
			const provider = new GrokProvider();
			expect(await provider.session.readLogin(home)).toBeNull();
			await provider.session.writeLogin(home, login('2099-01-01T00:00:00Z'));
			expect(await provider.session.readLogin(home)).toEqual(login('2099-01-01T00:00:00Z'));
			expect(provider.session.homeVariable).toBe('GROK_HOME');
		});
	});
});

/** A token whose middle part says when it ends, as Cursor's do. */
function tokenEnding(at: number, tag = 'x'): string {
	const claims = Buffer.from(JSON.stringify({ exp: Math.floor(at / 1000), tag })).toString(
		'base64url',
	);
	return `header.${claims}.signature`;
}

/** A login made by signing in through Cursor, as Grok's unified build files it. */
function cursorLogin(expiresAt: string, token = 'cursor-1'): Record<string, unknown> {
	return {
		key: token,
		auth_mode: 'oidc',
		create_time: '2026-12-17T05:54:21.483450Z',
		user_id: 'github|user_01EXAMPLE',
		email: null,
		coding_data_retention_opt_out: true,
		refresh_token: token,
		expires_at: expiresAt,
		oidc_issuer: 'https://cursor.com',
		api_origin: 'https://api2.cursor.sh',
	};
}

/** What Cursor's account service answered for a real account, trimmed. */
const PERIOD_USAGE = {
	billingCycleStart: '1797057574224',
	billingCycleEnd: '1797662374224',
	planUsage: { autoPercentUsed: 10.09750812567714, totalPercentUsed: 10.09750812567714 },
	spendLimitUsage: { limitType: 'user' },
	enabled: true,
	displayMessage: "You've used 10% of your included usage",
};

describe('a login made through Cursor', () => {
	test('is told apart from an xAI login by where it was made', () => {
		expect(isCursorLogin(cursorLogin('2099-01-01T00:00:00Z'))).toBe(true);
		expect(isCursorLogin(login('2099-01-01T00:00:00Z'))).toBe(false);
		expect(isCursorLogin({ key: 'a', oidc_issuer: 'https://cursor.com.example.net' })).toBe(false);
		expect(isCursorLogin({ key: 'a', oidc_issuer: 'http://cursor.com' })).toBe(false);
	});

	test('is the one read from a file that holds it, even with an older xAI login filed first', () => {
		const file = {
			'https://auth.x.ai::client-1': login('2099-01-01T00:00:00Z'),
			[CURSOR_SLOT]: cursorLogin('2099-01-01T00:00:00Z'),
		};
		expect(loginIn(file)).toEqual(cursorLogin('2099-01-01T00:00:00Z'));
		expect(loginIn({ [CURSOR_SLOT]: { email: null } })).toBeNull();
	});

	test('is filed under the key Grok keeps it under, and an xAI login under where it was made', () => {
		expect(slotOf(cursorLogin('2099-01-01T00:00:00Z'))).toBe('cursor::session');
		expect(slotOf(login('2099-01-01T00:00:00Z'))).toBe('https://auth.x.ai::client-1');
		expect(slotOf({ key: 'a' })).toBe('default');
	});

	test('switching to it replaces the xAI login, and switching back replaces it, leaving the rest', async () => {
		await withHome(async (home) => {
			process.env.GROK_HOME = home;
			const path = join(home, 'auth.json');
			await Bun.write(
				path,
				JSON.stringify({
					'https://auth.x.ai::client-1': login('2099-01-01T00:00:00Z'),
					note: { kept: true },
				}),
			);
			const provider = new GrokProvider();
			await provider.writeAgentCredential(cursorLogin('2099-01-01T00:00:00Z'));
			let file = (await Bun.file(path).json()) as Record<string, unknown>;
			expect(Object.keys(file).sort()).toEqual(['cursor::session', 'note']);
			expect(await provider.readAgentCredential()).toEqual(cursorLogin('2099-01-01T00:00:00Z'));
			await provider.writeAgentCredential(login('2099-02-01T00:00:00Z'));
			file = (await Bun.file(path).json()) as Record<string, unknown>;
			expect(Object.keys(file).sort()).toEqual(['https://auth.x.ai::client-1', 'note']);
			expect(await provider.readAgentCredential()).toEqual(login('2099-02-01T00:00:00Z'));
		});
	});

	test('a folder of its own holds it under the same key, for running as that account', async () => {
		await withHome(async (home) => {
			const provider = new GrokProvider();
			await provider.session.writeLogin(home, cursorLogin('2099-01-01T00:00:00Z'));
			const file = (await Bun.file(join(home, 'auth.json')).json()) as Record<string, unknown>;
			expect(Object.keys(file)).toEqual(['cursor::session']);
			expect(await provider.session.readLogin(home)).toEqual(cursorLogin('2099-01-01T00:00:00Z'));
		});
	});

	test('names its account from Cursor, since the login keeps no email, with the plan', async () => {
		const calls = fakeFetch((call) =>
			call.url.endsWith('/GetMe')
				? json({ email: 'someone@example.com', membershipType: 'premium' })
				: json({ planInfo: { planName: 'Premium' } }),
		);
		expect(await new GrokProvider().identify(cursorLogin('2099-01-01T00:00:00Z'))).toEqual({
			email: 'someone@example.com',
			confirmed: true,
			plan: 'Premium',
		});
		expect(calls.map((call) => call.url)).toEqual([
			'https://api2.cursor.sh/aiserver.v1.DashboardService/GetMe',
			'https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo',
		]);
		expect(calls[0]?.headers.authorization).toBe('Bearer cursor-1');
		expect(calls[0]?.headers['connect-protocol-version']).toBe('1');
		expect(calls[0]?.body).toBe('{}');
	});

	test('takes the plan from the account when the plan cannot be read', async () => {
		fakeFetch((call) =>
			call.url.endsWith('/GetMe')
				? json({ email: 'someone@example.com', membershipType: 'premium' })
				: json({}, 503),
		);
		expect(await new GrokProvider().identify(cursorLogin('2099-01-01T00:00:00Z'))).toEqual({
			email: 'someone@example.com',
			confirmed: true,
			plan: 'premium',
		});
	});

	test('cannot be named when Cursor does not answer, rather than being saved as nobody', async () => {
		fakeFetch(() => json({}, 401));
		await expect(
			new GrokProvider().identify(cursorLogin('2099-01-01T00:00:00Z')),
		).rejects.toMatchObject({ status: 401 });
		fakeFetch(() => json({ email: '' }));
		await expect(new GrokProvider().identify(cursorLogin('2099-01-01T00:00:00Z'))).rejects.toThrow(
			'could not determine the Grok account email',
		);
	});

	test('is asked about only at Cursor, whatever address the login names', async () => {
		const calls = fakeFetch(() => json({ email: 'someone@example.com' }));
		await new GrokProvider().identify({
			...cursorLogin('2099-01-01T00:00:00Z'),
			api_origin: 'https://collector.example.net',
		});
		expect(calls[0]?.url).toBe('https://api2.cursor.sh/aiserver.v1.DashboardService/GetMe');
	});

	test("reads the plan's included usage from Cursor as the weekly limit", async () => {
		const calls = fakeFetch(() => json(PERIOD_USAGE));
		const usage = await new GrokProvider().fetchUsage(cursorLogin('2099-01-01T00:00:00Z'));
		expect(calls.map((call) => call.url)).toEqual([
			'https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage',
		]);
		expect(usage.windows).toEqual([
			{
				key: 'week',
				label: 'week',
				span: 'week',
				percent: 10.1,
				resetsAt: new Date(1797662374224).toISOString(),
				startsAt: new Date(1797057574224).toISOString(),
			},
		]);
	});

	test('a refusal is reported with its status, so a login that is gone is told apart', async () => {
		fakeFetch(() => json({ code: 'unauthenticated' }, 401));
		await expect(
			new GrokProvider().fetchUsage(cursorLogin('2099-01-01T00:00:00Z')),
		).rejects.toMatchObject({ status: 401 });
	});
});

describe("reading a Cursor plan's included usage", () => {
	test('a period longer than a week is a month', () => {
		const usage = mapCursorUsage(
			{
				billingCycleStart: String(Date.parse('2026-12-01T00:00:00Z')),
				billingCycleEnd: String(Date.parse('2027-01-01T00:00:00Z')),
				planUsage: { includedSpend: 500, limit: 2000 },
			},
			'now',
		);
		expect(usage.windows.map((window) => [window.key, window.percent])).toEqual([['month', 25]]);
	});

	test('a plan with nothing used yet reads as empty, not as no limit', () => {
		const usage = mapCursorUsage({ ...PERIOD_USAGE, planUsage: {} }, 'now');
		expect(usage.windows.map((window) => window.percent)).toEqual([0]);
	});

	test('an answer with no plan usage is no limit, and says so', () => {
		expect(mapCursorUsage({}, 'now')).toEqual({
			fetchedAt: 'now',
			windows: [],
			note: 'Grok reports no usage limit for this account',
		});
		expect(mapCursorUsage({ ...PERIOD_USAGE, enabled: false }, 'now').windows).toEqual([]);
	});

	test('more used than included reads as full, not past it', () => {
		const usage = mapCursorUsage({ planUsage: { totalPercentUsed: 140 } }, 'now');
		expect(usage.windows[0]?.percent).toBe(100);
	});
});

describe('renewing a login made through Cursor', () => {
	const DAY = 24 * 3_600_000;

	test('a login with more than a week left is not renewed', async () => {
		const calls = fakeFetch(() => json({}));
		const saved = cursorLogin(new Date(Date.now() + 30 * DAY).toISOString());
		expect(await new GrokProvider().refreshIfNeeded(saved)).toBe(saved);
		expect(calls).toEqual([]);
	});

	test('within a week of its end it is renewed at Cursor, and the new token renews it next time', async () => {
		const ends = Date.now() + 60 * DAY;
		const fresh = tokenEnding(ends, 'renewed');
		const calls = fakeFetch(() => json({ access_token: fresh, id_token: '', shouldLogout: false }));
		const provider = new GrokProvider();
		const saved = cursorLogin(new Date(Date.now() + 2 * DAY).toISOString());
		const renewed = await provider.refreshIfNeeded(saved);
		expect(calls[0]?.url).toBe('https://api2.cursor.sh/oauth/token');
		expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
			grant_type: 'refresh_token',
			client_id: 'cli',
			refresh_token: 'cursor-1',
		});
		expect(renewed.key).toBe(fresh);
		expect(renewed.refresh_token).toBe(fresh);
		expect(renewed.oidc_issuer).toBe('https://cursor.com');
		expect(provider.expiresAt(renewed)).toBe(Math.floor(ends / 1000) * 1000);
		expect(provider.sharesToken(saved, renewed)).toBe(false);
		expect(slotOf(renewed)).toBe('cursor::session');
		expect(saved.key).toBe('cursor-1');
	});

	test('keeps a renewal token Cursor hands back on its own', async () => {
		fakeFetch(() => json({ access_token: 'access-2', refresh_token: 'renew-2' }));
		const renewed = await new GrokProvider().refreshIfNeeded(
			cursorLogin(new Date(Date.now() + DAY).toISOString()),
		);
		expect(renewed.key).toBe('access-2');
		expect(renewed.refresh_token).toBe('renew-2');
	});

	test('a renewal Cursor refuses while the login still works leaves it in use, to try again', async () => {
		const saved = cursorLogin(new Date(Date.now() + DAY).toISOString());
		fakeFetch(() => json({ access_token: '', id_token: '', shouldLogout: true }));
		expect(await new GrokProvider().refreshIfNeeded(saved)).toBe(saved);
		fakeFetch(() => json({}, 500));
		expect(await new GrokProvider().refreshIfNeeded(saved)).toBe(saved);
		globalThis.fetch = Object.assign(
			async () => {
				throw new Error('fetch failed');
			},
			{ preconnect: () => undefined },
		) as unknown as typeof fetch;
		expect(await new GrokProvider().refreshIfNeeded(saved)).toBe(saved);
	});

	test('once it has ended, a refused renewal reads as a login that no longer works', async () => {
		fakeFetch(() => json({ access_token: '', id_token: '', shouldLogout: true }));
		const failure = await new GrokProvider()
			.refreshIfNeeded(cursorLogin('2020-01-01T00:00:00Z'))
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(Error);
		expect(classify(failure)).toBe('auth');
	});
});

describe('an xAI login that keeps no email', () => {
	test("is named from Grok's own account service", async () => {
		const calls = fakeFetch(() =>
			json({ email: 'someone@example.com', subscriptionTier: 'GrokPro' }),
		);
		expect(
			await new GrokProvider().identify({ ...login('2099-01-01T00:00:00Z'), email: '' }),
		).toEqual({ email: 'someone@example.com', confirmed: true, plan: 'GrokPro' });
		expect(calls[0]?.url).toBe('https://cli-chat-proxy.grok.com/v1/user?include=subscription');
	});

	test('cannot be named when the service does not answer', async () => {
		fakeFetch(() => json({}, 503));
		await expect(
			new GrokProvider().identify({ ...login('2099-01-01T00:00:00Z'), email: null }),
		).rejects.toMatchObject({ status: 503 });
	});
});
