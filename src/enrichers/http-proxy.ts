import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Default maximum HTTP response body size (1 MiB). */
export const DEFAULT_MAX_HTTP_RESPONSE_BYTES = 1_048_576;

export type HttpProxyFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface FetchWithProxyOptions {
  /** HTTP request method (default `'GET'`). */
  method?: string;
  /** Maximum response body size in bytes (default 1 MiB = 1_048_576). */
  maxResponseBytes?: number;
  /**
   * Pre-captured macOS `scutil --proxy` output.
   * When provided, `scutil` is not executed: a non-empty value is parsed directly,
   * while an empty string disables system proxy lookup.
   */
  systemProxyRaw?: string;
  /** Whether to query macOS `scutil --proxy` when no env proxy matches (default `true`). */
  useSystemProxy?: boolean;
  /** Redirect behavior for direct `fetch` fallback (default `'error'`). */
  redirect?: RequestInit['redirect'];
  /** Optional direct `fetch` implementation used when no proxy applies. */
  directFetch?: HttpProxyFetchFn;
  /** Optional external `AbortSignal` to cancel the request and clean up handles. */
  signal?: AbortSignal;
  /** Optional custom CA certificate(s) for TLS verification over proxy tunnels. */
  tlsCa?: tls.ConnectionOptions['ca'];
}

function makeTimeoutError(): Error {
  const err = new Error('The operation was aborted due to timeout');
  err.name = 'TimeoutError';
  return err;
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(
    typeof reason === 'string' && reason.length > 0 ? reason : 'The operation was aborted',
  );
  err.name = 'AbortError';
  return err;
}

function normalizeMaxBytes(maxBytes: number | undefined): number {
  if (maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes >= 0) {
    return maxBytes;
  }
  return DEFAULT_MAX_HTTP_RESPONSE_BYTES;
}

function stripHostBrackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '');
}

function resolveTlsServername(hostname: string): string | undefined {
  const clean = stripHostBrackets(hostname);
  // RFC 6066 forbids IP literals in TLS SNI (`servername` emits Node warnings if given an IP).
  return net.isIP(clean) === 0 ? clean : undefined;
}

function isNullBodyHttpStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

function toFetchHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        try {
          headers.append(key, item);
        } catch {
          // ignore malformed header value
        }
      }
    } else {
      try {
        headers.append(key, value);
      } catch {
        // ignore malformed header value
      }
    }
  }
  return headers;
}

