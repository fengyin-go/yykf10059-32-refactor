/**
 * 班日取数约定与日报签发重构的验证脚本。
 * 在 Node 中运行（数据层在无浏览器时回退到内存 + 示例数据），覆盖：
 *  1. 既有行为保留：日期字段、分类计数、无记录时的返回结果
 *  2. 跨日班次：重新出具时验证沿用原日报编号与签发时的有效范围
 *  3. 同次签发的总数与明细来自同一个有效范围
 *  4. 已交班读数的更正不覆盖原值，重新出具指出哪一项由几改到几
 *  5. 凭签发号回写复核清单，复核人按签发编号重开找回派工当时所用的版本
 */
import { listRows, resetRows } from '@/data/local-store'
import { aggregateReadingsToReport, correctReading, createEntry, runAction } from '@/api/local-service'
import { findReportByShiftDay, getReportDetails, getReportDetailsByNo } from '@/domain/report'
import { getReviewReportDetails } from '@/domain/review'
import { inShiftDayRange, shiftDayRange } from '@/domain/shift-day'
import type { EntryRow } from '@/data/types'

let failures = 0
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) {
    console.log(`  ✓ ${name}`)
  } else {
    failures += 1
    console.error(`  ✗ ${name}`, extra === undefined ? '' : JSON.stringify(extra))
  }
}

async function resetAll() {
  for (const key of ['report', 'review', 'reading', 'defect', 'checkin']) await resetRows(key)
}

async function addReading(time: string, meter: string, value: string): Promise<EntryRow> {
  const result = await createEntry('reading', {
    ['抄表时间']: time,
    ['仪表编号']: meter,
    ['当前读数']: value,
    ['计量单位']: 'MPa',
    ['登记编号']: meter,
    ['负责人']: '验证脚本',
    ['生效版本']: 'v1.0',
    ['附注']: '',
  })
  if (!result.ok) throw new Error(result.message)
  const readings = await listRows('reading')
  return readings[readings.length - 1]
}

async function readingValue(id: number): Promise<string> {
  const readings = await listRows('reading')
  return String(readings.find((row) => Number(row.id) === id)?.['当前读数'] ?? '')
}

