// Transport validation only. Existing server-side flow consumption, PKCE,
// signed ID-token validation and identity-assurance checks remain mandatory.
export interface FormPostOidcConfiguration {
  issuer: string;
  redirectUri: string;
  webOrigin: string;
  local: boolean;
}
export type OidcFormPostErrorCode =
  | 'OIDC_FORM_POST_CONFIG'
  | 'OIDC_FORM_POST_METHOD'
  | 'OIDC_FORM_POST_URL'
  | 'OIDC_FORM_POST_ORIGIN'
  | 'OIDC_FORM_POST_TYPE'
  | 'OIDC_FORM_POST_SIZE'
  | 'OIDC_FORM_POST_ENCODING'
  | 'OIDC_FORM_POST_FIELDS'
  | 'OIDC_FORM_POST_ISSUER';
export class OidcFormPostError extends Error {
  readonly code: OidcFormPostErrorCode;
  constructor(code: OidcFormPostErrorCode) {
    super(code);
    this.code = code;
    this.name = 'OidcFormPostError';
  }
}
export const OIDC_FORM_POST_MAX_BYTES = 8192;
const fields = new Set(['state', 'code', 'iss', 'session_state', 'error', 'error_description', 'error_uri']);
function configuration(config: FormPostOidcConfiguration) {
  if (typeof config.local !== 'boolean') throw new OidcFormPostError('OIDC_FORM_POST_CONFIG');
  let issuer: URL, redirect: URL, web: URL;
  try {
    issuer = new URL(config.issuer);
    redirect = new URL(config.redirectUri);
    web = new URL(config.webOrigin);
  } catch {
    throw new OidcFormPostError('OIDC_FORM_POST_CONFIG');
  }
  if (
    [issuer, redirect, web].some((value) => value.username || value.password || value.search || value.hash) ||
    config.webOrigin !== web.origin ||
    redirect.pathname !== '/auth/callback' ||
    config.issuer !== issuer.href.replace(/\/$/u, '') ||
    config.issuer.endsWith('/')
  ) {
    throw new OidcFormPostError('OIDC_FORM_POST_CONFIG');
  }
  if (config.local) {
    // HTTP is confined to the explicitly selected local fixture, with one host.
    // Cookie SameSite is site/host based, not port based; mixed localhost/127.0.0.1
    // fixtures must be corrected rather than weakening the origin check.
    if (
      ![issuer, redirect, web].every(
        (value) =>
          value.protocol === 'http:' &&
          ['127.0.0.1', 'localhost', '[::1]'].includes(value.hostname) &&
          value.hostname === web.hostname,
      )
    ) {
      throw new OidcFormPostError('OIDC_FORM_POST_CONFIG');
    }
  } else if (
    ![issuer, redirect, web].every((value) => value.protocol === 'https:') ||
    redirect.origin !== web.origin
  ) {
    throw new OidcFormPostError('OIDC_FORM_POST_CONFIG');
  }
  return { issuer, redirect, web };
}
export function oidcFormPostFlowCookie(config: FormPostOidcConfiguration) {
  configuration(config);
  return {
    name: config.local ? 'eb_oidc_post_local' : '__Host-eb_oidc_post',
    options: {
      httpOnly: true,
      secure: !config.local,
      sameSite: config.local ? ('lax' as const) : ('none' as const),
      path: '/',
      maxAge: 600,
    },
  };
}
export function validateOidcFormPostTransport(
  input: {
    method: string;
    url: string;
    origin: unknown;
    contentType: unknown;
  },
  config: FormPostOidcConfiguration,
): void {
  const parsed = configuration(config);
  if (input.method !== 'POST') throw new OidcFormPostError('OIDC_FORM_POST_METHOD');
  if (input.url !== parsed.redirect.pathname) throw new OidcFormPostError('OIDC_FORM_POST_URL');
  if (typeof input.origin !== 'string' || input.origin !== parsed.issuer.origin) {
    throw new OidcFormPostError('OIDC_FORM_POST_ORIGIN');
  }
  if (
    typeof input.contentType !== 'string' ||
    !/^application\/x-www-form-urlencoded(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/u.test(
      input.contentType.toLowerCase(),
    )
  ) {
    throw new OidcFormPostError('OIDC_FORM_POST_TYPE');
  }
}
function decode(value: string): string {
  try {
    const result = decodeURIComponent(value.replace(/\+/gu, ' '));
    if ([...result].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))
      throw new Error('CONTROL');
    return result;
  } catch {
    throw new OidcFormPostError('OIDC_FORM_POST_ENCODING');
  }
}
function opaque(value: string | undefined, maximum: number): value is string {
  return value !== undefined && value.length > 0 && value.length <= maximum && /^[\x21-\x7e]+$/u.test(value);
}
export type OidcFormPostResponse =
  | { kind: 'code'; state: string; code: string }
  | { kind: 'denied'; state: string; error: 'OIDC_PROVIDER_DENIED' };
export function parseOidcFormPost(
  input: {
    method: string;
    url: string;
    origin: unknown;
    contentType: unknown;
    body: Uint8Array;
  },
  config: FormPostOidcConfiguration,
): OidcFormPostResponse {
  validateOidcFormPostTransport(input, config);
  if (
    !(input.body instanceof Uint8Array) ||
    input.body.byteLength === 0 ||
    input.body.byteLength > OIDC_FORM_POST_MAX_BYTES
  ) {
    throw new OidcFormPostError('OIDC_FORM_POST_SIZE');
  }
  let body: string;
  try {
    // No BOM normalization or replacement-character recovery.
    if (input.body[0] === 0xef && input.body[1] === 0xbb && input.body[2] === 0xbf) throw new Error('BOM');
    body = new TextDecoder('utf-8', { fatal: true }).decode(input.body);
  } catch {
    throw new OidcFormPostError('OIDC_FORM_POST_ENCODING');
  }
  const parts = body.split('&');
  if (parts.length > fields.size) throw new OidcFormPostError('OIDC_FORM_POST_FIELDS');
  const values = new Map<string, string>();
  for (const part of parts) {
    const separator = part.indexOf('=');
    if (separator <= 0) throw new OidcFormPostError('OIDC_FORM_POST_FIELDS');
    const key = decode(part.slice(0, separator));
    const value = decode(part.slice(separator + 1));
    if (!fields.has(key) || values.has(key)) throw new OidcFormPostError('OIDC_FORM_POST_FIELDS');
    values.set(key, value);
  }
  const state = values.get('state');
  if (!opaque(state, 512)) throw new OidcFormPostError('OIDC_FORM_POST_FIELDS');
  if (values.has('iss') && values.get('iss') !== config.issuer)
    throw new OidcFormPostError('OIDC_FORM_POST_ISSUER');
  if (values.has('session_state') && !opaque(values.get('session_state'), 512)) {
    throw new OidcFormPostError('OIDC_FORM_POST_FIELDS');
  }
  if (values.has('error')) {
    if (!opaque(values.get('error'), 128) || values.has('code')) {
      throw new OidcFormPostError('OIDC_FORM_POST_FIELDS');
    }
    // Never reflect or log provider descriptions/URIs. The caller must still
    // consume and validate the browser-bound state before clearing a denial.
    return { kind: 'denied', state, error: 'OIDC_PROVIDER_DENIED' };
  }
  const code = values.get('code');
  if (values.has('error_description') || values.has('error_uri') || !opaque(code, 4096)) {
    throw new OidcFormPostError('OIDC_FORM_POST_FIELDS');
  }
  return { kind: 'code', state, code };
}
