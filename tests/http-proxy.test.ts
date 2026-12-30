import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MAX_HTTP_RESPONSE_BYTES,
  fetchWithProxySupport,
  isTargetExcludedByNoProxy,
  parseMacOsScutilProxy,
  readBoundedJsonResponse,
  resolveProxyUrlForTarget,
} from '../src/enrichers/http-proxy.js';

const activeServers: Array<{ server: net.Server; sockets: Set<net.Socket> }> = [];

async function listenServer<T extends net.Server | http.Server | https.Server>(
  server: T,
): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  activeServers.push({ server, sockets });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral loopback port');
  }
  return addr.port;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const { server, sockets } = activeServers.pop()!;
    for (const sock of sockets) {
      sock.destroy();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

/**
 * Pure Node.js helper generating an ephemeral self-signed X.509 v3 certificate for
 * `127.0.0.1` / `localhost` using ECDSA P-256 + SHA-256 (zero external binaries or committed keys).
 */
function createEphemeralLoopbackCert(): { key: string; cert: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });

  const derLen = (len: number): Buffer => {
    if (len < 0x80) {
      return Buffer.from([len]);
    }
    const bytes: number[] = [];
    let n = len;
    while (n > 0) {
      bytes.unshift(n & 0xff);
      n >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };

  const derTag = (tag: number, content: Buffer): Buffer =>
    Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);

  const derSeq = (...items: Buffer[]): Buffer => derTag(0x30, Buffer.concat(items));
  const derSet = (...items: Buffer[]): Buffer => derTag(0x31, Buffer.concat(items));
  const derInt = (bytes: Buffer): Buffer => {
    const padded = bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes;
    return derTag(0x02, padded);
  };
  const derBitString = (bytes: Buffer): Buffer =>
    derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
  const derOctetString = (bytes: Buffer): Buffer => derTag(0x04, bytes);
  const derOid = (oid: number[]): Buffer => {
    const out: number[] = [oid[0]! * 40 + oid[1]!];
    for (let i = 2; i < oid.length; i++) {
      let v = oid[i]!;
      const enc: number[] = [v & 0x7f];
      v >>= 7;
      while (v > 0) {
        enc.unshift(0x80 | (v & 0x7f));
        v >>= 7;
      }
      out.push(...enc);
    }
    return derTag(0x06, Buffer.from(out));
  };
  const derUtf8 = (s: string): Buffer => derTag(0x0c, Buffer.from(s, 'utf8'));
  const derUtcTime = (date: Date): Buffer => {
    const pad = (n: number): string => String(n).padStart(2, '0');
    const str =
      pad(date.getUTCFullYear() % 100) +
      pad(date.getUTCMonth() + 1) +
      pad(date.getUTCDate()) +
      pad(date.getUTCHours()) +
      pad(date.getUTCMinutes()) +
      pad(date.getUTCSeconds()) +
      'Z';
    return derTag(0x17, Buffer.from(str, 'ascii'));
  };

  const sigAlg = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2])); // ecdsa-with-SHA256
  const name = derSeq(
    derSet(derSeq(derOid([2, 5, 4, 3]), derUtf8('localhost'))), // CN=localhost
  );
  const notBefore = new Date(Date.now() - 60_000);
  const notAfter = new Date(Date.now() + 86_400_000);
  const validity = derSeq(derUtcTime(notBefore), derUtcTime(notAfter));
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  // Extensions: BasicConstraints (CA=true) + SAN (DNS:localhost, IP:127.0.0.1)
  const basicConstraints = derSeq(
    derOid([2, 5, 29, 19]),
    Buffer.from([0x01, 0x01, 0xff]), // critical = TRUE
    derOctetString(derSeq(Buffer.from([0x01, 0x01, 0xff]))), // cA = TRUE
  );
  const sanValue = derSeq(
    derTag(0x82, Buffer.from('localhost', 'ascii')), // dNSName
    derTag(0x87, Buffer.from([127, 0, 0, 1])), // iPAddress 127.0.0.1
  );
  const sanExt = derSeq(derOid([2, 5, 29, 17]), derOctetString(sanValue));
  const extensions = derTag(0xa3, derSeq(basicConstraints, sanExt));

  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([0x02]))), // version v3
    derInt(crypto.randomBytes(8)), // serialNumber
    sigAlg,
    name,
    validity,
    name,
    spkiDer,
    extensions,
  );

  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(signature));
  const certB64 = certDer.toString('base64').replace(/.{1,64}/g, '$&\n');
  const cert = `-----BEGIN CERTIFICATE-----\n${certB64}-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { key, cert };
}

describe('resolveProxyUrlForTarget & NO_PROXY matching', () => {
  it('follows standard HTTPS_PROXY / HTTP_PROXY / ALL_PROXY precedence and normalizes bare host:port', () => {
    // HTTPS target prefers HTTPS_PROXY > https_proxy > ALL_PROXY > all_proxy and ignores HTTP_PROXY
    expect(
      resolveProxyUrlForTarget('https://api.anthropic.com/api/oauth/usage', {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        https_proxy: 'http://127.0.0.1:7891',
        ALL_PROXY: 'socks5h://127.0.0.1:1080',
      }),
    ).toBe('http://127.0.0.1:7890/');

    expect(
      resolveProxyUrlForTarget('https://api.anthropic.com/api/oauth/usage', {
        https_proxy: '127.0.0.1:7891',
        ALL_PROXY: 'socks5h://127.0.0.1:1080',
      }),
    ).toBe('http://127.0.0.1:7891/');

    expect(
      resolveProxyUrlForTarget('https://api.anthropic.com/api/oauth/usage', {
        HTTP_PROXY: 'http://127.0.0.1:8080',
        ALL_PROXY: 'socks5h://127.0.0.1:1080',
      }),
    ).toBe('socks5h://127.0.0.1:1080');

    expect(
      resolveProxyUrlForTarget('https://api.anthropic.com/api/oauth/usage', {
        HTTP_PROXY: 'http://127.0.0.1:8080',
      }),
    ).toBeNull();

    // HTTP target prefers HTTP_PROXY > http_proxy > ALL_PROXY > all_proxy and ignores HTTPS_PROXY
    expect(
      resolveProxyUrlForTarget('http://example.com/status', {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        http_proxy: 'http://user:pass@127.0.0.1:8080',
      }),
    ).toBe('http://user:pass@127.0.0.1:8080/');

    expect(
      resolveProxyUrlForTarget('http://example.com/status', {
        all_proxy: 'socks5://127.0.0.1:1081',
      }),
    ).toBe('socks5://127.0.0.1:1081');

    // Unsupported or malformed candidates are skipped cleanly
    expect(
      resolveProxyUrlForTarget('https://status.claude.com/api/v2/summary.json', {
        HTTPS_PROXY: 'ftp://proxy.local:21',
        https_proxy: 'socks5://',
        ALL_PROXY: '  ',
        all_proxy: 'https://secure-proxy.local:8443',
      }),
    ).toBe('https://secure-proxy.local:8443/');

    expect(resolveProxyUrlForTarget('not a url', { HTTPS_PROXY: 'http://127.0.0.1:7890' })).toBe(
      null,
    );
  });

  it('matches NO_PROXY / no_proxy case-insensitively across hosts, subdomains, wildcards, IPv6, and :port', () => {
    const proxyEnv = { HTTPS_PROXY: 'http://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890' };

    // Case-insensitive host & lowercase no_proxy (including whitespace-only NO_PROXY fallback)
    expect(
      resolveProxyUrlForTarget('https://API.Anthropic.com/v1', {
        ...proxyEnv,
        NO_PROXY: '   ',
        no_proxy: 'api.anthropic.com',
      }),
    ).toBeNull();
    expect(
      resolveProxyUrlForTarget('https://api.anthropic.com/v1', {
        ...proxyEnv,
        NO_PROXY: 'API.ANTHROPIC.COM',
      }),
    ).toBeNull();

    // Subdomains & boundary safety (`notexample.com` must NOT match `example.com`)
    expect(isTargetExcludedByNoProxy(new URL('https://sub.api.example.com/x'), 'example.com')).toBe(
      true,
    );
    expect(isTargetExcludedByNoProxy(new URL('https://example.com/x'), '.example.com')).toBe(true);
    expect(isTargetExcludedByNoProxy(new URL('https://sub.example.com/x'), '.example.com')).toBe(
      true,
    );
    expect(isTargetExcludedByNoProxy(new URL('https://notexample.com/x'), 'example.com')).toBe(
      false,
    );
    expect(isTargetExcludedByNoProxy(new URL('https://notexample.com/x'), '.example.com')).toBe(
      false,
    );

    // Wildcards: `*`, `*.domain`, `*.domain:port`, `*:port`
    expect(isTargetExcludedByNoProxy(new URL('https://anything.invalid/'), '*')).toBe(true);
    expect(isTargetExcludedByNoProxy(new URL('https://sub.claude.com/'), '*.claude.com')).toBe(
      true,
    );
    expect(isTargetExcludedByNoProxy(new URL('https://claude.com/'), '*.claude.com')).toBe(true);
    expect(isTargetExcludedByNoProxy(new URL('https://myclaude.com/'), '*.claude.com')).toBe(false);

    // Explicit & implicit `:443` / `:80` / custom port matching
    expect(
      isTargetExcludedByNoProxy(new URL('https://api.example.com/v1'), 'api.example.com:443'),
    ).toBe(true);
    expect(
      isTargetExcludedByNoProxy(new URL('https://api.example.com:443/v1'), 'api.example.com:443'),
    ).toBe(true);
    expect(
      isTargetExcludedByNoProxy(new URL('https://api.example.com:8443/v1'), 'api.example.com:443'),
    ).toBe(false);
    expect(
      isTargetExcludedByNoProxy(new URL('http://api.example.com/v1'), 'api.example.com:443'),
    ).toBe(false);
    expect(
      isTargetExcludedByNoProxy(new URL('http://api.example.com/v1'), 'api.example.com:80'),
    ).toBe(true);
    expect(
      isTargetExcludedByNoProxy(new URL('https://sub.example.com/v1'), '*.example.com:443'),
    ).toBe(true);
    expect(
      isTargetExcludedByNoProxy(new URL('https://sub.example.com:8443/v1'), '*.example.com:443'),
    ).toBe(false);
    expect(isTargetExcludedByNoProxy(new URL('https://foo.bar/'), '*:443')).toBe(true);
    expect(isTargetExcludedByNoProxy(new URL('http://foo.bar/'), '*:443')).toBe(false);

    // IPv6 bracketed & bare patterns + port
    expect(isTargetExcludedByNoProxy(new URL('http://[::1]:8080/health'), '[::1]:8080')).toBe(true);
    expect(isTargetExcludedByNoProxy(new URL('http://[::1]:9090/health'), '[::1]:8080')).toBe(
      false,
    );
    expect(isTargetExcludedByNoProxy(new URL('http://[::1]:8080/health'), '[::1]')).toBe(true);
    expect(isTargetExcludedByNoProxy(new URL('http://[::1]:8080/health'), '::1')).toBe(true);

    // Degenerate / noisy comma-separated entries never match falsely
    expect(isTargetExcludedByNoProxy(new URL('https://api.example.com/'), ' , ., *. , ')).toBe(
      false,
    );
    expect(
      isTargetExcludedByNoProxy(new URL('https://api.example.com./v1'), 'api.example.com.'),
    ).toBe(true);
  });
});

describe('macOS scutil --proxy parsing', () => {
  it('parses HTTPSEnable, HTTPEnable fallback, SOCKSEnable, IPv6 proxy host, ExceptionsList, and ExcludeSimpleHostnames', () => {
    const fullScutil = `
