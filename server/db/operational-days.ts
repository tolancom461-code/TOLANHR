import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { getAdministrativeWorkDate } from '../attendance-logic';
import { isGroupCallCenterAllowed } from '../../shared/groupCallCenterScope';
import {
  attendanceEvents,
  auditLog,
  costCenters,
  dailyWorkAssignments,
  groups,
  operationalDayEvents,
  operationalDays,
  operationalTransferRequests,
  payrollBatchItems,
  payrollBatches,
  userCostCenters,
  userOperationGroups,
  users,
  workers,
} from '../../drizzle/schema';
import { getDb } from './connection';
import { lockPayrollGroups, payrollPeriodsForSchedule } from './payroll-batch-groups';

/**
 * تاريخ بدء تطبيق قفل اليوم التشغيلي في هذه النسخة.
 * الأيام الأقدم تبقى تاريخية ولا يفرض عليها الشرط الجديد عند إنشاء الرواتب.
 */
export const OPERATIONAL_DAY_CONTROL_START_DATE = '2026-09-16';

const SCOPED_OPERATIONS_ROLES = new Set([
  'supervisor_tolan',
  'supervisor_malqa',
  'restaurant_operations',
]);

const CLOSE_ROLES = new Set([
  // المالك في النظام يُعامل كسوبر أدمن، لذلك يغطي super_admin كلاً من الأدمن والمالك.
  'super_admin',
  'supervisor_tolan',
  'supervisor_malqa',
  'restaurant_operations',
]);

const CURRENT_DAY_EDIT_ROLES = new Set([
  'super_admin',
  'admin_affairs',
  'supervisor_tolan',
  'supervisor_malqa',
  'restaurant_operations',
]);

const REOPEN_EDIT_ROLES = new Set([
  'super_admin',
  'admin_affairs',
]);

function normalizeDate(value: string) {
  return value.split('T')[0];
}

function getCurrentWorkDate() {
  return getAdministrativeWorkDate(new Date());
}

export async function assertOperationalCostCenterAccess(
  userId: number,
  role: string,
  costCenterId: number,
  groupId?: number | null,
  database?: unknown
) {
  // السوبر أدمن والشؤون الإدارية يريان جميع المراكز والمجموعات.
  // موظفو التشغيل مقيدون بالمركز ثم بنطاق المجموعات المحدد داخله.
  if (!SCOPED_OPERATIONS_ROLES.has(role)) return;

  const db = (database ?? await getDb()) as Awaited<ReturnType<typeof getDb>>;
  if (!db) throw new Error('Database not available');

  const [scope] = await db
    .select({ id: userCostCenters.id, allGroups: userCostCenters.allGroups })
    .from(userCostCenters)
    .where(
      and(
        eq(userCostCenters.userId, userId),
        eq(userCostCenters.costCenterId, costCenterId)
      )
    )
    .limit(1);

  if (!scope) {
    throw new Error('ليس لديك صلاحية تشغيل هذا المركز. يجب ربط موظف التشغيل بمركز التكلفة أولاً');
  }

  if (groupId && !scope.allGroups) {
    const [groupScope] = await db
      .select({ id: userOperationGroups.id })
      .from(userOperationGroups)
      .where(
        and(
          eq(userOperationGroups.userId, userId),
          eq(userOperationGroups.groupId, groupId)
        )
      )
      .limit(1);
    if (!groupScope) {
      throw new Error('ليس لديك صلاحية عرض أو تشغيل هذه المجموعة');
    }
  }
}

async function getAllowedOperationalGroupIds(userId: number, role: string, costCenterId: number, database?: unknown): Promise<number[] | null> {
  if (!SCOPED_OPERATIONS_ROLES.has(role)) return null;
  const db = (database ?? await getDb()) as Awaited<ReturnType<typeof getDb>>;
  if (!db) throw new Error('Database not available');

  const [scope] = await db
    .select({ allGroups: userCostCenters.allGroups })
    .from(userCostCenters)
    .where(and(eq(userCostCenters.userId, userId), eq(userCostCenters.costCenterId, costCenterId)))
    .limit(1);
  if (!scope) throw new Error('ليس لديك صلاحية تشغيل هذا المركز');
  if (scope.allGroups) return null;

  const rows = await db
    .select({ groupId: userOperationGroups.groupId })
    .from(userOperationGroups)
    .innerJoin(groups, eq(userOperationGroups.groupId, groups.id))
    .where(
      and(
        eq(userOperationGroups.userId, userId),
        eq(groups.costCenterId, costCenterId)
      )
    );
  return rows.map(row => row.groupId);
}

async function hasOperationalCloseGroupCoverage(
  costCenterId: number,
  allowedGroupIds: number[] | null,
  database?: unknown
): Promise<boolean> {
  if (allowedGroupIds === null) return true;
  const db = (database ?? await getDb()) as Awaited<ReturnType<typeof getDb>>;
  if (!db) throw new Error('Database not available');

  const requiredGroups = await db
    .select({ id: groups.id })
    .from(groups)
    .where(
      and(
        eq(groups.costCenterId, costCenterId),
        eq(groups.isOperationalAssignmentExempt, 0)
      )
    );

  const allowed = new Set(allowedGroupIds.map(Number));
  return requiredGroups.every((group) => allowed.has(Number(group.id)));
}

async function getCostCenter(costCenterId: number, database?: unknown) {
  const db = (database ?? await getDb()) as Awaited<ReturnType<typeof getDb>>;
  if (!db) return null;

  const [row] = await db
    .select({ id: costCenters.id, code: costCenters.code, name: costCenters.name })
    .from(costCenters)
    .where(eq(costCenters.id, costCenterId))
    .limit(1);

  return row || null;
}

type ClosingCenterType = 'tolan' | 'malqa';

function getClosingCenterType(center: { code?: string | null; name: string }): ClosingCenterType | null {
  const code = String(center.code || '').trim().toUpperCase();
  const name = String(center.name || '');
  if (code === 'CC01' || name.includes('تولان')) return 'tolan';
  if (code === 'CC06' || name.includes('الملقا')) return 'malqa';
  return null;
}

async function getOperationalDayRow(workDate: string, costCenterId: number, database?: unknown) {
  const db = (database ?? await getDb()) as Awaited<ReturnType<typeof getDb>>;
  if (!db) return null;

  const query = db
    .select()
    .from(operationalDays)
    .where(
      and(
        eq(operationalDays.workDate, workDate),
        eq(operationalDays.costCenterId, costCenterId)
      )
    )
    .limit(1);
  const [row] = await (database ? query.for('update') : query);

  return row || null;
}

async function ensureOperationalDayRow(workDate: string, costCenterId: number, database?: unknown) {
  const db = (database ?? await getDb()) as Awaited<ReturnType<typeof getDb>>;
  if (!db) throw new Error('Database not available');

  const center = await getCostCenter(costCenterId, db);
  if (!center) throw new Error('مركز التكلفة المحدد غير موجود');

  await db
    .insert(operationalDays)
    .values({ workDate, costCenterId, status: 'open', revision: 0 })
    .onDuplicateKeyUpdate({
      set: { workDate, costCenterId },
    });

  const row = await getOperationalDayRow(workDate, costCenterId, db);
  if (!row) throw new Error('تعذر تهيئة اليوم التشغيلي لمركز التكلفة');
  return row;
}

