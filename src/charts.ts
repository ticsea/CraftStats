import type { Chart, Point, SeriesSplineOptions } from 'highcharts'
import type { ServerDescription, ServerStats } from './api'

import Highcharts from 'highcharts'

/** 单个服务器在全局图表 tooltip 中最多展示的玩家名数量，超出部分以省略号收尾 */
const MAX_NAMES_IN_TOOLTIP = 8

/**
 * Highcharts 的默认 pointFormat。
 * styledMode 下的 `styledModeFormat` 类名替换由 point.tooltipFormatter 内部完成，
 * 因此这里只需提供原始格式串，即可完全复刻 Highcharts 的默认渲染。
 */
const DEFAULT_POINT_FORMAT = '<span style="color:{point.color}">●</span> {series.name}: <b>{point.y}</b><br/>'

/**
 * 离线点的行：y 为 null 时没有数值可展示，只输出「服务器名」，文案由调用方补。
 * 同样交给 point.tooltipFormatter 渲染，以复用 styledMode 下的颜色类名替换。
 */
const OFFLINE_POINT_FORMAT = '<span style="color:{point.color}">●</span> {series.name}:'

/** 玩家名来自被监控的远程 MC 服务器，属于不可信输入，插入 tooltip HTML 前必须转义 */
function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }

  return value.replace(/[&<>"']/g, (char) => entities[char] ?? char)
}

function mapServerStats(stats: ServerStats) {
  return Object.entries(stats.stats).flatMap(([date, dailyStats]) => {
    return Object.entries(dailyStats).map(([time, count]) => [
      Date.parse(`${date}T${time}:01.000Z`), // Add one second to avoid being at boundary
      count >= 0 ? count : null,
    ])
  })
}

export function setChartsLocale(locale: string) {
  if (locale === 'en' && !new Date().toLocaleString().endsWith('M')) {
    locale = 'en-GB' // Use 24-hour format if it's the browser format
  }

  Highcharts.setOptions({
    lang: { locale },
  })
}

export function createSingleServerChart(
  element: HTMLElement | null,
  stats: Record<string, number>,
  dataLabel: string,
  getNames?: (timestamp: string) => string[] | undefined,
) {
  const data = Object.entries(stats).map(([date, count]) => {
    return [Date.parse(date), count >= 0 ? count : null]
  })

  if (element === null) {
    return
  }

  return new Highcharts.Chart({
    chart: {
      renderTo: element,
      type: 'spline',
      animation: true,
      spacingLeft: 0,
      spacingBottom: 0,
      styledMode: true,
    },
    title: undefined,
    xAxis: { type: 'datetime' },
    yAxis: { title: undefined, floor: 0, allowDecimals: false },
    tooltip: {
      xDateFormat: '%[HM]',
      formatter(this: Point): string {
        // 仅用于 getNames 查 KV：与后端 recentTimestamp 格式一致（UTC）  
        const ts = new Date(this.x).toISOString().slice(0, 19) + 'Z'
        const list = getNames?.(ts)

        // 显示用 dateFormat：走 time.timezone，与 X 轴刻度一致（本地时区）  
        let html = `<b>${this.series.chart.time.dateFormat('%H:%M', this.x)}</b><br/>`
        html += `${this.series.name}: <b>${this.y}</b>`

        if (list && list.length > 0) {
          html += `<br/>玩家: ${list.join(', ')}`
        }
        return html
      },
    },
    time: { timezone: undefined },
    responsive: {
      rules: [
        {
          condition: {
            callback() {
              return window.innerWidth <= 576
            },
          },
          chartOptions: {
            chart: { height: 150 },
          },
        },
      ],
    },
    legend: { enabled: false },
    accessibility: { enabled: false },
    exporting: { enabled: false },
    credits: { enabled: false },
    series: [
      {
        name: dataLabel,
        marker: { enabled: false },
        type: 'spline',
        connectNulls: false,
        data,
      },
    ],
  })
}

/**
 * 解析某个 point 实际对应采样所在的「分钟」（YYYY-MM-DDTHH:mm，UTC）。
 *
 * 这里有三个必须绕开的坑：
 *
 * 1. **粒度不匹配（关键）**：后端 updateStats 把统计写成 `YYYY-MM-DD` + `HH:mm`
 *    两级键（`toISOString().slice(11, 16)`，秒被丢弃），而玩家名写成秒级键
 *    `slice(0, 19) + 'Z'`。前者还原成 `HH:mm:00` 只在 cron 秒恰好为 0 时才对得上，
 *    cron 实际触发时刻并非整分时永远匹配失败。因此这里统一降级到「分钟」比较——
 *    cron 最快每分钟一次，同一分钟内不会出现两个采样点，分钟键唯一且无歧义。
 * 2. mapServerStats 把原始采样点放在 `HH:mm:01.000Z`（刻意 +1s 避开刻度边界），
 *    所以未分组点需要回退 1s 才是真实采样时刻。
 * 3. Stock 图默认开启 dataGrouping——series 未显式写 `enabled` 时，
 *    Highcharts 用 `pick(dgOptions.enabled, chart.options.isStock)` 取默认值，
 *    即 stock 图恒为 true；再叠加 spline 的 groupPixelWidth 只有 2px，
 *    只要点数超过 plotWidth/2 就会分组（15 分钟采样 × 180 天 ≈ 17280 点，恒成立）。
 *    分组点的 x 是「分组起点」（对齐到刻度，anchor 默认 'start'），不是原始采样时间。
 *    因此分组点改用 series.groupMap[point.index].start 反查该分组覆盖的
 *    第一个原始采样点——Highcharts 自身索引 series.options.data 用的也是这个下标。
 *
 * 未分组时 series.groupMap 为 undefined（Highcharts 会显式置空），自然退化为 -1s 还原。
 */
function resolveSampleMinute(point: Point): string {
  const series = point.series
  // groupMap 属于 Highcharts 内部实现，未包含在公开类型中
  const group = (series as unknown as { groupMap?: { start: number }[] }).groupMap?.[point.index]
  // series.options 是各 series 类型的联合类型，取不到通用的 data 字段
  const rawData = (series.options as { data?: unknown[] }).data
  const raw = group ? rawData?.[group.start] : undefined

  // 原始数据可能是 [x, y] 数组，也可能是 { x, y } 对象，两种形态都要能取到 x
  let rawX: number | undefined
  if (Array.isArray(raw)) {
    rawX = typeof raw[0] === 'number' ? raw[0] : undefined
  } else if (raw && typeof raw === 'object') {
    const x = (raw as { x?: number }).x
    rawX = typeof x === 'number' ? x : undefined
  }

  return new Date((rawX ?? point.x) - 1000).toISOString().slice(0, 16)
}

export async function createServersChart(
  element: HTMLElement | null,
  servers: ServerDescription[],
  stats: ServerStats[],
  translate: (key: string, count?: number) => string,
  /**
   * 按 (serverId, 分钟) 查询该采样点的在线玩家名。
   * minute 为 UTC 的 YYYY-MM-DDTHH:mm——后端统计只精确到分钟，这里必须与其对齐，
   * 详见 resolveSampleMinute 的说明。
   */
  getNames?: (serverId: string, minute: string) => string[] | undefined,
  /**
   * 当前可见区间的 UTC 起止日期（YYYY-MM-DD）发生变化时回调，
   * 调用方可据此懒加载对应的历史玩家名分片。rangeSelector / 缩放均会触发。
   */
  onVisibleRangeChange?: (fromDate: string, toDate: string) => void,
) {
  if (element === null) {
    return
  }

  await import('highcharts/modules/stock')

  const serverDescriptions = Object.fromEntries(servers.map((server) => [server.id, server]))
  const colors: string[] = []

  const series = stats
    .map((value, index): SeriesSplineOptions => {
      const server = serverDescriptions[value.serverId]
      const data = mapServerStats(value)

      if (!server) {
        return { type: 'spline' } // Will be filtered out below
      }

      colors[index] = server.color || '#0000ff'

      return {
        name: server.name,
        colorIndex: index + 1,
        type: 'spline',
        connectNulls: true,
        data,
        // 通过 custom 携带 serverId，供 pointFormatter 反查该服务器的玩家名
        custom: { serverId: value.serverId },
        dataGrouping: {
          approximation: 'high',
        },
      }
    })
    .filter((value) => value.data?.length)

  insertCustomClasses(colors)

  /**
   * 把 x 轴当前可见区间转成 UTC 日期（YYYY-MM-DD）并回调给调用方。
   * 区间非法（NaN / 反向）时忽略本次通知；区间未变化时不重复通知。
   */
  let lastNotifiedRange = ''

  function notifyVisibleRange(chart: Chart): void {
    const extremes = chart.xAxis?.[0]?.getExtremes()

    if (!extremes || !Number.isFinite(extremes.min) || !Number.isFinite(extremes.max)) {
      return
    }

    const from = new Date(extremes.min).toISOString().slice(0, 10)
    const to = new Date(extremes.max).toISOString().slice(0, 10)
    const range = `${from}:${to}`

    // render 事件在每次重绘都会触发，此处去重避免缩放过程中反复请求
    if (from > to || range === lastNotifiedRange) {
      return
    }

    lastNotifiedRange = range
    onVisibleRangeChange?.(from, to)
  }

  /**
   * 单个服务器在全局图表 tooltip 中的一行：数值（或离线状态）+ 该采样点的玩家名。
   *
   * pointFormatter 与 nullFormatter 必须共用同一份实现：离线点（y === null）的
   * point.formatPrefix 是 'null'，Highcharts 会改去查 nullFormatter，
   * 只注册 pointFormatter 的话这一行会被整体跳过、渲染成空白。
   */
  function formatServersPoint(point: Point): string {
    // isNull 属于 Highcharts 内部属性，未包含在公开类型中
    if ((point as { isNull?: boolean }).isNull) {
      // y 为 null，没有数值可展示，改用「离线」文案
      return `${point.tooltipFormatter.call(point, OFFLINE_POINT_FORMAT)} ${translate('offline')}<br/>`
    }

    // 复用 Highcharts 默认渲染（内部会处理 styledMode 的 class 替换与数值格式化）
    let html = point.tooltipFormatter.call(point, DEFAULT_POINT_FORMAT)

    const serverId = point.series.options.custom?.serverId
    if (typeof serverId !== 'string' || !getNames) {
      return html
    }

    const list = getNames(serverId, resolveSampleMinute(point))

    if (list && list.length > 0) {
      const shown = list.slice(0, MAX_NAMES_IN_TOOLTIP).map(escapeHtml)
      const omitted = list.length - shown.length
      html += `${translate('players')}: ${shown.join(', ')}${omitted > 0 ? ` +${omitted}` : ''}<br/>`
    }

    return html
  }

  return Highcharts.stockChart(element, {
    lang: { rangeSelectorZoom: undefined },
    chart: {
      type: 'spline',
      styledMode: true,
      // Highcharts 的实例事件通过 chart.events 订阅（Chart#on / Axis#addEvent 均未包含在公开类型中）
      events: {
        load() {
          notifyVisibleRange(this)
        },
        // rangeSelector 切换与缩放都会触发重绘，据此按需懒加载历史玩家名
        render() {
          notifyVisibleRange(this)
        },
      },
    },
    rangeSelector: {
      buttons: [
        { type: 'day', count: 1, text: translate('days', 1) },
        { type: 'day', count: 7, text: translate('days', 7) },
        { type: 'month', count: 1, text: translate('months', 1) },
        { type: 'all', text: translate('all') },
      ],
      selected: 1,
    },
    yAxis: { opposite: true, floor: 0, allowDecimals: false },
    tooltip: {
      split: false,
      shared: true,
      xDateFormat: '%[YebHM]',
      // shared tooltip 下，Highcharts 的 bodyFormatter 会对每个 point 单独调用本函数，
      // 因此这里只负责「复刻默认行 + 追加该服务器的玩家名」，无需重写整段 tooltip 结构。
      pointFormatter(this: Point): string {
        return formatServersPoint(this)
      },
      // 离线点走的是 nullFormatter 而非 pointFormatter，两者必须同时注册
      nullFormatter(this: Point): string {
        return formatServersPoint(this)
      },
    },
    time: { timezone: undefined },
    accessibility: { enabled: false },
    legend: { enabled: true },
    exporting: { enabled: false },
    series,
  })
}

let customStyleSheet: CSSStyleSheet | undefined

function getCustomStyleSheet(): CSSStyleSheet | undefined {
  if (customStyleSheet) {
    return customStyleSheet
  }

  customStyleSheet = new CSSStyleSheet()
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, customStyleSheet]

  return customStyleSheet
}

function insertCustomClasses(colors: string[]) {
  const styleSheet = getCustomStyleSheet()

  if (!styleSheet) {
    return
  }

  const rules = colors
    .map((hex, i) => `.highcharts-color-${i + 1}{fill:${hex}!important;stroke:${hex}!important}`)
    .join('')

  styleSheet.replaceSync(rules)
}
