import type { EntryRow } from '@/data/types'
import { listRows, saveRows } from '@/data/local-store'
import { MODULE_BY_KEY } from '@/data/modules'
import type { ShiftDayCounts } from './shift-day'
import type { ReportCorrection, ReportDetails } from './report'
import { getReportDetailsByNo } from './report'

export const MODULE = 'review'
export const ENTITY = '日志复核'
export const NAME = '日志复核'
export const OPERATION_TERM = "提交复核"
export const FIELDS = ["记录编号","复核人员","复核意见","修订标志","登记编号","负责人","生效版本","附注"]
export const REQUIRED_FIELDS = ["记录编号","复核人员"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"提交复核": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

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

// ── 跨模块：复核关联模块 ──
export async function getReviewModule(reviewId: number): Promise<{ moduleKey: string; moduleName: string } | null> {
  const reviews = await listRows("review")
  const review = reviews.find(r => Number(r.id) === reviewId)
  if (!review) return null
  const recordNo = String(review["记录编号"] ?? "")
  for (const [key, meta] of MODULE_BY_KEY) {
    if (key === "review" || key === "bundle") continue
    if (recordNo.startsWith(key.toUpperCase().slice(0, 4))) {
      return { moduleKey: key, moduleName: meta.name }
    }
  }
  return null
}

// ── 复核状态统计 ──
export async function getReviewStatus(): Promise<{ total: number; pending: number; completed: number; revised: number }> {
  const reviews = await listRows("review")
  return {
    total: reviews.length,
    pending: reviews.filter(r => r.pending).length,
    completed: reviews.filter(r => r.status === "已确认").length,
    revised: reviews.filter(r => String(r["修订标志"] ?? "").includes("修订")).length,
  }
}

// ── 批量复核 ──
export async function batchReview(reviewIds: number[]): Promise<number> {
  const reviews = await listRows("review")
  let count = 0
  for (const id of reviewIds) {
    const idx = reviews.findIndex(r => Number(r.id) === id)
    if (idx >= 0 && reviews[idx].pending) {
      reviews[idx] = { ...reviews[idx], status: "已确认", pending: false }
      count++
    }
  }
  if (count > 0) {
    await saveRows("review", reviews)
  }
  return count
}

// ── 凭签发号回写复核清单 ──
// 日报签发/重新出具后，把取数结果回写到复核清单：待办以签发号（日报登记编号）为键，
// 生效版本固定为派工当时所用的版本。已确认的复核不重写，重新出具时另开一条待办。
export async function writeBackReviewForReport(input: {
  reportNo: string
  shiftDay: string
  version: string
  counts: ShiftDayCounts
  corrections: ReportCorrection[]
  dispatcher: string
}): Promise<void> {
  const { reportNo, shiftDay, version, counts, corrections, dispatcher } = input
  if (!reportNo) return
  const summary = `班日${shiftDay}取数：读数${counts.readings}、缺陷${counts.defects}、签到${counts.checkins}，异常读数${counts.abnormalReadings}（${version}）`
  const note = corrections.length
    ? `签发号${reportNo}；更正：${corrections.map((c) => `${c.item}由${c.from}改到${c.to}`).join('，')}`
    : `签发号${reportNo}，班日${shiftDay}`
  const reviews = await listRows('review')
  const open = reviews.filter((row) => String(row['记录编号'] ?? '') === reportNo && row.status !== '已确认')
  if (open.length) {
    const target = open[open.length - 1]
    const next = reviews.map((row) =>
      Number(row.id) === Number(target.id)
        ? {
            ...row,
            ['复核意见']: summary,
            ['生效版本']: version,
            ['修订标志']: corrections.length ? '修订' : String(row['修订标志'] ?? ''),
            ['附注']: note,
          }
        : row,
    )
    await saveRows('review', next)
    return
  }
  const meta = MODULE_BY_KEY.get('review')
  if (!meta) return
  const values: Record<string, string> = {
    ['记录编号']: reportNo,
    ['复核人员']: dispatcher,
    ['复核意见']: summary,
    ['修订标志']: corrections.length ? '修订' : '',
    ['登记编号']: `REVI-${Date.now()}`,
    ['负责人']: dispatcher,
    ['生效版本']: version,
    ['附注']: note,
  }
  const row: EntryRow = {
    id: Math.max(0, ...reviews.map((r) => Number(r.id) || 0)) + 1,
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field] ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  await saveRows('review', [...reviews, row])
}

// ── 复核人按签发编号重开日报明细 ──
// 待办上钉着派工当时所用的生效版本，重开时按该版本从签发快照里找回明细。
export async function getReviewReportDetails(reviewId: number): Promise<{
  review: EntryRow | null
  reportNo: string
  version: string
  details: ReportDetails | null
}> {
  const reviews = await listRows('review')
  const review = reviews.find((row) => Number(row.id) === reviewId) ?? null
  if (!review) return { review: null, reportNo: '', version: '', details: null }
  const reportNo = String(review['记录编号'] ?? '')
  const pinned = String(review['生效版本'] ?? '')
  const details = await getReportDetailsByNo(reportNo, pinned || undefined)
  return {
    review,
    reportNo,
    version: details.version || pinned,
    details: details.report ? details : null,
  }
}
