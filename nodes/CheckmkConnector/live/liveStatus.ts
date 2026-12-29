import type {IExecuteFunctions} from 'n8n-workflow';
import {NodeOperationError} from 'n8n-workflow';

import type {CheckmkClient} from '../transport/CheckmkClient';
import {isLegacyStatusApi} from '../transport/compatibility';
import type {CheckmkVersion} from '../transport/version';

const HOST_STATUS_PATH = '/domain-types/host/collections/all';
const HOST_COMMENTS_PATH = '/domain-types/comment/collections/host';
const HOST_DOWNTIMES_PATH = '/domain-types/downtime/collections/all';
const SERVICE_COMMENTS_PATH = '/domain-types/comment/collections/service';
const SERVICE_DOWNTIMES_PATH = '/domain-types/downtime/collections/all';
const HOST_CONFIG_PATH = '/domain-types/host_config/collections/all';
const SERVICE_STATUS_PATH = '/domain-types/service/collections/all';
const HOST_COLUMNS = ['name', 'state', 'state_type', 'plugin_output', 'address', 'alias', 'last_check'];
const SERVICE_COLUMNS = [
	'host_name',
	'description',
	'state',
	'state_type',
	'last_check',
	'plugin_output',
];
const PROBLEM_COLUMNS = [
	'host_name',
	'description',
	'state',
	'state_type',
	'acknowledged',
	'last_check',
	'plugin_output',
];
const PROBLEM_QUERY = {op: '!=', left: 'state', right: '0'};

interface StatusItem {
	id?: string;
	extensions?: Record<string, unknown>;
	[key: string]: unknown;
}

function readList(context: IExecuteFunctions, itemIndex: number, name: string, fallback: string): string[] {
	const raw = context.getNodeParameter(name, itemIndex, fallback);
	if (Array.isArray(raw)) return raw.map(entry => String(entry).trim()).filter(entry => entry !== '');
	return String(raw)
		.split(',')
		.map(entry => entry.trim())
		.filter(entry => entry !== '');
}

/**
 * Reads the query field and returns it as the JSON *string* the Checkmk status
 * collections expect, or undefined when no filter was supplied.
 */
function readQuery(
	context: IExecuteFunctions,
	itemIndex: number,
	fallback: unknown,
): string | undefined {
	const raw = context.getNodeParameter('query', itemIndex, fallback);
	let parsed: unknown = raw;
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (trimmed === '') return undefined;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			throw new NodeOperationError(context.getNode(), 'Field "Query" must contain valid JSON');
		}
	}
	if (parsed === undefined || parsed === null) return undefined;
	if (typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new NodeOperationError(context.getNode(), 'Field "Query" must contain a JSON object');
	}
	if (Object.keys(parsed as Record<string, unknown>).length === 0) return undefined;
	return JSON.stringify(parsed);
}

function readPaging(context: IExecuteFunctions, itemIndex: number): {returnAll: boolean; limit: number} {
	const returnAll = Boolean(context.getNodeParameter('returnAll', itemIndex, false));
	const limit = Number(context.getNodeParameter('limit', itemIndex, 50));
	return {returnAll, limit};
}

function normalizeStatusItem(item: StatusItem | undefined): unknown {
	if (item === undefined) return null;
	return item.extensions ?? item;
}

function statusItems(response: unknown): StatusItem[] {
	if (typeof response === 'object' && response !== null) {
		const value = (response as {value?: unknown}).value;
		if (Array.isArray(value)) return value as StatusItem[];
	}
	return Array.isArray(response) ? (response as StatusItem[]) : [];
}

async function postStatus(
	client: CheckmkClient,
	path: string,
	body: Record<string, unknown>,
): Promise<StatusItem[]> {
	return statusItems(await client.request<unknown>({method: 'POST', path, body}));
}

/**
 * Checkmk before 2.4 only offers the GET status collections, which take the
 * same values as query parameters instead of a JSON body.
 */
async function fetchStatus(
	client: CheckmkClient,
	version: CheckmkVersion | undefined,
	path: string,
	body: Record<string, unknown>,
): Promise<StatusItem[]> {
	if (!isLegacyStatusApi(version)) return postStatus(client, path, body);
	return statusItems(await client.request<unknown>({method: 'GET', path, query: body}));
}

/**
 * Returns the host configuration together with its live status. The status is
 * nested under `host_status` so that status columns can never overwrite
 * configuration attributes.
 */