<dictionary> {
  ExceptionsList : <array> {
    0 : localhost
    1 : *.local
    2 : *.corp.internal:443
    3 : 169.254/16
  }
  ExcludeSimpleHostnames : 1
  HTTPEnable : 1
  HTTPPort : 8080
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}
`;
    expect(resolveProxyUrlForTarget('https://api.anthropic.com/v1', {}, fullScutil)).toBe(
      'http://127.0.0.1:7890/',
    );
    expect(resolveProxyUrlForTarget('http://example.com/v1', {}, fullScutil)).toBe(
      'http://127.0.0.1:8080/',
    );
    // ExceptionsList + ExcludeSimpleHostnames exclusions
    expect(resolveProxyUrlForTarget('https://dev.local/api', {}, fullScutil)).toBeNull();
    expect(resolveProxyUrlForTarget('https://svc.corp.internal/api', {}, fullScutil)).toBeNull();
    expect(resolveProxyUrlForTarget('https://svc.corp.internal:8443/api', {}, fullScutil)).toBe(
      'http://127.0.0.1:7890/',
    );
    expect(resolveProxyUrlForTarget('http://intranet/api', {}, fullScutil)).toBeNull();

    // Env proxy overrides scutil; NO_PROXY also suppresses scutil
    expect(
      resolveProxyUrlForTarget(
        'https://api.anthropic.com/v1',
        { HTTPS_PROXY: 'http://127.0.0.1:9999' },
        fullScutil,
      ),
    ).toBe('http://127.0.0.1:9999/');
    expect(
      resolveProxyUrlForTarget(
        'https://api.anthropic.com/v1',
        { NO_PROXY: 'anthropic.com' },
        fullScutil,
      ),
    ).toBeNull();

    // Fallback order: HTTPSEnable=0 -> HTTPEnable=1 -> SOCKSEnable=1
    const httpOnlyScutil = `
