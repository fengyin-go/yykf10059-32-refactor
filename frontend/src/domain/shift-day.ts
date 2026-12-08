import type { EntryRow } from '@/data/types'
import { listRows } from '@/data/local-store'

// ── 班日取数约定 ──
// 签发（aggregateReadingsToReport）与明细（getReportDetails）共用同一套取数口径，
// 日期截取与来源计数只在这里写一遍。默认班日为自然日；跨日班次（如夜班）由签发方
// 显式给出有效范围，并随签发快照留存，明细按同一范围复算。

/** 有效范围：含 start、不含 end；ISO 日期或日期时间字符串，按字典序比较 */
export type ShiftDayRange = { start: string; end: string }

/** 次日日期（YYYY-MM-DD）；无法解析时原样返回 */
export function nextDay(dateStr: string): string {
  const day = new Date(`${dateStr}T00:00:00Z`)
  if (Number.isNaN(day.getTime())) return dateStr
  return new Date(day.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/** 默认班日 = 自然日：[当日, 次日) */
export function shiftDayRange(dateStr: string): ShiftDayRange {
  return { start: dateStr, end: nextDay(dateStr) }
}

/** 时间戳是否落在有效范围内（含头不含尾） */
export function inShiftDayRange(timestamp: unknown, range: ShiftDayRange): boolean {
  const text = String(timestamp ?? '')
  if (!text) return false
  return text >= range.start && text < range.end
}

/** 一个班日交付的来源行 */
export type ShiftDaySources = {
  readings: EntryRow[]
  defects: EntryRow[]
  checkins: EntryRow[]
}

export function emptyShiftDaySources(): ShiftDaySources {
  return { readings: [], defects: [], checkins: [] }
}

/** 按有效范围取一个班日的全部来源行 */
export async function collectShiftDaySources(range: ShiftDayRange): Promise<ShiftDaySources> {
  const [readings, defects, checkins] = await Promise.all([
    listRows('reading'),
    listRows('defect'),
    listRows('checkin'),
  ])
  return {
    readings: readings.filter((row) => inShiftDayRange(row['抄表时间'], range)),
    defects: defects.filter((row) => inShiftDayRange(row['发现时间'], range)),
    checkins: checkins.filter((row) => inShiftDayRange(row['签到时间'], range)),
  }
}

/** 班日分类计数 */
export type ShiftDayCounts = {
  readings: number
  defects: number
  checkins: number
  abnormalReadings: number
}

export function countShiftDaySources(sources: ShiftDaySources): ShiftDayCounts {
  return {
    readings: sources.readings.length,
    defects: sources.defects.length,
    checkins: sources.checkins.length,
    abnormalReadings: sources.readings.filter((row) => row.abnormal).length,
  }
}
