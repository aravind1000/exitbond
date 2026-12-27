/** Enables exact-origin form POST checks without exposing IdP paths or query parameters. */
export const OIDC_PROVIDER_REFERRER_POLICY = 'strict-origin';

export function formPostProviderHeaders(input: unknown): Record<string, string> {
  if (input === undefined) input = {};
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('OIDC_PROVIDER_HEADERS_INVALID');
  const result: Record<string, string> = {};
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(input))) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9]{0,127}$/.test(name) ||
      !Object.hasOwn(descriptor, 'value') ||
      typeof descriptor.value !== 'string' ||
      descriptor.value.length > 16384 ||
      [...descriptor.value].some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      )
    )
      throw new Error('OIDC_PROVIDER_HEADERS_INVALID');
    result[name] = descriptor.value;
  }
  return { ...result, referrerPolicy: OIDC_PROVIDER_REFERRER_POLICY };
}
