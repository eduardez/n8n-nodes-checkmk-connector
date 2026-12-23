import type {IExecuteFunctions} from 'n8n-workflow';
import {NodeOperationError} from 'n8n-workflow';

import type {ApiOperation, ApiParameter} from '../catalog/types';
import type {CheckmkClient, CheckmkRequestOptions} from '../transport/CheckmkClient';
import {filterLegacyQuery, isLegacyStatusApi} from '../transport/compatibility';
import type {CheckmkVersion} from '../transport/version';
import {sanitize} from '../ui/buildProperties';

const SERVICE_STATUS_LIST_OPERATION_ID = 'cmk.gui.openapi.endpoints.service._list_all_services';
const SERVICE_STATUS_FILTER_OPERATORS = new Set(['=', '!=', '<', '<=', '>', '>=', '~', '!~', '=~', '!=~', '~~', '!~~']);

function readParameter(
	context: IExecuteFunctions,
	itemIndex: number,
	name: string,
	fallback?: unknown,
): unknown {
	return context.getNodeParameter(name, itemIndex, fallback);
}

function parseJsonField(context: IExecuteFunctions, value: unknown, field: string): unknown {
	if (typeof value !== 'string') return value;
	const trimmed = value.trim();
	if (trimmed === '') return {};
	try {
		return JSON.parse(trimmed);
	} catch {
		throw new NodeOperationError(context.getNode(), `Field "${field}" must contain valid JSON`);
	}
}

function buildPath(
	context: IExecuteFunctions,
	operation: ApiOperation,
	itemIndex: number,
): string {
	let path = operation.path;
	for (const parameter of operation.pathParameters) {
		const field = `path_${sanitize(operation.id)}_${sanitize(parameter.name)}`;
		const raw = readParameter(context, itemIndex, field, '');
		const value = raw === undefined || raw === null ? '' : String(raw).trim();
		if (value === '' && parameter.required) {
			throw new NodeOperationError(
				context.getNode(),
				`Parameter "${parameter.name}" is required for ${operation.method} ${operation.path}`,
			);
		}
		path = path.split(`{${parameter.name}}`).join(encodeURIComponent(value));
	}
	if (path.includes('{')) {
		throw new NodeOperationError(
			context.getNode(),
			`Unresolved path parameter in "${path}" for operation ${operation.id}`,
		);
	}
	return path;
}

function queryValue(
	context: IExecuteFunctions,
	parameter: ApiParameter,
	value: unknown,
	field: string,
): unknown {
	if (parameter.kind === 'array') {
		const list = Array.isArray(value)
			? value
			: String(value)
					.split(',')
					.map(entry => entry.trim())
					.filter(entry => entry !== '');
		if (list.length === 0) return undefined;
		return list.map(entry => String(entry));
	}
	if (parameter.kind === 'object') {
		return parseJsonField(context, value, field);
	}
	return value;
}

function buildQuery(
	context: IExecuteFunctions,
	operation: ApiOperation,
	itemIndex: number,
): Record<string, unknown> | undefined {
	const query: Record<string, unknown> = {};
	for (const parameter of operation.queryParameters) {
		const field = `query_${sanitize(operation.id)}_${sanitize(parameter.name)}`;
		const raw = readParameter(context, itemIndex, field);
		if (raw === undefined || raw === null || raw === '') continue;
		const value = queryValue(context, parameter, raw, field);
		if (value === undefined) continue;
		query[parameter.name] = value;
	}
	return Object.keys(query).length > 0 ? query : undefined;
}

function buildHeaders(
	context: IExecuteFunctions,
	operation: ApiOperation,
	itemIndex: number,
): Record<string, string> | undefined {
	const headers: Record<string, string> = {};
	for (const parameter of operation.headerParameters) {
		const field = `header_${sanitize(operation.id)}_${sanitize(parameter.name)}`;
		const raw = readParameter(context, itemIndex, field, '');
		const value = raw === undefined || raw === null ? '' : String(raw).trim();
		if (value !== '') headers[parameter.name] = value;
	}
	return Object.keys(headers).length > 0 ? headers : undefined;
}

