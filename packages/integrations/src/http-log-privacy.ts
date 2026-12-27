/**
 * Small, positive-allowlist projections for operational HTTP logs.
 * Supply registered application route templates, never observed request paths.
 * These do not sanitize arbitrary logger arguments, message strings, child
 * bindings, traces, reverse-proxy logs or provider logs. Integration must audit
 * those separately, keep automatic request logging disabled, and test canaries.
 */
const safeCodes = Object.freeze({
  OIDC_FORM_POST_CONFIG: 'AUTH_TRANSPORT',
  OIDC_FORM_POST_METHOD: 'AUTH_TRANSPORT',
  OIDC_FORM_POST_URL: 'AUTH_TRANSPORT',
  OIDC_FORM_POST_ORIGIN: 'AUTH_TRANSPORT',
  OIDC_FORM_POST_TYPE: 'AUTH_TRANSPORT',
  OIDC_FORM_POST_SIZE: 'AUTH_TRANSPORT',
  OIDC_FORM_POST_ENCODING: 'AUTH_TRANSPORT',
  OIDC_FORM_POST_FIELDS: 'AUTH_TRANSPORT',
  OIDC_FORM_POST_ISSUER: 'AUTH_TRANSPORT',
  OIDC_PROVIDER_DENIED: 'AUTH_TRANSPORT',
  ERR_JWT_EXPIRED: 'AUTH_TOKEN',
  ERR_JWT_CLAIM_VALIDATION_FAILED: 'AUTH_TOKEN',
  ERR_JWS_SIGNATURE_VERIFICATION_FAILED: 'AUTH_TOKEN',
  FST_ERR_VALIDATION: 'INPUT',
  FST_ERR_CTP_INVALID_MEDIA_TYPE: 'INPUT',
  FST_ERR_CTP_BODY_TOO_LARGE: 'INPUT',
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: 'INPUT',
  ECONNREFUSED: 'DEPENDENCY',
  ECONNRESET: 'DEPENDENCY',
  ETIMEDOUT: 'DEPENDENCY',
  '23505': 'DATABASE_CONFLICT',
  '40001': 'DATABASE_RETRY',
  '40P01': 'DATABASE_RETRY',
} as const);
type SafeCode = keyof typeof safeCodes;
export interface SafeRequestLog {
  method: string;
  route: string;
}
export interface SafeResponseLog {
  statusCode: number | null;
}
export interface SafeErrorLog extends SafeResponseLog {
  category: (typeof safeCodes)[SafeCode] | 'UNCLASSIFIED';
  code: SafeCode | 'UNCLASSIFIED';
}
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** Do not coerce arbitrary objects, call accessors, or traverse prototypes. */
function ownData(input: unknown, key: string): unknown {
  if ((typeof input !== 'object' && typeof input !== 'function') || input === null) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch {
    // Revoked proxies and hostile descriptor traps cannot break logging.
    return undefined;
  }
}
function status(input: unknown, minimum: number): number | null {
  return typeof input === 'number' && Number.isInteger(input) && input >= minimum && input <= 599
    ? input
    : null;
}
function routeTemplateValid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 512 &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !/[\s?#%\\]/u.test(value) &&
    ![...value].some(
      (character) =>
        character.charCodeAt(0) < 32 || (character.charCodeAt(0) >= 127 && character.charCodeAt(0) <= 159),
    )
  );
}
export function createHttpLogPrivacy(registeredRouteTemplates: readonly string[]) {
  // A programming/configuration error is distinct from a serializer failure.
  // Only fixed diagnostic text is emitted even when registry input is invalid.
  if (!Array.isArray(registeredRouteTemplates) || registeredRouteTemplates.length > 4096) {
    throw new Error('HTTP_LOG_ROUTE_POLICY_INVALID');
  }
  const routes = new Set<string>();
  for (const route of registeredRouteTemplates) {
    if (!routeTemplateValid(route)) throw new Error('HTTP_LOG_ROUTE_POLICY_INVALID');
    routes.add(route);
  }
  return Object.freeze({
    request(input: unknown): SafeRequestLog {
      const method = ownData(input, 'method');
      const route = ownData(input, 'routeTemplate');
      return {
        method: typeof method === 'string' && method.length <= 7 && methods.has(method) ? method : 'UNKNOWN',
        route: typeof route === 'string' && route.length <= 512 && routes.has(route) ? route : 'UNMATCHED',
      };
    },
    response(input: unknown): SafeResponseLog {
      return { statusCode: status(ownData(input, 'statusCode'), 100) };
    },
    error(input: unknown): SafeErrorLog {
      const candidate = ownData(input, 'code');
      const code =
        typeof candidate === 'string' && candidate.length <= 64 && Object.hasOwn(safeCodes, candidate)
          ? (candidate as SafeCode)
          : 'UNCLASSIFIED';
      return {
        category: code === 'UNCLASSIFIED' ? 'UNCLASSIFIED' : safeCodes[code],
        code,
        statusCode: status(ownData(input, 'statusCode'), 400),
      };
    },
  });
}
