import dns from 'dns';
import { isIP } from 'net';

/**
 * Checks if an IP address is private, loopback, link-local, or special-use
 * (RFC 1918, RFC 6598 CGNAT, RFC 2544 benchmark, TEST-NETs, multicast, etc.).
 * Handles IPv4, IPv6, and IPv4-mapped IPv6 in both dotted and hex forms.
 */
export function isPrivateIP(ip: string): boolean {
    const bare = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
    if (!isIP(bare)) return false;

    // IPv6
    if (bare.includes(':')) {
        const lower = bare.toLowerCase();

        // Handle IPv4-mapped IPv6 addresses:
        // - dotted form (::ffff:192.168.1.1)
        // - hex form normalized by URL parser (::ffff:a9fe:a9fe)
        if (lower.startsWith('::ffff:')) {
            const rest = lower.substring(7);
            if (isIP(rest) === 4) {
                return isPrivateIP(rest);
            }
            const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
            if (hexMatch) {
                const hi = parseInt(hexMatch[1], 16);
                const lo = parseInt(hexMatch[2], 16);
                const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
                return isPrivateIP(ipv4);
            }
        }

        // Unspecified (::) and Loopback (::1)
        if (lower === '::' || lower === '::1' || /^(0+:){7}0*1?$/.test(lower)) return true;

        // Unique Local Address (fc00::/7) -> fc00 to fdff
        if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;

        // Link-local Address (fe80::/10) -> fe80 to febf
        if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;

        // Multicast (ff00::/8)
        if (/^ff[0-9a-f]{2}:/.test(lower)) return true;

        // Documentation (2001:db8::/32)
        if (/^2001:0?db8:/.test(lower)) return true;

        return false;
    }

    // IPv4
    const parts = bare.split('.').map(Number);
    if (parts.length !== 4) return false;

    // 0.0.0.0/8 (Current network)
    if (parts[0] === 0) return true;

    // 10.0.0.0/8 (RFC 1918 Private)
    if (parts[0] === 10) return true;

    // 100.64.0.0/10 (RFC 6598 Shared Address Space / CGNAT)
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;

    // 127.0.0.0/8 (Loopback)
    if (parts[0] === 127) return true;

    // 169.254.0.0/16 (Link-local / cloud metadata)
    if (parts[0] === 169 && parts[1] === 254) return true;

    // 172.16.0.0/12 (RFC 1918 Private)
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;

    // 192.0.0.0/24 (IETF Protocol Assignments) & 192.0.2.0/24 (TEST-NET-1)
    if (parts[0] === 192 && parts[1] === 0 && (parts[2] === 0 || parts[2] === 2)) return true;

    // 192.168.0.0/16 (RFC 1918 Private)
    if (parts[0] === 192 && parts[1] === 168) return true;

    // 198.18.0.0/15 (RFC 2544 Benchmarking)
    if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true;

    // 198.51.100.0/24 (TEST-NET-2)
    if (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) return true;

    // 203.0.113.0/24 (TEST-NET-3)
    if (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) return true;

    // 224.0.0.0/4 (Multicast) and 240.0.0.0/4 (Reserved / Broadcast)
    if (parts[0] >= 224) return true;

    return false;
}

/**
 * dns.lookup() has no built-in retry; a single transient resolver hiccup
 * makes isSafeUrl() fail closed, which surfaces as an intermittent 403 on
 * the stream proxy (playback fails for one instance's tracks but not
 * others, seemingly at random). One quick retry absorbs that without
 * weakening the check itself — this is not caching, every call still
 * resolves fresh.
 */
function dnsLookupAll(hostname: string): Promise<dns.LookupAddress[]> {
    const attempt = () => new Promise<dns.LookupAddress[]>((resolve, reject) => {
        dns.lookup(hostname, { all: true }, (err, addrs) => {
            if (err) reject(err);
            else resolve(addrs);
        });
    });

    return attempt().catch(() => new Promise((resolve, reject) => {
        setTimeout(() => attempt().then(resolve, reject), 250);
    }));
}

/**
 * Private addresses are reachable only when asked for: local multi-instance
 * federation sets TUNECAMP_ALLOW_PRIVATE_IP or NODE_ENV=development. An install
 * that simply never set NODE_ENV used to have every SSRF check switched off.
 */
export function allowPrivateTargets(): boolean {
    return process.env.TUNECAMP_ALLOW_PRIVATE_IP === 'true' || process.env.NODE_ENV === 'development';
}

/**
 * dns.lookup for outgoing connections: refuses a host that resolves to a private
 * address at the moment the socket opens. isSafeUrl resolves earlier, so a DNS
 * answer that changes in between (DNS rebinding) would otherwise slip through.
 */
export const safeLookup = ((hostname: string, options: any, callback: any) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    dns.lookup(hostname, { ...options, all: true }, (err, addrs: dns.LookupAddress[]) => {
        if (err) return callback(err);
        const bad = allowPrivateTargets() ? undefined : addrs.find((a) => isPrivateIP(a.address));
        if (bad) return callback(Object.assign(new Error(`SSRF Blocked: ${hostname} resolves to ${bad.address}`), { code: 'ESSRF' }));
        if (options.all) return callback(null, addrs);
        callback(null, addrs[0].address, addrs[0].family);
    });
}) as typeof dns.lookup;

/**
 * Validates if a URL is safe to request (no private IPs).
 * Resolves DNS to check against private IP ranges.
 */
export function isSafeUrl(urlStr: string): Promise<boolean> {
    try {
        const url = new URL(urlStr);

        // Protocol check
        if (!['http:', 'https:'].includes(url.protocol)) return Promise.resolve(false);

        const hostname = url.hostname;

        // If hostname is empty, invalid
        if (!hostname) return Promise.resolve(false);

        if (allowPrivateTargets()) {
            return Promise.resolve(true);
        }

        const bareHost = hostname.startsWith('[') && hostname.endsWith(']')
            ? hostname.slice(1, -1)
            : hostname;

        // If hostname is localhost, block it
        if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) {
            return Promise.resolve(false);
        }

        // If it's an IP, check directly
        if (isIP(bareHost)) {
            return Promise.resolve(!isPrivateIP(bareHost));
        }

        // Resolve DNS (with one retry on transient failure — see dnsLookupAll)
        return dnsLookupAll(bareHost)
            .then((addrs) => addrs.every((addr) => !isPrivateIP(addr.address)))
            .catch(() => false);
    } catch (e) {
        return Promise.resolve(false);
    }
}
