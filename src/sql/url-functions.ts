import { isIP } from 'node:net';
import { characterTypeParameters, isCharacterType, varcharType, type TrinoType, type TrinoValue } from '../types.js';
import { TrinoSqlError } from './errors.js';

const names = new Set([
  'url_encode', 'url_decode', 'url_extract_protocol', 'url_extract_host', 'url_extract_port',
  'url_extract_path', 'url_extract_query', 'url_extract_fragment', 'url_extract_parameter',
]);

export function isUrlFunction(name: string): boolean {
  return names.has(name);
}

export function urlFunctionType(name: string, types: readonly TrinoType[]): TrinoType {
  const arity = name === 'url_extract_parameter' ? 2 : 1;
  if (types.length !== arity || types.some((type) => type !== 'unknown' && !isCharacterType(type))) {
    throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`);
  }
  if (name === 'url_extract_port') return 'bigint';
  const source = types[0] ?? 'unknown';
  const length = source === 'unknown' ? 0 : characterTypeParameters(source)?.length;
  if (length === undefined) return 'varchar';
  const resultLength = name === 'url_encode' ? length * 12 : length;
  return resultLength > 2_147_483_646 ? 'varchar' : varcharType(resultLength);
}

export function evaluateUrlFunction(name: string, args: readonly TrinoValue[]): TrinoValue {
  if (args.some((value) => value === null)) return null;
  const input = textValue(args[0]);
  if (name === 'url_encode') {
    let result = '';
    for (const byte of Buffer.from(input, 'utf8')) {
      if (byte === 32) result += '+';
      else if (byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122 || byte >= 48 && byte <= 57
        || byte === 45 || byte === 95 || byte === 46 || byte === 42) result += String.fromCharCode(byte);
      else result += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    }
    return result;
  }
  if (name === 'url_decode') return decodeEscapes(input, true);

  const uri = parseUri(input);
  if (uri === null) return null;
  switch (name) {
    case 'url_extract_protocol': return uri.scheme ?? '';
    case 'url_extract_host': return uri.host ?? '';
    case 'url_extract_port': return uri.port === undefined ? null : BigInt(uri.port);
    case 'url_extract_path': return decodeEscapes(uri.path ?? '', false);
    case 'url_extract_query': return decodeEscapes(uri.query ?? '', false);
    case 'url_extract_fragment': return decodeEscapes(uri.fragment ?? '', false);
    case 'url_extract_parameter': {
      if (uri.query === undefined) return null;
      const parameter = textValue(args[1]);
      for (const item of uri.query.split('&')) {
        const separator = item.indexOf('=');
        const key = separator < 0 ? item : item.slice(0, separator);
        if (key === parameter) return separator < 0 ? '' : decodeEscapes(item.slice(separator + 1), true);
      }
      return null;
    }
    default: throw new Error(`Unknown URL function ${name}`);
  }
}

function textValue(value: TrinoValue | undefined): string {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object' && 'kind' in value && value.kind === 'char') {
    return value.value.replace(/ +$/u, '');
  }
  throw new Error('URL function requires a VARCHAR argument');
}

interface ParsedUri {
  readonly scheme?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly path?: string | undefined;
  readonly query?: string | undefined;
  readonly fragment?: string | undefined;
}

const mark = "-_.!~*'()";
const pathCharacters = mark + ':@&=+$,;/';
const uricCharacters = pathCharacters + '?[]';
const authorityCharacters = mark + '$&+,;=:@[]';
const userInfoCharacters = mark + '$&+,;=:';

// URI parsing follows java.net.URI's hierarchical and opaque forms.
function parseUri(input: string): ParsedUri | null {
  const hash = input.indexOf('#');
  const fragment = hash < 0 ? undefined : input.slice(hash + 1);
  let body = hash < 0 ? input : input.slice(0, hash);
  if (fragment !== undefined && !validPart(fragment, uricCharacters)) return null;

  let scheme: string | undefined;
  const colon = body.indexOf(':');
  const firstDelimiter = body.search(/[/?]/u);
  if (colon >= 0 && (firstDelimiter < 0 || colon < firstDelimiter)) {
    scheme = body.slice(0, colon);
    if (!/^[A-Za-z][A-Za-z0-9+.-]*$/u.test(scheme)) return null;
    body = body.slice(colon + 1);
    if (body.length === 0) return null;
    if (!body.startsWith('/')) return validPart(body, uricCharacters) ? { scheme, fragment } : null;
  }

  const question = body.indexOf('?');
  const query = question < 0 ? undefined : body.slice(question + 1);
  if (query !== undefined && !validPart(query, uricCharacters)) return null;
  if (question >= 0) body = body.slice(0, question);

  let host: string | undefined;
  let port: number | undefined;
  if (body.startsWith('//')) {
    const slash = body.indexOf('/', 2);
    const authority = slash < 0 ? body.slice(2) : body.slice(2, slash);
    const path = slash < 0 ? '' : body.slice(slash);
    if (authority.length === 0 && path.length === 0 && query === undefined && fragment === undefined) return null;
    const server = parseAuthority(authority);
    if (server === null) return null;
    ({ host, port } = server);
    body = path;
  }
  if (!validPart(body, pathCharacters)) return null;
  return { scheme, host, port, path: body, query, fragment };
}

function parseAuthority(authority: string): { host?: string; port?: number } | null {
  const open = authority.indexOf('[');
  const close = authority.indexOf(']');
  if (open < 0 && close < 0) {
    if (!validPart(authority, authorityCharacters)) return null;
  } else if (open < 0 || close < open) return null;

  const at = authority.lastIndexOf('@');
  const userInfo = at < 0 ? '' : authority.slice(0, at);
  const server = authority.slice(at + 1);
  if (!validPart(userInfo, userInfoCharacters)) return open < 0 ? {} : null;
  let host: string;
  let suffix: string;
  if (open >= 0) {
    if (server[0] !== '[' || close !== authority.lastIndexOf(']') || close <= at) return null;
    host = server.slice(0, server.indexOf(']') + 1);
    suffix = server.slice(host.length);
    const address = host.slice(1, -1);
    const scope = address.indexOf('%');
    if (!isIpv6Address(scope < 0 ? address : address.slice(0, scope))
      || scope >= 0 && !/^[A-Za-z0-9_.]+$/u.test(address.slice(scope + 1))) return null;
  } else {
    const colon = server.indexOf(':');
    host = colon < 0 ? server : server.slice(0, colon);
    suffix = colon < 0 ? '' : server.slice(colon);
    if (!validHost(host)) return {};
  }
  if (suffix.length === 0 || suffix === ':') return { host };
  if (!/^:\d+$/u.test(suffix)) return open < 0 ? {} : null;
  const port = Number(suffix.slice(1));
  if (port > 2_147_483_647) return open < 0 ? {} : null;
  return { host, port };
}

function isIpv6Address(address: string): boolean {
  // java.net.URI accepts leading zeroes in an embedded IPv4 address.
  const normalized = address.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/u,
    (match, ...octets: string[]) => {
      const values = octets.slice(0, 4).map(Number);
      return values.every((value) => value <= 255) ? values.join('.') : match;
    });
  return isIP(normalized) === 6;
}

function validHost(host: string): boolean {
  if (host.length === 0) return false;
  const labels = host.split('.');
  if (labels.at(-1) === '') labels.pop();
  if (labels.length === 0 || labels.some((label) => !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(label))) {
    return false;
  }
  if (labels.length === 1) return true;
  if (/^[A-Za-z]/u.test(labels.at(-1)!)) return true;
  return !host.endsWith('.') && labels.length === 4
    && labels.every((label) => /^\d+$/u.test(label) && Number(label) <= 255);
}

function validPart(value: string, allowed: string): boolean {
  for (let index = 0; index < value.length;) {
    const point = value.codePointAt(index)!;
    const character = String.fromCodePoint(point);
    if (character === '%') {
      if (!/^[0-9a-f]{2}$/iu.test(value.slice(index + 1, index + 3))) return false;
      index += 3;
    } else {
      if (point <= 0x7f ? !/[A-Za-z0-9]/u.test(character) && !allowed.includes(character)
        : point <= 0x9f || /\p{Z}/u.test(character)) return false;
      index += character.length;
    }
  }
  return true;
}

function decodeEscapes(value: string, plusAsSpace: boolean): string {
  let result = '';
  for (let index = 0; index < value.length;) {
    if (value[index] === '%') {
      const bytes: number[] = [];
      while (value[index] === '%') {
        const hex = value.slice(index + 1, index + 3);
        if (!/^[0-9a-f]{2}$/iu.test(hex)) {
          throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid URL escape');
        }
        bytes.push(parseInt(hex, 16));
        index += 3;
      }
      result += decodeJavaUtf8(Uint8Array.from(bytes));
    } else {
      result += plusAsSpace && value[index] === '+' ? ' ' : value[index];
      index++;
    }
  }
  return result;
}

// Java replaces each malformed UTF-8 sequence with one replacement character.
function decodeJavaUtf8(bytes: Uint8Array): string {
  let result = '';
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index]!;
    if (first < 0x80) {
      result += String.fromCharCode(first);
      index++;
      continue;
    }
    const length = first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3
      : first >= 0xf0 && first <= 0xf4 ? 4 : 0;
    if (length === 0) {
      result += '\ufffd';
      index++;
      continue;
    }
    const second = bytes[index + 1];
    if (second === undefined || second < 0x80 || second > 0xbf
      || first === 0xe0 && second < 0xa0 || first === 0xf0 && second < 0x90
      || first === 0xf4 && second > 0x8f) {
      result += '\ufffd';
      index++;
      continue;
    }
    let consumed = 2;
    while (consumed < length && (bytes[index + consumed] ?? 0) >= 0x80
      && bytes[index + consumed]! <= 0xbf) consumed++;
    if (consumed !== length || first === 0xed && second >= 0xa0) result += '\ufffd';
    else {
      let point = first & (0x7f >> length);
      for (let offset = 1; offset < length; offset++) point = point << 6 | bytes[index + offset]! & 0x3f;
      result += String.fromCodePoint(point);
    }
    index += consumed;
  }
  return result;
}
