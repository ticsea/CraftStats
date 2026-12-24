import type { IRequestStrict } from 'itty-router'
import type {
  MapAuth,
  PlayerNamesTimeSeries,
  ServerDescription,
  ServerIcons,
} from './storage'

import { toByteArray } from 'base64-js'
import { Router, cors, error, json } from 'itty-router'
import { handleScheduled } from './cron'
import fallbackIcon from './icons/unknown.svg?raw'
import {
  deleteMapAuth,
  deleteServerIcon,
  getPlayerNames,
  getPlayerNamesInRange,
  getRecentStats,
  getServers,
  getServerIcon,
  getServerStats,
  isValidIcon,
  listServerIconIds,
  putMapAuth,
  putServerIcon,
  putServers,
} from './storage'

const { corsify, preflight } = cors({
  allowHeaders: ['Authorization', 'Content-Type'],
})
const router = Router<IRequestStrict, [Env, ExecutionContext]>()

/**
 * GET 端点的边缘缓存秒数。
 *
 * Worker 响应默认不会进入 Cloudflare 边缘缓存，必须显式使用 Cache API，
 * 否则前端轮询会按「访客数 × 轮询次数」线性消耗 KV 读额度。
 * recent 只给 60s：访客最多滞后 1 分钟，而数据本身是 5 分钟粒度。
 */
const CACHE_TTL = {
  // 服务器列表平时不变，但后台保存后要尽快可见；Cache API 只能按 colo 删除，不做出无效化，折中 60s
  servers: 60,
  stats: 300,
  recent: 60,
  players: 60,
  history: 3600,
} as const

router
  .all('*', preflight)
  .get('/editor', (request, env) => {
    const url = new URL(request.url)
    url.pathname = '/'

    return env.ASSETS.fetch(new Request(url, request))
  })
  .get('/api/servers', (request, env, ctx) =>
    cachedJson(request, ctx, CACHE_TTL.servers, () => getServers(env)),
  )
  .get('/api/servers/stats', (request, env, ctx) =>
    cachedJson(request, ctx, CACHE_TTL.stats, () => getServerStats(env)),
  )
  .get('/api/servers/stats/recent', (request, env, ctx) =>
    cachedJson(request, ctx, CACHE_TTL.recent, () => getRecentStats(env)),
  )
  .get('/api/servers/players', (request, env, ctx) =>
    cachedJson(request, ctx, CACHE_TTL.players, () => getPlayerNames(env)),
  )
  .get('/api/players', (request, env, ctx) =>
    cachedJson(request, ctx, CACHE_TTL.players, () => getPlayerNames(env)),
  )
  .get('/api/servers/players/history', (request, env, ctx) =>
    cachedJson(request, ctx, CACHE_TTL.history, () => getPlayerNamesHistory(request, env)),
  )
  .get('/api/servers/:id/icon', (request, env, ctx) =>
    handleIconRequest(request, env, ctx, request.params.id),
  )
  .post('/api/servers', handleUpdateRequest)
  .all('*', () => error(404))

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return router
      .fetch(request, env, ctx)
      .catch(async (e: Error) => {
        console.error(e)

        if (env.WEBHOOK_URL) {
          try {
            await fetch(env.WEBHOOK_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                content: `**CraftStats** An error occurred on \`${request.url}\`: \`${e}\``,
              }),
            })
          } catch (webhookError) {
            console.error('Error while sending error to webhook', webhookError)
          }
        }

        return error(500)
      })
      .then((res: Response) => corsify(res, request))
  },

  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(handleScheduled(controller.scheduledTime, env))
  },
} satisfies ExportedHandler<Env>

/**
 * 带边缘缓存的 JSON 端点：命中直接返回，未命中才读 KV 并异步回写缓存。
 *
 * Cache API 返回的 Response 头部是不可变的，而 corsify 需要写头，
 * 因此命中时必须复制一份再返回。
 */
async function cachedJson(
  request: Request,
  ctx: ExecutionContext,
  ttl: number,
  load: () => Promise<unknown>,
): Promise<Response> {
  const cache = caches.default
  const key = new Request(new URL(request.url).toString(), { method: 'GET' })

  const hit = await cache.match(key)

  if (hit) {
    return new Response(hit.body, hit)
  }

  const response = json(await load())
  response.headers.set('Cache-Control', `public, max-age=${ttl}, s-maxage=${ttl}`)
  ctx.waitUntil(cache.put(key, response.clone()))

  return response
}

async function handleIconRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  serverId: string,
) {
  const cache = caches.default
  const key = new Request(new URL(request.url).toString(), { method: 'GET' })

  const hit = await cache.match(key)

  if (hit) {
    return new Response(hit.body, hit)
  }

  // 一键一图：只读这一个服务器的图标，不再读整包 icons
  const base64Icon = await getServerIcon(env, serverId)

  let response: Response

  if (!base64Icon) {
    response = new Response(fallbackIcon, {
      headers: {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'public, max-age=900', // 15 min
      },
    })
  } else {
    // Remove 'data:image/png;base64,' from icon
    const prefixIndex = base64Icon.indexOf(',')
    response = new Response(toByteArray(base64Icon.substring(prefixIndex + 1)), {
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800', // 1 day (revalidate 1 week)
      },
    })
  }

  ctx.waitUntil(cache.put(key, response.clone()))
  return response
}

