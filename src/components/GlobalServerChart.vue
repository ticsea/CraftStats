<script setup lang="ts">
import type { Chart } from 'highcharts'
import type { PlayerNamesTimeSeries, ServerDescription } from '@/api'

import { computed, onMounted, onUnmounted, ref, shallowRef, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { fetchPlayerNamesInRange, fetchStats } from '@/api'
import { createServersChart } from '@/charts'
import BLoader from '@/components/BLoader.vue'

const { t } = useI18n()
const chart = useTemplateRef('servers-chart')

const chartInstance = shallowRef<Chart>()
const loading = ref(true)
const mounted = ref(false)
const error = ref<unknown>()

const props = defineProps<{ servers: ServerDescription[]; names: PlayerNamesTimeSeries }>()

/**
 * 玩家名合并源：recent（近 2 小时，由 HomeView 轮询提供）+ 历史分片（近 30 天，按天懒加载）。
 * 用 shallowRef 避免深层响应式开销——只整体替换，不做逐字段追踪。
 */
const historyNames = shallowRef<PlayerNamesTimeSeries>({})

/**
 * 把秒级时间戳的玩家名折叠成「分钟」索引。
 *
 * 后端 /api/servers/stats 的时间点只精确到分钟（YYYY-MM-DD + HH:mm），
 * 而玩家名的键是 cron 触发时刻的秒级键（YYYY-MM-DDTHH:mm:ssZ）。
 * 两者直接比对只有 cron 秒恰好为 0 时才命中，因此统一降级到分钟——
 * cron 最快每分钟一次，同一分钟内不会有第二个采样点，分钟键唯一。
 */
function toMinuteIndex(names: PlayerNamesTimeSeries): PlayerNamesTimeSeries {
  const index: PlayerNamesTimeSeries = {}

  for (const [serverId, records] of Object.entries(names)) {
    const byMinute: Record<string, string[]> = {}
    for (const [timestamp, players] of Object.entries(records)) {
      if (Array.isArray(players)) {
        byMinute[timestamp.slice(0, 16)] = players
      }
    }
    index[serverId] = byMinute
  }

  return index
}

/**
 * recent 优先：两者在最近 2 小时重叠，recent 每次轮询刷新、更新更及时。
 * props.names 为响应式、historyNames 整体替换，用 computed 只在数据变化时重建索引，
 * tooltip 每次渲染只是 O(1) 查表。
 */
const minuteIndex = computed(() => toMinuteIndex(mergeNames(historyNames.value, props.names)))

/** 闭包内调用时才读取 props/historyNames，保证刷新后 tooltip 始终取到最新数据 */
function getNames(serverId: string, minute: string) {
  return minuteIndex.value[serverId]?.[minute]
}

/** 正在请求中的区间，避免缩放抖动时重复发起相同请求 */
const pendingRanges = new Set<string>()

onMounted(async () => {
  mounted.value = true

  try {
    const stats = await fetchStats()
    const instance = await createServersChart(
      chart.value,
      props.servers,
      stats,
      t,
      getNames,
      handleVisibleRangeChange,
    )

    if (!mounted.value) {
      // Destroy chart if component was unmounted during awaiting before assignment
      instance?.destroy()
      return
    }

    chartInstance.value = instance
  } catch (e) {
    console.error(e)
    error.value = e
  } finally {
    loading.value = false
  }
})

onUnmounted(() => {
  mounted.value = false
  chartInstance.value?.destroy()
  chartInstance.value = undefined
})

/**
 * 一次最多加载 MAX_LOAD_DAYS 天：更早的历史点后端可能仍有数据，
 * 但为控制请求体积，超出部分不拉取（tooltip 表现为无玩家名）。
 */
const MAX_LOAD_DAYS = 7

/** 图表可见区间变化（rangeSelector / 缩放）时按需拉取历史玩家名 */
function handleVisibleRangeChange(from: string, to: string) {
  // 钳制到今天往前 MAX_LOAD_DAYS 天
  const earliest = shiftUtcDate(new Date(), -(MAX_LOAD_DAYS - 1))
  const safeFrom = from < earliest ? earliest : from

  if (safeFrom > to) {
    return
  }

  void loadHistoryNames(safeFrom, to)
}

async function loadHistoryNames(from: string, to: string) {
  const key = `${from}:${to}`
  if (pendingRanges.has(key)) {
    return
  }

  pendingRanges.add(key)

  try {
    const data = await fetchPlayerNamesInRange(from, to)

    if (!mounted.value) {
      return
    }

    // 与已有数据合并：不同区间的请求结果需要累积，不能互相覆盖
    historyNames.value = mergeNames(historyNames.value, data)
  } catch (e) {
    // 历史玩家名属于增强功能，失败时静默降级为「不显示名字」，不影响图表本身
    console.warn('Failed to load historical player names', e)
  } finally {
    pendingRanges.delete(key)
  }
}

/**
 * 逐层合并玩家名数据。
 *
 * 不能直接 `{ ...base, ...next }`：顶层 key 是 serverId，浅合并会让后一次请求
 * 整个覆盖掉同一服务器的旧记录，先前加载过的日期就丢了（缩放来回切换时必现）。
 * 时间戳分片互不重叠，所以第二层按时间戳合并即可。
 */
function mergeNames(base: PlayerNamesTimeSeries, next: PlayerNamesTimeSeries): PlayerNamesTimeSeries {
  const merged: PlayerNamesTimeSeries = { ...base }

  for (const [serverId, records] of Object.entries(next)) {
    merged[serverId] = { ...merged[serverId], ...records }
  }

  return merged
}

function shiftUtcDate(date: Date, days: number): string {
  return new Date(date.getTime() + days * 86_400_000).toISOString().slice(0, 10)
}
</script>

<template>
  <div class="box mb-4">
    <BLoader v-if="loading || error" :error />

    <div ref="servers-chart" />
  </div>
</template>
