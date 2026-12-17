import { homedir } from 'node:os';
import { join } from 'node:path';
import { retryAfterMs, ServiceError } from '../../core/errors.ts';
import { readJson, writeJsonAtomic } from '../../core/fs.ts';
import type {
	Credential,
	Identity,
	Provider,
	RunningProcess,
	SessionSupport,
	UsageSnapshot,
} from '../../core/types.ts';
import { listProcesses, markedRunning } from '../process.ts';

const API = 'https://cli-chat-proxy.grok.com/v1';
/** Where a login made through Cursor is asked about, when the login does not name its own. */
const CURSOR_API = 'https://api2.cursor.sh';
/** Where Grok files a login made through Cursor. */
export const CURSOR_SLOT = 'cursor::session';
/** The client Cursor's own command line renews its sign-ins as. */
const CURSOR_CLIENT_ID = 'cli';
/**
 * How close to its end a Cursor login is renewed. It lasts sixty days, and
 * Grok renews the one in use long before this; a saved login is renewed here
 * with a week still to go, so a failed attempt leaves time to try again.
 */
const CURSOR_RENEW_MARGIN_MS = 7 * 24 * 3_600_000;
/** How long a renewed Cursor login lasts when its token does not say. */
const CURSOR_LIFETIME_MS = 60 * 24 * 3_600_000;
/**
 * The billing record as Grok's own usage view asks for it. Without the format
 * the service answers only for pay-as-you-go credits, which a plan's own
 * weekly limit is not part of.
 */
const BILLING_PATH = '/billing?format=credits';
const REQUEST_TIMEOUT_MS = 20_000;
/** How close to its expiry a login is renewed rather than used. */
const REFRESH_MARGIN_MS = 5 * 60_000;
/** Where a login is filed when it does not say where it was made. */
const DEFAULT_SLOT = 'default';

/** A money amount as the service writes it. */
interface Amount {
	val?: number;
}

export interface Billing {
	config?: {
		/** The plan's own limit, when it has one: how long it runs and when it ends. */
		currentPeriod?: { type?: string; start?: string; end?: string };
		creditUsagePercent?: number;
		monthlyLimit?: Amount;
		used?: Amount;
		billingPeriodStart?: string;
		billingPeriodEnd?: string;
	};
}

interface User {
	email?: string;
	subscriptionTier?: string;
}

/** Who a Cursor login belongs to, as Cursor's account service says. */
interface CursorMe {
	email?: string;
	membershipType?: string;
}

interface CursorPlanInfo {
	planInfo?: { planName?: string };
}

/** The included usage of the current period, as Cursor's account service reports it. */
export interface CursorPeriodUsage {
	/** When the period began and ends, in milliseconds, written as strings. */
	billingCycleStart?: string;
	billingCycleEnd?: string;
	planUsage?: {
		totalPercentUsed?: number;
		includedSpend?: number;
		limit?: number;
	};
	enabled?: boolean;
}

export function grokHome(): string {
	const home = process.env.GROK_HOME;
	return home && home.length > 0 ? home : join(homedir(), '.grok');
}

function holdsKey(entry: unknown): entry is Credential {
	if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
	const key = (entry as Credential).key;
	return typeof key === 'string' && key.length > 0;
}

/**
 * The login Grok keeps is a file of sign-ins keyed by where each was made.
 * The one in use is the one holding a key, and a login made through Cursor
 * comes first, since a Grok that signs in through Cursor reads that one;
 * hotseat keeps the entry whole.
 */
export function loginIn(file: unknown): Credential | null {
	if (typeof file !== 'object' || file === null || Array.isArray(file)) return null;
	const entries = file as Record<string, unknown>;
	const cursor = entries[CURSOR_SLOT];
	if (holdsKey(cursor)) return cursor;
	for (const entry of Object.values(entries)) {
		if (holdsKey(entry)) return entry;
	}
	return null;
}

/** Whether an address is one of Cursor's own, over https. */
function onCursor(address: unknown): boolean {
	if (typeof address !== 'string') return false;
	try {
		const { protocol, hostname } = new URL(address);
		return (
			protocol === 'https:' &&
			['cursor.com', 'cursor.sh'].some(
				(domain) => hostname === domain || hostname.endsWith(`.${domain}`),
			)
		);
	} catch {
		return false;
	}
}

/** Whether a login was made by signing in through Cursor, which Grok's unified build does. */
export function isCursorLogin(credential: Credential): boolean {
	return onCursor(credential.oidc_issuer) || onCursor(credential.api_origin);
}

/** Where a Cursor login is asked about: the address it names, when that is Cursor's own. */
function cursorApi(credential: Credential): string {
	const origin = credential.api_origin;
	return onCursor(origin) ? String(origin).replace(/\/+$/, '') : CURSOR_API;
}