export async function getOverlappingPayrollBatchesForOperationalDay(
  workDate: string,
  costCenterId: number,
  database?: unknown
) {
  const db = (database ?? await getDb()) as Awaited<ReturnType<typeof getDb>>;
  if (!db) return [];

  // 1) القفل المباشر: أي دفعة تخص نفس مركز التكلفة وتشمل التاريخ.
  const directBatchesQuery = db
    .select({
      id: payrollBatches.id,
      batchCode: payrollBatches.batchCode,
      status: payrollBatches.status,
      periodStart: payrollBatches.periodStart,
      periodEnd: payrollBatches.periodEnd,
      costCenterId: payrollBatches.costCenterId,
    })
    .from(payrollBatches)
    .where(
      and(
        lte(payrollBatches.periodStart, workDate),
        gte(payrollBatches.periodEnd, workDate),
        or(
          eq(payrollBatches.costCenterId, costCenterId),
          // Legacy/group-only batches have no center on their header.
          and(isNull(payrollBatches.costCenterId), or(
            inArray(payrollBatches.groupId, db.select({ id: groups.id }).from(groups).where(eq(groups.costCenterId, costCenterId))),
            inArray(payrollBatches.id, db.select({ batchId: payrollBatchItems.batchId }).from(payrollBatchItems)
              .innerJoin(workers, eq(workers.id, payrollBatchItems.workerId)).where(or(
                inArray(payrollBatchItems.groupId, db.select({ id: groups.id }).from(groups).where(eq(groups.costCenterId, costCenterId))),
                and(isNull(payrollBatchItems.groupId), inArray(workers.groupId,
                  db.select({ id: groups.id }).from(groups).where(eq(groups.costCenterId, costCenterId)))),
              ))),
          )),
        )
      )
    )
    .orderBy(desc(payrollBatches.createdAt));
  const directBatches = await (database ? directBatchesQuery.for('update') : directBatchesQuery);

  // 2) القفل العابر للمراكز: إذا خرج عامل من هذا المركز بقرار نقل تشغيلي
  //    ودخل فعلياً في بند دفعة مركز الوجهة، فإعادة فتح مركز المصدر قد تجعل
  //    التشغيل يناقض الـPayroll الموجودة. لذلك تعتبر تلك الدفعة قافلة أيضاً.
  const sourceGroupRowsQuery = db
    .select({ id: groups.id })
    .from(groups)
    .where(eq(groups.costCenterId, costCenterId));
  const sourceGroupRows = await (database ? sourceGroupRowsQuery.for('update') : sourceGroupRowsQuery);

  const sourceGroupIds = new Set(sourceGroupRows.map((row) => row.id));
  if (sourceGroupIds.size === 0) {
    return directBatches.map((batch) => ({
      ...batch,
      lockReason: 'direct' as const,
      linkedWorkers: [] as Array<{ workerId: number; workerCode: string; workerName: string }>,
    }));
  }

  const transferRowsQuery = db
    .select({
      workerId: dailyWorkAssignments.workerId,
      sourceGroupId: dailyWorkAssignments.sourceGroupId,
      operationalGroupId: dailyWorkAssignments.operationalGroupId,
      workerBaseGroupId: workers.groupId,
      workerCode: workers.code,
      workerName: workers.fullName,
    })
    .from(dailyWorkAssignments)
    .innerJoin(workers, eq(dailyWorkAssignments.workerId, workers.id))
    .where(
      and(
        eq(dailyWorkAssignments.workDate, workDate),
        isNotNull(dailyWorkAssignments.operationalGroupId),
        or(inArray(dailyWorkAssignments.sourceGroupId, Array.from(sourceGroupIds)), inArray(workers.groupId, Array.from(sourceGroupIds)))
      )
    );
  const transferRows = await (database ? transferRowsQuery.for('update') : transferRowsQuery);

  const outgoingTransfers = transferRows.filter((row) => {
    const sourceGroupId = row.sourceGroupId ?? row.workerBaseGroupId;
    return !!sourceGroupId && sourceGroupIds.has(sourceGroupId) && !!row.operationalGroupId;
  });

  if (outgoingTransfers.length === 0) {
    return directBatches.map((batch) => ({
      ...batch,
      lockReason: 'direct' as const,
      linkedWorkers: [] as Array<{ workerId: number; workerCode: string; workerName: string }>,
    }));
  }

  const destinationGroupIds = Array.from(
    new Set(
      outgoingTransfers
        .map((row) => row.operationalGroupId)
        .filter((id): id is number => !!id)
    )
  );

  const destinationGroups = destinationGroupIds.length > 0
    ? await db
        .select({ id: groups.id, costCenterId: groups.costCenterId })
        .from(groups)
        .where(inArray(groups.id, destinationGroupIds))
    : [];

  const destinationCenterByGroup = new Map(
    destinationGroups
      .filter((row): row is { id: number; costCenterId: number } => !!row.costCenterId)
      .map((row) => [row.id, row.costCenterId])
  );

  const crossCenterTransfers = outgoingTransfers.filter((row) => {
    if (!row.operationalGroupId) return false;
    const destinationCostCenterId = destinationCenterByGroup.get(row.operationalGroupId);
    return !!destinationCostCenterId && destinationCostCenterId !== costCenterId;
  });

  if (crossCenterTransfers.length === 0) {
    return directBatches.map((batch) => ({
      ...batch,
      lockReason: 'direct' as const,
      linkedWorkers: [] as Array<{ workerId: number; workerCode: string; workerName: string }>,
    }));
  }

  const transferByWorkerAndGroup = new Map<string, (typeof crossCenterTransfers)[number]>();
  for (const transfer of crossCenterTransfers) {
    transferByWorkerAndGroup.set(
      `${transfer.workerId}:${transfer.operationalGroupId}`,
      transfer
    );
  }
  const transferredWorkerIds = Array.from(new Set(crossCenterTransfers.map((row) => row.workerId)));

  const linkedBatchRowsQuery = db
    .select({
      id: payrollBatches.id,
      batchCode: payrollBatches.batchCode,
      status: payrollBatches.status,
      periodStart: payrollBatches.periodStart,
      periodEnd: payrollBatches.periodEnd,
      costCenterId: payrollBatches.costCenterId,
      workerId: payrollBatchItems.workerId,
      itemGroupId: payrollBatchItems.groupId,
    })
    .from(payrollBatches)
    .innerJoin(payrollBatchItems, eq(payrollBatchItems.batchId, payrollBatches.id))
    .where(
      and(
        lte(payrollBatches.periodStart, workDate),
        gte(payrollBatches.periodEnd, workDate),
        inArray(payrollBatchItems.workerId, transferredWorkerIds)
      )
    )
    .orderBy(desc(payrollBatches.createdAt));
  const linkedBatchRows = await (database ? linkedBatchRowsQuery.for('update') : linkedBatchRowsQuery);

  const linkedByBatchId = new Map<number, any>();

  for (const row of linkedBatchRows) {
    if (!row.itemGroupId) continue;
    const transfer = transferByWorkerAndGroup.get(`${row.workerId}:${row.itemGroupId}`);
    if (!transfer) continue;

    const destinationCostCenterId = destinationCenterByGroup.get(row.itemGroupId);
    if (!destinationCostCenterId || row.costCenterId !== destinationCostCenterId) continue;

    const existing = linkedByBatchId.get(row.id);
    const linkedWorker = {
      workerId: transfer.workerId,
      workerCode: transfer.workerCode,
      workerName: transfer.workerName,
    };

    if (existing) {
      if (!existing.linkedWorkers.some((worker: { workerId: number }) => worker.workerId === linkedWorker.workerId)) {
        existing.linkedWorkers.push(linkedWorker);
      }
      continue;
    }

    linkedByBatchId.set(row.id, {
      id: row.id,
      batchCode: row.batchCode,
      status: row.status,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      costCenterId: row.costCenterId,
      lockReason: 'transferred_worker',
      linkedWorkers: [linkedWorker],
    });
  }

  const merged = new Map<number, any>();
  for (const batch of directBatches) {
    merged.set(batch.id, {
      ...batch,
      lockReason: 'direct' as const,
      linkedWorkers: [] as Array<{ workerId: number; workerCode: string; workerName: string }>,
    });
  }
  for (const batch of Array.from(linkedByBatchId.values())) {
    if (!merged.has(batch.id)) merged.set(batch.id, batch);
  }

  return Array.from(merged.values());
}

/**
 * مركز المصدر يراجع عماله والمنقولين منه، والمستقبل يراجع الطلبات الواردة إليه.
 * الموافقة وحدها لا تستكمل توزيع العامل ولا تسمح بإغلاق يوم أي من المركزين.
 */
async function getPresentAndUnassignedWorkers(workDate: string, costCenterId: number, allowedGroupIds?: number[] | null, database?: unknown) {
  const db = (database ?? await getDb()) as Awaited<ReturnType<typeof getDb>>;
  if (!db) return { presentCount: 0, assignedCount: 0, unassignedWorkers: [] as any[] };
  if (allowedGroupIds && allowedGroupIds.length === 0) {
    return { presentCount: 0, assignedCount: 0, unassignedWorkers: [] as any[] };
  }

  const presentWorkers = await db
    .selectDistinct({
      workerId: workers.id,
      workerCode: workers.code,
      workerName: workers.fullName,
      groupId: workers.groupId,
    })
    .from(attendanceEvents)
    .innerJoin(workers, eq(attendanceEvents.workerId, workers.id))
    .innerJoin(groups, eq(workers.groupId, groups.id))
    .where(
      and(
        eq(attendanceEvents.workDate, workDate),
        eq(attendanceEvents.eventType, 'check_in'),
        eq(groups.costCenterId, costCenterId),
        eq(groups.isOperationalAssignmentExempt, 0),
        ...(allowedGroupIds ? [inArray(groups.id, allowedGroupIds)] : [])
      )
    );

  // Approved incoming workers belong to the receiving group's distribution for this day.
  const transfers = await db.select({
    workerId: operationalTransferRequests.workerId,
    workerCode: workers.code,
    workerName: workers.fullName,
    sourceGroupId: operationalTransferRequests.sourceGroupId,
    toGroupId: operationalTransferRequests.toGroupId,
    sourceCostCenterId: operationalTransferRequests.sourceCostCenterId,
    toCostCenterId: operationalTransferRequests.toCostCenterId,
    status: operationalTransferRequests.status,
    financeReady: operationalTransferRequests.financeReady,
  }).from(operationalTransferRequests)
    .innerJoin(workers, eq(workers.id, operationalTransferRequests.workerId))
    .where(and(
      eq(operationalTransferRequests.workDate, workDate),
      inArray(operationalTransferRequests.status, ['approved', 'completed']),
      or(eq(operationalTransferRequests.sourceCostCenterId, costCenterId), eq(operationalTransferRequests.toCostCenterId, costCenterId)),
    ));
  const visibleWorkers = new Map(presentWorkers.map(worker => [worker.workerId, worker]));
  const blockedIds = new Set<number>();
  for (const transfer of transfers) {
    const groupId = transfer.toCostCenterId === costCenterId ? transfer.toGroupId : transfer.sourceGroupId;
    if (allowedGroupIds && !allowedGroupIds.includes(groupId)) continue;
    if (transfer.toCostCenterId === costCenterId) {
      visibleWorkers.set(transfer.workerId, {
        workerId: transfer.workerId, workerCode: transfer.workerCode,
        workerName: transfer.workerName, groupId: transfer.toGroupId,
      });
    }
    if (transfer.status === 'approved' || !transfer.financeReady) blockedIds.add(transfer.workerId);
  }
  const allPresentWorkers = Array.from(visibleWorkers.values());
  if (allPresentWorkers.length === 0) {
    return { presentCount: 0, assignedCount: 0, unassignedWorkers: [] as any[] };
  }

  const workerIds = allPresentWorkers.map((worker) => worker.workerId);
  const assignmentsQuery = db
    .select({ workerId: dailyWorkAssignments.workerId })
    .from(dailyWorkAssignments)
    .where(
      and(
        eq(dailyWorkAssignments.workDate, workDate),
        inArray(dailyWorkAssignments.workerId, workerIds)
      )
    );

  const assignments = await (database ? assignmentsQuery.for('update') : assignmentsQuery);
  const assignedIds = new Set(assignments.filter(row => !blockedIds.has(row.workerId)).map((row) => row.workerId));
  const unassignedWorkers = allPresentWorkers.filter((worker) => !assignedIds.has(worker.workerId));

  return {
    presentCount: allPresentWorkers.length,
    assignedCount: allPresentWorkers.length - unassignedWorkers.length,
    unassignedWorkers,
  };
}

async function getRevisionAssignmentChanges(
  workDate: string,
  costCenterId: number,
  revision: number,
  allowedGroupIds?: number[] | null,
  database?: unknown
) {
  const db = (database ?? await getDb()) as Awaited<ReturnType<typeof getDb>>;
  if (!db || revision <= 0) return [];
  if (allowedGroupIds && allowedGroupIds.length === 0) return [];

  return await db
    .select({
      id: operationalDayEvents.id,
      workDate: operationalDayEvents.workDate,
      costCenterId: operationalDayEvents.costCenterId,
      revision: operationalDayEvents.revision,
      workerId: operationalDayEvents.workerId,
      workerCode: workers.code,
      workerName: workers.fullName,
      actorUserId: operationalDayEvents.actorUserId,
      actorName: users.fullName,
      beforeValues: operationalDayEvents.beforeValues,
      afterValues: operationalDayEvents.afterValues,
      createdAt: operationalDayEvents.createdAt,
    })
    .from(operationalDayEvents)
    .leftJoin(workers, eq(operationalDayEvents.workerId, workers.id))
    .leftJoin(users, eq(operationalDayEvents.actorUserId, users.id))
    .where(
      and(
        eq(operationalDayEvents.workDate, workDate),
        eq(operationalDayEvents.costCenterId, costCenterId),
        eq(operationalDayEvents.revision, revision),
        eq(operationalDayEvents.eventType, 'assignment_changed'),
        ...(allowedGroupIds ? [inArray(workers.groupId, allowedGroupIds)] : [])
      )
    )
    .orderBy(operationalDayEvents.createdAt, operationalDayEvents.id);
}