function normalizeProxyCandidate(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (
      parsed.hostname &&
      (parsed.protocol === 'http:' ||
        parsed.protocol === 'https:' ||
        parsed.protocol === 'socks5:' ||
        parsed.protocol === 'socks5h:')
    ) {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function getNoProxyEnv(env: NodeJS.ProcessEnv): string | undefined {
  const upper = env.NO_PROXY?.trim();
  if (upper) {
    return upper;
  }
  const lower = env.no_proxy?.trim();
  return lower || undefined;
}

function hostMatchesExceptionPattern(hostname: string, port: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) {
    return false;
  }
  if (pattern === '*') {
    return true;
  }

  let patternHost = pattern;
  let patternPort: string | undefined;
  if (pattern.startsWith('[')) {
    const closeIdx = pattern.indexOf(']');
    if (closeIdx > 0) {
      patternHost = pattern.slice(1, closeIdx);
      if (pattern[closeIdx + 1] === ':') {
        patternPort = pattern.slice(closeIdx + 2);
      }
    }
  } else {
    const colonIdx = pattern.lastIndexOf(':');
    if (colonIdx > 0 && pattern.indexOf(':') === colonIdx) {
      patternHost = pattern.slice(0, colonIdx);
      patternPort = pattern.slice(colonIdx + 1);
    }
  }

  if (patternPort && patternPort !== port) {
    return false;
  }

  if (patternHost === '*') {
    return true;
  }

  // Handle wildcard prefix (`*.example.com` or `*.example.com:443`) as suffix match
  if (patternHost.startsWith('*.')) {
    patternHost = patternHost.slice(1); // `.example.com`
  }

  const normalizedHost = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  if (patternHost.endsWith('.') && patternHost.length > 1) {
    patternHost = patternHost.slice(0, -1);
  }

  if (patternHost.startsWith('.')) {
    const bare = patternHost.slice(1);
    if (!bare) {
      return false;
    }
    return normalizedHost === bare || normalizedHost.endsWith(patternHost);
  }

  if (!patternHost) {
    return false;
  }

  return normalizedHost === patternHost || normalizedHost.endsWith(`.${patternHost}`);
}

/**
 * Determine whether `target` matches any entry in a comma-separated `NO_PROXY` / `no_proxy` list.
 * Supports case-insensitive host, domain suffix, `.domain`, `*.domain`, `*`, IPv6 `[::1]`, and `:port`.
 */
export function isTargetExcludedByNoProxy(target: URL, noProxyRaw: string | undefined): boolean {
  if (!noProxyRaw) {
    return false;
  }
  const hostname = stripHostBrackets(target.hostname).toLowerCase();
  const port = target.port || (target.protocol === 'https:' ? '443' : '80');
  const entries = noProxyRaw.split(',');
  for (const entry of entries) {
    if (hostMatchesExceptionPattern(hostname, port, entry)) {
      return true;
    }
  }
  return false;
}

/**
 * Parse macOS `scutil --proxy` output and resolve the applicable proxy URL for `target`,
 * honoring `ExceptionsList` and `ExcludeSimpleHostnames`.
 */
export function parseMacOsScutilProxy(rawOutput: string, target: URL): string | null {
  const lines = rawOutput.split(/\r?\n/);
  const kv = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;

  for (const line of lines) {
    if (inExceptions) {
      if (line.includes('}')) {
        inExceptions = false;
        continue;
      }
      const excMatch = /^\s*\d+\s*:\s*(.+?)\s*$/.exec(line);
      if (excMatch?.[1]) {
        exceptions.push(excMatch[1]);
      }
      continue;
    }

    if (/^\s*ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      if (!line.includes('}')) {
        inExceptions = true;
      }
      continue;
    }

    const match = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (match?.[1] && match[2]) {
      kv.set(match[1], match[2]);
    }
  }

  const hostname = stripHostBrackets(target.hostname).toLowerCase();
  const port = target.port || (target.protocol === 'https:' ? '443' : '80');

  if (
    kv.get('ExcludeSimpleHostnames') === '1' &&
    !hostname.includes('.') &&
    !hostname.includes(':')
  ) {
    return null;
  }

  for (const exc of exceptions) {
    if (hostMatchesExceptionPattern(hostname, port, exc)) {
      return null;
    }
  }

  const formatHostPort = (scheme: string, hostKey: string, portKey: string): string | null => {
    const host = kv.get(hostKey)?.trim();
    const p = kv.get(portKey)?.trim();
    if (!host || !p) {
      return null;
    }
    const safeHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return normalizeProxyCandidate(`${scheme}://${safeHost}:${p}`);
  };

  if (target.protocol === 'https:') {
    if (kv.get('HTTPSEnable') === '1') {
      const httpsProxy = formatHostPort('http', 'HTTPSProxy', 'HTTPSPort');
      if (httpsProxy) return httpsProxy;
    }
    if (kv.get('HTTPEnable') === '1') {
      const httpProxy = formatHostPort('http', 'HTTPProxy', 'HTTPPort');
      if (httpProxy) return httpProxy;
    }
  } else if (kv.get('HTTPEnable') === '1') {
    const httpProxy = formatHostPort('http', 'HTTPProxy', 'HTTPPort');
    if (httpProxy) return httpProxy;
  }

  if (kv.get('SOCKSEnable') === '1') {
    const socksProxy = formatHostPort('socks5h', 'SOCKSProxy', 'SOCKSPort');
    if (socksProxy) return socksProxy;
  }

  return null;
}

/**
 * Resolve an HTTP/HTTPS/SOCKS5 proxy URL for `targetUrl` from standard environment
 * variables (`HTTPS_PROXY`/`https_proxy`, `HTTP_PROXY`/`http_proxy`, `ALL_PROXY`/`all_proxy`,
 * `NO_PROXY`/`no_proxy`) or an optional macOS `scutil --proxy` snapshot.
 */
export function resolveProxyUrlForTarget(
  targetUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  systemProxyRaw?: string,
): string | null {
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return null;
  }

  const noProxy = getNoProxyEnv(env);
  if (isTargetExcludedByNoProxy(target, noProxy)) {
    return null;
  }

  const candidates =
    target.protocol === 'https:'
      ? [env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy]
      : [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy];

  for (const candidate of candidates) {
    const normalized = normalizeProxyCandidate(candidate);
    if (normalized) {
      return normalized;
    }
  }

  if (systemProxyRaw) {
    return parseMacOsScutilProxy(systemProxyRaw, target);
  }

  return null;
}