async function handleUpdateRequest(request: Request, env: Env) {
  const authorizationHeader = request.headers.get('Authorization')
  const token = authorizationHeader?.match(/^Bearer\s+(.+)$/i)?.[1].trim()

  if (!token || token !== env.SERVERS_EDIT_TOKEN) {
    return error(403, 'invalid_token')
  }

  const data = await request.json<{
    servers: ServerDescription[]
    icons?: ServerIcons
    mapAuth?: Record<string, MapAuth>
  }>()

  if (!isValidServersRequest(data)) {
    return error(400, 'invalid_data')
  }

  // 图标一键一图：只写本次提交且仍存在的服务器图标，并删除已移除服务器的图标键
  const keep = new Set(data.servers.map((server) => server.id))
  const submittedIcons = Object.entries(data.icons ?? {}).filter(([id]) => keep.has(id))
  const staleIconIds = (await listServerIconIds(env)).filter((id) => !keep.has(id))

  // 地图凭据是只写字段：没提交就保持原值，只有服务器被删除或地图被清空时才删
  const submittedAuth = Object.entries(data.mapAuth ?? {}).filter(([id]) => keep.has(id))
  const clearedAuth = data.servers
    .filter((server) => !server.map?.url)
    .map((server) => server.id)

  await Promise.all([
    ...submittedIcons.map(([id, icon]) => putServerIcon(env, id, icon)),
    ...staleIconIds.map((id) => deleteServerIcon(env, id)),
    ...submittedAuth.map(([id, auth]) => putMapAuth(env, id, auth)),
    ...new Set([...staleIconIds, ...clearedAuth]).values().map((id) => deleteMapAuth(env, id)),
  ])

  await putServers(env, data.servers)

  return json({ status: 'success' })
}

function isValidServersRequest(data: {
  servers: unknown
  icons?: unknown
  mapAuth?: unknown
}) {
  if (!data || !Array.isArray(data.servers)) {
    return false
  }

  const ids = new Set(data.servers.map((server) => server?.id))

  if (!data.servers.every((server) => isValidServer(server)) || ids.size !== data.servers.length) {
    return false
  }

  // icons 与 mapAuth 都是可选的，各自独立校验：缺省其一不能跳过另一个的校验
  if (data.icons !== undefined) {
    if (typeof data.icons !== 'object' || data.icons === null || Array.isArray(data.icons)) {
      return false
    }

    if (!Object.values(data.icons).every((icon) => typeof icon === 'string' && isValidIcon(icon))) {
      return false
    }
  }

  if (data.mapAuth !== undefined) {
    if (typeof data.mapAuth !== 'object' || data.mapAuth === null || Array.isArray(data.mapAuth)) {
      return false
    }

    if (
      !Object.entries(data.mapAuth).every(
        ([id, auth]) =>
          ids.has(id) &&
          !!auth &&
          typeof auth === 'object' &&
          typeof (auth as MapAuth).user === 'string' &&
          typeof (auth as MapAuth).pass === 'string',
      )
    ) {
      return false
    }
  }

  return true
}

function isValidServer(server: unknown): server is ServerDescription {
  if (!server || typeof server !== 'object') {
    return false
  }

  const { id, name, address, color, type, website, map } = server as ServerDescription

  if (!id || !name || !address || (type !== 'JAVA' && type !== 'BEDROCK')) {
    return false
  }

  if (map !== undefined && !isValidMap(map)) {
    return false
  }

  return /^#[0-9a-f]{6}$/i.test(color) && (!website || /^https?:\/\/.+/i.test(website))
}

/** 本机与私网网段，避免地图 URL 在 token 泄漏后变成 SSRF 跳板 */
const PRIVATE_HOST =
  /^(localhost|127\.|0\.0\.0\.0$|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?)/i

function isValidMap(map: unknown): boolean {
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return false
  }

  const { url } = map as { url?: unknown }

  if (typeof url !== 'string' || url.length === 0) {
    return false
  }

  try {
    const parsed = new URL(url)

    return parsed.protocol === 'https:' && !PRIVATE_HOST.test(parsed.hostname)
  } catch {
    return false
  }
}

/**
 * 按 UTC 日期范围查询历史玩家名分片。
 *
 * 查询参数：from / to 均为 YYYY-MM-DD（闭区间），缺省时以「今天」为基准回溯。
 * 为避免响应体积失控，范围被强制钳制在 PLAYER_NAMES_MAX_RANGE_DAYS（默认 7 天）之内：
 * 30 天的全量数据可达数 MB，超出部分直接不返回，前端表现为「更早的时间点无玩家名」。
 */
async function getPlayerNamesHistory(
  request: Request,
  env: Env,
): Promise<PlayerNamesTimeSeries> {
  const maxDays = Math.max(1, Number(env.PLAYER_NAMES_MAX_RANGE_DAYS) || 7)
  const today = new Date().toISOString().slice(0, 10)
  const url = new URL(request.url)

  const requestedTo = readDateParam(url, 'to') ?? today
  // 钳制：to 不晚于今天；from 不早于 to-(maxDays-1)
  const safeTo = requestedTo > today ? today : requestedTo
  const earliest = shiftDate(safeTo, -(maxDays - 1))
  const requestedFrom = readDateParam(url, 'from') ?? earliest
  const safeFrom = requestedFrom < earliest ? earliest : requestedFrom

  if (safeFrom > safeTo) {
    return {}
  }

  return getPlayerNamesInRange(env, safeFrom, safeTo)
}

/** 仅接受严格的 YYYY-MM-DD，避免任意字符串进入 KV key */
function readDateParam(url: URL, key: string): string | undefined {
  const value = url.searchParams.get(key)

  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined
}

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10)
}
