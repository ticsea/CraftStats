import { fetcher } from 'itty-fetcher'

export type ServerIcons = Record<string, string>
export type PlayerCountTimeSeries = Record<string, Record<string, number>>

export type PlayerNamesTimeSeries = Record<string, Record<string, string[]>>  
  
export function fetchPlayerNames() {  
  return client.get<PlayerNamesTimeSeries>('/servers/players')  
}

/**
 * 按 UTC 日期范围（YYYY-MM-DD，闭区间）查询历史玩家名。
 * 服务端会将范围钳制在 PLAYER_NAMES_MAX_RANGE_DAYS 之内，超出部分不返回。
 */
export function fetchPlayerNamesInRange(fromDate: string, toDate: string) {
  // itty-fetcher 使用 query 而非 params 传递查询参数
  return client.get<PlayerNamesTimeSeries>('/servers/players/history', {
    query: { from: fromDate, to: toDate },
  })
}

/** 网页地图地址；只在这里出现，任何凭据都不随服务器列表返回 */
export interface ServerMap {
  url: string
}

/** 网页地图 Basic Auth 凭据，仅提交给后端，永远不会被读回 */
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

export const apiBaseUrl = `${window.location.origin}/api`

const client = fetcher({ base: apiBaseUrl })

export function fetchServers() {
  return client.get<ServerDescription[]>('/servers')
}

export function fetchStats() {
  return client.get<ServerStats[]>('/servers/stats')
}

export function fetchRecentStats() {
  return client.get<PlayerCountTimeSeries>('/servers/stats/recent')
}

export function saveServers(
  token: string,
  servers: ServerDescription[],
  icons: ServerIcons,
  mapAuth: Record<string, MapAuth>,
) {
  const params = { servers, icons, mapAuth }

  return client.post<unknown, Record<string, string>>('/servers', params, {
    headers: { Authorization: `Bearer ${token}` },
  })
}

export function encodeFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = (error) => reject(error)
    reader.readAsDataURL(file)
  })
}

export function sortServers(servers: ServerDescription[], serverStats: PlayerCountTimeSeries) {
  return servers
    .map((server): [ServerDescription, number] => {
      const stats = serverStats[server.id] || {}
      const latest = Object.keys(stats).reduce((a, b) => (a > b ? a : b), '')

      return [server, stats[latest] ?? -1]
    })
    .sort(([, playersA], [, playersB]) => playersB - playersA)
    .map(([server]) => server)
}