async function readMacOsSystemProxyRaw(timeoutMs: number): Promise<string | undefined> {
  if (process.platform !== 'darwin') {
    return undefined;
  }
  try {
    const { stdout } = await execFileAsync('scutil', ['--proxy'], {
      timeout: Math.min(500, Math.max(100, timeoutMs)),
      maxBuffer: 64 * 1024,
    });
    return stdout;
  } catch {
    return undefined;
  }
}

function buildProxyAuthHeader(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) {
    return undefined;
  }
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function readSocketBytes(socket: net.Socket, count: number): Promise<Buffer> {
  if (count <= 0) {
    return Promise.resolve(Buffer.alloc(0));
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    const cleanup = (): void => {
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('end', onEnd);
    };

    const tryRead = (): boolean => {
      while (total < count) {
        const remaining = count - total;
        const exact = socket.read(remaining) as Buffer | null;
        if (exact !== null) {
          chunks.push(exact);
          total += exact.length;
          continue;
        }
        const avail = socket.read() as Buffer | null;
        if (avail === null) {
          return false;
        }
        if (avail.length > remaining) {
          chunks.push(avail.subarray(0, remaining));
          socket.unshift(avail.subarray(remaining));
          total = count;
          return true;
        }
        chunks.push(avail);
        total += avail.length;
      }
      return total >= count;
    };

    const onReadable = (): void => {
      if (tryRead()) {
        cleanup();
        resolve(Buffer.concat(chunks, count));
      }
    };

    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };

    const onClose = (): void => {
      cleanup();
      reject(new Error('Proxy socket closed unexpectedly'));
    };

    const onEnd = (): void => {
      if (tryRead()) {
        cleanup();
        resolve(Buffer.concat(chunks, count));
        return;
      }
      cleanup();
      reject(new Error('Proxy socket ended unexpectedly'));
    };

    socket.on('readable', onReadable);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.once('end', onEnd);
    // Drain any bytes already sitting in the socket's internal buffer (e.g. from a single-packet reply).
    onReadable();
  });
}