function nonEmpty(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function authPath(dir = grokHome()): string {
	return join(dir, 'auth.json');
}

/** Where in the file a login belongs: under where it was made, as Grok files it. */
export function slotOf(credential: Credential): string {
	if (isCursorLogin(credential)) return CURSOR_SLOT;
	const { oidc_issuer: issuer, oidc_client_id: client } = credential;
	return typeof issuer === 'string' && typeof client === 'string'
		? `${issuer}::${client}`
		: DEFAULT_SLOT;
}

/**
 * Puts a login in a Grok folder as the one in use, in place of every other
 * login filed there, leaving anything else in the file as it was.
 */
async function writeLoginTo(dir: string, credential: Credential): Promise<void> {
	const path = authPath(dir);
	const file = (await readJson<Record<string, unknown>>(path).catch(() => null)) ?? {};
	const kept = Object.fromEntries(Object.entries(file).filter(([, entry]) => !holdsKey(entry)));
	await writeJsonAtomic(path, { ...kept, [slotOf(credential)]: credential });
}

function expiryOf(credential: Credential): number {
	const at = Date.parse(typeof credential.expires_at === 'string' ? credential.expires_at : '');
	return Number.isFinite(at) ? at : 0;
}

/** When a token ends, read from the token itself, or nothing when it is not one that says. */
function tokenExpiry(token: string): number | undefined {
	const payload = token.split('.')[1];
	if (!payload) return undefined;
	try {
		const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
			exp?: unknown;
		};
		return typeof claims.exp === 'number' && Number.isFinite(claims.exp)
			? claims.exp * 1000
			: undefined;
	} catch {
		return undefined;
	}
}

/** A time in milliseconds the service wrote as a string, or nothing. */
function millis(value: unknown): number | undefined {
	const at = typeof value === 'string' || typeof value === 'number' ? Number(value) : Number.NaN;
	return Number.isFinite(at) && at > 0 ? at : undefined;
}

/**
 * Turns the billing record into a limit. The service gives a share used when
 * it has one, or an allowance and what was spent of it. An account it reports
 * no allowance for has no limit to draw, which is said rather than shown as a
 * bar at nothing.
 */
export function mapBilling(payload: Billing, fetchedAt: string): UsageSnapshot {
	const config = payload.config ?? {};
	const limit = config.monthlyLimit?.val;
	const used = config.used?.val;
	const share =
		typeof config.creditUsagePercent === 'number'
			? config.creditUsagePercent
			: typeof limit === 'number' && limit > 0 && typeof used === 'number'
				? (used / limit) * 100
				: undefined;
	if (share === undefined) {
		return { fetchedAt, windows: [], note: 'Grok reports no usage limit for this account' };
	}
	const weekly = config.currentPeriod?.type === 'USAGE_PERIOD_TYPE_WEEKLY';
	const resetsAt = config.currentPeriod?.end ?? config.billingPeriodEnd;
	const startsAt = config.currentPeriod?.start ?? config.billingPeriodStart;
	return {
		fetchedAt,
		windows: [
			{
				key: weekly ? 'week' : 'month',
				label: weekly ? 'week' : 'month',
				span: weekly ? 'week' : 'month',
				percent: Math.round(Math.min(100, Math.max(0, share)) * 10) / 10,
				...(typeof resetsAt === 'string' ? { resetsAt } : {}),
				...(typeof resetsAt === 'string' && typeof startsAt === 'string' ? { startsAt } : {}),
			},
		],
	};
}

/**
 * Turns the included usage Cursor reports for a Grok plan into a limit. A
 * period of about a week is the plan's weekly limit, and anything longer is
 * read as a month.
 */
export function mapCursorUsage(payload: CursorPeriodUsage, fetchedAt: string): UsageSnapshot {
	const plan = payload.planUsage;
	if (!plan || payload.enabled === false) {
		return { fetchedAt, windows: [], note: 'Grok reports no usage limit for this account' };
	}
	const share =
		typeof plan.totalPercentUsed === 'number'
			? plan.totalPercentUsed
			: typeof plan.limit === 'number' && plan.limit > 0 && typeof plan.includedSpend === 'number'
				? (plan.includedSpend / plan.limit) * 100
				: 0;
	const start = millis(payload.billingCycleStart);
	const end = millis(payload.billingCycleEnd);
	const weekly = start !== undefined && end !== undefined && end - start <= 8 * 24 * 3_600_000;
	return {
		fetchedAt,
		windows: [
			{
				key: weekly ? 'week' : 'month',
				label: weekly ? 'week' : 'month',
				span: weekly ? 'week' : 'month',
				percent: Math.round(Math.min(100, Math.max(0, share)) * 10) / 10,
				...(end !== undefined ? { resetsAt: new Date(end).toISOString() } : {}),
				...(end !== undefined && start !== undefined
					? { startsAt: new Date(start).toISOString() }
					: {}),
			},
		],
	};
}

