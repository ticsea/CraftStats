import type { StatusResult } from './protocol/status'
import type { ServerDescription } from './storage'

import { status } from './protocol/status'

interface PlayerSampleItem {
  id?: string
  uuid?: string
  name?: string
  name_clean?: string
  name_raw?: string
}

interface ApiResponse {
  online: boolean
  players: {
    online: number
    max: number
    sample?: PlayerSampleItem[]
    list?: PlayerSampleItem[]
  }
  icon?: string
  favicon?: string
}

// PING_ALIASES 在同一个 isolate 内是不变的，按原始字符串记忆化，
// 避免「每服 × 每次重试」都重新 JSON.parse 一次
let aliasesSource: string | undefined
let aliasesCache: Record<string, string> = {}

function getPingAliases(env: Env): Record<string, string> {
  const raw = env.PING_ALIASES

  if (raw !== aliasesSource) {
    aliasesCache = raw ? JSON.parse(raw) : {}
    aliasesSource = raw
  }

  return aliasesCache
}

export async function ping(env: Env, server: ServerDescription, attempts: number = 1) {
  const hostAliases = getPingAliases(env)
  const host = hostAliases[server.address] || server.address
  const statusUrl = server.type === 'JAVA' ? env.STATUS_URL : env.BEDROCK_STATUS_URL

  if (!statusUrl && server.type === 'BEDROCK') {
    console.error('You need to define BEDROCK_STATUS_URL for Bedrock servers.')
    return undefined
  }

  for (let i = 1; i <= attempts; i++) {
    try {
      const result = statusUrl ? await fetchStatusFromUrl(statusUrl, host) : await status(host)

      if (!result) {
        console.error(`Ping attempt ${i}/${attempts} failed for ${server.address}.`)
        continue
      }

      return result
    } catch (e) {
      console.error(`Ping attempt ${i}/${attempts} threw for ${server.address}.`, e)
    }
  }

  return undefined
}

async function fetchStatusFromUrl(url: string, host: string) {
  const response = await fetch(url.replace('{address}', encodeURIComponent(host)), {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'CraftStats',
    },
  })

  if (!response.ok) {
    throw new Error(`Status endpoint returned HTTP ${response.status} for ${host}.`)
  }

  const data = await response.json<ApiResponse>()

  if (!data.online) {
    return undefined
  }

  // 兼容不同 status endpoint (例如 mcstatus.io 返回的是 players.list，标准 SLP 返回的是 players.sample)
  const rawList = data.players.sample ?? data.players.list
  const sample = rawList?.map((p) => ({
    id: p.id ?? p.uuid ?? '',
    name: p.name_clean || p.name || p.name_raw || '',
  }))

  return {
    players: {
      online: data.players.online,
      max: data.players.max,
      sample,
    },
    favicon: data.icon ?? data.favicon,
  } as StatusResult
}