function canEditAssignmentsForState(params: {
  role: string;
  workDate: string;
  status: 'open' | 'closed';
  revision: number;
  hasPayrollBatch: boolean;
}) {
  const { role, workDate, status, revision, hasPayrollBatch } = params;
  const currentWorkDate = getCurrentWorkDate();

  if (workDate < OPERATIONAL_DAY_CONTROL_START_DATE) return false;
  if (workDate > currentWorkDate) return false;
  if (status !== 'open') return false;
  if (hasPayrollBatch) return false;

  // بعد إعادة الفتح: التعديل للشؤون الإدارية/السوبر أدمن فقط، والتشغيل يراجع ثم يغلق.
  if (revision > 0) return REOPEN_EDIT_ROLES.has(role);

  // قبل أول إغلاق، يبقى اليوم المفتوح قابلاً للتوزيع بواسطة موظف التشغيل المسؤول
  // حتى لو مر عليه يوم أو أكثر. النطاق ما زال محمياً بمركز التكلفة المسند للمستخدم.
  return CURRENT_DAY_EDIT_ROLES.has(role);
}

export async function getOperationalDayStatus(
  workDateInput: string,
  costCenterId: number,
  role: string,
  userId: number
) {
  const workDate = normalizeDate(workDateInput);
  const currentWorkDate = getCurrentWorkDate();
  await assertOperationalCostCenterAccess(userId, role, costCenterId);
  const allowedGroupIds = await getAllowedOperationalGroupIds(userId, role, costCenterId);
  const hasCloseGroupCoverage = await hasOperationalCloseGroupCoverage(costCenterId, allowedGroupIds);
  const center = await getCostCenter(costCenterId);
  if (!center) throw new Error('مركز التكلفة المحدد غير موجود');

  const row = await getOperationalDayRow(workDate, costCenterId);
  const status = (row?.status || 'open') as 'open' | 'closed';
  const revision = row?.revision || 0;
  const batches = await getOverlappingPayrollBatchesForOperationalDay(workDate, costCenterId);
  const attendance = await getPresentAndUnassignedWorkers(workDate, costCenterId, allowedGroupIds);
  const pendingChanges = status === 'open' && revision > 0
    ? await getRevisionAssignmentChanges(workDate, costCenterId, revision, allowedGroupIds)
    : [];

  const hasPayrollBatch = batches.length > 0;
  const isTracked = workDate >= OPERATIONAL_DAY_CONTROL_START_DATE;

  return {
    workDate,
    costCenterId,
    costCenterName: center.name,
    controlStartDate: OPERATIONAL_DAY_CONTROL_START_DATE,
    currentWorkDate,
    isTracked,
    status,
    revision,
    isReopened: status === 'open' && revision > 0,
    closedBy: row?.closedBy || null,
    closedAt: row?.closedAt || null,
    reopenedBy: row?.reopenedBy || null,
    reopenedAt: row?.reopenedAt || null,
    reopenReason: row?.reopenReason || null,
    presentCount: attendance.presentCount,
    assignedCount: attendance.assignedCount,
    unassignedCount: attendance.unassignedWorkers.length,
    unassignedWorkers: attendance.unassignedWorkers,
    pendingChanges,
    hasPayrollBatch,
    payrollBatches: batches,
    capabilities: {
      canEditAssignments: canEditAssignmentsForState({
        role,
        workDate,
        status,
        revision,
        hasPayrollBatch,
      }),
      canClose:
        isTracked &&
        status === 'open' &&
        workDate <= currentWorkDate &&
        CLOSE_ROLES.has(role) &&
        // المجموعات المستثناة من إلزام التوزيع لا تمنع مشرفًا يغطي جميع المجموعات المطلوبة فعليًا من الإغلاق.
        hasCloseGroupCoverage,
      // الشؤون الإدارية والسوبر أدمن يستطيعان إعادة الفتح؛ موظف التشغيل يراجع ثم يغلق.
      canReopen:
        isTracked &&
        status === 'closed' &&
        REOPEN_EDIT_ROLES.has(role) &&
        !hasPayrollBatch,
    },
  };
}

export async function getOpenOperationalDays(costCenterId: number, role: string, userId: number) {
  const db = await getDb();
  if (!db) return [];

  await assertOperationalCostCenterAccess(userId, role, costCenterId);
  const allowedGroupIds = await getAllowedOperationalGroupIds(userId, role, costCenterId);
  const center = await getCostCenter(costCenterId);
  if (!center) throw new Error('مركز التكلفة المحدد غير موجود');
  if (allowedGroupIds && allowedGroupIds.length === 0) return [];

  const currentWorkDate = getCurrentWorkDate();
  const attendanceDates = await db
    .selectDistinct({ workDate: attendanceEvents.workDate })
    .from(attendanceEvents)
    .innerJoin(workers, eq(attendanceEvents.workerId, workers.id))
    .innerJoin(groups, eq(workers.groupId, groups.id))
    .where(
      and(
        eq(attendanceEvents.eventType, 'check_in'),
        isNotNull(attendanceEvents.workDate),
        eq(groups.costCenterId, costCenterId),
        ...(allowedGroupIds ? [inArray(groups.id, allowedGroupIds)] : []),
        gte(attendanceEvents.workDate, OPERATIONAL_DAY_CONTROL_START_DATE),
        lte(attendanceEvents.workDate, currentWorkDate)
      )
    )
    .orderBy(desc(attendanceEvents.workDate))
    .limit(365);

  const transferDates = await db.selectDistinct({ workDate: operationalTransferRequests.workDate })
    .from(operationalTransferRequests).where(and(
      or(
        and(eq(operationalTransferRequests.sourceCostCenterId, costCenterId),
          ...(allowedGroupIds ? [inArray(operationalTransferRequests.sourceGroupId, allowedGroupIds)] : [])),
        and(eq(operationalTransferRequests.toCostCenterId, costCenterId),
          ...(allowedGroupIds ? [inArray(operationalTransferRequests.toGroupId, allowedGroupIds)] : [])),
      ),
      gte(operationalTransferRequests.workDate, OPERATIONAL_DAY_CONTROL_START_DATE),
      lte(operationalTransferRequests.workDate, currentWorkDate),
    ));
  const dates = Array.from(new Set([...attendanceDates, ...transferDates]
    .map((row) => row.workDate).filter((date): date is string => !!date))).sort().reverse().slice(0, 365);

  if (dates.length === 0) return [];

  const rows = await db
    .select({
      workDate: operationalDays.workDate,
      status: operationalDays.status,
      revision: operationalDays.revision,
      reopenedAt: operationalDays.reopenedAt,
    })
    .from(operationalDays)
    .where(
      and(
        eq(operationalDays.costCenterId, costCenterId),
        inArray(operationalDays.workDate, dates)
      )
    );

  const byDate = new Map(rows.map((row) => [row.workDate, row]));
  return dates
    .map((workDate) => {
      const row = byDate.get(workDate);
      return {
        workDate,
        costCenterId,
        costCenterName: center.name,
        status: row?.status || 'open',
        revision: row?.revision || 0,
        isReopened: (row?.status || 'open') === 'open' && (row?.revision || 0) > 0,
      };
    })
    .filter((row) => row.status !== 'closed');
}

type FinalOperationalRecordType =
  | 'group_called'
  | 'emergency_called'
  | 'games_closed'
  | 'restaurants_closed';

const FINAL_OPERATIONAL_RECORD_TYPES: FinalOperationalRecordType[] = [
  'group_called',
  'emergency_called',
  'games_closed',
  'restaurants_closed',
];

const OPERATIONAL_RECORD_ROLES = new Set([
  'super_admin',
  'supervisor_tolan',
  'supervisor_malqa',
  'restaurant_operations',
]);

const GROUP_CALL_READ_ROLES = new Set(Array.from(OPERATIONAL_RECORD_ROLES).concat('admin_affairs'));
type GroupOperationalTimeType = 'group_called' | 'group_departure_agreed';
type TolanClosingTimeType = 'rides_closed' | 'main_gate_closed';
type GroupOperationalTimeInput = {
  workDate: string; costCenterId: number; groupIds: number[]; time: string;
  exceptions: Array<{ groupId: number; time: string }>; actorUserId: number; actorRole: string;
};

function isGroupTimingCenter(center: { code?: string | null; name: string }) {
  return isGroupCallCenterAllowed('supervisor_tolan', center) || isGroupCallCenterAllowed('supervisor_malqa', center);
}

function validateGroupCallDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'اختر يوماً تشغيلياً صحيحاً' });
  }
  const date = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'اختر يوماً تشغيلياً صحيحاً' });
  }
  return value;
}

function assertGroupCallReadRole(role: string) {
  if (!GROUP_CALL_READ_ROLES.has(role)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'ليس لديك صلاحية استعراض أوقات الاستدعاء' });
  }
}

function groupCallTime(eventAt: string | null): string | null {
  return eventAt?.match(/(?:T|\s)(\d{2}:\d{2})/)?.[1] ?? null;
}

function assertGroupCallCenter(role: string, center: { code?: string | null; name: string }) {
  if (!isGroupCallCenterAllowed(role, center)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'أوقات الاستدعاء متاحة لمركز موظف التشغيل فقط' });
  }
}

/** The same assigned active groups are used for display and for bulk-write authorization. */
async function getScopedCallGroups(costCenterId: number, actorUserId: number, actorRole: string, database: any, lock = false) {
  await assertOperationalCostCenterAccess(actorUserId, actorRole, costCenterId, undefined, database);
  const center = await getCostCenter(costCenterId, database);
  if (!center) throw new TRPCError({ code: 'BAD_REQUEST', message: 'مركز التكلفة المحدد غير موجود' });
  assertGroupCallCenter(actorRole, center);
  const allowedIds = await getAllowedOperationalGroupIds(actorUserId, actorRole, costCenterId, database);
  if (allowedIds && allowedIds.length === 0) return { center, groups: [] as Array<{ id: number; name: string }> };
  const query = database.select({ id: groups.id, name: groups.name }).from(groups).where(and(
    eq(groups.costCenterId, costCenterId),
    eq(groups.isActive, 1),
    ...(allowedIds ? [inArray(groups.id, allowedIds)] : []),
  )).orderBy(groups.id);
  return { center, groups: await (lock ? query.for('update') : query) as Array<{ id: number; name: string }> };
}