/** Asks Cursor's account service about a login made through Cursor. */
async function askCursor<T>(credential: Credential, method: string): Promise<T> {
	const key = credential.key;
	if (typeof key !== 'string' || key.length === 0) throw new Error('no Grok login');
	const now = Date.now();
	const response = await fetch(`${cursorApi(credential)}/aiserver.v1.${method}`, {
		method: 'POST',
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		headers: {
			authorization: `Bearer ${key}`,
			accept: 'application/json',
			'content-type': 'application/json',
			'connect-protocol-version': '1',
		},
		body: '{}',
	});
	if (!response.ok) {
		throw new ServiceError(
			`${method} failed with ${response.status}`,
			response.status,
			retryAfterMs(response.headers.get('retry-after'), now),
		);
	}
	return (await response.json()) as T;
}

/**
 * Renews a login made through Cursor once it is within a week of its end.
 * Cursor answers with a new token that stands for both the key and the
 * renewal. While the login still works, a renewal that fails leaves it as it
 * is, to be tried again; once it has ended, the failure is the answer.
 */
async function renewCursor(credential: Credential): Promise<Credential> {
	const refreshToken = credential.refresh_token;
	if (typeof refreshToken !== 'string' || refreshToken.length === 0) return credential;
	const now = Date.now();
	const expires = expiryOf(credential);
	if (expires > now + CURSOR_RENEW_MARGIN_MS) return credential;
	const stillWorks = expires > now;
	let answer: { status: number; body: CursorRenewal };
	try {
		const response = await fetch(`${cursorApi(credential)}/oauth/token`, {
			method: 'POST',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			headers: { 'content-type': 'application/json', accept: 'application/json' },
			body: JSON.stringify({
				grant_type: 'refresh_token',
				client_id: CURSOR_CLIENT_ID,
				refresh_token: refreshToken,
			}),
		});
		answer = {
			status: response.ok ? 200 : response.status,
			body: ((await response.json().catch(() => ({}))) ?? {}) as CursorRenewal,
		};
	} catch (error) {
		if (stillWorks) return credential;
		throw error;
	}
	const key = answer.body.access_token;
	if (
		answer.status !== 200 ||
		answer.body.shouldLogout === true ||
		typeof key !== 'string' ||
		key.length === 0
	) {
		if (stillWorks) return credential;
		throw new ServiceError(
			answer.body.shouldLogout === true
				? 'the Cursor sign-in has ended - token refresh refused'
				: `token refresh failed with ${answer.status}`,
			answer.body.shouldLogout === true ? 401 : answer.status === 200 ? undefined : answer.status,
		);
	}
	const renewal = nonEmpty(answer.body.refresh_token) ?? key;
	return {
		...structuredClone(credential),
		key,
		refresh_token: renewal,
		expires_at: new Date(tokenExpiry(key) ?? now + CURSOR_LIFETIME_MS).toISOString(),
	};
}

interface CursorRenewal {
	access_token?: string;
	refresh_token?: string;
	shouldLogout?: boolean;
}

async function ask<T>(credential: Credential, path: string): Promise<T> {
	const key = credential.key;
	if (typeof key !== 'string' || key.length === 0) throw new Error('no Grok login');
	const now = Date.now();
	const response = await fetch(`${API}${path}`, {
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
	});
	if (!response.ok) {
		throw new ServiceError(
			`${path} failed with ${response.status}`,
			response.status,
			retryAfterMs(response.headers.get('retry-after'), now),
		);
	}
	return (await response.json()) as T;
}

export const grokSession: SessionSupport = {
	homeVariable: 'GROK_HOME',
	sharedHome: grokHome,
	// The setup, not the login and not the sessions or memory, which Grok
	// keeps per home.
	sharedEntries: ['config.toml', 'skills', 'hooks', 'rules', 'installed-plugins', 'bundled'],
	defaultCommand: 'grok',
	writeLogin: writeLoginTo,
	readLogin: async (dir) => loginIn(await readJson<unknown>(authPath(dir))),
	compareAge(a, b) {
		return expiryOf(a) - expiryOf(b);
	},
	// Grok leaves no record of which home a running process uses, so a session
	// is running while the agent hotseat started in it is.
	isRunning: markedRunning,
	forget: async () => undefined,
};