<dictionary> {
  ExceptionsList : <array> { }
  HTTPEnable : 1
  HTTPPort : 8081
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
}
`;
    expect(parseMacOsScutilProxy(httpOnlyScutil, new URL('https://status.claude.com/'))).toBe(
      'http://127.0.0.1:8081/',
    );

    const socksOnlyScutil = `
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}
`;
    expect(parseMacOsScutilProxy(socksOnlyScutil, new URL('https://status.claude.com/'))).toBe(
      'socks5h://127.0.0.1:7891',
    );

    const httpsOnlyIpv6Scutil = `
<dictionary> {
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : ::1
}
`;
    expect(parseMacOsScutilProxy(httpsOnlyIpv6Scutil, new URL('https://status.claude.com/'))).toBe(
      'http://[::1]:7890/',
    );
    // Plain HTTP does not borrow HTTPSProxy
    expect(
      parseMacOsScutilProxy(httpsOnlyIpv6Scutil, new URL('http://status.claude.com/')),
    ).toBeNull();
  });
});

describe('fetchWithProxySupport transport (loopback only)', () => {
  it('falls back to direct fetch when no proxy applies and checks Content-Length safety cap', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/large') {
        const body = 'x'.repeat(256);
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Length': String(body.length),
        });
        res.end(body);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Retry-After': '30' });
      res.end(JSON.stringify({ ok: true, token: req.headers['x-test'] }));
    });
    const port = await listenServer(server);

    const res = await fetchWithProxySupport(
      `http://127.0.0.1:${port}/ok`,
      { 'X-Test': 'direct-1' },
      3_000,
      {},
      { systemProxyRaw: '' },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('retry-after')).toBe('30');
    expect(await readBoundedJsonResponse(res)).toEqual({ ok: true, token: 'direct-1' });

    // Oversized Content-Length rejected when maxResponseBytes is exceeded
    await expect(
      fetchWithProxySupport(
        `http://127.0.0.1:${port}/large`,
        {},
        3_000,
        {},
        { systemProxyRaw: '', maxResponseBytes: 64 },
      ),
    ).rejects.toThrow('Response body exceeded safety limit');

    // Injectable directFetch honors redirect: 'error' default
    const directFetch = vi.fn().mockResolvedValue(new Response('{"direct":true}', { status: 200 }));
    const mockRes = await fetchWithProxySupport(
      'https://example.invalid/ping',
      { Accept: 'application/json' },
      2_000,
      {},
      { systemProxyRaw: '', directFetch },
    );
    expect(directFetch).toHaveBeenCalledTimes(1);
    expect(directFetch.mock.calls[0]?.[1]?.redirect).toBe('error');
    expect(await readBoundedJsonResponse(mockRes)).toEqual({ direct: true });
  });

  it('forwards plain HTTP via HTTP proxy with Basic Proxy-Authorization, response headers, 204, and byte cap', async () => {
    let seenUrl = '';
    let seenProxyAuth = '';
    const proxyServer = http.createServer((req, res) => {
      seenUrl = req.url ?? '';
      seenProxyAuth = String(req.headers['proxy-authorization'] ?? '');
      if (seenUrl.endsWith('/204')) {
        res.writeHead(204, { 'X-Empty': 'yes' });
        res.end();
        return;
      }
      if (seenUrl.endsWith('/oversized')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: 'a'.repeat(512) }));
        return;
      }
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '120' });
      res.end(JSON.stringify({ error: 'rate_limited' }));
    });
    const proxyPort = await listenServer(proxyServer);
    const env = { HTTP_PROXY: `http://alice:p%40ss@127.0.0.1:${proxyPort}` };

    const res = await fetchWithProxySupport(
      'http://api.example.invalid/v1/usage',
      { Accept: 'application/json' },
      3_000,
      env,
    );
    expect(seenUrl).toBe('http://api.example.invalid/v1/usage');
    expect(seenProxyAuth).toBe(`Basic ${Buffer.from('alice:p@ss').toString('base64')}`);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('120');
    expect(await readBoundedJsonResponse(res)).toEqual({ error: 'rate_limited' });

    const res204 = await fetchWithProxySupport('http://api.example.invalid/204', {}, 3_000, env);
    expect(res204.status).toBe(204);
    expect(res204.headers.get('x-empty')).toBe('yes');
    expect(res204.body).toBeNull();

    await expect(
      fetchWithProxySupport('http://api.example.invalid/oversized', {}, 3_000, env, {
        maxResponseBytes: 128,
      }),
    ).rejects.toThrow('Response body exceeded safety limit');
  });

  it('tunnels HTTPS over HTTP CONNECT with Proxy-Authorization and rejects non-200 CONNECT responses', async () => {
    const { key, cert } = createEphemeralLoopbackCert();
    const targetServer = https.createServer({ key, cert }, (req, res) => {
      if (req.url === '/too-big') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ blob: 'z'.repeat(400) }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Tunnel': 'ok' });
      res.end(JSON.stringify({ path: req.url, auth: req.headers.authorization }));
    });
    const targetPort = await listenServer(targetServer);

    let seenConnectAuthority = '';
    let seenConnectProxyAuth = '';
    let rejectConnect = false;
    const proxyServer = http.createServer();
    proxyServer.on('connect', (req, clientSocket, head) => {
      seenConnectAuthority = req.url ?? '';
      seenConnectProxyAuth = String(req.headers['proxy-authorization'] ?? '');
      if (rejectConnect) {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      const upstream = net.connect({ host: '127.0.0.1', port: targetPort }, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
      upstream.once('close', () => clientSocket.destroy());
      clientSocket.once('close', () => upstream.destroy());
    });
    const proxyPort = await listenServer(proxyServer);

    const env = { HTTPS_PROXY: `http://bob:sec%3Aret@127.0.0.1:${proxyPort}` };
    const res = await fetchWithProxySupport(
      `https://127.0.0.1:${targetPort}/v1/data?x=1`,
      { Authorization: 'Bearer tok-123' },
      5_000,
      env,
      { tlsCa: cert },
    );
    expect(seenConnectAuthority).toBe(`127.0.0.1:${targetPort}`);
    expect(seenConnectProxyAuth).toBe(`Basic ${Buffer.from('bob:sec:ret').toString('base64')}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-tunnel')).toBe('ok');
    expect(await readBoundedJsonResponse(res)).toEqual({
      path: '/v1/data?x=1',
      auth: 'Bearer tok-123',
    });

    // Respects maxResponseBytes over HTTPS CONNECT tunnel
    await expect(
      fetchWithProxySupport(`https://127.0.0.1:${targetPort}/too-big`, {}, 5_000, env, {
        tlsCa: cert,
        maxResponseBytes: 100,
      }),
    ).rejects.toThrow('Response body exceeded safety limit');

    // Non-200 CONNECT response is rejected cleanly
    rejectConnect = true;
    await expect(
      fetchWithProxySupport(`https://127.0.0.1:${targetPort}/v1/data`, {}, 5_000, env, {
        tlsCa: cert,
      }),
    ).rejects.toThrow('Proxy CONNECT rejected (407)');
  });

  it('tunnels HTTP and HTTPS over SOCKS5 / SOCKS5H (no-auth, user/pass auth, ATYP replies, and error states)', async () => {
    const { key, cert } = createEphemeralLoopbackCert();
    const httpsTarget = https.createServer({ key, cert }, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Retry-After': '45' });
      res.end(JSON.stringify({ via: 'socks5-tls', url: req.url }));
    });
    const httpsPort = await listenServer(httpsTarget);

    const httpTarget = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'socks5-http' }));
    });
    const httpPort = await listenServer(httpTarget);

    let mode: 'no-auth-ipv6-reply' | 'auth-domain-reply' | 'bad-auth' | 'connect-fail' =
      'no-auth-ipv6-reply';

    const socksServer = net.createServer((client) => {
      let step = 0;
      let buf = Buffer.alloc(0);
      client.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (step === 0 && buf.length >= 3) {
          const nMethods = buf[1]!;
          if (buf.length < 2 + nMethods) return;
          buf = buf.subarray(2 + nMethods);
          if (mode === 'no-auth-ipv6-reply') {
            step = 2;
            client.write(Buffer.from([0x05, 0x00]));
          } else {
            step = 1;
            client.write(Buffer.from([0x05, 0x02]));
          }
        }
        if (step === 1 && buf.length >= 2) {
          const ulen = buf[1]!;
          if (buf.length < 3 + ulen) return;
          const plen = buf[2 + ulen]!;
          if (buf.length < 3 + ulen + plen) return;
          const user = buf.subarray(2, 2 + ulen).toString('utf8');
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          buf = buf.subarray(3 + ulen + plen);
          const ok = mode !== 'bad-auth' && user === 'u1' && pass === 'p1';
          client.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
          if (!ok) {
            client.end();
            return;
          }
          step = 2;
        }
        if (step === 2 && buf.length >= 7) {
          const hostLen = buf[4]!;
          if (buf.length < 7 + hostLen) return;
          const destPort = buf.readUInt16BE(5 + hostLen);
          const leftover = buf.subarray(7 + hostLen);
          step = 3;
          if (mode === 'connect-fail') {
            client.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            client.end();
            return;
          }
          const upstream = net.connect({ host: '127.0.0.1', port: destPort }, () => {
            if (mode === 'no-auth-ipv6-reply') {
              // ATYP 0x04 (IPv6 ::1 + port 0)
              client.write(
                Buffer.from([
                  0x05, 0x00, 0x00, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0,
                ]),
              );
            } else {
              // ATYP 0x03 (domain "localhost" + port 0)
              const dom = Buffer.from('localhost', 'ascii');
              client.write(
                Buffer.concat([
                  Buffer.from([0x05, 0x00, 0x00, 0x03, dom.length]),
                  dom,
                  Buffer.from([0, 0]),
                ]),
              );
            }
            if (leftover.length > 0) upstream.write(leftover);
            client.pipe(upstream);
            upstream.pipe(client);
          });
          upstream.on('error', () => client.destroy());
          client.on('error', () => upstream.destroy());
          upstream.once('close', () => client.destroy());
          client.once('close', () => upstream.destroy());
        }
      });
    });
    const socksPort = await listenServer(socksServer);

    // 1. No-auth SOCKS5 + plain HTTP + IPv6 ATYP reply
    mode = 'no-auth-ipv6-reply';
    const res1 = await fetchWithProxySupport(`http://127.0.0.1:${httpPort}/a`, {}, 4_000, {
      ALL_PROXY: `socks5://127.0.0.1:${socksPort}`,
    });
    expect(await readBoundedJsonResponse(res1)).toEqual({ via: 'socks5-http' });

    // 2. Authenticated SOCKS5H + real TLS + domain ATYP reply
    mode = 'auth-domain-reply';
    const res2 = await fetchWithProxySupport(
      `https://127.0.0.1:${httpsPort}/tls`,
      {},
      5_000,
      { ALL_PROXY: `socks5h://u1:p1@127.0.0.1:${socksPort}` },
      { tlsCa: cert },
    );
    expect(res2.headers.get('retry-after')).toBe('45');
    expect(await readBoundedJsonResponse(res2)).toEqual({ via: 'socks5-tls', url: '/tls' });

    // 2b. Resolving loopback SOCKS5 proxy via macOS scutil snapshot (`systemProxyRaw`)
    mode = 'no-auth-ipv6-reply';
    const scutilSocks = `
<dictionary> {
  SOCKSEnable : 1
  SOCKSProxy : 127.0.0.1
  SOCKSPort : ${socksPort}
}
`;
    const resScutil = await fetchWithProxySupport(
      `http://127.0.0.1:${httpPort}/via-scutil`,
      {},
      4_000,
      {},
      { systemProxyRaw: scutilSocks },
    );
    expect(await readBoundedJsonResponse(resScutil)).toEqual({ via: 'socks5-http' });

    // 3. Authentication failure
    mode = 'bad-auth';
    await expect(
      fetchWithProxySupport(`http://127.0.0.1:${httpPort}/a`, {}, 4_000, {
        ALL_PROXY: `socks5h://u1:wrong@127.0.0.1:${socksPort}`,
      }),
    ).rejects.toThrow('SOCKS5 authentication failed');

    // 4. Connect failure (REP=0x05 connection refused)
    mode = 'connect-fail';
    await expect(
      fetchWithProxySupport(`http://127.0.0.1:${httpPort}/a`, {}, 4_000, {
        ALL_PROXY: `socks5h://u1:p1@127.0.0.1:${socksPort}`,
      }),
    ).rejects.toThrow('SOCKS5 connect failed (5)');
  });

  it('cleans up sockets on timeout and external AbortSignal without leaking handles', async () => {
    const serverSockets: net.Socket[] = [];
    let closedCount = 0;
    const stallProxy = net.createServer((socket) => {
      serverSockets.push(socket);
      // Resume socket so Node drains client bytes and observes remote EOF/RST immediately
      socket.resume();
      socket.once('close', () => {
        closedCount += 1;
      });
      // Intentionally never responds so timeout / external abort must tear it down
    });
    const stallPort = await listenServer(stallProxy);

    try {
      // 1. Timeout aborts stalled SOCKS5 handshake and closes socket
      await expect(
        fetchWithProxySupport('https://api.example.invalid/v1', {}, 500, {
          ALL_PROXY: `socks5h://127.0.0.1:${stallPort}`,
        }),
      ).rejects.toMatchObject({ name: 'TimeoutError' });

      // 2. External AbortSignal aborts stalled HTTP CONNECT and closes socket
      const ac = new AbortController();
      // Abort only once CONNECT reaches the server, even under heavy scheduler load.
      stallProxy.once('connection', (socket) => {
        socket.once('data', () => ac.abort(new Error('cancelled-by-caller')));
      });
      await expect(
        fetchWithProxySupport(
          'https://api.example.invalid/v1',
          {},
          5_000,
          { HTTPS_PROXY: `http://127.0.0.1:${stallPort}` },
          { signal: ac.signal },
        ),
      ).rejects.toThrow('cancelled-by-caller');

      // FIN/RST delivery is asynchronous and can span multiple event loop turns.
      await vi.waitFor(() => expect(closedCount).toBe(2), { timeout: 2_000 });

      // 3. Pre-aborted AbortSignal rejects immediately without opening a connection
      const preAborted = new AbortController();
      preAborted.abort();
      const beforeSockets = serverSockets.length;
      await expect(
        fetchWithProxySupport(
          'https://api.example.invalid/v1',
          {},
          5_000,
          { HTTPS_PROXY: `http://127.0.0.1:${stallPort}` },
          { signal: preAborted.signal },
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(serverSockets.length).toBe(beforeSockets);
    } finally {
      for (const s of serverSockets) {
        s.destroy();
      }
    }
  });
});