export async function getGroupCallSummary(params: {
  workDate: string; costCenterId: number; actorUserId: number; actorRole: string;
}) {
  const { actorRole, actorUserId, costCenterId } = params;
  if (!['super_admin', 'admin_affairs', 'supervisor_tolan', 'supervisor_malqa'].includes(actorRole)) {
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  const workDate = validateGroupCallDate(params.workDate);
  if (workDate < OPERATIONAL_DAY_CONTROL_START_DATE || workDate > getCurrentWorkDate()) {
    throw new TRPCError({ code: 'BAD_REQUEST' });
  }
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const { center, groups: visible } = await getScopedCallGroups(costCenterId, actorUserId, actorRole, db);
  if (!isGroupTimingCenter(center)) throw new TRPCError({ code: 'BAD_REQUEST' });
  if (!visible.length) return [];
  const { readPresentWorkerIds } = await import('../live-attendance/mysql-store');
  const present = await readPresentWorkerIds(db.$client.promise(), workDate);
  const calls = await db.select({ id: operationalDayEvents.groupId, at: operationalDayEvents.eventAt })
    .from(operationalDayEvents).where(and(
      eq(operationalDayEvents.workDate, workDate), eq(operationalDayEvents.costCenterId, costCenterId),
      eq(operationalDayEvents.eventType, 'group_called'), inArray(operationalDayEvents.groupId, visible.map(g => g.id)),
    ));
  const times = new Map(calls.map(row => [row.id, groupCallTime(row.at)]));
  // Resolve the destination before filtering by center, so incoming workers are included.
  const assignments = present.length ? await db.select({
    workerId: workers.id, official: workers.groupId, source: dailyWorkAssignments.sourceGroupId,
    assigned: dailyWorkAssignments.operationalGroupId, destination: operationalTransferRequests.toGroupId,
  }).from(workers)
    .leftJoin(dailyWorkAssignments, and(eq(dailyWorkAssignments.workerId, workers.id), eq(dailyWorkAssignments.workDate, workDate)))
    .leftJoin(operationalTransferRequests, and(eq(operationalTransferRequests.workerId, workers.id),
      eq(operationalTransferRequests.workDate, workDate), inArray(operationalTransferRequests.status, ['approved', 'completed'])))
    .where(inArray(workers.id, present)) : [];
  const byWorker = new Map(assignments.map(row => [row.workerId, row.destination ?? row.assigned ?? row.source ?? row.official]));
  const counts = new Map<number, number>();
  for (const id of Array.from(byWorker.values())) {
    if (id != null) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return visible.flatMap(group => {
    const count = counts.get(group.id);
    return count ? [{ ...group, callTime: times.get(group.id) ?? null, count }] : [];
  });
}

export async function getGroupCallTimeManagement(params: {
  workDate: string; costCenterId: number; actorUserId: number; actorRole: string;
}) {
  assertGroupCallReadRole(params.actorRole);
  const workDate = validateGroupCallDate(params.workDate);
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const { center, groups: visibleGroups } = await getScopedCallGroups(params.costCenterId, params.actorUserId, params.actorRole, db);
  const records = visibleGroups.length === 0 ? [] : await db.select({
    groupId: operationalDayEvents.groupId,
    eventAt: operationalDayEvents.eventAt,
    actorName: users.fullName,
  }).from(operationalDayEvents).leftJoin(users, eq(operationalDayEvents.actorUserId, users.id)).where(and(
    eq(operationalDayEvents.workDate, workDate),
    eq(operationalDayEvents.costCenterId, params.costCenterId),
    eq(operationalDayEvents.eventType, 'group_called'),
    inArray(operationalDayEvents.groupId, visibleGroups.map(group => group.id)),
  ));
  const byGroup = new Map(records.map(record => [record.groupId, record]));
  const result = visibleGroups.map(group => {
    const record = byGroup.get(group.id);
    return { id: group.id, name: group.name, callTime: groupCallTime(record?.eventAt ?? null),
      eventAt: record?.eventAt ?? null, actorName: record?.actorName ?? null };
  });
  const closingRows = await db.select({
    eventType: operationalDayEvents.eventType,
    eventAt: operationalDayEvents.eventAt,
    actorName: users.fullName,
  }).from(operationalDayEvents).leftJoin(users, eq(operationalDayEvents.actorUserId, users.id)).where(and(
    eq(operationalDayEvents.workDate, workDate),
    eq(operationalDayEvents.costCenterId, params.costCenterId),
    inArray(operationalDayEvents.eventType, ['games_closed', 'restaurants_closed']),
  ));
  const closingRecords = closingRows.flatMap(record =>
    (record.eventType === 'games_closed' || record.eventType === 'restaurants_closed') && record.eventAt
      ? [{ eventType: record.eventType, eventAt: record.eventAt, actorName: record.actorName }]
      : []);
  const departureRows = !isGroupTimingCenter(center) || visibleGroups.length === 0 ? [] : await db.select({
    eventType: operationalDayEvents.eventType,
    groupId: operationalDayEvents.groupId,
    eventAt: operationalDayEvents.eventAt,
    actorName: users.fullName,
  }).from(operationalDayEvents).leftJoin(users, eq(operationalDayEvents.actorUserId, users.id)).where(and(
    eq(operationalDayEvents.workDate, workDate),
    eq(operationalDayEvents.costCenterId, params.costCenterId),
    eq(operationalDayEvents.eventType, 'group_departure_agreed'),
    inArray(operationalDayEvents.groupId, visibleGroups.map(group => group.id)),
  ));
  const departureRecords = departureRows.flatMap(record =>
    record.eventType === 'group_departure_agreed' && record.groupId !== null && record.eventAt
      ? [{ groupId: record.groupId, eventAt: record.eventAt, actorName: record.actorName }]
      : []);
  const tolanClosingRows = !isGroupCallCenterAllowed('supervisor_tolan', center) ? [] : await db.select({
    eventType: operationalDayEvents.eventType,
    eventAt: operationalDayEvents.eventAt,
    actorName: users.fullName,
  }).from(operationalDayEvents).leftJoin(users, eq(operationalDayEvents.actorUserId, users.id)).where(and(
    eq(operationalDayEvents.workDate, workDate),
    eq(operationalDayEvents.costCenterId, params.costCenterId),
    inArray(operationalDayEvents.eventType, ['rides_closed', 'main_gate_closed']),
  ));
  const tolanClosingRecords = tolanClosingRows.flatMap(record =>
    (record.eventType === 'rides_closed' || record.eventType === 'main_gate_closed') && record.eventAt
      ? [{ eventType: record.eventType, eventAt: record.eventAt, actorName: record.actorName }]
      : []);
  const canWriteDay = OPERATIONAL_RECORD_ROLES.has(params.actorRole)
    && workDate >= OPERATIONAL_DAY_CONTROL_START_DATE && workDate <= getCurrentWorkDate();
  const departureGroupIds = new Set(departureRecords.map(record => record.groupId));
  return { groups: result, closingRecords, departureRecords, tolanClosingRecords,
    canSave: canWriteDay && result.some(group => !group.eventAt),
    canSaveDepartures: canWriteDay && isGroupTimingCenter(center) && visibleGroups.some(group => !departureGroupIds.has(group.id)),
    ...(params.actorRole === 'super_admin' ? { canEditSavedTimes: canWriteDay } : {}) };
}

/** Correct only a saved group call; other final operational records remain immutable. */
export async function updateGroupCallTime(params: {
  workDate: string; costCenterId: number; groupId: number; time: string; expectedEventAt: string;
  actorUserId: number; actorRole: string;
}) {
  if (params.actorRole !== 'super_admin') {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'تعديل وقت الاستدعاء متاح للسوبر أدمن فقط' });
  }
  const workDate = validateGroupCallDate(params.workDate);
  if (workDate < OPERATIONAL_DAY_CONTROL_START_DATE || workDate > getCurrentWorkDate()) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'لا يمكن التعديل خارج نطاق الأيام التشغيلية المتاحة' });
  }
  if (!Number.isSafeInteger(params.groupId) || params.groupId <= 0
      || !Number.isSafeInteger(params.costCenterId) || params.costCenterId <= 0
      || !/^([01]\d|2[0-3]):[0-5]\d$/.test(params.time)
      || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(params.expectedEventAt)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'بيانات تعديل وقت الاستدعاء غير صحيحة' });
  }
  const eventAt = resolveOperationalEventAt(workDate, params.time);
  const expectedEventAt = params.expectedEventAt.replace('T', ' ');
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  return db.transaction(async tx => {
    // Payroll creation/deletion uses this same group-first lock. Acquire it before
    // any consistent read so a waited-on payroll commit is visible to the check.
    const lockedIds = await lockPayrollGroups(tx, [params.groupId]);
    if (!lockedIds.includes(params.groupId)) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'المجموعة المحددة غير موجودة' });
    }
    const { groups: visibleGroups } = await getScopedCallGroups(params.costCenterId, params.actorUserId, params.actorRole, tx);
    if (!visibleGroups.some(group => group.id === params.groupId)) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'المجموعة غير متاحة أو لا تتبع المركز المحدد' });
    }
    const [record] = await tx.select({ id: operationalDayEvents.id, eventAt: operationalDayEvents.eventAt,
      actorUserId: operationalDayEvents.actorUserId }).from(operationalDayEvents).where(and(
      eq(operationalDayEvents.workDate, workDate), eq(operationalDayEvents.costCenterId, params.costCenterId),
      eq(operationalDayEvents.groupId, params.groupId), eq(operationalDayEvents.eventType, 'group_called'),
    )).for('update');
    if (!record?.eventAt) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'لا يوجد وقت استدعاء محفوظ لهذه المجموعة في اليوم المحدد' });
    }
    if (record.eventAt.replace('T', ' ') !== expectedEventAt) {
      throw new TRPCError({ code: 'CONFLICT', message: 'تم تغيير وقت الاستدعاء أثناء عملك. حدّث الصفحة ثم أعد المحاولة' });
    }
    const periods = await payrollPeriodsForSchedule(tx, params.groupId, workDate);
    if (periods.some(period => period.periodStart <= workDate && period.periodEnd >= workDate)) {
      throw new TRPCError({ code: 'CONFLICT', message: 'لا يمكن تعديل وقت الاستدعاء لوجود دفعة رواتب تشمل المجموعة في هذا اليوم التشغيلي' });
    }
    if (record.eventAt.replace('T', ' ') === eventAt) return { success: true, eventAt, unchanged: true };
    await tx.update(operationalDayEvents).set({ eventAt }).where(eq(operationalDayEvents.id, record.id));
    await tx.insert(auditLog).values({
      userId: params.actorUserId, action: 'UPDATE_GROUP_CALL_TIME', tableName: 'operational_day_events', recordId: record.id,
      oldValues: JSON.stringify({ workDate, costCenterId: params.costCenterId, groupId: params.groupId,
        eventAt: record.eventAt, actorUserId: record.actorUserId }),
      newValues: JSON.stringify({ workDate, costCenterId: params.costCenterId, groupId: params.groupId,
        eventAt, actorUserId: record.actorUserId }),
    });
    return { success: true, eventAt, unchanged: false };
  });
}

