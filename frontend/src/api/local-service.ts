import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, listRows, resetRows, saveRows, enqueueOffline, allRowsSync } from '@/data/local-store'
import type { ActionResult, EntryRow, ModuleMeta, OverviewResult, PageResult, PatrolProgress } from '@/data/types'
import { domainFor } from '@/domain'
import type { ShiftDayRange, ShiftDaySources } from '@/domain/shift-day'
import { collectShiftDaySources, countShiftDaySources, shiftDayRange } from '@/domain/shift-day'
import {
  REPORT_VERSIONS_FIELD,
  currentVersionRecord,
  diffReadingValues,
  findReportByShiftDay,
  isSourceHandedOver,
  nextVersionLabel,
  parseVersionRecords,
  reportRangeOf,
} from '@/domain/report'
import type { ReportVersionRecord } from '@/domain/report'
import { writeBackReviewForReport } from '@/domain/review'

// 会写进数据的「往回走」动作
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

// ── 基础 CRUD ──

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) throw new Error(`没有登记名为 ${key} 的业务模块`)
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, v]) => v.trim() !== '')
  if (pairs.length === 0) return rows
  return rows.filter(row => pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())))
}

export async function listEntries(key: string, filters: Record<string, string> = {}): Promise<PageResult> {
  const matched = filterRows(await listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export async function createEntry(key: string, values: Record<string, string>): Promise<ActionResult> {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) return { ok: false, message: `缺少必填字段：${missing.join('、')}` }

  const rows = await listRows(key)
  const id = Math.max(0, ...rows.map(r => Number(r.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map(f => [f, values[f]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  await saveRows(key, [...rows, entry])
  return { ok: true, message: `${meta.entity}已登记` }
}

export async function runAction(key: string, id: number, action: string): Promise<ActionResult> {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }

  const rows = await listRows(key)
  const index = rows.findIndex(r => Number(r.id) === id)
  if (index < 0) return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }

  const hold = meta.hold
  if (hold && action === hold.action) {
    const link = rows[index][hold.match_field]
    const srcRows = await listRows(hold.source)
    if (!link || srcRows.some(r => r[hold.match_field] === link && r.status === hold.source_status)) {
      return { ok: false, message: hold.message }
    }
  }

  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...rows[index],
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some(v => action.startsWith(v)),
  }
  const next = [...rows]
  next[index] = updated
  await saveRows(key, next)
  return { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」` }
}

export function createEntrySync(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) return { ok: false, message: `缺少必填字段：${missing.join('、')}` }

  const all = allRowsSync()
  const rows = all[key] ?? []
  const id = Math.max(0, ...rows.map(r => Number(r.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map(f => [f, values[f]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }

  all[key] = [...rows, entry]
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem('patrol-notes:entries', JSON.stringify(all))
  }

  return { ok: true, message: `${meta.entity}已登记` }
}

export function runActionSync(key: string, id: number, action: string): ActionResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }

  const all = allRowsSync()
  const rows = all[key] ?? []
  const index = rows.findIndex(r => Number(r.id) === id)
  if (index < 0) return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }

  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...rows[index],
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some(v => action.startsWith(v)),
  }
  const next = [...rows]
  next[index] = updated
  all[key] = next
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem('patrol-notes:entries', JSON.stringify(all))
  }
  return { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」` }
}

export async function resetModule(key: string): Promise<PageResult> {
  await resetRows(key)
  return listEntries(key)
}

// ── 导出 ──
function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(key: string, filters: Record<string, string> = {}): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const all = allRowsSync()
  const rows = filterRows(all[key] ?? [], filters)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of rows) {
    lines.push([row.id, ...meta.fields.map(f => row[f] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `\uFEFF${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

// ── 概览 ──
export function loadOverview(): OverviewResult {
  const all = allRowsSync()
  const modules = [...MODULE_BY_KEY.values()].map(meta => {
    const entries = all[meta.key] ?? []
    return { name: meta.name, created: entries.length, pending: entries.filter(r => r.pending).length, abnormal: entries.filter(r => r.abnormal).length }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((s, m) => s + m.created, 0) },
    { label: '待处理', value: modules.reduce((s, m) => s + m.pending, 0) },
    { label: '异常量', value: modules.reduce((s, m) => s + m.abnormal, 0) },
  ]
  return { cards, modules }
}

// ── 离线操作（入队 + 本地即时执行） ──
export async function createEntryOffline(key: string, values: Record<string, string>): Promise<ActionResult> {
  const result = createEntrySync(key, values)
  if (result.ok) {
    await enqueueOffline({ action: 'create', moduleKey: key, payload: values })
  }
  return result
}

export async function runActionOffline(key: string, id: number, action: string): Promise<ActionResult> {
  const result = runActionSync(key, id, action)
  if (result.ok) {
    await enqueueOffline({ action: 'action', moduleKey: key, payload: { rowId: id, action } })
  }
  return result
}

// ── 跨模块数据流实现 ──

/** 1. equipment → reading: 根据设备编号查找关联仪表 */
export async function getEquipmentReadings(equipmentId: number): Promise<EntryRow[]> {
  const equipRows = await listRows('equipment')
  const readingRows = await listRows('reading')
  const equip = equipRows.find(r => Number(r.id) === equipmentId)
  if (!equip) return []
  const equipCode = String(equip['设备编号'] ?? '')
  return readingRows.filter(r => {
    const meterCode = String(r['仪表编号'] ?? '')
    return meterCode.startsWith(equipCode.slice(0, 4))
  })
}

/** 2. reading → defect: 读数超阈值自动创建缺陷 */
export async function detectReadingAnomalies(readingId: number): Promise<ActionResult> {
  const readingRows = await listRows('reading')
  const reading = readingRows.find(r => Number(r.id) === readingId)
  if (!reading) return { ok: false, message: '读数记录不存在' }

  const currentReading = parseFloat(String(reading['当前读数'] ?? '0'))
  const thresholdMap: Record<string, number> = { '高温仪表': 85, '压力仪表': 90, '振动仪表': 7.5, '液位仪表': 95 }
  const prefix = String(reading['仪表编号'] ?? '').slice(0, 4)
  const threshold = thresholdMap[prefix] || 80

  if (!isNaN(currentReading) && currentReading > threshold) {
    const result = await createEntry('defect', {
      ['发现时间']: new Date().toISOString().slice(0, 10),
      ['缺陷部位']: `仪表${reading['仪表编号']}`,
      ['严重等级']: currentReading > threshold * 1.5 ? '严重' : '一般',
      ['编号照片']: '',
      ['登记编号']: `DEFE-${Date.now()}`,
      ['负责人']: String(reading['负责人'] ?? '自动检测'),
      ['生效版本']: 'v1.0',
      ['附注']: `读数超阈值自动告警：当前${currentReading}，阈值${threshold}`,
    })
    if (result.ok) {
      const defectRows = await listRows('defect')
      const latest = defectRows[defectRows.length - 1]
      if (latest) {
        await runAction('defect', Number(latest.id), '登记缺陷')
      }
    }
    return result
  }
  return { ok: true, message: '读数正常，无需告警' }
}

/** 3. checkin → route: 签到完成更新路线进度 */
export async function getRouteProgress(routeId: number): Promise<PatrolProgress> {
  const routes = await listRows('route')
  const checkins = await listRows('checkin')
  const route = routes.find(r => Number(r.id) === routeId)
  if (!route) return { routeKey: '', routeName: '', totalCheckpoints: 0, completedCheckpoints: 0, totalReadings: 0, abnormalReadings: 0, defectsFound: 0, photosTaken: 0, completionPercent: 0 }

  const routeName = String(route['路线名称'] ?? '')
  const matchedCheckins = checkins.filter(c => String(c['签到位点'] ?? '').includes(routeName.slice(0, 2)))
  const totalCheckpoints = Math.max(matchedCheckins.length, 1)
  const completedCheckpoints = matchedCheckins.filter(c => c.status === '已确认').length
  const readings = await listRows('reading')
  const totalReadings = readings.length
  const abnormalReadings = readings.filter(r => r.abnormal).length
  const defects = await listRows('defect')
  const defectsFound = defects.length
  const photos = await listRows('photo')
  const photosTaken = photos.filter(p => p.status === '已确认').length
  const completionPercent = Math.round((completedCheckpoints / totalCheckpoints) * 100)

  return { routeKey: String(routeId), routeName, totalCheckpoints, completedCheckpoints, totalReadings, abnormalReadings, defectsFound, photosTaken, completionPercent }
}

/** 4. photo → defect: 照片关联缺陷编号 */
export async function linkPhotoToDefect(photoId: number, defectId: number): Promise<ActionResult> {
  const photos = await listRows('photo')
  const defects = await listRows('defect')
  const photo = photos.find(r => Number(r.id) === photoId)
  const defect = defects.find(r => Number(r.id) === defectId)
  if (!photo) return { ok: false, message: '照片不存在' }
  if (!defect) return { ok: false, message: '缺陷记录不存在' }

  const defectCode = String(defect['登记编号'] ?? '')
  const photoRow = { ...photo, ['编号照片']: defectCode, ['附注']: `已关联缺陷:${defectCode}` }
  const idx = photos.findIndex(r => Number(r.id) === photoId)
  const next = [...photos]
  next[idx] = photoRow
  await saveRows('photo', next)
  return { ok: true, message: `照片已关联缺陷 ${defectCode}` }
}

/** 5. draft → all: 离线草稿同步到对应模块 */
export async function syncDraftToModule(draftId: number): Promise<ActionResult> {
  const drafts = await listRows('draft')
  const draft = drafts.find(r => Number(r.id) === draftId)
  if (!draft) return { ok: false, message: '草稿不存在' }

  const targetModule = String(draft['关联区域'] ?? '')
  const moduleKeys = MODULE_BY_KEY.keys()
  let targetKey = ''
  for (const k of moduleKeys) {
    const m = MODULE_BY_KEY.get(k)
    if (m && (targetModule.includes(m.name) || m.name.includes(targetModule.slice(0, 2)))) {
      targetKey = k
      break
    }
  }
  if (!targetKey) return { ok: false, message: '无法识别草稿目标模块' }

  const result = await createEntry(targetKey, {
    [MODULE_BY_KEY.get(targetKey)!.fields[0]]: String(draft['草稿标题'] ?? ''),
    [MODULE_BY_KEY.get(targetKey)!.fields[1]]: String(draft['创建时间'] ?? ''),
    [MODULE_BY_KEY.get(targetKey)!.fields[2]]: '离线同步',
    ['登记编号']: `${targetKey.toUpperCase()}-${Date.now()}`,
    ['负责人']: String(draft['负责人'] ?? ''),
    ['生效版本']: 'v1.0',
    ['附注']: `从离线草稿#${draftId}同步`,
  })

  if (result.ok) {
    await runAction('draft', draftId, '确认草稿')
  }
  return result
}

/** 6. temp/vibration → alert: 温度/振动异常触发告警 */
export async function triggerAlertFromReading(moduleKey: 'temp' | 'vibration', recordId: number): Promise<ActionResult> {
  const records = await listRows(moduleKey)
  const record = records.find(r => Number(r.id) === recordId)
  if (!record) return { ok: false, message: '记录不存在' }

  let alertLevel = '一般'
  let alertContent = ''
  const value = parseFloat(String(moduleKey === 'temp' ? record['温度数值'] : record['振动值'] ?? '0'))
  if (moduleKey === 'temp') {
    const threshold = parseFloat(String(record['报警阈值'] ?? '80'))
    if (value > threshold * 1.5) alertLevel = '严重'
    else if (value > threshold) alertLevel = '重要'
    else return { ok: true, message: '数值正常' }
    alertContent = `温度报警：测点${record['测点位置']}读数${value}，超出阈值${threshold}`
  } else {
    if (value > 10) alertLevel = '严重'
    else if (value > 7) alertLevel = '重要'
    else return { ok: true, message: '振动值正常' }
    alertContent = `振动报警：测点${record['测点编号']}读数${value}mm/s，超出安全范围`
  }

  const result = await createEntry('alert', {
    ['告警级别']: alertLevel,
    ['告警内容']: alertContent,
    ['涉及设备']: String(record['登记编号'] ?? ''),
    ['推送人员']: String(record['负责人'] ?? '系统'),
    ['登记编号']: `ALER-${Date.now()}`,
    ['负责人']: '系统自动',
    ['生效版本']: 'v1.0',
    ['附注']: '自动触发',
  })
  if (result.ok) {
    const alerts = await listRows('alert')
    const latest = alerts[alerts.length - 1]
    if (latest) await runAction('alert', Number(latest.id), '确认告警')
  }
  return result
}

/** 7. reading → report: 读数汇总到日报（签发与明细共用班日取数约定） */
export async function aggregateReadingsToReport(dateStr: string, range?: ShiftDayRange): Promise<ActionResult> {
  // 同一班日已有日报时沿用其签发号与有效范围，不另起新编号
  const existing = await findReportByShiftDay(dateStr)
  const effectiveRange = range ?? (existing ? reportRangeOf(existing) : shiftDayRange(dateStr))
  const collected = await collectShiftDaySources(effectiveRange)
  if (collected.readings.length === 0) return { ok: false, message: '当日无读数记录' }

  // 断网补正落在签发期间的，随本次出具落到读数行上，旧版本快照仍保留原值
  const { rows: readings } = await applyReadingSupplements(collected.readings)
  const sources: ShiftDaySources = { ...collected, readings }
  const counts = countShiftDaySources(sources)
  const abnormalCount = counts.abnormalReadings
  const issuedAt = new Date().toISOString()

  if (existing) {
    // 重新出具：沿用已有日报编号，更正规迹指出哪一项由几改到几
    const previous = currentVersionRecord(existing)
    const corrections = diffReadingValues(previous?.sources.readings ?? [], sources.readings)
    const version = nextVersionLabel(String(existing['生效版本'] ?? previous?.version ?? ''))
    const record: ReportVersionRecord = { version, issuedAt, range: effectiveRange, counts, sources, corrections }
    const changeNote = corrections.length
      ? `；更正：${corrections.map((c) => `${c.item}由${c.from}改到${c.to}`).join('，')}`
      : ''
    const updated: EntryRow = {
      ...existing,
      ['异常项数']: String(abnormalCount),
      ['处理状态']: abnormalCount > 0 ? '待处理' : '正常',
      ['生效版本']: version,
      ['附注']: `班日${dateStr}共${counts.readings}条读数，异常${abnormalCount}条（${version}重新出具）${changeNote}`,
      [REPORT_VERSIONS_FIELD]: JSON.stringify([...parseVersionRecords(existing), record]),
    }
    const reports = await listRows('report')
    await saveRows('report', reports.map((row) => (Number(row.id) === Number(existing.id) ? updated : row)))
    await writeBackReviewForReport({
      reportNo: String(existing['登记编号'] ?? ''),
      shiftDay: dateStr,
      version,
      counts,
      corrections,
      dispatcher: String(existing['负责人'] ?? ''),
    })
    return { ok: true, message: `巡检日报已按原签发号${String(existing['登记编号'] ?? '')}重新出具（${version}）` }
  }

  const result = await createEntry('report', {
    ['日报日期']: dateStr,
    ['巡检区域']: '全厂区',
    ['异常项数']: String(abnormalCount),
    ['处理状态']: abnormalCount > 0 ? '待处理' : '正常',
    ['登记编号']: `REPO-${Date.now()}`,
    ['负责人']: '系统汇总',
    ['生效版本']: 'v1.0',
    ['附注']: `当日${counts.readings}条读数，异常${abnormalCount}条`,
  })
  if (result.ok) {
    const reports = await listRows('report')
    const created = reports[reports.length - 1]
    if (created) {
      const record: ReportVersionRecord = { version: 'v1.0', issuedAt, range: effectiveRange, counts, sources, corrections: [] }
      await saveRows(
        'report',
        reports.map((row) =>
          Number(row.id) === Number(created.id) ? { ...row, [REPORT_VERSIONS_FIELD]: JSON.stringify([record]) } : row,
        ),
      )
      await writeBackReviewForReport({
        reportNo: String(created['登记编号'] ?? ''),
        shiftDay: dateStr,
        version: 'v1.0',
        counts,
        corrections: [],
        dispatcher: '系统汇总',
      })
    }
  }
  return result
}

/** 读数更正：已交班的读数不覆盖原值，登记为补正，随下一次出具生效 */
export async function correctReading(readingId: number, newValue: string, operator = ''): Promise<ActionResult> {
  const readings = await listRows('reading')
  const index = readings.findIndex((row) => Number(row.id) === readingId)
  if (index < 0) return { ok: false, message: '读数记录不存在' }
  const value = newValue.trim()
  if (!value) return { ok: false, message: '更正后的读数不能为空' }

  if (await isSourceHandedOver('readings', readingId)) {
    // 已交班：原读数不动，补正挂在行上，归属下一次出具的版本
    const next = [...readings]
    next[index] = {
      ...readings[index],
      ['补正读数']: value,
      ['补正时间']: new Date().toISOString(),
      ['补正人']: operator,
    }
    await saveRows('reading', next)
    await enqueueOffline({ action: 'update', moduleKey: 'reading', payload: { rowId: readingId, ['补正读数']: value } })
    return { ok: true, message: '该读数已交班，更正已登记为补正，重新出具日报后生效' }
  }

  const next = [...readings]
  next[index] = { ...readings[index], ['当前读数']: value }
  await saveRows('reading', next)
  await enqueueOffline({ action: 'update', moduleKey: 'reading', payload: { rowId: readingId, ['当前读数']: value } })
  return { ok: true, message: '读数已更正' }
}

/** 把本次签发范围内待生效的读数补正落到行上；范围外的补正保持待生效 */
async function applyReadingSupplements(delivered: EntryRow[]): Promise<{ rows: EntryRow[]; applied: number }> {
  const pending = delivered.filter((row) => String(row['补正读数'] ?? '').trim() !== '')
  if (!pending.length) return { rows: delivered, applied: 0 }
  const pendingById = new Map(pending.map((row) => [Number(row.id), row]))
  const settle = (row: EntryRow): EntryRow => {
    const supplement = pendingById.get(Number(row.id))
    if (!supplement) return row
    return {
      ...row,
      ['当前读数']: String(supplement['补正读数']),
      ['补正读数']: '',
      ['补正时间']: '',
      ['补正人']: '',
    }
  }
  const all = await listRows('reading')
  await saveRows('reading', all.map(settle))
  return { rows: delivered.map(settle), applied: pending.length }
}

/** 8. spare → equipment: 备件关联设备 */
export async function linkSpareToEquipment(spareId: number, equipmentId: number): Promise<ActionResult> {
  const spares = await listRows('spare')
  const equipments = await listRows('equipment')
  const spare = spares.find(r => Number(r.id) === spareId)
  const equipment = equipments.find(r => Number(r.id) === equipmentId)
  if (!spare) return { ok: false, message: '备件不存在' }
  if (!equipment) return { ok: false, message: '设备不存在' }

  const equipCode = String(equipment['设备编号'] ?? '')
  const spareRow = { ...spare, ['附注']: `关联设备:${equipCode}` }
  const idx = spares.findIndex(r => Number(r.id) === spareId)
  const next = [...spares]
  next[idx] = spareRow
  await saveRows('spare', next)
  return { ok: true, message: `备件已关联设备 ${equipCode}` }
}

/** 9. route → checkin: 路线签到点列表 */
export async function getRouteCheckpoints(routeId: number): Promise<{ route: EntryRow | null; checkpoints: EntryRow[] }> {
  const routes = await listRows('route')
  const checkins = await listRows('checkin')
  const route = routes.find(r => Number(r.id) === routeId)
  if (!route) return { route: null, checkpoints: [] }
  const routeName = String(route['路线名称'] ?? '')
  return { route, checkpoints: checkins.filter(c => String(c['签到位点'] ?? '').includes(routeName.slice(0, 2))) }
}

/** 10. bundle ← all: 巡检汇总聚合 */
export async function aggregateBundle(dateStr: string): Promise<ActionResult> {
  const all = allRowsSync()
  const modules = [...MODULE_BY_KEY.values()].filter(m => m.key !== 'bundle')
  let totalItems = 0
  let abnormalItems = 0
  let coveredAreas = new Set<string>()

  for (const meta of modules) {
    const entries = all[meta.key] ?? []
    totalItems += entries.length
    abnormalItems += entries.filter(r => r.abnormal).length
    for (const entry of entries) {
      const areaField = meta.fields.find(f => f.includes('区域') || f.includes('地点')) || meta.fields[0]
      if (entry[areaField]) coveredAreas.add(String(entry[areaField]))
    }
  }

  const result = await createEntry('bundle', {
    ['汇总日期']: dateStr,
    ['覆盖区域']: `${coveredAreas.size}个区域`,
    ['完成率']: `${Math.round((totalItems - abnormalItems) / Math.max(totalItems, 1) * 100)}%`,
    ['未检项']: String(abnormalItems),
    ['登记编号']: `BUND-${Date.now()}`,
    ['负责人']: '系统汇总',
    ['生效版本']: 'v1.0',
    ['附注']: `共${totalItems}条记录，异常${abnormalItems}条`,
  })
  return result
}

// ── 巡检进度仪表板数据 ──
export async function getDashboardData(): Promise<{
  progressList: PatrolProgress[]
  alerts: EntryRow[]
  recentDefects: EntryRow[]
}> {
  const routes = await listRows('route')
  const alerts = await listRows('alert')
  const defects = await listRows('defect')

  const progressList: PatrolProgress[] = []
  for (const route of routes) {
    const progress = await getRouteProgress(Number(route.id))
    if (progress.routeKey) progressList.push(progress)
  }

  return {
    progressList,
    alerts: alerts.filter(a => a.pending),
    recentDefects: defects.slice(-5),
  }
}