describe('readBoundedJsonResponse', () => {
  it('parses JSON up to exact byte cap across multi-chunk streams and rejects oversized bodies', async () => {
    expect(DEFAULT_MAX_HTTP_RESPONSE_BYTES).toBe(1_048_576);

    const payload = JSON.stringify({ status: 'ok', count: 42 });
    const exactBytes = Buffer.byteLength(payload, 'utf8');
    expect(await readBoundedJsonResponse(new Response(payload), exactBytes)).toEqual({
      status: 'ok',
      count: 42,
    });

    // Multi-chunk stream exceeding maxBytes cancels the reader cleanly while still open
    let cancelled = false;
    let pullCount = 0;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        if (pullCount === 1) {
          controller.enqueue(new TextEncoder().encode('{"a":"1234567890'));
        } else if (pullCount === 2) {
          controller.enqueue(new TextEncoder().encode('1234567890'));
        } else {
          controller.enqueue(new TextEncoder().encode('"}'));
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readBoundedJsonResponse(new Response(chunkedStream), 20)).rejects.toThrow(
      'Response body exceeded safety limit',
    );
    expect(cancelled).toBe(true);

    // Multi-byte UTF-8 counts exact bytes, not JS string characters (`你` = 3 bytes)
    const utf8Json = JSON.stringify({ msg: '你好世界' }); // 4 chars = 12 UTF-8 bytes + JSON wrapper
    const utf8Bytes = Buffer.byteLength(utf8Json, 'utf8');
    expect(utf8Bytes).toBeGreaterThan(utf8Json.length);
    await expect(readBoundedJsonResponse(new Response(utf8Json), utf8Json.length)).rejects.toThrow(
      'Response body exceeded safety limit',
    );
    expect(await readBoundedJsonResponse(new Response(utf8Json), utf8Bytes)).toEqual({
      msg: '你好世界',
    });

    // Declared Content-Length > maxBytes fails fast and cancels stream
    let clCancelled = false;
    const lazyStream = new ReadableStream<Uint8Array>({
      pull() {
        // should never even need to pull because Content-Length rejects upfront
      },
      cancel() {
        clCancelled = true;
      },
    });
    const oversizedHeaderRes = new Response(lazyStream, {
      status: 200,
      headers: { 'Content-Length': '999999' },
    });
    await expect(readBoundedJsonResponse(oversizedHeaderRes, 100)).rejects.toThrow(
      'Response body exceeded safety limit',
    );
    expect(clCancelled).toBe(true);

    // Fallback Response-like objects (`.text()` only, `.json()` only) and invalid JSON
    const textOnlyResp = {
      headers: new Headers(),
      text: async () => '{"msg":"你好"}',
    } as unknown as Response;
    await expect(readBoundedJsonResponse(textOnlyResp, 14)).rejects.toThrow(
      'Response body exceeded safety limit',
    );
    expect(await readBoundedJsonResponse(textOnlyResp, 64)).toEqual({ msg: '你好' });

    const jsonOnlyResp = {
      headers: new Headers(),
      json: async () => ({ minimal: true }),
    } as unknown as Response;
    expect(await readBoundedJsonResponse(jsonOnlyResp, 64)).toEqual({ minimal: true });

    await expect(readBoundedJsonResponse(new Response('{invalid'), 64)).rejects.toThrow(
      SyntaxError,
    );
  });
});