export async function getHostWithStatus(
	context: IExecuteFunctions,
	client: CheckmkClient,
	itemIndex: number,
	version?: CheckmkVersion,
): Promise<unknown> {
	const hostName = String(context.getNodeParameter('hostName', itemIndex, '')).trim();
	if (hostName === '') {
		throw new NodeOperationError(context.getNode(), 'Host name is required');
	}
	const columns = readList(context, itemIndex, 'columns', HOST_COLUMNS.join(','));
	const includeConfig = Boolean(context.getNodeParameter('includeConfig', itemIndex, true));

	const config = includeConfig
		? await client.request<Record<string, unknown>>({
				method: 'GET',
				path: `/objects/host_config/${encodeURIComponent(hostName)}`,
			})
		: undefined;

	const items = await fetchStatus(client, version, HOST_STATUS_PATH, {
		query: JSON.stringify({op: '=', left: 'name', right: hostName}),
		columns,
	});
	const status = normalizeStatusItem(items[0]);

	if (includeConfig && config !== undefined) {
		return {...config, host_status: status};
	}
	return {host_name: hostName, host_status: status};
}

/** Returns every live service row for one host. */
export async function getHostServices(
	context: IExecuteFunctions,
	client: CheckmkClient,
	itemIndex: number,
	version?: CheckmkVersion,
): Promise<unknown[]> {
	const hostName = String(context.getNodeParameter('hostName', itemIndex, '')).trim();
	if (hostName === '') {
		throw new NodeOperationError(context.getNode(), 'Host name is required');
	}

	const columns = readList(context, itemIndex, 'columns', SERVICE_COLUMNS.join(','));
	const onlyProblems = Boolean(context.getNodeParameter('onlyProblems', itemIndex, false));

	const hostQuery = {op: '=', left: 'host_name', right: hostName};
	const query = onlyProblems
		? {op: 'and', expr: [hostQuery, {op: '!=', left: 'state', right: '0'}]}
		: hostQuery;

	const body: Record<string, unknown> = {columns, query: JSON.stringify(query)};
	const items = await fetchStatus(client, version, SERVICE_STATUS_PATH, body);
	return items.map(normalizeStatusItem);
}

/**
 * Fetches every host configuration, then one bulk status request, and joins the
 * two by host name.
 */
export async function getHostsWithStatus(
	context: IExecuteFunctions,
	client: CheckmkClient,
	itemIndex: number,
	version?: CheckmkVersion,
): Promise<unknown[]> {
	const columns = readList(context, itemIndex, 'columns', HOST_COLUMNS.join(','));
	const query = readQuery(context, itemIndex, {});
	const includeConfig = Boolean(context.getNodeParameter('includeConfig', itemIndex, true));
	const {returnAll, limit} = readPaging(context, itemIndex);

	const configs = await client.requestAll<Record<string, unknown>>(
		{method: 'GET', path: '/domain-types/host_config/collections/all'},
		returnAll,
		limit,
	);
	if (configs.length === 0) return [];

	const body: Record<string, unknown> = {columns};
	if (query !== undefined) body.query = query;
	const items = await fetchStatus(client, version, HOST_STATUS_PATH, body);

	const statusByHost = new Map<string, StatusItem | undefined>();
	for (const item of items) {
		const name = typeof item.extensions?.name === 'string' ? item.extensions.name : item.id;
		if (typeof name === 'string') statusByHost.set(name, item);
	}

	const joined = configs.map(config => {
		if (!includeConfig) {
			const hostName = String(config.id ?? '');
			return {host_name: hostName, host_status: normalizeStatusItem(statusByHost.get(hostName))};
		}
		const hostName = String(config.id ?? '');
		return {...config, host_status: normalizeStatusItem(statusByHost.get(hostName))};
	});

	return returnAll ? joined : joined.slice(0, Math.max(1, limit));
}

/** Host catalog operations that get their live status merged into `host_status`. */
export const HOST_CONFIG_STATUS_OPERATIONS = new Set([
	'cmk.gui.openapi.endpoints.host_config.show_host',
	'cmk.gui.openapi.endpoints.host_config.list_hosts',
]);

