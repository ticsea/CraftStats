interface Env {
  ASSETS: Fetcher
  KV_SERVERS: KVNamespace
  PING_ATTEMPTS: string
  RECENT_DELETE_AFTER_MIN: string
  GLOBAL_PING_INTERVAL: string
  GLOBAL_DELETE_AFTER_DAYS: string
  RECORD_PLAYER_SAMPLES?: string
  MAX_SAMPLE_PLAYERS?: string
  /** 历史玩家名分片的保留天数（默认 30 天），与按天分片的清理逻辑相关 */
  PLAYER_NAMES_DELETE_AFTER_DAYS?: string
  /** 单次查询玩家名的最大范围天数（默认 7 天），用于限制 API 响应体积 */
  PLAYER_NAMES_MAX_RANGE_DAYS?: string
  WEBHOOK_URL?: string
  SERVERS_EDIT_TOKEN?: string
  PING_ALIASES?: string
  STATUS_URL?: string
  BEDROCK_STATUS_URL?: string
}

declare module '*.svg' {
  const svg: string
  export default svg
}