async function main() {
  // ── 场景 1：班日约定与既有行为保留 ──
  console.log('场景 1：班日取数约定与既有行为保留')
  await resetAll()
  const dayRange = shiftDayRange('2026-09-01')
  check('默认班日为自然日 [当日, 次日)', dayRange.start === '2026-09-01' && dayRange.end === '2026-09-02', dayRange)
  check('当日日期落在班日内', inShiftDayRange('2026-09-01', dayRange))
  check('当日带时间落在班日内', inShiftDayRange('2026-09-01 23:00', dayRange))
  check('次日不落在班日内', !inShiftDayRange('2026-09-02', dayRange))
  check('前一日深夜不落在班日内', !inShiftDayRange('2026-08-31 23:00', dayRange))

  const legacy = await getReportDetails(1)
  check('旧日报明细分类计数不变（缺陷 1）', legacy.defects === 1, legacy)
  check('旧日报明细分类计数不变（读数 1）', legacy.readings === 1, legacy)
  check('旧日报明细分类计数不变（签到 1）', legacy.checkins === 1, legacy)
  check('旧日报日期字段不变', String(legacy.report?.['日报日期'] ?? '') === '2026-09-01')

  const empty = await aggregateReadingsToReport('2030-01-01')
  check('无读数时返回既有结果', !empty.ok && empty.message === '当日无读数记录', empty)
  const missing = await getReportDetails(9999)
  check('日报不存在时返回既有空结果', missing.report === null && missing.defects === 0 && missing.readings === 0 && missing.checkins === 0, missing)

  await addReading('2026-09-05', 'READ-9005', '3')
  const created = await aggregateReadingsToReport('2026-09-05')
  check('新班日签发沿用既有登记回执', created.ok && created.message === '巡检日报已登记', created)
  const newReport = await findReportByShiftDay('2026-09-05')
  check('新日报签发号为 REPO 开头', String(newReport?.['登记编号'] ?? '').startsWith('REPO-'), newReport)
  check('新日报日期字段保留', String(newReport?.['日报日期'] ?? '') === '2026-09-05')
  check('新日报异常项数与处理状态保留', String(newReport?.['异常项数'] ?? '') === '0' && String(newReport?.['处理状态'] ?? '') === '正常', newReport)
  check('新日报附注保留既有格式', String(newReport?.['附注'] ?? '') === '当日1条读数，异常0条', newReport)
  const newReportNo = String(newReport?.['登记编号'] ?? '')
  const reviewsAfterIssue = await listRows('review')
  const todo = reviewsAfterIssue.find((row) => String(row['记录编号'] ?? '') === newReportNo)
  check('取数结果凭签发号回写复核清单', Boolean(todo), reviewsAfterIssue.map((r) => r['记录编号']))
  check('复核待办带分类计数与版本', String(todo?.['复核意见'] ?? '').includes('读数1') && String(todo?.['生效版本'] ?? '') === 'v1.0', todo)
  const newDetails = await getReportDetails(Number(newReport?.id))
  check('新日报明细可按交付来源逐行复算', newDetails.readings === 1 && newDetails.sources.readings.length === 1, newDetails.sources)

  // ── 场景 2：跨日班次沿用原日报编号 ──
  console.log('场景 2：跨日班次重新出具时验证原日报编号')
  await resetAll()
  const r1 = await addReading('2026-09-10 22:00', 'READ-9001', '5')
  await addReading('2026-09-11 06:00', 'READ-9002', '7')
  await addReading('2026-09-11 09:00', 'READ-9003', '1') // 在班次有效范围之外
  const nightRange = { start: '2026-09-10 20:00', end: '2026-09-11 08:00' }
  const nightIssue = await aggregateReadingsToReport('2026-09-10', nightRange)
  check('跨日班次签发成功', nightIssue.ok, nightIssue)
  const nightReport = await findReportByShiftDay('2026-09-10')
  const nightNo = String(nightReport?.['登记编号'] ?? '')
  const nightDetails = await getReportDetails(Number(nightReport?.id))
  check('跨日班次取到午夜班次的 2 条读数', nightDetails.readings === 2, nightDetails.sources.readings)
  check('范围外的读数不计入', nightDetails.sources.readings.every((row) => String(row['仪表编号']) !== 'READ-9003'))

  const reissue = await aggregateReadingsToReport('2026-09-10')
  check('重新出具回执指明原签发号', reissue.ok && reissue.message.includes(nightNo), reissue)
  const nightReports = (await listRows('report')).filter((row) => String(row['日报日期'] ?? '') === '2026-09-10')
  check('同一班日不另起新日报', nightReports.length === 1, nightReports)
  check('沿用已有日报编号', String(nightReports[0]?.['登记编号'] ?? '') === nightNo, nightReports[0])
  check('生效版本顺延', String(nightReports[0]?.['生效版本'] ?? '') === 'v1.1', nightReports[0])
  const nightDetailsAgain = await getReportDetails(Number(nightReport?.id))
  check('重开旧日报仍按签发时的跨日范围复算', nightDetailsAgain.readings === 2 && nightDetailsAgain.sources.readings.length === 2, nightDetailsAgain.sources)

  // ── 场景 3：已交班读数的更正与重新出具 ──
  console.log('场景 3：更得不覆盖已交班读数，重新出具指出由几改到几')
  const confirm = await runAction('report', Number(nightReport?.id), '提交日报')
  check('日报交班（已确认）', confirm.ok && String((await findReportByShiftDay('2026-09-10'))?.status ?? '') === '已确认', confirm)
  const corrected = await correctReading(Number(r1.id), '9', '现场员')
  check('已交班读数登记为补正', corrected.ok && corrected.message.includes('补正'), corrected)
  check('已交班读数原值不被覆盖', (await readingValue(Number(r1.id))) === '5')
  const reissued = await aggregateReadingsToReport('2026-09-10')
  check('重新出具成功', reissued.ok && reissued.message.includes('v1.2'), reissued)
  const v12 = await getReportDetails(Number(nightReport?.id))
  check('重新出具指出哪一项由几改到几', v12.corrections.some((c) => c.item === 'READ-9001' && c.from === '5' && c.to === '9'), v12.corrections)
  check('补正随重新出具落到读数行', (await readingValue(Number(r1.id))) === '9')
  const v10 = await getReportDetails(Number(nightReport?.id), 'v1.0')
  check('派工当时的 v1.0 版本仍保留原读数', String(v10.sources.readings.find((row) => Number(row.id) === Number(r1.id))?.['当前读数'] ?? '') === '5', v10.sources)
  const v11ByNo = await getReportDetailsByNo(nightNo, 'v1.1')
  check('按签发号找回 v1.1 版本明细', v11ByNo.version === 'v1.1' && String(v11ByNo.sources.readings.find((row) => Number(row.id) === Number(r1.id))?.['当前读数'] ?? '') === '5', v11ByNo)
  const nightReviews = (await listRows('review')).filter((row) => String(row['记录编号'] ?? '') === nightNo)
  const openTodo = nightReviews[nightReviews.length - 1]
  check('复核待办回写到最新版本并标记修订', String(openTodo?.['生效版本'] ?? '') === 'v1.2' && String(openTodo?.['修订标志'] ?? '') === '修订', openTodo)
  const reopened = await getReviewReportDetails(Number(openTodo?.id))
  check('复核人按签发编号重开找回派工版本', reopened.version === 'v1.2' && reopened.details?.sources.readings.length === 2, reopened)

  // ── 场景 4：同次签发的总数与明细同一有效范围（摘要三笔） ──
  console.log('场景 4：摘要与明细来自同一个有效范围')
  await resetAll()
  const t1 = await addReading('2026-09-20 08:00', 'READ-9020', '1')
  await addReading('2026-09-20 12:00', 'READ-9021', '2')
  await addReading('2026-09-20 18:00', 'READ-9022', '3')
  await aggregateReadingsToReport('2026-09-20')
  const trioReport = await findReportByShiftDay('2026-09-20')
  const trio = await getReportDetails(Number(trioReport?.id))
  check('摘要三笔与明细三笔一致', trio.readings === 3 && trio.sources.readings.length === 3, trio.sources)
  check('日报异常项数与明细异常计数一致', String(trioReport?.['异常项数'] ?? '') === String(trio.abnormalReadings), trioReport)
  const trioTodo = (await listRows('review')).find((row) => String(row['记录编号'] ?? '') === String(trioReport?.['登记编号'] ?? ''))
  check('复核清单摘要同样显示三笔', String(trioTodo?.['复核意见'] ?? '').includes('读数3'), trioTodo)

  const directFix = await correctReading(Number(t1.id), '10', '现场员')
  check('未交班读数直接更正', directFix.ok && directFix.message === '读数已更正' && (await readingValue(Number(t1.id))) === '10', directFix)
  await aggregateReadingsToReport('2026-09-20')
  const trioAgain = await getReportDetails(Number(trioReport?.id))
  check('断网补正后摘要与明细仍按同一组来源算回', trioAgain.readings === 3 && trioAgain.sources.readings.length === 3, trioAgain.sources)
  check('补正更正规迹指出由几改到几', trioAgain.corrections.some((c) => c.item === 'READ-9020' && c.from === '1' && c.to === '10'), trioAgain.corrections)

  // ── 场景 5：已确认复核不重写，重新出具另开待办 ──
  console.log('场景 5：已确认复核保留派工版本，重新出具另开待办')
  await resetAll()
  await addReading('2026-09-25 09:00', 'READ-9025', '4')
  await aggregateReadingsToReport('2026-09-25')
  const soloReport = await findReportByShiftDay('2026-09-25')
  const soloNo = String(soloReport?.['登记编号'] ?? '')
  const firstTodo = (await listRows('review')).find((row) => String(row['记录编号'] ?? '') === soloNo)
  await runAction('review', Number(firstTodo?.id), '提交复核')
  await aggregateReadingsToReport('2026-09-25')
  const soloTodos = (await listRows('review')).filter((row) => String(row['记录编号'] ?? '') === soloNo)
  check('重新出具后同签发号有两条复核待办', soloTodos.length === 2, soloTodos)
  const confirmedTodo = soloTodos.find((row) => row.status === '已确认')
  check('已确认复核不重写、保留派工版本', String(confirmedTodo?.['生效版本'] ?? '') === 'v1.0', confirmedTodo)
  const reopenedOld = await getReviewReportDetails(Number(confirmedTodo?.id))
  check('按签发编号重开旧待办找回 v1.0 明细', reopenedOld.version === 'v1.0' && reopenedOld.details?.version === 'v1.0', reopenedOld)
  const newTodo = soloTodos.find((row) => row.status !== '已确认')
  const reopenedNew = await getReviewReportDetails(Number(newTodo?.id))
  check('新待办对应重新出具的 v1.1', reopenedNew.version === 'v1.1', reopenedNew)

  console.log(failures ? `\n共 ${failures} 项未通过` : '\n全部验证通过')
  process.exitCode = failures ? 1 : 0
}

void main()