async function openSocks5Tunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  options?: { onSocket?: (socket: net.Socket) => void; isAborted?: () => boolean },
): Promise<net.Socket> {
  const proxyHost = stripHostBrackets(proxy.hostname);
  const proxyPort = Number(proxy.port) || 1080;
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect({ host: proxyHost, port: proxyPort });
    options?.onSocket?.(s);
    if (options?.isAborted?.()) {
      s.destroy();
      reject(makeTimeoutError());
      return;
    }
    const onConnect = (): void => {
      s.off('error', onError);
      s.off('close', onClose);
      resolve(s);
    };
    const onError = (err: Error): void => {
      s.off('connect', onConnect);
      s.off('close', onClose);
      reject(err);
    };
    const onClose = (): void => {
      s.off('connect', onConnect);
      s.off('error', onError);
      reject(new Error('SOCKS5 proxy connection closed before handshake'));
    };
    s.once('connect', onConnect);
    s.once('error', onError);
    s.once('close', onClose);
  });

  try {
    const hasAuth = Boolean(proxy.username || proxy.password);
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greetingResp = await readSocketBytes(socket, 2);
    if (greetingResp[0] !== 0x05 || greetingResp[1] === 0xff) {
      throw new Error('SOCKS5 handshake rejected');
    }

    const chosenMethod = greetingResp[1];
    if (chosenMethod !== 0x00 && !(chosenMethod === 0x02 && hasAuth)) {
      throw new Error(`SOCKS5 unsupported auth method (${chosenMethod})`);
    }

    if (chosenMethod === 0x02) {
      const userBuf = Buffer.from(decodeURIComponent(proxy.username), 'utf8');
      const passBuf = Buffer.from(decodeURIComponent(proxy.password), 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error('SOCKS5 credentials too long');
      }
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, userBuf.length]),
          userBuf,
          Buffer.from([passBuf.length]),
          passBuf,
        ]),
      );
      const authResp = await readSocketBytes(socket, 2);
      if (authResp[0] !== 0x01 || authResp[1] !== 0x00) {
        throw new Error('SOCKS5 authentication failed');
      }
    }

    const cleanTargetHost = stripHostBrackets(targetHost);
    const hostBuf = Buffer.from(cleanTargetHost, 'utf8');
    if (hostBuf.length > 255) {
      throw new Error('Target hostname too long for SOCKS5');
    }
    const reqBuf = Buffer.alloc(7 + hostBuf.length);
    reqBuf[0] = 0x05; // VER
    reqBuf[1] = 0x01; // CMD CONNECT
    reqBuf[2] = 0x00; // RSV
    reqBuf[3] = 0x03; // ATYP DOMAINNAME
    reqBuf[4] = hostBuf.length;
    hostBuf.copy(reqBuf, 5);
    reqBuf.writeUInt16BE(targetPort, 5 + hostBuf.length);
    socket.write(reqBuf);

    const head = await readSocketBytes(socket, 4);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new Error(`SOCKS5 connect failed (${head[1]})`);
    }

    const atyp = head[3];
    if (atyp === 0x01) {
      await readSocketBytes(socket, 6); // IPv4 (4) + port (2)
    } else if (atyp === 0x03) {
      const lenBuf = await readSocketBytes(socket, 1);
      await readSocketBytes(socket, lenBuf[0]! + 2);
    } else if (atyp === 0x04) {
      await readSocketBytes(socket, 18); // IPv6 (16) + port (2)
    } else {
      throw new Error('SOCKS5 unexpected address type');
    }

    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

function sendHttpRequestOverSocket(
  socket: net.Socket | tls.TLSSocket,
  target: URL,
  headers: Record<string, string>,
  method: string,
  maxResponseBytes: number,
  activeReqs?: Set<http.ClientRequest>,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const tunnelAgent = new http.Agent({ keepAlive: false });
    tunnelAgent.createConnection = () => socket;

    let settled = false;
    const fail = (err: Error, req: http.ClientRequest): void => {
      if (settled) {
        return;
      }
      settled = true;
      activeReqs?.delete(req);
      tunnelAgent.destroy();
      socket.destroy();
      reject(err);
    };

    const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
    const req = http.request(
      {
        method,
        hostname: stripHostBrackets(target.hostname),
        port,
        path: `${target.pathname}${target.search}`,
        agent: tunnelAgent,
        headers: {
          Host: target.host,
          Connection: 'close',
          ...headers,
        },
      },
      (res) => {
        const declaredLen = res.headers['content-length'];
        if (typeof declaredLen === 'string') {
          const parsedLen = Number.parseInt(declaredLen, 10);
          if (Number.isFinite(parsedLen) && parsedLen > maxResponseBytes) {
            req.destroy();
            fail(new Error('Response body exceeded safety limit'), req);
            return;
          }
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          if (settled) {
            return;
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          totalBytes += buf.length;
          if (totalBytes > maxResponseBytes) {
            req.destroy();
            fail(new Error('Response body exceeded safety limit'), req);
            return;
          }
          chunks.push(buf);
        });

        res.once('end', () => {
          if (settled) {
            return;
          }
          settled = true;
          activeReqs?.delete(req);
          tunnelAgent.destroy();
          socket.destroy();
          const status = res.statusCode ?? 500;
          const bodyBytes = Buffer.concat(chunks, totalBytes);
          resolve(
            new Response(isNullBodyHttpStatus(status) ? null : new Uint8Array(bodyBytes), {
              status,
              headers: toFetchHeaders(res.headers),
            }),
          );
        });

        res.once('error', (err) => {
          fail(err, req);
        });
      },
    );

    activeReqs?.add(req);
    req.once('error', (err) => {
      fail(err, req);
    });
    req.end();
  });
}

function combineAbortSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([a, b]);
  }
  const controller = new AbortController();
  const forward = (src: AbortSignal): void => {
    if (!controller.signal.aborted) {
      controller.abort(src.reason);
    }
  };
  if (a.aborted) {
    forward(a);
    return controller.signal;
  }
  if (b.aborted) {
    forward(b);
    return controller.signal;
  }
  const onA = (): void => {
    b.removeEventListener('abort', onB);
    forward(a);
  };
  const onB = (): void => {
    a.removeEventListener('abort', onA);
    forward(b);
  };
  a.addEventListener('abort', onA, { once: true });
  b.addEventListener('abort', onB, { once: true });
  return controller.signal;
}

async function fetchViaProxy(
  targetUrl: string,
  headers: Record<string, string>,
  proxyUrlStr: string,
  timeoutMs: number,
  options?: FetchWithProxyOptions,
): Promise<Response> {
  const externalSignal = options?.signal;
  if (externalSignal?.aborted) {
    throw makeAbortError(externalSignal.reason);
  }

  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrlStr);
  const proxyHost = stripHostBrackets(proxy.hostname);
  const targetPort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  const proxyAuth = buildProxyAuthHeader(proxy);
  const method = options?.method ?? 'GET';
  const maxResponseBytes = normalizeMaxBytes(options?.maxResponseBytes);
  const tlsCa = options?.tlsCa;

  const activeSockets = new Set<net.Socket | tls.TLSSocket>();
  const activeReqs = new Set<http.ClientRequest>();
  let aborted = false;

  const cleanupHandles = (): void => {
    aborted = true;
    for (const req of activeReqs) {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }
    for (const sock of activeSockets) {
      try {
        sock.on('error', () => {});
        sock.destroy();
      } catch {
        // ignore
      }
    }
    activeReqs.clear();
    activeSockets.clear();
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      cleanupHandles();
      reject(makeTimeoutError());
    }, timeoutMs);
    timer.unref?.();

    if (externalSignal) {
      onExternalAbort = (): void => {
        cleanupHandles();
        reject(makeAbortError(externalSignal.reason));
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  });

  const workPromise = (async (): Promise<Response> => {
    if (proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:') {
      const rawSocket = await openSocks5Tunnel(proxy, target.hostname, targetPort, {
        onSocket: (s) => activeSockets.add(s),
        isAborted: () => aborted,
      });
      if (aborted) {
        rawSocket.destroy();
        throw externalSignal?.aborted ? makeAbortError(externalSignal.reason) : makeTimeoutError();
      }
      const servername = resolveTlsServername(target.hostname);
      const transportSocket: net.Socket | tls.TLSSocket =
        target.protocol === 'https:'
          ? tls.connect({
              socket: rawSocket,
              ...(servername ? { servername } : {}),
              ...(tlsCa !== undefined ? { ca: tlsCa } : {}),
            })
          : rawSocket;
      activeSockets.add(transportSocket);
      return sendHttpRequestOverSocket(
        transportSocket,
        target,
        headers,
        method,
        maxResponseBytes,
        activeReqs,
      );
    }

    // Direct HTTP proxy request for plain `http:` target URLs
    if (target.protocol === 'http:') {
      return new Promise<Response>((resolve, reject) => {
        const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
        const mod = proxy.protocol === 'https:' ? https : http;
        const reqHeaders: Record<string, string> = {
          Host: target.host,
          Connection: 'close',
          ...headers,
        };
        if (proxyAuth) {
          reqHeaders['Proxy-Authorization'] = proxyAuth;
        }
        let settled = false;
        const fail = (err: Error, req: http.ClientRequest): void => {
          if (settled) {
            return;
          }
          settled = true;
          activeReqs.delete(req);
          reject(err);
        };
        const req = mod.request(
          {
            method,
            host: proxyHost,
            port: proxyPort,
            path: target.toString(),
            agent: false,
            headers: reqHeaders,
            ...(proxy.protocol === 'https:' && tlsCa !== undefined ? { ca: tlsCa } : {}),
          },
          (res) => {
            const declaredLen = res.headers['content-length'];
            if (typeof declaredLen === 'string') {
              const parsedLen = Number.parseInt(declaredLen, 10);
              if (Number.isFinite(parsedLen) && parsedLen > maxResponseBytes) {
                req.destroy();
                fail(new Error('Response body exceeded safety limit'), req);
                return;
              }
            }

            const chunks: Buffer[] = [];
            let totalBytes = 0;
            res.on('data', (chunk: Buffer | string) => {
              if (settled) {
                return;
              }
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
              totalBytes += buf.length;
              if (totalBytes > maxResponseBytes) {
                req.destroy();
                fail(new Error('Response body exceeded safety limit'), req);
                return;
              }
              chunks.push(buf);
            });
            res.once('end', () => {
              if (settled) {
                return;
              }
              settled = true;
              activeReqs.delete(req);
              const status = res.statusCode ?? 500;
              const bodyBytes = Buffer.concat(chunks, totalBytes);
              resolve(
                new Response(isNullBodyHttpStatus(status) ? null : new Uint8Array(bodyBytes), {
                  status,
                  headers: toFetchHeaders(res.headers),
                }),
              );
            });
            res.once('error', (err) => {
              fail(err, req);
            });
          },
        );
        activeReqs.add(req);
        req.once('error', (err) => {
          fail(err, req);
        });
        req.end();
      });
    }

    // HTTP/HTTPS CONNECT tunnel for `https:` target URLs
    const tunnelSocket = await new Promise<net.Socket>((resolve, reject) => {
      const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
      const mod = proxy.protocol === 'https:' ? https : http;
      const authority = `${target.hostname}:${targetPort}`;
      const connectHeaders: Record<string, string> = {
        Host: authority,
      };
      if (proxyAuth) {
        connectHeaders['Proxy-Authorization'] = proxyAuth;
      }

      let settled = false;
      const failConnect = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        activeReqs.delete(connectReq);
        reject(err);
      };

      const connectReq = mod.request({
        method: 'CONNECT',
        host: proxyHost,
        port: proxyPort,
        path: authority,
        agent: false,
        headers: connectHeaders,
        ...(proxy.protocol === 'https:' && tlsCa !== undefined ? { ca: tlsCa } : {}),
      });
      activeReqs.add(connectReq);

      connectReq.once('connect', (res, socket, head) => {
        if (settled) {
          socket.destroy();
          return;
        }
        settled = true;
        activeReqs.delete(connectReq);
        if (aborted) {
          socket.destroy();
          reject(
            externalSignal?.aborted ? makeAbortError(externalSignal.reason) : makeTimeoutError(),
          );
          return;
        }
        if (res.statusCode !== 200) {
          socket.destroy();
          reject(new Error(`Proxy CONNECT rejected (${res.statusCode ?? 0})`));
          return;
        }
        if (head.length > 0) {
          socket.unshift(head);
        }
        activeSockets.add(socket);
        resolve(socket);
      });

      connectReq.once('error', (err) => {
        failConnect(err);
      });

      connectReq.once('close', () => {
        failConnect(new Error('Proxy CONNECT connection closed before tunnel established'));
      });

      connectReq.end();
    });

    if (aborted) {
      tunnelSocket.destroy();
      throw externalSignal?.aborted ? makeAbortError(externalSignal.reason) : makeTimeoutError();
    }
    const servername = resolveTlsServername(target.hostname);
    const tlsSocket = tls.connect({
      socket: tunnelSocket,
      ...(servername ? { servername } : {}),
      ...(tlsCa !== undefined ? { ca: tlsCa } : {}),
    });
    activeSockets.add(tlsSocket);
    return sendHttpRequestOverSocket(
      tlsSocket,
      target,
      headers,
      method,
      maxResponseBytes,
      activeReqs,
    );
  })();

  try {
    return await Promise.race([workPromise, abortPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    cleanupHandles();
  }
}

/**
 * Fetch `targetUrl` with automatic proxy resolution (`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`/
 * `NO_PROXY` and macOS `scutil --proxy`), HTTP CONNECT & SOCKS5/SOCKS5H tunneling, bounded
 * response body size, socket/request cleanup on timeout or abort, and direct `fetch` fallback.
 */
export async function fetchWithProxySupport(
  targetUrl: string,
  headers: Record<string, string>,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
  options?: FetchWithProxyOptions,
): Promise<Response> {
  if (options?.signal?.aborted) {
    throw makeAbortError(options.signal.reason);
  }

  const effectiveTimeoutMs = Math.max(1, Math.floor(timeoutMs));
  let proxyUrl = resolveProxyUrlForTarget(targetUrl, env);

  if (!proxyUrl) {
    if (options?.systemProxyRaw !== undefined) {
      if (options.systemProxyRaw) {
        proxyUrl = resolveProxyUrlForTarget(targetUrl, env, options.systemProxyRaw);
      }
    } else if (options?.useSystemProxy !== false && process.platform === 'darwin') {
      const noProxy = getNoProxyEnv(env);
      let excluded = false;
      try {
        excluded = isTargetExcludedByNoProxy(new URL(targetUrl), noProxy);
      } catch {
        // treat unparseable URL as not excluded
      }
      if (!excluded) {
        const scutilRaw = await readMacOsSystemProxyRaw(effectiveTimeoutMs);
        if (options?.signal?.aborted) {
          throw makeAbortError(options.signal.reason);
        }
        if (scutilRaw) {
          proxyUrl = resolveProxyUrlForTarget(targetUrl, env, scutilRaw);
        }
      }
    }
  }

  if (proxyUrl) {
    return fetchViaProxy(targetUrl, headers, proxyUrl, effectiveTimeoutMs, options);
  }

  const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
  const signal = options?.signal
    ? combineAbortSignals(timeoutSignal, options.signal)
    : timeoutSignal;
  const fetchFn = options?.directFetch ?? globalThis.fetch;

  const response = await fetchFn(targetUrl, {
    method: options?.method ?? 'GET',
    headers,
    redirect: options?.redirect ?? 'error',
    signal,
  });

  const maxResponseBytes = normalizeMaxBytes(options?.maxResponseBytes);
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxResponseBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('Response body exceeded safety limit');
    }
  }

  return response;
}

/**
 * Safely read and parse a JSON `Response` body while enforcing a strict byte ceiling
 * (default 1 MiB) via `Content-Length` pre-check and incremental stream reading.
 */
export async function readBoundedJsonResponse(
  response: Response,
  maxBytes: number = DEFAULT_MAX_HTTP_RESPONSE_BYTES,
): Promise<unknown> {
  const limit = normalizeMaxBytes(maxBytes);
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > limit) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('Response body exceeded safety limit');
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > limit) {
            await reader.cancel().catch(() => {});
            throw new Error('Response body exceeded safety limit');
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8')) as unknown;
  }

  if (typeof response.text === 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > limit) {
      throw new Error('Response body exceeded safety limit');
    }
    return JSON.parse(text) as unknown;
  }

  return response.json();
}