export async function recordGroupCalls(params: GroupOperationalTimeInput) {
  return recordGroupOperationalTimes(params, 'group_called');
}

export async function recordGroupDepartures(params: GroupOperationalTimeInput) {
  return recordGroupOperationalTimes(params, 'group_departure_agreed');
}

async function recordGroupOperationalTimes(params: GroupOperationalTimeInput, type: GroupOperationalTimeType) {
  assertRecordRole(params.actorRole, type);
  const isDeparture = type === 'group_departure_agreed';
  const workDate = validateGroupCallDate(params.workDate);
  if (workDate < OPERATIONAL_DAY_CONTROL_START_DATE || workDate > getCurrentWorkDate()) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'لا يمكن الحفظ خارج نطاق الأيام التشغيلية المتاحة' });
  }
  if (params.groupIds.length === 0 || params.groupIds.length > 500
      || params.groupIds.some(id => !Number.isSafeInteger(id) || id <= 0)
      || new Set(params.groupIds).size !== params.groupIds.length) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'قائمة المجموعات غير صحيحة أو تحتوي مجموعات مكررة' });
  }
  const targets = new Set(params.groupIds);
  const exceptionIds = params.exceptions.map(item => item.groupId);
  if (new Set(exceptionIds).size !== exceptionIds.length || exceptionIds.some(id => !targets.has(id))) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'الاستثناءات يجب أن تخص مجموعات الحفظ دون تكرار' });
  }
  // Validate every time before starting a transaction or writing any record.
  resolveOperationalEventAt(workDate, params.time);
  params.exceptions.forEach(item => resolveOperationalEventAt(workDate, item.time));
  const exceptionTimes = new Map(params.exceptions.map(item => [item.groupId, item.time]));
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  try {
    return await db.transaction(async tx => {
      const { center, groups: visibleGroups } = await getScopedCallGroups(params.costCenterId, params.actorUserId, params.actorRole, tx, true);
      if (isDeparture && !isGroupTimingCenter(center)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'وقت خروج المجموعة متاح لمركزي تولان والملقا فقط' });
      }
      const allowedIds = new Set(visibleGroups.map(group => group.id));
      if (params.groupIds.some(id => !allowedIds.has(id))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'توجد مجموعة غير متاحة لك أو لا تتبع المركز المحدد' });
      }
      const existing = await tx.select({ id: operationalDayEvents.id }).from(operationalDayEvents).where(and(
        eq(operationalDayEvents.workDate, workDate),
        eq(operationalDayEvents.costCenterId, params.costCenterId),
        eq(operationalDayEvents.eventType, type),
        inArray(operationalDayEvents.groupId, params.groupIds),
      )).for('update');
      if (existing.length > 0) {
        throw new TRPCError({ code: 'CONFLICT', message: isDeparture
          ? 'تم تثبيت وقت خروج إحدى المجموعات مسبقاً. حدّث الصفحة ثم احفظ المجموعات المتبقية'
          : 'تم تثبيت وقت إحدى المجموعات مسبقاً. حدّث الصفحة ثم احفظ المجموعات المتبقية' });
      }
      const rows = params.groupIds.map(groupId => ({
        workDate, costCenterId: params.costCenterId, eventType: type,
        eventKey: getFinalRecordKey(type, groupId), groupId,
        actorUserId: params.actorUserId,
        eventAt: resolveOperationalEventAt(workDate, exceptionTimes.get(groupId) ?? params.time),
      }));
      await tx.insert(operationalDayEvents).values(rows);
      const inserted = await tx.select({ id: operationalDayEvents.id, groupId: operationalDayEvents.groupId })
        .from(operationalDayEvents).where(and(
          eq(operationalDayEvents.workDate, workDate),
          eq(operationalDayEvents.costCenterId, params.costCenterId),
          eq(operationalDayEvents.eventType, type),
          inArray(operationalDayEvents.groupId, params.groupIds),
        ));
      const ids = new Map(inserted.map(record => [record.groupId, record.id]));
      if (ids.size !== rows.length) throw new Error(isDeparture ? 'تعذر تأكيد حفظ أوقات خروج المجموعات' : 'تعذر تأكيد حفظ أوقات الاستدعاء');
      // Write audit records in the same transaction; any failure rolls back the whole save.
      await tx.insert(auditLog).values(rows.map(row => ({
        userId: params.actorUserId, action: isDeparture ? 'RECORD_GROUP_DEPARTURE_TIME' : 'RECORD_GROUP_CALL_TIME', tableName: 'operational_day_events',
        recordId: ids.get(row.groupId)!, newValues: JSON.stringify(row),
      })));
      return { savedCount: rows.length, existingCount: 0 };
    });
  } catch (error: any) {
    if (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062 || error?.cause?.code === 'ER_DUP_ENTRY') {
      throw new TRPCError({ code: 'CONFLICT', message: isDeparture
        ? 'حُفظ وقت خروج إحدى المجموعات أثناء عملك. حدّث الصفحة ثم احفظ المجموعات المتبقية'
        : 'حُفظ وقت إحدى المجموعات أثناء عملك. حدّث الصفحة ثم احفظ المجموعات المتبقية' });
    }
    throw error;
  }
}

export async function recordTolanClosingTime(params: {
  workDate: string; costCenterId: number; type: TolanClosingTimeType; time: string;
  actorUserId: number; actorRole: string;
}) {
  if (params.actorRole !== 'supervisor_tolan' && params.actorRole !== 'super_admin') {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'أوقات إغلاق الألعاب والبوابة يسجلها موظف تولان فقط' });
  }
  if (params.type !== 'rides_closed' && params.type !== 'main_gate_closed') {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'نوع وقت الإغلاق غير صحيح' });
  }
  const workDate = validateGroupCallDate(params.workDate);
  if (workDate < OPERATIONAL_DAY_CONTROL_START_DATE || workDate > getCurrentWorkDate()) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'لا يمكن الحفظ خارج نطاق الأيام التشغيلية المتاحة' });
  }
  const eventAt = resolveOperationalEventAt(workDate, params.time);
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  try {
    return await db.transaction(async tx => {
      await assertOperationalCostCenterAccess(params.actorUserId, params.actorRole, params.costCenterId, undefined, tx);
      // Serialize the two center-level closing writes before checking the unique final key.
      // Lock an existing row rather than racing two compatible gap locks for a missing event.
      const [center] = await tx.select({ id: costCenters.id, code: costCenters.code, name: costCenters.name })
        .from(costCenters).where(eq(costCenters.id, params.costCenterId)).limit(1).for('update');
      if (!center) throw new TRPCError({ code: 'BAD_REQUEST', message: 'مركز التكلفة المحدد غير موجود' });
      if (!isGroupCallCenterAllowed('supervisor_tolan', center)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'إغلاق الألعاب والبوابة متاح لمركز تولان فقط' });
      }
      const [existing] = await tx.select({ id: operationalDayEvents.id }).from(operationalDayEvents).where(and(
        eq(operationalDayEvents.workDate, workDate),
        eq(operationalDayEvents.costCenterId, params.costCenterId),
        eq(operationalDayEvents.eventKey, params.type),
      )).for('update');
      if (existing) {
        throw new TRPCError({ code: 'CONFLICT', message: 'تم تثبيت هذا السجل مسبقاً ولا يمكن تعديله أو تسجيله مرة أخرى' });
      }
      const row = { workDate, costCenterId: params.costCenterId, eventType: params.type, eventKey: params.type,
        actorUserId: params.actorUserId, eventAt, groupId: null, workerId: null, note: null };
      const insertResult = await tx.insert(operationalDayEvents).values(row);
      const id = Number((insertResult as any)[0]?.insertId ?? (insertResult as any).insertId);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('تعذر تأكيد حفظ وقت الإغلاق');
      await tx.insert(auditLog).values({ userId: params.actorUserId,
        action: params.type === 'rides_closed' ? 'RECORD_RIDES_CLOSING_TIME' : 'RECORD_MAIN_GATE_CLOSING_TIME',
        tableName: 'operational_day_events', recordId: id, newValues: JSON.stringify(row) });
      return { id, workDate, costCenterId: params.costCenterId, type: params.type, eventAt,
        groupId: null, workerId: null, note: null };
    });
  } catch (error: any) {
    if (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062 || error?.cause?.code === 'ER_DUP_ENTRY') {
      throw new TRPCError({ code: 'CONFLICT', message: 'تم تثبيت هذا السجل مسبقاً ولا يمكن تعديله أو تسجيله مرة أخرى' });
    }
    throw error;
  }
}

export async function getGroupCallHistory(params: {
  startDate: string; endDate: string; costCenterId: number; actorUserId: number; actorRole: string;
}) {
  if (params.actorRole !== 'admin_affairs' && params.actorRole !== 'super_admin') {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'أرشيف أوقات الاستدعاء متاح للإداريين فقط' });
  }
  const startDate = validateGroupCallDate(params.startDate);
  const endDate = validateGroupCallDate(params.endDate);
  if (startDate > endDate) throw new TRPCError({ code: 'BAD_REQUEST', message: 'تاريخ البداية يجب أن يسبق تاريخ النهاية' });
  await assertOperationalCostCenterAccess(params.actorUserId, params.actorRole, params.costCenterId);
  const center = await getCostCenter(params.costCenterId);
  if (!center) throw new TRPCError({ code: 'BAD_REQUEST', message: 'مركز التكلفة المحدد غير موجود' });
  assertGroupCallCenter(params.actorRole, center);
  return getOperationalRecordsReport({ ...params, startDate, endDate, type: 'group_called' });
}

