import type { Point, SeriesSplineOptions } from 'highcharts'
import type { ServerDescription, ServerStats } from './api'

import Highcharts from 'highcharts'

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

export async function createServersChart(
  element: HTMLElement | null,
  servers: ServerDescription[],
  stats: ServerStats[],
  translate: (key: string, count?: number) => string,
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
        dataGrouping: {
          approximation: 'high',
        },
      }
    })
    .filter((value) => value.data?.length)

  insertCustomClasses(colors)

  return Highcharts.stockChart(element, {
    lang: { rangeSelectorZoom: undefined },
    chart: { type: 'spline', styledMode: true },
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
    tooltip: { split: false, shared: true, xDateFormat: '%[YebHM]' },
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