export async function filterServiceStatusResult(
	client: CheckmkClient,
	result: unknown,
	commentFilter = '',
	downtimeFilter = '',
	site = '',
): Promise<unknown> {
	const rows =
		typeof result === 'object' && result !== null && Array.isArray((result as {value?: unknown}).value)
			? ((result as {value: unknown[]}).value as StatusItem[])
			: Array.isArray(result)
				? (result as StatusItem[])
				: [];
	const hostConfigs = await client.requestAll<StatusItem>(
		{method: 'GET', path: HOST_CONFIG_PATH},
		true,
		0,
	);
	const hostAttributes = new Map<string, Record<string, unknown>>();
	for (const host of hostConfigs) {
		const hostName =
			typeof host.id === 'string'
				? host.id
				: typeof host.extensions?.name === 'string'
					? host.extensions.name
					: undefined;
		if (hostName === undefined) continue;
		const extensions = host.extensions ?? {};
		const attributes =
			(typeof extensions.attributes === 'object' && extensions.attributes !== null
				? extensions.attributes
				: typeof extensions.effective_attributes === 'object' && extensions.effective_attributes !== null
					? extensions.effective_attributes
				: typeof host.attributes === 'object' && host.attributes !== null
					? host.attributes
					: {}) as Record<string, unknown>;
		hostAttributes.set(hostName, attributes);
	}
	const key = (item: StatusItem) => {
		const extensions = item.extensions ?? {};
		const host = typeof extensions.host_name === 'string' ? extensions.host_name : item.host_name;
		const service =
			typeof extensions.service_description === 'string'
				? extensions.service_description
				: typeof extensions.description === 'string'
					? extensions.description
					: typeof item.service_description === 'string'
						? item.service_description
						: item.description;
		return typeof host === 'string' && typeof service === 'string' ? `${host}\u0000${service}` : undefined;
	};
	const comments = commentFilter === '' ? [] : await client.requestAll<StatusItem>(
		{method: 'GET', path: SERVICE_COMMENTS_PATH}, true, 0,
	);
	const downtimes = downtimeFilter === '' ? [] : await client.requestAll<StatusItem>(
		{method: 'GET', path: SERVICE_DOWNTIMES_PATH}, true, 0,
	);
	const commentsSet = new Set(comments.map(key).filter((value): value is string => value !== undefined));
	const downtimeSet = new Set(downtimes.map(key).filter((value): value is string => value !== undefined));
	const enriched = rows.map(row => {
		const extensions = row.extensions ?? {};
		const hostName = typeof extensions.host_name === 'string' ? extensions.host_name : row.host_name;
		const attributes = typeof hostName === 'string' ? hostAttributes.get(hostName) ?? {} : {};
		const tagFields = Object.fromEntries(
			[
				'tag_Product_Categorization_Tier_1',
				'tag_Product_Categorization_Tier_2',
				'tag_Product_Categorization_Tier_3',
				'tag_site_id',
				'tag_Organizacion_Soporte',
				'tag_Grupo_Soporte',
			]
				.map(tag => [tag, attributes[tag] ?? null]),
		);
		return {...row, ...tagFields, site};
	});
	const filtered = enriched.filter(row => {
		const rowKey = key(row);
		const commentMatches = commentFilter === '' || (commentFilter === 'true' ? commentsSet.has(rowKey ?? '') : !commentsSet.has(rowKey ?? ''));
		const downtimeMatches = downtimeFilter === '' || (downtimeFilter === 'true' ? downtimeSet.has(rowKey ?? '') : !downtimeSet.has(rowKey ?? ''));
		return commentMatches && downtimeMatches;
	});
	if (typeof result === 'object' && result !== null && Array.isArray((result as {value?: unknown}).value)) {
		return {...(result as Record<string, unknown>), value: filtered};
	}
	return filtered;
}

/**
 * Merges the live host status into host_config results, nested under
 * `host_status` so status columns never overwrite configuration attributes.
 */