function addOneCalendarDay(dateString: string) {
  const [year, month, day] = dateString.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

/**
 * يحول الوقت الذي يدخله المشرف إلى تاريخ/وقت فعلي داخل اليوم التشغيلي 04:40 -> 04:39.
 * 00:00..04:39 تقع في اليوم الميلادي التالي مع بقاء work_date كما هو.
 */
function resolveOperationalEventAt(workDateInput: string, time: string) {
  const workDate = normalizeDate(workDateInput);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error('صيغة الوقت غير صحيحة');
  }
  const calendarDate = time < '04:40' ? addOneCalendarDay(workDate) : workDate;
  return `${calendarDate} ${time}:00`;
}

function getFinalRecordKey(type: FinalOperationalRecordType | 'group_departure_agreed', groupId?: number | null, workerId?: number | null) {
  if (type === 'group_called' || type === 'group_departure_agreed') {
    if (!groupId) throw new Error('المجموعة مطلوبة لتسجيل وقت الاستدعاء');
    return `${type}:${groupId}`;
  }
  if (type === 'emergency_called') {
    if (!workerId) throw new Error('العامل مطلوب لتسجيل الاستدعاء الطارئ');
    return `emergency_called:${workerId}`;
  }
  return type;
}

function assertRecordRole(role: string, type: FinalOperationalRecordType | 'group_departure_agreed') {
  if (!OPERATIONAL_RECORD_ROLES.has(role)) {
    throw new Error('ليس لديك صلاحية تسجيل بيانات اليوم التشغيلي');
  }
  if (type === 'games_closed' && role !== 'supervisor_tolan' && role !== 'super_admin') {
    throw new Error('وقت إغلاق الألعاب يسجله مشرف تولان فقط');
  }
  if (type === 'restaurants_closed' && role !== 'supervisor_malqa' && role !== 'super_admin') {
    throw new Error('وقت إغلاق المطاعم يسجله مشرف الملقا فقط');
  }
}

async function getGroupScope(groupId: number) {
  const db = await getDb();
  if (!db) return null;
  const [row] = await db
    .select({ id: groups.id, name: groups.name, costCenterId: groups.costCenterId, isActive: groups.isActive })
    .from(groups)
    .where(eq(groups.id, groupId))
    .limit(1);
  return row || null;
}

export async function getOperationalGroupWorkers(
  groupId: number,
  actorUserId: number,
  actorRole: string
) {
  const db = await getDb();
  if (!db) return [];

  const group = await getGroupScope(groupId);
  if (!group?.costCenterId) throw new Error('المجموعة المحددة غير مرتبطة بمركز تكلفة');
  await assertOperationalCostCenterAccess(actorUserId, actorRole, group.costCenterId, groupId);

  return await db
    .select({ id: workers.id, code: workers.code, fullName: workers.fullName })
    .from(workers)
    .where(and(eq(workers.groupId, groupId), eq(workers.status, 'active')))
    .orderBy(workers.fullName, workers.code);
}

export async function getOperationalRecordsForDay(
  workDateInput: string,
  costCenterId: number,
  actorUserId: number,
  actorRole: string
) {
  const db = await getDb();
  if (!db) return [];

  const workDate = normalizeDate(workDateInput);
  await assertOperationalCostCenterAccess(actorUserId, actorRole, costCenterId);
  const allowedGroupIds = await getAllowedOperationalGroupIds(actorUserId, actorRole, costCenterId);
  const visibilityCondition = allowedGroupIds === null
    ? inArray(operationalDayEvents.eventType, FINAL_OPERATIONAL_RECORD_TYPES)
    : allowedGroupIds.length > 0
      ? and(
          inArray(operationalDayEvents.eventType, FINAL_OPERATIONAL_RECORD_TYPES),
          or(
            inArray(operationalDayEvents.eventType, ['games_closed', 'restaurants_closed']),
            inArray(operationalDayEvents.groupId, allowedGroupIds)
          )
        )
      : inArray(operationalDayEvents.eventType, ['games_closed', 'restaurants_closed']);

  return await db
    .select({
      id: operationalDayEvents.id,
      workDate: operationalDayEvents.workDate,
      costCenterId: operationalDayEvents.costCenterId,
      eventType: operationalDayEvents.eventType,
      groupId: operationalDayEvents.groupId,
      groupName: groups.name,
      workerId: operationalDayEvents.workerId,
      workerCode: workers.code,
      workerName: workers.fullName,
      eventAt: operationalDayEvents.eventAt,
      note: operationalDayEvents.note,
      actorUserId: operationalDayEvents.actorUserId,
      actorName: users.fullName,
      createdAt: operationalDayEvents.createdAt,
    })
    .from(operationalDayEvents)
    .leftJoin(groups, eq(operationalDayEvents.groupId, groups.id))
    .leftJoin(workers, eq(operationalDayEvents.workerId, workers.id))
    .leftJoin(users, eq(operationalDayEvents.actorUserId, users.id))
    .where(
      and(
        eq(operationalDayEvents.workDate, workDate),
        eq(operationalDayEvents.costCenterId, costCenterId),
        visibilityCondition
      )
    )
    .orderBy(operationalDayEvents.createdAt, operationalDayEvents.id);
}

export async function createFinalOperationalRecord(params: {
  workDate: string;
  costCenterId: number;
  type: FinalOperationalRecordType;
  time: string;
  actorUserId: number;
  actorRole: string;
  groupId?: number | null;
  workerId?: number | null;
  note?: string | null;
}) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  const workDate = normalizeDate(params.workDate);
  const currentWorkDate = getCurrentWorkDate();
  assertRecordRole(params.actorRole, params.type);
  await assertOperationalCostCenterAccess(params.actorUserId, params.actorRole, params.costCenterId, undefined, db);

  if (params.type === 'group_called') {
    const center = await getCostCenter(params.costCenterId, db);
    if (!center) throw new TRPCError({ code: 'BAD_REQUEST', message: 'مركز التكلفة المحدد غير موجود' });
    assertGroupCallCenter(params.actorRole, center);
  }

  if (params.type === 'games_closed' || params.type === 'restaurants_closed') {
    const center = await getCostCenter(params.costCenterId);
    if (!center) throw new Error('مركز التكلفة المحدد غير موجود');
    const closingCenterType = getClosingCenterType(center);
    if (params.type === 'games_closed' && closingCenterType !== 'tolan') {
      throw new Error('إغلاق الحديقة متاح لمركز تولان فقط');
    }
    if (params.type === 'restaurants_closed' && closingCenterType !== 'malqa') {
      throw new Error('إغلاق المطاعم متاح لمركز الملقا فقط');
    }
  }

  if (workDate < OPERATIONAL_DAY_CONTROL_START_DATE) {
    throw new Error('هذا التاريخ يسبق بدء تطبيق دورة اليوم التشغيلي');
  }
  if (workDate > currentWorkDate) {
    throw new Error('لا يمكن تسجيل بيانات ليوم تشغيلي مستقبلي');
  }

  let group = null as Awaited<ReturnType<typeof getGroupScope>>;
  if (params.groupId) {
    group = await getGroupScope(params.groupId);
    if (!group) throw new Error('المجموعة المحددة غير موجودة');
    if (!group.costCenterId || group.costCenterId !== params.costCenterId) {
      throw new Error('المجموعة لا تتبع مركز التكلفة المحدد');
    }
    if (!group.isActive) throw new Error('المجموعة المحددة غير نشطة');
    await assertOperationalCostCenterAccess(
      params.actorUserId,
      params.actorRole,
      params.costCenterId,
      params.groupId
    );
  }

  if (params.type === 'group_called' && !params.groupId) {
    throw new Error('المجموعة مطلوبة لتسجيل وقت الاستدعاء');
  }

  if (params.type === 'emergency_called') {
    if (!params.groupId || !params.workerId) {
      throw new Error('المجموعة والعامل مطلوبان للاستدعاء الطارئ');
    }
    const [worker] = await db
      .select({ id: workers.id, groupId: workers.groupId, status: workers.status })
      .from(workers)
      .where(eq(workers.id, params.workerId))
      .limit(1);
    if (!worker || worker.groupId !== params.groupId) {
      throw new Error('العامل لا ينتمي إلى المجموعة المحددة');
    }
    if (worker.status !== 'active') throw new Error('العامل المحدد غير نشط');
    if (!params.note?.trim()) throw new Error('سبب الاستدعاء الطارئ مطلوب');
  }

  const eventKey = getFinalRecordKey(params.type, params.groupId, params.workerId);
  const [existing] = await db
    .select({ id: operationalDayEvents.id })
    .from(operationalDayEvents)
    .where(
      and(
        eq(operationalDayEvents.workDate, workDate),
        eq(operationalDayEvents.costCenterId, params.costCenterId),
        eq(operationalDayEvents.eventKey, eventKey)
      )
    )
    .limit(1);
  if (existing) {
    throw new Error('تم تثبيت هذا السجل مسبقاً ولا يمكن تعديله أو تسجيله مرة أخرى');
  }

  const eventAt = resolveOperationalEventAt(workDate, params.time);
  const insertResult = await db.insert(operationalDayEvents).values({
    workDate,
    costCenterId: params.costCenterId,
    eventType: params.type,
    eventKey,
    groupId: params.groupId || null,
    workerId: params.workerId || null,
    actorUserId: params.actorUserId,
    eventAt,
    note: params.note?.trim() || null,
  });

  return {
    id: Number((insertResult as any)[0]?.insertId ?? (insertResult as any).insertId) || null,
    workDate,
    costCenterId: params.costCenterId,
    type: params.type,
    groupId: params.groupId || null,
    workerId: params.workerId || null,
    eventAt,
    note: params.note?.trim() || null,
  };
}

