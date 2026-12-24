import type { ServerDescription, ServerStats } from './storage'

import { ping } from './pinger'
import { fetchMapPlayerNames } from './map'
import {
  isValidIcon,
  getMapAuth,
  getPlayerNames,
  getPlayerNamesForDate,
  getRecentStats,
  getServers,
  getServerIcon,
  getServerStats,
  purgePlayerNamesBefore,
  putPlayerNames,
  putPlayerNamesForDate,
  putRecentStats,
  putServerIcon,
  putServerStats,
} from './storage'
import { subDays, subMinutes } from './utils/dates'

export async function handleScheduled(scheduledTime: number, env: Env) {
  try {
    await pingServers(env, new Date(scheduledTime))
  } catch (e) {
    console.error('Error while pinging servers', e)

    if (env.WEBHOOK_URL) {
      try {
        await fetch(env.WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: `**CraftStats** An error occurred on cron: \`${e}\``,
          }),
        })
      } catch (webhookError) {
        console.error('Error while sending error to webhook', webhookError)
      }
    }
    throw e
  }
}

async function pingServers(env: Env, now: Date): Promise<void> {
  const globalPingInterval = Number(env.GLOBAL_PING_INTERVAL) || 15
  const pingAttempts = Number(env.PING_ATTEMPTS) || 1

  const shouldArchive = now.getUTCMinutes() % globalPingInterval === 0
  const playerCountByServerId: Record<string, number> = {}
  const currentSampleNames: Record<string, string[]> = {}

  const servers = await getServers(env)

  const recordPlayerSamples = env.RECORD_PLAYER_SAMPLES !== 'false'
  const maxSamplePlayers = Number(env.MAX_SAMPLE_PLAYERS) || 20

  for (const server of servers) {
    try {
      const result = await ping(env, server, pingAttempts)

      if (!result) {
        playerCountByServerId[server.id] = -1
        continue
      }

      const favicon = result.favicon
      playerCountByServerId[server.id] = result.players.online


      if (recordPlayerSamples && server.type === 'JAVA' && result.players.sample) {
        // 清理 Minecraft 颜色代码（如 §6、§f 等），过滤空字符串，并限制上限
        const cleanedNames = result.players.sample
          .map((p) => p.name.replace(/§[0-9a-fk-or]/gi, '').trim())
          .filter(Boolean)
          .slice(0, maxSamplePlayers)

        if (cleanedNames.length > 0) {
          currentSampleNames[server.id] = cleanedNames
        }
      }

      // 图标只在归档轮次检查，且只读该服务器自己的那一个键：
      // 命中变化才写，避免每轮都读/写整包图标
      if (shouldArchive && favicon && isValidIcon(favicon)) {
        const currentIcon = await getServerIcon(env, server.id)

        if (currentIcon !== favicon) {
          await putServerIcon(env, server.id, favicon)
          console.log(`Updated icon for ${server.address}`)
        }
      }
    } catch (e) {
      playerCountByServerId[server.id] = -1
      console.warn(`Unable to ping ${server.address}: ${e}`)
    }
  }

  await updateRecentStats(env, servers, playerCountByServerId, now)
  if (recordPlayerSamples) {
    await fillNamesFromMaps(env, servers, currentSampleNames, maxSamplePlayers)
    await updateRecentPlayerNames(env, servers, currentSampleNames, now)
  }

  if (shouldArchive) {
    await updateStats(env, servers, playerCountByServerId, now)

    // 历史玩家名与统计曲线同频归档（每 GLOBAL_PING_INTERVAL 分钟一次），
    // 写入当天分片，使全局图表的历史 tooltip 也能展示玩家名
    if (recordPlayerSamples) {
      await archivePlayerNamesForDate(env, servers, currentSampleNames, now)
    }
  }
}

/**
 * SLP 的 players.sample 是可选字段，很多服务器会隐藏它；此时回退到用户配置的网页地图。
 *
 * 只补「名字」：玩家数始终以 SLP 为准，地图的在线数包含隐身/跨世界/缓存滞后，语义不同。
 * 失败只降级为本轮无名字，不写空数组，避免把「没采到」伪装成「没人在线」。
 */
async function fillNamesFromMaps(
  env: Env,
  servers: ServerDescription[],
  namesByServer: Record<string, string[]>,
  maxPlayers: number,
) {
  for (const server of servers) {
    if (!server.map?.url || namesByServer[server.id]?.length) {
      continue
    }

    try {
      const auth = await getMapAuth(env, server.id)
      const { names, rejected } = await fetchMapPlayerNames(server.map.url, auth, maxPlayers)

      if (names.length > 0) {
        namesByServer[server.id] = names
      } else if (rejected > 0) {
        console.warn(
          `Map parser found no valid player name for ${server.address} (${rejected} rejected rows)`,
        )
      }
    } catch (e) {
      console.warn(`Unable to read map players for ${server.address}: ${e}`)
    }
  }
}

async function updateRecentStats(
  env: Env,
  servers: ServerDescription[],
  playerCounts: Record<string, number>,
  now: Date,
) {
  const recentTimestamp = now.toISOString().slice(0, 19) + 'Z' // Remove milliseconds
  const deleteAfterMinutes = Number(env.RECENT_DELETE_AFTER_MIN) || 15
  const deleteDate = subMinutes(now, deleteAfterMinutes).getTime()
  const serverIds = new Set(servers.map((s) => s.id))
  const recentStats = await getRecentStats(env)

  for (const server of servers) {
    const stats = recentStats[server.id] || {}

    Object.keys(stats)
      .filter((date) => Date.parse(date) < deleteDate)
      .forEach((date) => delete stats[date])

    stats[recentTimestamp] = playerCounts[server.id]

    recentStats[server.id] = stats
  }

  for (const serverId of Object.keys(recentStats)) {
    if (!serverIds.has(serverId)) {
      delete recentStats[serverId]
    }
  }

  await putRecentStats(env, recentStats)
}

