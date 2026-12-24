export type ServerIcons = Record<string, string>
export type PlayerCountTimeSeries = Record<string, Record<string, number>>
// 存储每个服务器对应每个时间戳采样的玩家名称列表: Record<serverId, Record<timestamp, string[]>>
export type PlayerNamesTimeSeries = Record<string, Record<string, string[]>>

/** 网页地图地址；只放在公开的服务器描述里，不含任何凭据 */
export interface ServerMap {
  url: string
}

/** 网页地图 Basic Auth 凭据；只存独立私有键，绝不能进入 /api/servers 的响应 */
export interface MapAuth {
  user: string
  pass: string
}

export interface ServerDescription {
  id: string
  name: string
  type: 'JAVA' | 'BEDROCK'
  address: string
  color: string
  version?: string
  website?: string
  map?: ServerMap
}

export interface ServerStats {
  serverId: string
  record?: { players: number; date: string }
  stats: PlayerCountTimeSeries
}

export async function getServers(env: Env): Promise<ServerDescription[]> {
  return (await env.KV_SERVERS.get('servers', 'json')) ?? []
}

export async function getServerStats(env: Env): Promise<ServerStats[]> {
  return (await env.KV_SERVERS.get('servers_stats', 'json')) ?? []
}

export async function getRecentStats(env: Env): Promise<PlayerCountTimeSeries> {
  return (await env.KV_SERVERS.get('servers_recent_stats', 'json')) ?? {}
}

// ---------------------------------------------------------------------------
// 图标：一键一图，不再把所有 base64 图标塞进同一个 value
//
// 单键方案的代价是「每轮 cron + 每次图标请求都要读完整 icons blob」：
// 10 服 × 150KB 上限 ≈ 1.5MB，读次数随访问量线性放大，还逼近 25MB 单键上限。
// 拆成 icon:<serverId> 后，图标请求只读一张图，且可被边缘缓存完全挡住。
// ---------------------------------------------------------------------------

const ICON_PREFIX = 'icon:'

export async function getServerIcon(env: Env, serverId: string): Promise<string | undefined> {
  return (await env.KV_SERVERS.get(ICON_PREFIX + serverId)) ?? undefined
}

export function putServerIcon(env: Env, serverId: string, icon: string) {
  return env.KV_SERVERS.put(ICON_PREFIX + serverId, icon)
}

export function deleteServerIcon(env: Env, serverId: string) {
  return env.KV_SERVERS.delete(ICON_PREFIX + serverId)
}

/** 列出所有已存图标的 serverId，仅用于保存服务器列表时清理已删除服务器的图标 */
export async function listServerIconIds(env: Env): Promise<string[]> {
  const ids: string[] = []
  let cursor: string | undefined

  do {
    const page = await env.KV_SERVERS.list({ prefix: ICON_PREFIX, cursor })
    for (const key of page.keys) {
      ids.push(key.name.slice(ICON_PREFIX.length))
    }
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)

  return ids
}

// ---------------------------------------------------------------------------
// 网页地图凭据：一键一服，明文存在独立私有键里
//
// 不能放进 ServerDescription：整个 servers 数组会通过 /api/servers 公开返回。
// 放 KV 而不是 Worker Secret，是因为地图密码会轮换，改完不该需要重新部署。
// ---------------------------------------------------------------------------

const MAP_AUTH_PREFIX = 'map_auth:'

export async function getMapAuth(env: Env, serverId: string): Promise<MapAuth | undefined> {
  const raw = await env.KV_SERVERS.get(MAP_AUTH_PREFIX + serverId)

  if (!raw) {
    return undefined
  }

  try {
    const parsed = JSON.parse(raw) as MapAuth

    return typeof parsed?.user === 'string' && typeof parsed?.pass === 'string' ? parsed : undefined
  } catch {
    return undefined
  }
}

export function putMapAuth(env: Env, serverId: string, auth: MapAuth) {
  return env.KV_SERVERS.put(MAP_AUTH_PREFIX + serverId, JSON.stringify(auth))
}

export function deleteMapAuth(env: Env, serverId: string) {
  return env.KV_SERVERS.delete(MAP_AUTH_PREFIX + serverId)
}

export function putServers(env: Env, servers: ServerDescription[]) {
  return env.KV_SERVERS.put('servers', JSON.stringify(servers))
}