export async function getOperationalRecordsReport(params: {
  startDate: string;
  endDate: string;
  actorUserId: number;
  actorRole: string;
  costCenterId?: number;
  groupId?: number;
  type?: FinalOperationalRecordType;
}) {
  const db = await getDb();
  if (!db) return [];

  const startDate = normalizeDate(params.startDate);
  const endDate = normalizeDate(params.endDate);
  if (startDate > endDate) throw new Error('تاريخ البداية يجب أن يسبق تاريخ النهاية');

  const conditions: any[] = [
    gte(operationalDayEvents.workDate, startDate),
    lte(operationalDayEvents.workDate, endDate),
    params.type
      ? eq(operationalDayEvents.eventType, params.type)
      : inArray(operationalDayEvents.eventType, FINAL_OPERATIONAL_RECORD_TYPES),
  ];

  if (params.groupId) {
    conditions.push(
      or(
        eq(operationalDayEvents.groupId, params.groupId),
        inArray(operationalDayEvents.eventType, ['games_closed', 'restaurants_closed'])
      )
    );
  }

  if (SCOPED_OPERATIONS_ROLES.has(params.actorRole)) {
    const scopeRows = await db
      .select({ costCenterId: userCostCenters.costCenterId })
      .from(userCostCenters)
      .where(eq(userCostCenters.userId, params.actorUserId));
    const allowedCenterIds = scopeRows.map(row => row.costCenterId);
    if (allowedCenterIds.length === 0) return [];

    if (params.groupId) {
      const group = await getGroupScope(params.groupId);
      if (!group?.costCenterId) throw new Error('المجموعة المحددة غير مرتبطة بمركز تكلفة');
      await assertOperationalCostCenterAccess(
        params.actorUserId,
        params.actorRole,
        group.costCenterId,
        params.groupId
      );
    }

    const centersToShow = params.costCenterId ? [params.costCenterId] : allowedCenterIds;
    if (params.costCenterId && !allowedCenterIds.includes(params.costCenterId)) {
      throw new Error('ليس لديك صلاحية استعراض هذا المركز');
    }

    const centerVisibility: any[] = [];
    for (const centerId of centersToShow) {
      const allowedGroupIds = await getAllowedOperationalGroupIds(
        params.actorUserId,
        params.actorRole,
        centerId
      );
      if (allowedGroupIds === null) {
        centerVisibility.push(eq(operationalDayEvents.costCenterId, centerId));
      } else if (allowedGroupIds.length > 0) {
        centerVisibility.push(
          and(
            eq(operationalDayEvents.costCenterId, centerId),
            or(
              inArray(operationalDayEvents.eventType, ['games_closed', 'restaurants_closed']),
              inArray(operationalDayEvents.groupId, allowedGroupIds)
            )
          )
        );
      } else {
        centerVisibility.push(
          and(
            eq(operationalDayEvents.costCenterId, centerId),
            inArray(operationalDayEvents.eventType, ['games_closed', 'restaurants_closed'])
          )
        );
      }
    }
    if (centerVisibility.length === 0) return [];
    conditions.push(or(...centerVisibility));
  } else if (params.costCenterId) {
    conditions.push(eq(operationalDayEvents.costCenterId, params.costCenterId));
  }

  return await db
    .select({
      id: operationalDayEvents.id,
      workDate: operationalDayEvents.workDate,
      costCenterId: operationalDayEvents.costCenterId,
      costCenterName: costCenters.name,
      eventType: operationalDayEvents.eventType,
      groupId: operationalDayEvents.groupId,
      groupName: groups.name,
      workerId: operationalDayEvents.workerId,
      workerCode: workers.code,
      workerName: workers.fullName,
      eventAt: operationalDayEvents.eventAt,
      note: operationalDayEvents.note,
      actorUserId: operationalDayEvents.actorUserId,
      actorName: users.fullName,
      createdAt: operationalDayEvents.createdAt,
    })
    .from(operationalDayEvents)
    .leftJoin(costCenters, eq(operationalDayEvents.costCenterId, costCenters.id))
    .leftJoin(groups, eq(operationalDayEvents.groupId, groups.id))
    .leftJoin(workers, eq(operationalDayEvents.workerId, workers.id))
    .leftJoin(users, eq(operationalDayEvents.actorUserId, users.id))
    .where(and(...conditions))
    .orderBy(desc(operationalDayEvents.workDate), desc(operationalDayEvents.eventAt), desc(operationalDayEvents.id));
}

export async function closeOperationalDay(params: {
  workDate: string;
  costCenterId: number;
  actorUserId: number;
  actorRole: string;
  acknowledgeChanges?: boolean;
}) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  return db.transaction(tx => closeOperationalDayInTransaction(params, tx));
}

async function closeOperationalDayInTransaction(params: {
  workDate: string; costCenterId: number; actorUserId: number; actorRole: string; acknowledgeChanges?: boolean;
}, transaction: unknown) {
  const db = transaction as NonNullable<Awaited<ReturnType<typeof getDb>>>;

  const workDate = normalizeDate(params.workDate);
  const currentWorkDate = getCurrentWorkDate();

  if (!CLOSE_ROLES.has(params.actorRole)) {
    throw new Error('إغلاق اليوم التشغيلي متاح فقط للأدمن أو المالك أو موظف التشغيل');
  }
  if (workDate < OPERATIONAL_DAY_CONTROL_START_DATE) {
    throw new Error('هذا التاريخ يسبق بدء تطبيق دورة إغلاق اليوم التشغيلي');
  }
  if (workDate > currentWorkDate) {
    throw new Error('لا يمكن إغلاق يوم تشغيلي مستقبلي');
  }

  await assertOperationalCostCenterAccess(params.actorUserId, params.actorRole, params.costCenterId, undefined, db);
  const allowedGroupIds = await getAllowedOperationalGroupIds(
    params.actorUserId,
    params.actorRole,
    params.costCenterId,
    db
  );
  const hasCloseGroupCoverage = await hasOperationalCloseGroupCoverage(
    params.costCenterId,
    allowedGroupIds,
    db
  );
  if (!hasCloseGroupCoverage) {
    throw new Error('لا يمكن إغلاق اليوم التشغيلي لأن صلاحية المشرف لا تشمل جميع المجموعات المطلوبة للتوزيع في المركز');
  }
  const center = await getCostCenter(params.costCenterId, db);
  if (!center) throw new Error('مركز التكلفة المحدد غير موجود');

  await ensureOperationalDayRow(workDate, params.costCenterId, db);
  const [day] = await db.select().from(operationalDays)
    .where(and(eq(operationalDays.workDate, workDate), eq(operationalDays.costCenterId, params.costCenterId)))
    .for('update');
  if (!day) throw new Error('تعذر قراءة اليوم التشغيلي');
  if (day.status === 'closed') {
    return { success: true, alreadyClosed: true };
  }

  // A locking read observes approvals committed while closure waited for the center-day lock.
  const blockers = await db.select({ id: operationalTransferRequests.id }).from(operationalTransferRequests)
    .where(and(
      eq(operationalTransferRequests.workDate, workDate),
      or(eq(operationalTransferRequests.sourceCostCenterId, params.costCenterId), eq(operationalTransferRequests.toCostCenterId, params.costCenterId)),
      or(eq(operationalTransferRequests.status, 'approved'), and(eq(operationalTransferRequests.status, 'completed'), eq(operationalTransferRequests.financeReady, 0))),
    )).for('update');
  if (blockers.length) throw new Error('يوجد نقل معتمد بانتظار تحديد الموقع أو إكمال الاحتساب. أكمل النقل قبل إغلاق اليوم');
  const attendance = await getPresentAndUnassignedWorkers(workDate, params.costCenterId, undefined, db);
  if (attendance.unassignedWorkers.length > 0) {
    const preview = attendance.unassignedWorkers
      .slice(0, 10)
      .map((worker) => `${worker.workerName} (${worker.workerCode})`)
      .join('، ');
    const rest = attendance.unassignedWorkers.length > 10
      ? `، و${attendance.unassignedWorkers.length - 10} عامل آخر`
      : '';
    throw new Error(
      `لا يمكن إغلاق اليوم التشغيلي لمركز ${center.name}. يوجد ${attendance.unassignedWorkers.length} عامل حاضر بدون موقع تشغيل: ${preview}${rest}`
    );
  }

  const pendingChanges = day.revision > 0
    ? await getRevisionAssignmentChanges(workDate, params.costCenterId, day.revision, undefined, db)
    : [];

  if (pendingChanges.length > 0 && !params.acknowledgeChanges) {
    throw new Error('توجد تعديلات إدارية بعد إعادة فتح اليوم. يجب مراجعتها قبل الإغلاق');
  }

  await db
    .update(operationalDays)
    .set({
      status: 'closed',
      closedBy: params.actorUserId,
      closedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(eq(operationalDays.id, day.id));

  await db.insert(operationalDayEvents).values({
    workDate,
    costCenterId: params.costCenterId,
    eventType: 'closed',
    revision: day.revision,
    actorUserId: params.actorUserId,
    note: pendingChanges.length > 0
      ? `تم إغلاق مركز ${center.name} بعد مراجعة ${pendingChanges.length} تعديل تشغيلي`
      : `تم إغلاق اليوم التشغيلي لمركز ${center.name}`,
  });

  return {
    success: true,
    reviewedChanges: pendingChanges.length,
    presentCount: attendance.presentCount,
    costCenterId: params.costCenterId,
    costCenterName: center.name,
  };
}

export async function reopenOperationalDay(params: {
  workDate: string;
  costCenterId: number;
  actorUserId: number;
  actorRole: string;
  reason: string;
}) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  const workDate = normalizeDate(params.workDate);
  if (!REOPEN_EDIT_ROLES.has(params.actorRole)) {
    throw new Error('إعادة فتح اليوم التشغيلي متاحة للشؤون الإدارية أو السوبر أدمن فقط');
  }
  if (workDate < OPERATIONAL_DAY_CONTROL_START_DATE) {
    throw new Error('هذا التاريخ يسبق بدء تطبيق دورة إغلاق اليوم التشغيلي');
  }

  const center = await getCostCenter(params.costCenterId);
  if (!center) throw new Error('مركز التكلفة المحدد غير موجود');

  const day = await getOperationalDayRow(workDate, params.costCenterId);
  if (!day || day.status !== 'closed') {
    throw new Error(`اليوم التشغيلي لمركز ${center.name} غير مغلق حالياً`);
  }

  const batches = await getOverlappingPayrollBatchesForOperationalDay(workDate, params.costCenterId);
  if (batches.length > 0) {
    const protectedBatch = batches.find((batch) => batch.status === 'approved' || batch.status === 'paid');
    if (protectedBatch) {
      throw new Error(
        `لا يمكن إعادة فتح اليوم التشغيلي لمركز ${center.name} لأن الدفعة ${protectedBatch.batchCode} حالتها ${protectedBatch.status}. الدفعات المعتمدة أو المدفوعة تاريخ مالي محفوظ ولا يسمح بتعديل أيامها التشغيلية.`
      );
    }

    const codes = batches.slice(0, 5).map((batch) => `${batch.batchCode} (${batch.status})`).join('، ');
    throw new Error(
      `لا يمكن إعادة فتح اليوم التشغيلي لمركز ${center.name} لوجود دفعة رواتب تشمل هذا التاريخ: ${codes}. احذف مسودة/دفعة الرواتب أولاً ثم أعد فتح اليوم للتعديل.`
    );
  }

  const reason = params.reason.trim();
  if (!reason) throw new Error('سبب إعادة فتح اليوم التشغيلي مطلوب');

  const nextRevision = (day.revision || 0) + 1;
  await db
    .update(operationalDays)
    .set({
      status: 'open',
      revision: nextRevision,
      reopenedBy: params.actorUserId,
      reopenedAt: sql`CURRENT_TIMESTAMP`,
      reopenReason: reason,
    })
    .where(eq(operationalDays.id, day.id));

  await db.insert(operationalDayEvents).values({
    workDate,
    costCenterId: params.costCenterId,
    eventType: 'reopened',
    revision: nextRevision,
    actorUserId: params.actorUserId,
    note: reason,
  });

  return { success: true, revision: nextRevision, costCenterId: params.costCenterId };
}

/** Locks are shared by assignment writes, transfers, day closure, and payroll creation. */
export async function lockOperationalDayRows(workDate: string, costCenterIds: number[], transaction: unknown) {
  const db = transaction as NonNullable<Awaited<ReturnType<typeof getDb>>>;
  for (const costCenterId of Array.from(new Set(costCenterIds)).sort((a, b) => a - b)) {
    await ensureOperationalDayRow(workDate, costCenterId, db);
  }
}

/** Shared day/financial locks for a transfer; authorization belongs to its request workflow. */
export async function assertOperationalTransferChangeAllowed(params: {
  workDate: string;
  sourceCostCenterId: number;
  toCostCenterId: number;
  tx?: unknown;
}) {
  const workDate = normalizeDate(params.workDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate) || workDate < OPERATIONAL_DAY_CONTROL_START_DATE || workDate > getCurrentWorkDate()) {
    throw new Error('اختر يوماً تشغيلياً صالحاً وغير مستقبلي للنقل');
  }
  if (params.sourceCostCenterId === params.toCostCenterId) throw new Error('النقل يتطلب مركزَي تكلفة مختلفين');
  const db = (params.tx ?? await getDb()) as Awaited<ReturnType<typeof getDb>>;
  if (!db) throw new Error('Database not available');
  for (const costCenterId of [params.sourceCostCenterId, params.toCostCenterId].sort((a, b) => a - b)) {
    if (!await getCostCenter(costCenterId, db)) throw new Error('مركز التكلفة غير موجود');
    let day;
    if (params.tx) {
      await db.insert(operationalDays).values({ workDate, costCenterId, status: 'open', revision: 0 })
        .onDuplicateKeyUpdate({ set: { workDate, costCenterId } });
      [day] = await db.select().from(operationalDays)
        .where(and(eq(operationalDays.workDate, workDate), eq(operationalDays.costCenterId, costCenterId)))
        .for('update');
    } else {
      day = await getOperationalDayRow(workDate, costCenterId, db);
    }
    if (day?.status === 'closed' || (day?.revision || 0) > 0) {
      throw new Error('النقل متاح فقط عندما يكون يوم المركزين مفتوحاً ولم يُعد فتحه للتصحيح');
    }
    const batches = await getOverlappingPayrollBatchesForOperationalDay(workDate, costCenterId, db);
    if (batches.length) throw new Error('لا يمكن النقل لوجود دفعة رواتب تشمل يوم أحد المركزين');
  }
}

