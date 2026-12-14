import { deflateSync } from 'fflate';
import { StatuslineConfigSchema, type StatuslineConfig } from '@xsl/config/schema.js';

export const SHARE_CODE_PREFIX = 'xsl1:';

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Browser-safe `xsl1:` share code encoder byte-compatible with `decodeShareCode` in
 * `src/config/transfer.ts` (`StatuslineConfigSchema.parse` -> `JSON.stringify` ->
 * raw DEFLATE level 9 -> unpadded base64url with `xsl1:` prefix).
 */
export function encodeShareCodeBrowser(config: StatuslineConfig): string {
  const validated = StatuslineConfigSchema.parse(config);
  const json = JSON.stringify(validated);
  const utf8 = new TextEncoder().encode(json);
  const compressed = deflateSync(utf8, { level: 9 });
  return `${SHARE_CODE_PREFIX}${bytesToBase64Url(compressed)}`;
}

/**
 * Validate and serialize a `StatuslineConfig` as pretty-printed `settings.json` text.
 */
export function formatSettingsJson(config: StatuslineConfig): string {
  const validated = StatuslineConfigSchema.parse(config);
  return `${JSON.stringify(validated, null, 2)}\n`;
}
