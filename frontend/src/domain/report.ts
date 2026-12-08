import type { EntryRow } from '@/data/types'
import { listRows } from '@/data/local-store'
import type { ShiftDayCounts, ShiftDayRange, ShiftDaySources } from './shift-day'
import { collectShiftDaySources, countShiftDaySources, emptyShiftDaySources, shiftDayRange } from './shift-day'

export const MODULE = 'report'
export const ENTITY = '巡检日报'
export const NAME = '巡检日报'
export const OPERATION_TERM = "提交日报"
export const FIELDS = ["日报日期","巡检区域","异常项数","处理状态","登记编号","负责人","生效版本","附注"]
export const REQUIRED_FIELDS = ["日报日期","巡检区域"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"提交日报": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}状态记录`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
  }
}

// ── 签发版本快照 ──
// 每次签发/重新出具都把当次交付的来源行、分类计数与有效范围冻结成一个版本，
// 同次签发的总数与明细永远来自这同一个有效范围；更正只产生新版本，不改旧版本。

/** 更正规迹：哪一项由几改到几 */
export type ReportCorrection = { item: string; from: string; to: string }

/** 一次签发交付的版本快照 */
export type ReportVersionRecord = {
  version: string
  issuedAt: string
  range: ShiftDayRange
  counts: ShiftDayCounts
  sources: ShiftDaySources
  corrections: ReportCorrection[]
}

/** 版本记录在日报行上的存放字段（非列表字段，不进表格与导出） */
export const REPORT_VERSIONS_FIELD = '版本记录'

export function parseVersionRecords(report: EntryRow): ReportVersionRecord[] {
  try {
    const parsed = JSON.parse(String(report[REPORT_VERSIONS_FIELD] ?? '[]')) as unknown
    return Array.isArray(parsed) ? (parsed as ReportVersionRecord[]) : []
  } catch {
    return []
  }
}

/** 当前生效的版本快照（最后一次出具） */
export function currentVersionRecord(report: EntryRow): ReportVersionRecord | null {
  const records = parseVersionRecords(report)
  return records.length ? records[records.length - 1] : null
}

/** 指定版本的快照；找不到返回 null */
export function versionRecordOf(report: EntryRow, version: string): ReportVersionRecord | null {
  return parseVersionRecords(report).find((record) => record.version === version) ?? null
}

/** 日报当前生效的取数范围；无快照的旧日报按班日约定取自然日 */
export function reportRangeOf(report: EntryRow): ShiftDayRange {
  return currentVersionRecord(report)?.range ?? shiftDayRange(String(report['日报日期'] ?? ''))
}

/** 按班日找已有日报（同一班日重复出具时沿用其签发号）；有多份时取最新一份 */
export async function findReportByShiftDay(dateStr: string): Promise<EntryRow | null> {
  const reports = await listRows('report')
  const matched = reports.filter((row) => String(row['日报日期'] ?? '') === dateStr)
  return matched.length ? matched[matched.length - 1] : null
}

/** 按签发号（登记编号）找日报 */
export async function findReportByNo(reportNo: string): Promise<EntryRow | null> {
  if (!reportNo) return null
  const reports = await listRows('report')
  return reports.find((row) => String(row['登记编号'] ?? '') === reportNo) ?? null
}

/** 生效版本顺延：v1.0 → v1.1；无法解析时从 v1.1 起 */
export function nextVersionLabel(current: string): string {
  const match = /^v(\d+)\.(\d+)$/.exec(current.trim())
  if (!match) return 'v1.1'
  return `v${match[1]}.${Number(match[2]) + 1}`
}

/** 对比两次交付的读数行，列出哪一项由几改到几（按行号对齐） */
export function diffReadingValues(previous: EntryRow[], next: EntryRow[]): ReportCorrection[] {
  const corrections: ReportCorrection[] = []
  for (const row of next) {
    const before = previous.find((item) => Number(item.id) === Number(row.id))
    if (!before) continue
    const from = String(before['当前读数'] ?? '')
    const to = String(row['当前读数'] ?? '')
    if (from !== to) {
      corrections.push({ item: String(row['仪表编号'] ?? row['登记编号'] ?? row.id), from, to })
    }
  }
  return corrections
}

/** 已交班判定：来源行已随状态为「已确认」的日报交付过，更正不得覆盖原值 */
export async function isSourceHandedOver(moduleKey: keyof ShiftDaySources, id: number): Promise<boolean> {
  const reports = await listRows('report')
  for (const report of reports) {
    if (report.status !== '已确认') continue
    for (const record of parseVersionRecords(report)) {
      if (record.sources[moduleKey].some((row) => Number(row.id) === id)) return true
    }
  }
  return false
}

// ── 跨模块：日报详情 ──
export type ReportDetails = {
  report: EntryRow | null
  defects: number
  readings: number
  checkins: number
  abnormalReadings: number
  /** 实际交付的来源行，供逐行复算 */
  sources: ShiftDaySources
  /** 本次出具所用的有效范围；无记录时为 null */
  range: ShiftDayRange | null
  /** 本次明细对应的生效版本 */
  version: string
  /** 本次出具相对上一版的更正规迹 */
  corrections: ReportCorrection[]
}

function emptyReportDetails(): ReportDetails {
  return {
    report: null,
    defects: 0,
    readings: 0,
    checkins: 0,
    abnormalReadings: 0,
    sources: emptyShiftDaySources(),
    range: null,
    version: '',
    corrections: [],
  }
}

async function buildReportDetails(report: EntryRow, version?: string): Promise<ReportDetails> {
  const record = version ? versionRecordOf(report, version) : currentVersionRecord(report)
  if (record) {
    // 同次签发的总数与明细来自同一个有效范围：直接取交付快照逐行复算
    return {
      report,
      defects: record.counts.defects,
      readings: record.counts.readings,
      checkins: record.counts.checkins,
      abnormalReadings: record.counts.abnormalReadings,
      sources: record.sources,
      range: record.range,
      version: record.version,
      corrections: record.corrections,
    }
  }
  // 没有快照的旧日报：按班日取数约定现算，与签发同一口径
  const range = shiftDayRange(String(report['日报日期'] ?? ''))
  const sources = await collectShiftDaySources(range)
  const counts = countShiftDaySources(sources)
  return {
    report,
    defects: counts.defects,
    readings: counts.readings,
    checkins: counts.checkins,
    abnormalReadings: counts.abnormalReadings,
    sources,
    range,
    version: String(report['生效版本'] ?? ''),
    corrections: [],
  }
}

export async function getReportDetails(reportId: number, version?: string): Promise<ReportDetails> {
  const reports = await listRows('report')
  const report = reports.find(r => Number(r.id) === reportId) ?? null
  if (!report) return emptyReportDetails()
  return buildReportDetails(report, version)
}

/** 按签发号打开日报明细；version 缺省为当前生效版本 */
export async function getReportDetailsByNo(reportNo: string, version?: string): Promise<ReportDetails> {
  const report = await findReportByNo(reportNo)
  if (!report) return emptyReportDetails()
  return buildReportDetails(report, version)
}

// ── 日报异常统计 ──
export async function getReportAbnormalStats(): Promise<{ date: string; abnormalCount: number }[]> {
  const reports = await listRows("report")
  return reports.map(r => ({ date: String(r["日报日期"] ?? ""), abnormalCount: Number(r["异常项数"] ?? 0) })).sort((a, b) => a.date.localeCompare(b.date))
}

// ── 周趋势 ──
export async function getWeeklyTrend(): Promise<Record<string, number>> {
  const reports = await listRows("report")
  const trend: Record<string, number> = {}
  for (const r of reports) {
    const date = String(r["日报日期"] ?? "")
    if (date) trend[date] = Number(r["异常项数"] ?? 0)
  }
  return trend
}