export async function assertOperationalAssignmentChangeAllowed(params: {
  workDate: string;
  costCenterId: number;
  actorUserId: number;
  actorRole: string;
  groupId?: number;
}, database?: unknown) {
  const workDate = normalizeDate(params.workDate);
  const currentWorkDate = getCurrentWorkDate();

  await assertOperationalCostCenterAccess(
    params.actorUserId,
    params.actorRole,
    params.costCenterId,
    params.groupId,
    database
  );

  if (workDate > currentWorkDate) {
    throw new Error('لا يمكن تعديل توزيع يوم تشغيلي مستقبلي');
  }

  // للأيام التاريخية قبل تفعيل الميزة نحافظ على السلوك القديم: لا تعديل للأيام السابقة.
  if (workDate < OPERATIONAL_DAY_CONTROL_START_DATE) {
    if (workDate !== currentWorkDate) {
      throw new Error(`اليوم التشغيلي ${workDate} تاريخي ومقفل للتعديل`);
    }
  }

  const row = await getOperationalDayRow(workDate, params.costCenterId, database);
  const status = (row?.status || 'open') as 'open' | 'closed';
  const revision = row?.revision || 0;

  if (status === 'closed') {
    throw new Error('اليوم التشغيلي لهذا المركز مغلق. يجب على الشؤون الإدارية إعادة فتحه قبل أي تعديل');
  }

  const batches = await getOverlappingPayrollBatchesForOperationalDay(workDate, params.costCenterId, database);
  if (batches.length > 0) {
    const protectedBatch = batches.find((batch) => batch.status === 'approved' || batch.status === 'paid');
    if (protectedBatch) {
      throw new Error(
        `لا يمكن تعديل توزيع هذا المركز في هذا اليوم لأن الدفعة ${protectedBatch.batchCode} معتمدة/مدفوعة ولا يسمح بتغيير تاريخها التشغيلي.`
      );
    }
    const codes = batches.slice(0, 5).map((batch) => batch.batchCode).join('، ');
    throw new Error(`لا يمكن تعديل توزيع هذا المركز في هذا اليوم لوجود دفعة رواتب (${codes}). احذف الدفعة أولاً ثم عدّل اليوم التشغيلي.`);
  }

  if (revision > 0) {
    if (!REOPEN_EDIT_ROLES.has(params.actorRole)) {
      throw new Error('اليوم أعيد فتحه للتصحيح. التعديل متاح للشؤون الإدارية أو السوبر أدمن فقط حتى يعيد موظف التشغيل إغلاقه');
    }
    return { revision, isReopened: true };
  }

  // اليوم المفتوح الذي لم يُغلق سابقاً يظل قابلاً للتعديل بواسطة موظف التشغيل المسؤول
  // حتى لو أصبح يوماً سابقاً. الأيام المعاد فتحها عولجت أعلاه وتبقى للإدارة فقط.
  if (!CURRENT_DAY_EDIT_ROLES.has(params.actorRole)) {
    throw new Error('ليس لديك صلاحية تعديل توزيع العمال في اليوم التشغيلي');
  }

  return { revision: 0, isReopened: false };
}

export async function recordOperationalAssignmentChange(params: {
  workDate: string;
  costCenterId: number;
  workerId: number;
  actorUserId: number;
  beforeValues: Record<string, unknown> | null;
  afterValues: Record<string, unknown> | null;
}) {
  const db = await getDb();
  if (!db) return;

  const workDate = normalizeDate(params.workDate);
  const day = await getOperationalDayRow(workDate, params.costCenterId);
  if (!day || day.status !== 'open' || (day.revision || 0) <= 0) return;

  await db.insert(operationalDayEvents).values({
    workDate,
    costCenterId: params.costCenterId,
    eventType: 'assignment_changed',
    revision: day.revision,
    workerId: params.workerId,
    actorUserId: params.actorUserId,
    beforeValues: params.beforeValues as any,
    afterValues: params.afterValues as any,
  });
}

/**
 * شرط إنشاء Payroll: الإغلاق تشغيلياً مستقل لكل مركز تكلفة.
 * عند وجود costCenterId في الدفعة، نفحص أيام الحضور لذلك المركز فقط.
 * وإذا كانت الدفعة بلا مركز محدد، نفحص جميع المراكز التي لديها حضور فعلي داخل الفترة.
 */
export async function getUnclosedOperationalDaysForPayroll(
  periodStartInput: string,
  periodEndInput: string,
  costCenterId?: number | null
) {
  const db = await getDb();
  if (!db) return [];

  const periodStart = normalizeDate(periodStartInput);
  const periodEnd = normalizeDate(periodEndInput);
  const guardedStart = periodStart > OPERATIONAL_DAY_CONTROL_START_DATE
    ? periodStart
    : OPERATIONAL_DAY_CONTROL_START_DATE;

  if (guardedStart > periodEnd) return [];

  const attendanceConditions = [
    eq(attendanceEvents.eventType, 'check_in'),
    isNotNull(attendanceEvents.workDate),
    gte(attendanceEvents.workDate, guardedStart),
    lte(attendanceEvents.workDate, periodEnd),
  ];
  if (costCenterId) {
    attendanceConditions.push(eq(groups.costCenterId, costCenterId));
  }

  const attendanceScopes = await db
    .selectDistinct({
      workDate: attendanceEvents.workDate,
      costCenterId: groups.costCenterId,
      costCenterName: costCenters.name,
    })
    .from(attendanceEvents)
    .innerJoin(workers, eq(attendanceEvents.workerId, workers.id))
    .innerJoin(groups, eq(workers.groupId, groups.id))
    .leftJoin(costCenters, eq(groups.costCenterId, costCenters.id))
    .where(and(...attendanceConditions))
    .orderBy(attendanceEvents.workDate);

  const scopes = attendanceScopes.filter(
    (row): row is { workDate: string; costCenterId: number; costCenterName: string | null } =>
      !!row.workDate && !!row.costCenterId
  );
  if (scopes.length === 0) return [];

  const dates = Array.from(new Set(scopes.map((row) => row.workDate)));
  const centerIds = Array.from(new Set(scopes.map((row) => row.costCenterId)));
  const rows = await db
    .select({
      workDate: operationalDays.workDate,
      costCenterId: operationalDays.costCenterId,
      status: operationalDays.status,
    })
    .from(operationalDays)
    .where(
      and(
        inArray(operationalDays.workDate, dates),
        inArray(operationalDays.costCenterId, centerIds)
      )
    );

  const statusByScope = new Map(
    rows.map((row) => [`${row.workDate}:${row.costCenterId}`, row.status])
  );

  return scopes
    .filter((row) => statusByScope.get(`${row.workDate}:${row.costCenterId}`) !== 'closed')
    .map((row) => ({
      workDate: row.workDate,
      costCenterId: row.costCenterId,
      costCenterName: row.costCenterName || `#${row.costCenterId}`,
    }));
}
