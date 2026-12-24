import type { MapAuth } from './storage'

/** Minecraft 玩家名规则；解析出的文本必须先过这一关，避免页面改版把整段 HTML 塞进 KV */
const MC_NAME = /^[A-Za-z0-9_]{3,16}$/

/**
 * 在线态的唯一判据：.dot 默认是灰点 #3c4451（离线/历史），只有 .dot.on 才是绿点（在线）。
 * 不要反过来「排除 off/gray」——这个页面里每一行都是裸 class="dot"，反向判定会把整张
 * 历史榜单当成在线名单。
 */
const ONLINE_CLASS = 'on'

/** 地图请求超时：cron 每 5 分钟一轮，不能让一张慢图拖垮整轮 */
const MAP_TIMEOUT_MS = 5000

export interface MapPlayersResult {
  names: string[]
  /** 匹配到行但名字不合法（通常是页面结构变了），用于区分「解析失效」和「真没人在线」 */
  rejected: number
}

/**
 * 从服务器网页地图抓在线玩家名。
 *
 * 页面形态约定（服务端直出 HTML）：
 * - 每个玩家一行 <tr>，表头用 <th>，因此只有玩家行的 <td> 计数 > 0
 * - 第一个单元格 = 状态点 <span class="dot[ on]"> + 玩家名，其余单元格是统计列，忽略
 * - 只有状态点带 on 的独立 class token 才算在线；页面上的榜单单是历史玩家全量列表，
 *   不带 on 的行一律不计入
 *
 * 失败一律抛错，由调用方降级为「本轮无名字」，不影响玩家数曲线。
 */
export async function fetchMapPlayerNames(
  url: string,
  auth: MapAuth | undefined,
  maxPlayers: number,
): Promise<MapPlayersResult> {
  const headers: Record<string, string> = { Accept: 'text/html' }

  if (auth) {
    // Workers 的 fetch 不支持 URL 内嵌凭据，必须显式构造 Basic 头
    headers.Authorization = `Basic ${toBase64(`${auth.user}:${auth.pass}`)}`
  }

  const response = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(MAP_TIMEOUT_MS),
  })

  if (response.status === 401 || response.status === 403) {
    throw new Error(`Map rejected credentials (HTTP ${response.status})`)
  }

  if (!response.ok) {
    throw new Error(`Map returned HTTP ${response.status}`)
  }

  interface Row {
    name: string
    cells: number
    online: boolean | null
  }

  const rows: Row[] = []
  let current: Row | undefined

  // 流式解析，不把整页 HTML 读进内存字符串
  await new HTMLRewriter()
    .on('tr', {
      element(el) {
        current = { name: '', cells: 0, online: null }
        rows.push(current)
        el.onEndTag(() => {
          current = undefined
        })
      },
    })
    .on('td', {
      element() {
        if (current) {
          current.cells += 1
        }
      },
      text(t) {
        if (current && current.cells === 1) {
          current.name += t.text
        }
      },
    })
    .on('td span.dot', {
      element(el) {
        if (!current || current.cells !== 1) {
          return
        }

        const className = (el.getAttribute('class') ?? '').toLowerCase()
        // 按空白切成 token 再比较，避免 dot online / dot nonstop 之类子串误命中
        current.online = className.split(/\s+/).includes(ONLINE_CLASS)
      },
    })
    .transform(response)
    .text()

  const names: string[] = []
  let rejected = 0

  for (const row of rows) {
    // 只收「确认在线」的行：既排除 on 缺失（历史榜单行），也排除没有状态点的其它表格
    if (row.cells === 0 || row.online !== true) {
      continue
    }

    // 玩家名不含空白，颜色码/换行一律去掉
    const name = row.name.replace(/\s+/g, '').replace(/§[0-9a-fk-or]/gi, '')

    if (!name) {
      continue
    }

    if (!MC_NAME.test(name)) {
      rejected += 1
      continue
    }

    if (!names.includes(name)) {
      names.push(name)
    }
  }

  return { names: names.slice(0, maxPlayers), rejected }
}

/** btoa 只接受 Latin-1，凭据里有非 ASCII 时给出明确错误而不是 InvalidCharacterError */
function toBase64(value: string): string {
  // 只接受 Latin-1 可见区间：btoa 对其它字符抛 InvalidCharacterError，先说清楚
  if (!/^[\u0020-\u00ff]*$/.test(value)) {
    throw new Error('Map credentials must be ASCII (Latin-1)')
  }

  return btoa(value)
}