export async function attachHostStatus(
	client: CheckmkClient,
	version: CheckmkVersion | undefined,
	configs: unknown,
	statusStates: string[] = [],
	commentFilter = '',
	downtimeFilter = '',
): Promise<unknown> {
	const rows = Array.isArray(configs) ? configs : [configs];
	if (rows.length === 0) return configs;

	const statusRequest: Record<string, unknown> = {columns: HOST_COLUMNS};
	if (statusStates.length > 0) {
		const expressions = statusStates.map(state => ({op: '=', left: 'state', right: state}));
		statusRequest.query = JSON.stringify(
			expressions.length === 1 ? expressions[0] : {op: 'or', expr: expressions},
		);
	}
	const items = await fetchStatus(client, version, HOST_STATUS_PATH, statusRequest);
	const comments =
		commentFilter === ''
			? []
			: await client.requestAll<StatusItem>(
					{method: 'GET', path: HOST_COMMENTS_PATH},
					true,
					0,
			  );
	const hostsWithComments = new Set(
		comments
			.map(comment => {
				const extensions = comment.extensions ?? {};
				return typeof extensions.host_name === 'string'
					? extensions.host_name
					: typeof comment.host_name === 'string'
						? comment.host_name
						: undefined;
			})
			.filter((hostName): hostName is string => hostName !== undefined),
	);
	const commentsByHost = new Map<string, StatusItem[]>();
	if (commentFilter === 'true') {
		for (const comment of comments) {
			const extensions = comment.extensions ?? {};
			const hostName =
				typeof extensions.host_name === 'string'
					? extensions.host_name
					: typeof comment.host_name === 'string'
						? comment.host_name
						: undefined;
			if (hostName === undefined) continue;
			const existing = commentsByHost.get(hostName) ?? [];
			existing.push(comment);
			commentsByHost.set(hostName, existing);
		}
	}
	const downtimes =
		downtimeFilter === ''
			? []
			: await client.requestAll<StatusItem>(
					{method: 'GET', path: HOST_DOWNTIMES_PATH},
					true,
					0,
			  );
	const hostsWithDowntime = new Set(
		downtimes
			.map(downtime => {
				const extensions = downtime.extensions ?? {};
				return typeof extensions.host_name === 'string'
					? extensions.host_name
					: typeof downtime.host_name === 'string'
						? downtime.host_name
						: undefined;
			})
			.filter((hostName): hostName is string => hostName !== undefined),
	);
	const statusByHost = new Map<string, StatusItem | undefined>();
	for (const item of items) {
		const name = typeof item.extensions?.name === 'string' ? item.extensions.name : item.id;
		if (typeof name === 'string') statusByHost.set(name, item);
	}

	const joined = rows.map(config => {
		if (typeof config !== 'object' || config === null) return config;
		const hostName = String((config as {id?: unknown}).id ?? '');
		const hostComments = commentsByHost.get(hostName);
		return {
			...config,
			host_status: normalizeStatusItem(statusByHost.get(hostName)),
			...(commentFilter === 'true' ? {host_comments: hostComments ?? []} : {}),
		};
	});
	const filtered =
		statusStates.length === 0 && commentFilter === '' && downtimeFilter === ''
			? joined
			: joined.filter(row => {
					if (typeof row !== 'object' || row === null) return false;
					const status = (row as {host_status?: {state?: unknown} | null}).host_status;
					const hostName = String((row as {id?: unknown}).id ?? '');
					const stateMatches =
						statusStates.length === 0 || (status != null && statusStates.includes(String(status.state)));
					const commentMatches =
						commentFilter === '' ||
						(commentFilter === 'true' ? hostsWithComments.has(hostName) : !hostsWithComments.has(hostName));
					const downtimeMatches =
						downtimeFilter === '' ||
						(downtimeFilter === 'true' ? hostsWithDowntime.has(hostName) : !hostsWithDowntime.has(hostName));
					return stateMatches && commentMatches && downtimeMatches;
				});
	return Array.isArray(configs) ? filtered : filtered[0];
}

async function collectServices(
	context: IExecuteFunctions,
	client: CheckmkClient,
	itemIndex: number,
	version: CheckmkVersion | undefined,
	defaultColumns: string[],
	defaultQuery: unknown,
): Promise<unknown[]> {
	const columns = readList(context, itemIndex, 'columns', defaultColumns.join(','));
	const query = readQuery(context, itemIndex, defaultQuery);
	const {returnAll, limit} = readPaging(context, itemIndex);

	const body: Record<string, unknown> = {columns};
	if (query !== undefined) body.query = query;

	if (isLegacyStatusApi(version)) {
		return client.requestAll<unknown>(
			{method: 'GET', path: SERVICE_STATUS_PATH, query: body},
			returnAll,
			limit,
		);
	}
	return client.requestAll<unknown>(
		{method: 'POST', path: SERVICE_STATUS_PATH, body},
		returnAll,
		limit,
	);
}

/** Returns the live service status rows matching the requested filter. */
export async function getServices(
	context: IExecuteFunctions,
	client: CheckmkClient,
	itemIndex: number,
	version?: CheckmkVersion,
): Promise<unknown[]> {
	return collectServices(context, client, itemIndex, version, SERVICE_COLUMNS, {});
}

/**
 * Returns the non-OK service rows. Checkmk 2.4 has no dedicated problem
 * collection, so this is the standard live status query.
 */
export async function getProblems(
	context: IExecuteFunctions,
	client: CheckmkClient,
	itemIndex: number,
	version?: CheckmkVersion,
): Promise<unknown[]> {
	return collectServices(context, client, itemIndex, version, PROBLEM_COLUMNS, PROBLEM_QUERY);
}
