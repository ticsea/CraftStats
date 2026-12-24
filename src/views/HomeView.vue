<script setup lang="ts">
import type { PlayerCountTimeSeries, PlayerNamesTimeSeries, ServerDescription } from '@/api.ts'

import { onMounted, onUnmounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { fetchPlayerNames, fetchRecentStats, fetchServers, sortServers } from '@/api.ts'
import { setChartsLocale } from '@/charts.ts'
import BLoader from '@/components/BLoader.vue'
import ServerBox from '@/components/ServerBox.vue'
import GlobalServerChart from '@/components/GlobalServerChart.vue'

const { locale, t } = useI18n()

const error = ref<unknown>()
const loading = ref(true)
const enableServersChart = ref(false)
const showServersChart = ref(false)
const servers = reactive<ServerDescription[]>([])
const stats = reactive<PlayerCountTimeSeries>({})
const playerNames = ref<PlayerNamesTimeSeries>({})

let refreshTimer: number | undefined

onMounted(async () => {
  setChartsLocale(locale.value)

  try {
    const [localServers, localStats, localPlayerNames] = await Promise.all([
      fetchServers(),
      fetchRecentStats(),
      fetchPlayerNames().catch(() => ({})),
    ])

    playerNames.value = localPlayerNames || {}
    servers.push(...sortServers(localServers, localStats))
    Object.assign(stats, localStats)

    // cron 每 5 分钟才产生一个新样本，60s 轮询有 4/5 次读到完全相同的数据；
    // 间隔对齐到 5 分钟，KV 读次数直接降到 1/5
    refreshTimer = setInterval(refreshStats, 300_000)
  } catch (e) {
    console.error(e)
    error.value = e
  } finally {
    loading.value = false
  }
})

onUnmounted(() => clearInterval(refreshTimer))

async function refreshStats() {
  try {
    const [newStats, newPlayerNames] = await Promise.all([
      fetchRecentStats(),
      fetchPlayerNames().catch(() => ({})),
    ])
    Object.assign(stats, newStats)
    if (newPlayerNames) {
      playerNames.value = newPlayerNames
    }
  } catch (e) {
    console.warn('Failed to refresh stats', e)
  }
}

function toggleServersChart() {
  enableServersChart.value = true
  showServersChart.value = !showServersChart.value
}
</script>

<template>
  <Teleport v-if="!loading && !error" to="#navbar-stack">
    <button @click="toggleServersChart" type="button" class="btn btn-primary">
      {{ t(showServersChart ? 'hide' : 'show') }}
    </button>
  </Teleport>

  <BLoader v-if="loading || error" :error />

  <main v-else class="mb-4">
    <transition name="fade">
      <div v-if="enableServersChart" v-show="showServersChart">
        <GlobalServerChart :servers :names="playerNames" />
      </div>
    </transition>

    <div class="row gx-xl-4 gy-4">
      <div v-for="(server, i) in servers" :key="server.id" class="col-lg-6">
        <ServerBox
          :server="server"
          :stats="stats[server.id] || {}"
          :names="playerNames[server.id] || {}"
          :position="i + 1"
        />
      </div>
    </div>
  </main>
</template>

<style scoped lang="scss">
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.3s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
