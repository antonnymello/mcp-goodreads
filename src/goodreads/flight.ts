import { findAll, type HtmlNode, multilineText } from './html.js';

type FlightRow = { kind: 'model'; value: unknown } | { kind: 'text'; text: string };

export type FlightRows = ReadonlyMap<string, FlightRow>;

export type FlightResolver = {
  /** Follows references until a value whose children may still hold references. */
  resolve: (value: unknown) => unknown;
  resolveDeep: (value: unknown) => unknown;
};

export const UNRESOLVED: unique symbol = Symbol('unresolved Flight reference');

const PUSH_PATTERN = /self\.__next_f\.push\(\[\s*([13])\s*,\s*("[^"\\]*(?:\\.[^"\\]*)*")\s*\]\)/g;
const ROW_ID_PATTERN = /^[0-9a-f]*$/;
const LENGTH_PREFIX_PATTERN = /^([TAOoUSsLlGgMmVb])([0-9a-f]+),/;
const LENGTH_PREFIX_MAXIMUM_BYTES = 20;
const REFERENCE_PATTERN = /^\$[L@QW]?([0-9a-f]+)((?::[^:]*)*)$/;
const ELEMENT_FIELD_INDEXES: ReadonlyMap<string, number> = new Map([
  ['type', 1],
  ['key', 2],
  ['props', 3],
]);
const NEWLINE = '\n';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export const readFlightStream = (document: HtmlNode): Buffer =>
  Buffer.concat(
    findAll(document, 'script')
      .flatMap((script) => [...multilineText(script).matchAll(PUSH_PATTERN)])
      .map(([, kind, literal = '']) =>
        Buffer.from(String(parseJson(literal) ?? ''), kind === '3' ? 'base64' : 'utf8'),
      ),
  );

// Text rows are delimited by their UTF-8 byte length and may contain line breaks, so splitting by line corrupts them.
export const parseFlightRows = (stream: Buffer): FlightRows => {
  const rows = new Map<string, FlightRow>();
  let offset = 0;

  while (offset < stream.length) {
    const separator = stream.indexOf(':', offset);
    if (separator === -1) break;
    const rowId = stream.toString('utf8', offset, separator).trimStart();
    if (!ROW_ID_PATTERN.test(rowId)) break;

    const start = separator + 1;
    const [prefix, tag, hexLength] =
      LENGTH_PREFIX_PATTERN.exec(
        stream.toString('latin1', start, start + LENGTH_PREFIX_MAXIMUM_BYTES),
      ) ?? [];
    if (prefix !== undefined && hexLength !== undefined) {
      const contentStart = start + prefix.length;
      const contentEnd = contentStart + Number.parseInt(hexLength, 16);
      if (contentEnd > stream.length) break;
      if (tag === 'T') {
        rows.set(rowId, { kind: 'text', text: stream.toString('utf8', contentStart, contentEnd) });
      }
      offset = contentEnd;
      continue;
    }

    const lineBreak = stream.indexOf(NEWLINE, start);
    const end = lineBreak === -1 ? stream.length : lineBreak;
    const value = parseJson(stream.toString('utf8', start, end));
    if (value !== undefined) rows.set(rowId, { kind: 'model', value });
    offset = end + 1;
  }

  return rows;
};

const readChild = (container: unknown, key: string): unknown => {
  if (typeof container !== 'object' || container === null) return UNRESOLVED;
  const elementIndex = ELEMENT_FIELD_INDEXES.get(key);
  if (Array.isArray(container) && container[0] === '$' && elementIndex !== undefined) {
    return container[elementIndex];
  }
  return Object.hasOwn(container, key) ? (container as Record<string, unknown>)[key] : UNRESOLVED;
};

export const createFlightResolver = (rows: FlightRows): FlightResolver => {
  const resolveFrom = (value: unknown, visited: ReadonlySet<string>): unknown => {
    if (typeof value !== 'string' || !value.startsWith('$') || value === '$') return value;
    if (value.startsWith('$$')) return value.slice(1);
    if (value === '$undefined') return undefined;

    const [, rowId, path = ''] = REFERENCE_PATTERN.exec(value) ?? [];
    const row = rowId === undefined ? undefined : rows.get(rowId);
    if (row === undefined || visited.has(value)) return UNRESOLVED;

    const segments = path.split(':').slice(1);
    if (row.kind === 'text') return segments.length === 0 ? row.text : UNRESOLVED;

    const nextVisited = new Set([...visited, value]);
    return segments.reduce<unknown>(
      (container, segment) => resolveFrom(readChild(container, segment), nextVisited),
      resolveFrom(row.value, nextVisited),
    );
  };

  const resolveDeepFrom = (value: unknown, ancestors: ReadonlySet<string>): unknown => {
    const resolved = resolveFrom(value, ancestors);
    if (typeof resolved !== 'object' || resolved === null) return resolved;

    const nextAncestors = typeof value === 'string' ? new Set([...ancestors, value]) : ancestors;
    if (Array.isArray(resolved)) {
      return resolved.map((item) => resolveDeepFrom(item, nextAncestors));
    }
    return Object.fromEntries(
      Object.entries(resolved).map(([key, item]) => [key, resolveDeepFrom(item, nextAncestors)]),
    );
  };

  return {
    resolve: (value) => resolveFrom(value, new Set()),
    resolveDeep: (value) => resolveDeepFrom(value, new Set()),
  };
};

export const findRecords = (
  value: unknown,
  matches: (record: Record<string, unknown>) => boolean,
): Record<string, unknown>[] => {
  if (typeof value !== 'object' || value === null) return [];
  if (isRecord(value) && matches(value)) return [value];
  return Object.values(value).flatMap((item) => findRecords(item, matches));
};

export const hasUnresolvedValue = (value: unknown): boolean => {
  if (value === UNRESOLVED) return true;
  if (typeof value !== 'object' || value === null) return false;
  return Object.values(value).some(hasUnresolvedValue);
};

/** Strings starting with "$" are references in the action protocol, so literal ones must be escaped. */
export const encodeActionValue = (value: unknown): unknown => {
  if (value === undefined) return '$undefined';
  if (typeof value === 'string') return value.startsWith('$') ? `$${value}` : value;
  if (Array.isArray(value)) return value.map(encodeActionValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, encodeActionValue(item)]),
  );
};