function buildServiceStatusListBody(
	context: IExecuteFunctions,
	operation: ApiOperation,
	itemIndex: number,
): Record<string, unknown> {
	const body: Record<string, unknown> = {};
	const fieldName = (suffix: string) => `bodyField_${sanitize(operation.id)}_${sanitize(suffix)}`;

	const rawSites = readParameter(context, itemIndex, fieldName('sites'), '');
	const sites = Array.isArray(rawSites)
		? rawSites.map(site => String(site).trim()).filter(site => site !== '')
		: String(rawSites ?? '')
				.split(',')
				.map(site => site.trim())
				.filter(site => site !== '');
	if (sites.length > 0) body.sites = sites;

	const rawColumns = readParameter(context, itemIndex, fieldName('columns'), []);
	const columns = Array.isArray(rawColumns)
		? rawColumns.map(column => String(column).trim()).filter(column => column !== '')
		: String(rawColumns ?? '')
				.split(',')
				.map(column => column.trim())
				.filter(column => column !== '');
	if (columns.length > 0) body.columns = columns;

	const rawFilters = readParameter(context, itemIndex, fieldName('filters'), {});
	const filterRows = typeof rawFilters === 'object' && rawFilters !== null && !Array.isArray(rawFilters) &&
		Array.isArray((rawFilters as Record<string, unknown>).filter)
		? ((rawFilters as Record<string, unknown>).filter as unknown[])
		: [];
	const conditions: Array<{op: string; left: string; right: string}> = [];
	const rawStatusFilter = String(readParameter(context, itemIndex, fieldName('statusFilter'), '') ?? '');
	if (['0', '1', '2', '3'].includes(rawStatusFilter)) {
		conditions.push({op: '=', left: 'state', right: rawStatusFilter});
	}
	for (let index = 0; index < filterRows.length; index++) {
		const row = filterRows[index];
		if (typeof row !== 'object' || row === null || Array.isArray(row)) {
			throw new NodeOperationError(context.getNode(), `Filter ${index + 1} must be an object`);
		}
		const filter = row as Record<string, unknown>;
		const column = typeof filter.field === 'string' ? filter.field.trim() : '';
		const operator = typeof filter.operator === 'string' ? filter.operator : '';
		if (column === '' || !SERVICE_STATUS_FILTER_OPERATORS.has(operator) || filter.value === undefined || filter.value === null) {
			throw new NodeOperationError(context.getNode(), `Filter ${index + 1} needs a column, supported operator, and value`);
		}
		conditions.push({op: operator, left: column, right: String(filter.value)});
	}
	if (conditions.length === 1) {
		body.query = conditions[0];
	} else if (conditions.length > 1) {
		const rawLogic = readParameter(context, itemIndex, fieldName('filterLogic'), 'and');
		const logic = rawLogic === 'or' ? 'or' : 'and';
		body.query = {op: logic, expr: conditions};
	}

	return body;
}

function buildBody(
	context: IExecuteFunctions,
	operation: ApiOperation,
	itemIndex: number,
): unknown {
	if (!operation.requestBody) return undefined;
	if (operation.id === SERVICE_STATUS_LIST_OPERATION_ID) {
		return buildServiceStatusListBody(context, operation, itemIndex);
	}
	const field = `body_${sanitize(operation.id)}`;
	const raw = readParameter(context, itemIndex, field);
	const parsed = parseJsonField(context, raw, field);
	if (parsed === undefined || parsed === null) {
		if (operation.requestBody.required) {
			throw new NodeOperationError(
				context.getNode(),
				`A request body is required for ${operation.method} ${operation.path}`,
			);
		}
		return undefined;
	}
	const validContainer = typeof parsed === 'object' && !Array.isArray(parsed);
	const validArray = Array.isArray(parsed);
	if (!validContainer && !validArray) {
		throw new NodeOperationError(
			context.getNode(),
			`Field "${field}" must contain a JSON object or array`,
		);
	}
	return parsed;
}

/**
 * Executes one catalog operation. The generated catalog is the only source of
 * methods, paths, parameters and body requirements.
 */
export async function executeCatalogOperation(
	context: IExecuteFunctions,
	client: CheckmkClient,
	itemIndex: number,
	operation: ApiOperation,
	version?: CheckmkVersion,
): Promise<unknown> {
	const requestOptions: CheckmkRequestOptions = {
		method: operation.method,
		path: buildPath(context, operation, itemIndex),
		query: filterLegacyQuery(context, version, operation, buildQuery(context, operation, itemIndex)),
		headers: buildHeaders(context, operation, itemIndex),
		body: buildBody(context, operation, itemIndex),
	};
	if (operation.id === SERVICE_STATUS_LIST_OPERATION_ID && isLegacyStatusApi(version)) {
		const body = requestOptions.body as Record<string, unknown>;
		if (Array.isArray(body.sites) && body.sites.length > 0) {
			throw new NodeOperationError(
				context.getNode(),
				'Checkmk before 2.4 does not support the Sites field for Service Status → Get Many. Select the target site with Site Override or the credential.',
			);
		}
		const legacyRequest: CheckmkRequestOptions = {
			method: 'GET',
			path: operation.path,
			query: {
				...(Array.isArray(body.columns) ? {columns: body.columns} : {}),
				...(body.query !== undefined ? {query: JSON.stringify(body.query)} : {}),
			},
		};
		return client.requestAll(legacyRequest, true, 50);
	}

	if (operation.ifMatch) {
		const field = `ifMatch_${sanitize(operation.id)}`;
		const raw = readParameter(context, itemIndex, field, '*');
		requestOptions.ifMatch = String(raw);
	}

	if (operation.paginated) {
		const returnAll = Boolean(readParameter(context, itemIndex, `returnAll_${sanitize(operation.id)}`, false));
		const limit = Number(readParameter(context, itemIndex, `limit_${sanitize(operation.id)}`, 50));
		return client.requestAll(requestOptions, returnAll, limit);
	}

	return client.request(requestOptions);
}