export function putServerStats(env: Env, stats: ServerStats[]) {
  return env.KV_SERVERS.put('servers_stats', JSON.stringify(stats))
}

export function putRecentStats(env: Env, data: PlayerCountTimeSeries) {
  return env.KV_SERVERS.put('servers_recent_stats', JSON.stringify(data))
}

export function isValidIcon(icon: string) {
  return icon.startsWith('data:image/png;base64,') && icon.length <= 150_000
}

export async function getPlayerNames(env: Env): Promise<PlayerNamesTimeSeries> {  
  return (await env.KV_SERVERS.get('servers_players', 'json')) ?? {}  
}  
  
export function putPlayerNames(env: Env, names: PlayerNamesTimeSeries) {  
  return env.KV_SERVERS.put('servers_players', JSON.stringify(names))  
}

// ---------------------------------------------------------------------------
// 历史玩家名：按 UTC 日期分片存储
//
// 单个 KV value 上限 25MB，而 180 天的全量玩家名约 53MB（10 服 × 96 点/天 ×
// 20 人），单 key 必然超限；按天分片后每天约 0.3MB，余量充足。
// 日期键必须使用 UTC（与 cron 中的 toISOString() 保持一致），避免跨时区错位。
// ---------------------------------------------------------------------------

const PLAYER_NAMES_PREFIX = 'servers_players_'

function playerNamesKey(date: string): string {
  return `${PLAYER_NAMES_PREFIX}${date}`
}

/** 读取指定 UTC 日期（YYYY-MM-DD）的玩家名分片 */
export async function getPlayerNamesForDate(
  env: Env,
  date: string,
): Promise<PlayerNamesTimeSeries> {
  return (await env.KV_SERVERS.get(playerNamesKey(date), 'json')) ?? {}
}

/** 覆盖写入指定 UTC 日期（YYYY-MM-DD）的玩家名分片 */
export function putPlayerNamesForDate(
  env: Env,
  date: string,
  names: PlayerNamesTimeSeries,
) {
  return env.KV_SERVERS.put(playerNamesKey(date), JSON.stringify(names))
}

/** 枚举 [fromDate, toDate] 闭区间内的所有 UTC 日期 */
function eachUtcDate(fromDate: string, toDate: string): string[] {
  const dates: string[] = []
  const start = Date.parse(`${fromDate}T00:00:00.000Z`)
  const end = Date.parse(`${toDate}T00:00:00.000Z`)

  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
    return dates // 非法或倒序区间，直接返回空，避免无限循环
  }

  // 上限保护：单次最多枚举 366 天，防止参数异常导致请求放大
  for (let t = start; t <= end && dates.length < 366; t += 86_400_000) {
    dates.push(new Date(t).toISOString().slice(0, 10))
  }

  return dates
}

/**
 * 合并读取 [fromDate, toDate]（均为 YYYY-MM-DD，闭区间）范围内的全部分片。
 * 分片间互不重叠，按 serverId 浅合并即可；同一天最多触发一次 KV 读。
 */
export async function getPlayerNamesInRange(
  env: Env,
  fromDate: string,
  toDate: string,
): Promise<PlayerNamesTimeSeries> {
  const merged: PlayerNamesTimeSeries = {}

  // 分片互不重叠，读取可并行：串行 7 次最多吃掉 7 倍的边缘往返延迟
  const shards = await Promise.all(
    eachUtcDate(fromDate, toDate).map((date) => getPlayerNamesForDate(env, date)),
  )

  for (const shard of shards) {
    for (const [serverId, records] of Object.entries(shard)) {
      merged[serverId] = { ...merged[serverId], ...records }
    }
  }

  return merged
}

/** 删除日期键早于 cutoffDate（YYYY-MM-DD）的过期分片，返回删除数量 */
export async function purgePlayerNamesBefore(env: Env, cutoffDate: string): Promise<number> {
  let cursor: string | undefined
  let deleted = 0

  do {
    const page = await env.KV_SERVERS.list({ prefix: PLAYER_NAMES_PREFIX, cursor })

    for (const key of page.keys) {
      // 键形如 servers_players_2026-09-26，日期串字典序与时间序一致，可直接比较
      if (key.name.slice(PLAYER_NAMES_PREFIX.length) >= cutoffDate) {
        continue
      }

      await env.KV_SERVERS.delete(key.name)
      deleted++
    }

    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)

  return deleted
}