export class GrokProvider implements Provider {
	readonly id = 'grok' as const;
	readonly displayName = 'Grok';
	/** Not known to pick up a new login while it runs, so a swap is taken to need a restart. */
	readonly liveSwap = false;
	readonly session = grokSession;

	async readAgentCredential(): Promise<Credential | null> {
		return loginIn(await readJson<unknown>(authPath()));
	}

	writeAgentCredential(credential: Credential): Promise<void> {
		return writeLoginTo(grokHome(), credential);
	}

	/**
	 * Names the account a login belongs to. A login made through Cursor keeps
	 * no email, so Cursor's account service is asked; an xAI login names its
	 * own, and Grok's own service is asked when it does not.
	 */
	async identify(credential: Credential): Promise<Identity> {
		const saved = nonEmpty(credential.email);
		if (isCursorLogin(credential)) {
			const me = await askCursor<CursorMe>(credential, 'DashboardService/GetMe').catch(
				(error: unknown) => {
					if (saved) return undefined;
					throw error;
				},
			);
			const told = nonEmpty(me?.email);
			const email = told ?? saved;
			if (!email) throw new Error('could not determine the Grok account email');
			const plan =
				(await askCursor<CursorPlanInfo>(credential, 'DashboardService/GetPlanInfo')
					.then((info) => nonEmpty(info.planInfo?.planName))
					.catch(() => undefined)) ?? nonEmpty(me?.membershipType);
			return { email, ...(told ? { confirmed: true } : {}), ...(plan ? { plan } : {}) };
		}
		const user = await ask<User>(credential, '/user?include=subscription').catch(
			(error: unknown) => {
				if (saved) return undefined;
				throw error;
			},
		);
		const told = nonEmpty(user?.email);
		const email = saved ?? told;
		if (!email) throw new Error('could not determine the Grok account email');
		const plan = nonEmpty(user?.subscriptionTier);
		return {
			email,
			...(told && told.toLowerCase() === email.toLowerCase() ? { confirmed: true } : {}),
			...(plan ? { plan } : {}),
		};
	}

	async fetchUsage(credential: Credential): Promise<UsageSnapshot> {
		const fetchedAt = new Date().toISOString();
		if (isCursorLogin(credential)) {
			return mapCursorUsage(
				await askCursor<CursorPeriodUsage>(credential, 'DashboardService/GetCurrentPeriodUsage'),
				fetchedAt,
			);
		}
		return mapBilling(await ask<Billing>(credential, BILLING_PATH), fetchedAt);
	}

	expiresAt(credential: Credential): number | undefined {
		const at = expiryOf(credential);
		return at > 0 ? at : undefined;
	}

	sharesToken(a: Credential, b: Credential): boolean {
		const token = a.refresh_token;
		return typeof token === 'string' && token.length > 0 && token === b.refresh_token;
	}

	/**
	 * Renews a login close to its expiry. The service hands back a new token
	 * for renewing along with the new key and stops honouring the old one, so
	 * the result has to be saved wherever the login lives before it is used.
	 */
	async refreshIfNeeded(credential: Credential): Promise<Credential> {
		if (isCursorLogin(credential)) return renewCursor(credential);
		const { refresh_token: refreshToken, oidc_client_id: client, oidc_issuer: issuer } = credential;
		if (typeof refreshToken !== 'string' || typeof client !== 'string') return credential;
		const expires = expiryOf(credential);
		if (expires > Date.now() + REFRESH_MARGIN_MS) return credential;
		const base = typeof issuer === 'string' && issuer.length > 0 ? issuer : 'https://auth.x.ai';
		const response = await fetch(`${base}/oauth2/token`, {
			method: 'POST',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
			body: new URLSearchParams({
				grant_type: 'refresh_token',
				refresh_token: refreshToken,
				client_id: client,
			}).toString(),
		});
		if (!response.ok) {
			const body = (await response.json().catch(() => ({}))) as { error?: string };
			throw new ServiceError(
				`token refresh failed with ${response.status}${body.error ? ` ${body.error}` : ''}`,
				response.status,
			);
		}
		const body = (await response.json()) as {
			access_token?: string;
			refresh_token?: string;
			expires_in?: number;
		};
		if (typeof body.access_token !== 'string') {
			throw new Error('the token refresh sent an unreadable answer');
		}
		return {
			...structuredClone(credential),
			key: body.access_token,
			refresh_token: body.refresh_token ?? refreshToken,
			expires_at: new Date(
				Date.now() + (typeof body.expires_in === 'number' ? body.expires_in : 21_600) * 1000,
			).toISOString(),
		};
	}

	runningProcesses(): Promise<RunningProcess[]> {
		return listProcesses(/(^|\/)grok(\s|$)/);
	}
}