async function updateRecentPlayerNames(
  env: Env,
  servers: ServerDescription[],
  sampleNames: Record<string, string[]>,
  now: Date,
) {
  const recentTimestamp = now.toISOString().slice(0, 19) + 'Z' // 和 updateRecentStats 保持一致格式
  const deleteAfterMinutes = Number(env.RECENT_DELETE_AFTER_MIN) || 15
  const deleteDate = subMinutes(now, deleteAfterMinutes).getTime()
  const serverIds = new Set(servers.map((s) => s.id))
  const recentPlayers = await getPlayerNames(env)
  // 写入前快照：内容没变就不写，避免「全员未采到样本」时也每天白写 288 次
  const snapshot = JSON.stringify(recentPlayers)

  for (const server of servers) {
    let records = recentPlayers[server.id] || {}

     // 类型守卫：丢弃旧的扁平格式（如 [null] 脏数据）  
    if (!records || typeof records !== 'object' || Array.isArray(records)) {  
        records = {}  
      }  
    
    // 过期清理旧数据
    Object.keys(records)
      .filter((date) => Date.parse(date) < deleteDate)
      .forEach((date) => delete records[date])

    if (sampleNames[server.id] && sampleNames[server.id].length > 0) {
      records[recentTimestamp] = sampleNames[server.id]
    }

    recentPlayers[server.id] = records
  }

  // 清理已移除的服务器
  for (const serverId of Object.keys(recentPlayers)) {
    if (!serverIds.has(serverId)) {
      delete recentPlayers[serverId]
    }
  }

  if (JSON.stringify(recentPlayers) === snapshot) {
    return
  }

  await putPlayerNames(env, recentPlayers)
}

/**
 * 将本次采样归档进当天的玩家名分片（UTC 日期）。
 *
 * 与 updateRecentPlayerNames 的区别：
 * - recent key  保留 RECENT_DELETE_AFTER_MIN 分钟，供单服图表使用
 * - 按天分片    保留 PLAYER_NAMES_DELETE_AFTER_DAYS 天，供全局图表历史 tooltip 使用
 *
 * 两者写入的时间戳格式一致（均为 cron 时刻，UTC 精确到秒），
 * 因此前端可用同一套匹配逻辑查 recent 与历史数据。
 */
async function archivePlayerNamesForDate(
  env: Env,
  servers: ServerDescription[],
  sampleNames: Record<string, string[]>,
  now: Date,
) {
  const timestamp = now.toISOString().slice(0, 19) + 'Z'
  const utcDate = now.toISOString().slice(0, 10) // 分片键必须用 UTC，避免时区错位
  const deleteAfterDays = Number(env.PLAYER_NAMES_DELETE_AFTER_DAYS) || 30
  const serverIds = new Set(servers.map((s) => s.id))

  const shard = await getPlayerNamesForDate(env, utcDate)

  for (const server of servers) {
    const records = shard[server.id] || {}
    const names = sampleNames[server.id]

    if (names && names.length > 0) {
      records[timestamp] = names
    }

    shard[server.id] = records
  }

  // 清理已移除的服务器，避免分片里残留已删除服务器的玩家名
  for (const serverId of Object.keys(shard)) {
    if (!serverIds.has(serverId)) {
      delete shard[serverId]
    }
  }

  await putPlayerNamesForDate(env, utcDate, shard)

  // 顺带清理过期分片；cutoffDate 取保留期之前的当天（当天分片仍需保留）
  const cutoffDate = subDays(now, deleteAfterDays).toISOString().slice(0, 10)

  // 清理是日粒度工作：原来每个归档轮次都 list 一次（96 次/日），改为每小时整点一次（24 次/日）
  if (now.getUTCMinutes() === 0) {
    await purgePlayerNamesBefore(env, cutoffDate)
  }
}


async function updateStats(
  env: Env,
  servers: ServerDescription[],
  playerCounts: Record<string, number>,
  now: Date,
) {
  const currentDateTime = now.toISOString()
  const currentDate = currentDateTime.slice(0, 10) // YYYY-MM-DD
  const currentTime = currentDateTime.slice(11, 16) // HH:mm
  const serverStats = await getServerStats(env)

  for (const server of servers) {
    if (!serverStats.some((value) => value.serverId === server.id)) {
      serverStats.push({ serverId: server.id, stats: {} })
    }
  }

  for (const stats of serverStats) {
    const players = playerCounts[stats.serverId]

    if (players === undefined) {
      continue
    }

    if (players > (stats.record?.players ?? -1)) {
      stats.record = { players, date: currentDateTime }
    }

    stats.stats[currentDate] ??= {}
    stats.stats[currentDate][currentTime] = players
  }

  await putServerStats(env, purgeStats(env, servers, serverStats, now))
}

function purgeStats(env: Env, servers: ServerDescription[], stats: ServerStats[], now: Date) {
  const deleteAfterDays = Number(env.GLOBAL_DELETE_AFTER_DAYS) || 120
  const deleteDate = subDays(now, deleteAfterDays).getTime()

  for (const serverStats of stats) {
    Object.keys(serverStats.stats)
      .filter((date) => Date.parse(date) < deleteDate)
      .forEach((date) => delete serverStats.stats[date])
  }

  // Purge stats for deleted servers
  return stats.filter((server) => servers.some((s) => s.id === server.serverId))
}
