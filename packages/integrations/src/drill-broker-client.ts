import { Sha256 } from '@smithy/core/checksum';
import { HttpRequest } from '@smithy/core/protocols';
import { SignatureV4 } from '@smithy/signature-v4';
import { z } from 'zod';

export interface DrillBrokerClient {
  request(
    action: 'metadata' | 'identity' | 'chunk' | 'report' | 'assessment',
    body: unknown,
  ): Promise<unknown>;
}
type Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
/** Exact IAM-signed private REST origin only. No bearer token, presigned URL or caller-provided identity context. */
export function signedDrillBrokerClient(options: {
  origin: string;
  dispatchId: string;
  region: string;
  credentials: () => Promise<Credentials>;
  signal: AbortSignal;
  fetch?: typeof fetch;
}): DrillBrokerClient {
  const origin = new URL(options.origin);
  z.uuid().parse(options.dispatchId);
  if (
    origin.protocol !== 'https:' ||
    origin.port ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    !new RegExp(
      `^[a-z0-9]{10}\\.execute-api\\.${options.region.replaceAll('.', '\\.')}\\.amazonaws\\.com$`,
    ).test(origin.hostname) ||
    !/^\/[A-Za-z0-9_-]{1,40}$/.test(origin.pathname)
  )
    throw new Error('EXACT_PRIVATE_BROKER_ORIGIN_REQUIRED');
  const signer = new SignatureV4({
    service: 'execute-api',
    region: options.region,
    credentials: options.credentials,
    sha256: Sha256,
  });
  return {
    async request(action, body) {
      const serialized = JSON.stringify(body);
      if (Buffer.byteLength(serialized) > 1048576) throw new Error('BROKER_REQUEST_LIMIT');
      const path = `${origin.pathname}/drills/${options.dispatchId}/${action}`;
      const signed = await signer.sign(
        new HttpRequest({
          protocol: 'https:',
          hostname: origin.hostname,
          method: 'POST',
          path,
          headers: { host: origin.hostname, 'content-type': 'application/json' },
          body: serialized,
        }),
      );
      const response = await (options.fetch ?? fetch)(origin.origin + path, {
        method: 'POST',
        headers: signed.headers,
        body: serialized,
        redirect: 'error',
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(20000)]),
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new Error('BROKER_REQUEST_DENIED_OR_UNAVAILABLE');
      }
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > 2 * 1024 * 1024) throw new Error('BROKER_RESPONSE_LIMIT');
          chunks.push(part.value);
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    },
  };
}
