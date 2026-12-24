// Сборка конфига sing-box (схема 1.12–1.15+) из распарсенных VLESS-узлов.

/** Транспорт sing-box из нормализованного узла. tcp -> undefined (без секции transport). */
function buildTransport(node) {
  const { network } = node
  // путь может содержать early-data: /path?ed=2048
  let path = node.path || ''
  let earlyData = 0
  const edMatch = path.match(/[?&]ed=(\d+)/)
  if (edMatch) {
    earlyData = Number(edMatch[1])
    path = path.replace(/[?&]ed=\d+/, '')
  }

  switch (network) {
    case 'ws': {
      const t = { type: 'ws', path: path || '/' }
      if (node.host) t.headers = { Host: node.host }
      if (earlyData) {
        t.max_early_data = earlyData
        t.early_data_header_name = 'Sec-WebSocket-Protocol'
      }
      return t
    }
    case 'grpc':
      return { type: 'grpc', service_name: node.serviceName || path.replace(/^\//, '') }
    case 'http':
    case 'h2': {
      const t = { type: 'http', path: path || '/' }
      if (node.host) t.host = node.host.split(',').map((s) => s.trim())
      return t
    }
    case 'httpupgrade': {
      const t = { type: 'httpupgrade', path: path || '/' }
      if (node.host) t.host = node.host
      return t
    }
    case 'quic':
      return { type: 'quic' }
    case 'tcp':
    case 'raw':
    default:
      return undefined
  }
}

/** TLS-секция sing-box. Возвращает undefined, если шифрование транспорта не используется. */
function buildTLS(node) {
  if (!['tls', 'reality', 'xtls'].includes(node.security)) return undefined

  const tls = {
    enabled: true,
    server_name: node.sni || node.host || node.server,
  }
  if (node.allowInsecure) tls.insecure = true
  if (node.alpn) tls.alpn = node.alpn.split(',').map((s) => s.trim()).filter(Boolean)
  if (node.fp) tls.utls = { enabled: true, fingerprint: node.fp }

  if (node.security === 'reality' && node.pbk) {
    tls.reality = {
      enabled: true,
      public_key: node.pbk,
      short_id: node.sid || '',
    }
    // для reality utls обязателен
    if (!tls.utls) tls.utls = { enabled: true, fingerprint: 'chrome' }
  }
  return tls
}

/** Один outbound типа vless. */
export function buildOutbound(node) {
  const out = {
    type: 'vless',
    tag: node.name,
    server: node.server,
    server_port: node.port,
    uuid: node.uuid,
  }
  if (node.flow) out.flow = node.flow

  const tls = buildTLS(node)
  if (tls) out.tls = tls

  const transport = buildTransport(node)
  if (transport) out.transport = transport

  return out
}

/** Проверяет, является ли строка IPv4 или IPv6 адресом. */
function isIpAddress(host) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':')
}

/**
 * Преобразует строку DNS-сервера (legacy URL или IP) в объект нового формата sing-box 1.12+.
 * Примеры: "https://dns.google", "tls://1.1.1.1", "77.88.8.8", "local"
 */
function parseDnsServer(tag, input, detour, fallbackResolverTag) {
  const raw = String(input || '').trim()

  if (!raw || raw === 'local') {
    const srv = { tag, type: 'local' }
    if (detour && detour !== 'direct') srv.detour = detour
    return srv
  }

  // Голый IP или домен без схемы -> udp
  if (!raw.includes('://')) {
    const [host, portStr] = raw.startsWith('[')
      ? [raw.slice(1, raw.indexOf(']')), raw.slice(raw.indexOf(']') + 2)]
      : raw.split(':')

    const srv = { tag, type: 'udp', server: host }
    if (portStr) srv.server_port = Number(portStr)
    if (detour && detour !== 'direct') srv.detour = detour
    if (!isIpAddress(host) && fallbackResolverTag && fallbackResolverTag !== tag) {
      srv.domain_resolver = fallbackResolverTag
    }
    return srv
  }

  const url = new URL(raw)
  const scheme = url.protocol.replace(':', '').toLowerCase()
  const typeMap = {
    udp: 'udp',
    tcp: 'tcp',
    tls: 'tls',
    https: 'https',
    h3: 'h3',
    quic: 'quic',
  }
  const type = typeMap[scheme] || 'udp'
  const server = url.hostname.replace(/^\[|\]$/g, '')

  const srv = { tag, type, server }
  if (url.port) srv.server_port = Number(url.port)

  // Добавляем path только если он нестандартный (не пустой, не "/" и не "/dns-query")
  if (
    (type === 'https' || type === 'h3') &&
    url.pathname &&
    url.pathname !== '/' &&
    url.pathname !== '/dns-query'
  ) {
    srv.path = url.pathname
  }

  if (detour && detour !== 'direct') srv.detour = detour

  if (!isIpAddress(server) && fallbackResolverTag && fallbackResolverTag !== tag) {
    srv.domain_resolver = fallbackResolverTag
  }

  return srv
}

const DEFAULTS = {
  mixedPort: 2080,
  listenAddress: '127.0.0.1',
  enableTun: true,
  remoteDns: 'https://dns.google',
  localDns: '77.88.8.8',
  testUrl: 'https://gstatic.com',
}

/**
 * Полный конфиг sing-box (1.12–1.15+).
 * nodes — массив нормализованных узлов, options — переопределения DEFAULTS.
 */
export function buildConfig(nodes, options = {}) {
  const opt = { ...DEFAULTS, ...options }
  const outbounds = nodes.map(buildOutbound)
  const tags = outbounds.map((o) => o.tag)

  const inbounds = []
  if (opt.enableTun) {
    inbounds.push({
      type: 'tun',
      tag: 'tun-in',
      address: ['172.18.0.1/30'],
      auto_route: true,
      strict_route: true,
    })
  }
  inbounds.push({
    type: 'mixed',
    tag: 'mixed-in',
    listen: opt.listenAddress,
    listen_port: opt.mixedPort,
  })

  const proxyOutbounds = tags.length ? ['auto', ...tags] : ['direct']

  return {
    log: { level: 'info', timestamp: true },
    dns: {
      servers: [
        parseDnsServer('remote', opt.remoteDns, 'proxy', 'local'),
        parseDnsServer('local', opt.localDns, 'direct', null),
      ],
      rules: [],
      final: 'remote',
      strategy: 'ipv4_only',
    },
    inbounds,
    outbounds: [
      { type: 'selector', tag: 'proxy', outbounds: proxyOutbounds, default: proxyOutbounds[0] },
      {
        type: 'urltest',
        tag: 'auto',
        outbounds: tags.length ? tags : ['direct'],
        url: opt.testUrl,
        interval: '5m',
        tolerance: 50,
      },
      ...outbounds,
      { type: 'direct', tag: 'direct' },
    ],
    route: {
      rules: [
        { action: 'sniff' },
        { protocol: 'dns', action: 'hijack-dns' },
        { ip_version: 6, action: 'reject' },
        { ip_is_private: true, outbound: 'direct' },
      ],
      final: 'proxy',
      auto_detect_interface: true,
      default_domain_resolver: 'local',
    },
  }
}

export { DEFAULTS }
