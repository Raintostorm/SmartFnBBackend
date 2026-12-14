import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CashDrawerMovementStatus,
  CashDrawerMovementType,
  CashDrawerReason,
  CashDrawerResolution,
  CashDrawerVarianceStatus,
  CashLedgerDirection,
  PaymentMethod,
  Prisma,
  type CashDrawer,
  type CashDrawerCount,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { AppRole } from '../auth/app-role.enum.js';
import type { AuthenticatedUser } from '../auth/auth.interfaces.js';
import type {
  CashierDrawerMovementDto,
  CloseDrawerCountDto,
  CreateDrawerMovementDto,
  DrawerCountDto,
  ExplainDrawerCountDto,
  InitDrawerDto,
  OwnerDrawerQueryDto,
  ReceiveHandoverDto,
  ResolveDrawerCountDto,
  ReviewDrawerMovementDto,
  UpdateCashDrawerPolicyDto,
  UpdateDrawerDto,
} from './cash-drawer.dto.js';
import {
  CASH_DRAWER_POLICY,
  denominationTotal,
  drawerTotals,
  needsRecount,
  policyFromRow,
  varianceStatusFor,
  type CashDrawerPolicy,
} from './cash-drawer.policy.js';

type Db = PrismaService | Prisma.TransactionClient;
type Actor = { branchId: string; employeeId: string; role: AppRole };

/** Két không chốt quá ngần này thì báo "quên chốt két". */
const OVERDUE_MS = 24 * 60 * 60 * 1000;
/** Lần chốt còn chênh lệch chưa xử lý. */
const OPEN_VARIANCE: CashDrawerVarianceStatus[] = [
  CashDrawerVarianceStatus.NEEDS_EXPLANATION,
  CashDrawerVarianceStatus.EXPLAINED,
];

/** Lý do thu ngân được chọn; SAFE_DROP (rút cất két sắt) chỉ Store Manager làm. */
const CASHIER_REASONS: Record<CashDrawerMovementType, CashDrawerReason[]> = {
  CASH_IN: [CashDrawerReason.CHANGE_FLOAT, CashDrawerReason.BACKFILL, CashDrawerReason.OTHER],
  CASH_OUT: [CashDrawerReason.OPERATING, CashDrawerReason.BACKFILL, CashDrawerReason.OTHER],
};
const MANAGER_REASONS: Record<CashDrawerMovementType, CashDrawerReason[]> = {
  CASH_IN: [CashDrawerReason.CHANGE_FLOAT, CashDrawerReason.BACKFILL, CashDrawerReason.OTHER],
  CASH_OUT: [
    CashDrawerReason.SAFE_DROP,
    CashDrawerReason.OPERATING,
    CashDrawerReason.BACKFILL,
    CashDrawerReason.OTHER,
  ],
};

export interface DrawerActivity {
  id: string;
  kind: 'SALE' | 'REFUND' | 'CASH_IN' | 'CASH_OUT';
  amount: Prisma.Decimal;
  at: Date;
  actorName: string | null;
  orderId: string | null;
  orderCode: string | null;
  callNumber: number | null;
  reason: CashDrawerReason | null;
  note: string | null;
  status: CashDrawerMovementStatus;
  /** Chỉ có ở dòng nạp/chi: vai trò người ghi (CASHIER, MANAGER…). */
  actorRole: string | null;
  /** Lúc ghi / gửi yêu cầu; khác `at` khi khoản chi phải chờ duyệt. */
  requestedAt: Date | null;
  reviewedByName: string | null;
  reviewNote: string | null;
  reviewedAt: Date | null;
}

interface PendingAttempt {
  amount: number;
  denominations: Record<string, number> | null;
  at: string;
  employeeId: string;
}

@Injectable()
export class CashDrawerService {
  /** Chính sách mặc định khi chuỗi chưa đặt; tách thành thuộc tính để test thay được. */
  policy: CashDrawerPolicy = CASH_DRAWER_POLICY;

  constructor(private readonly prisma: PrismaService) {}

  // ───────────── Thu ngân ─────────────

  async cashierView(user: AuthenticatedUser, stationId: string) {
    const actor = this.cashierActor(user);
    const station = await this.station(this.prisma, actor.branchId, stationId);
    const drawer = await this.prisma.cashDrawer.findUnique({ where: { stationId } });
    const policy = await this.policyFor(this.prisma, actor.branchId);
    const blind = policy.blindCount;
    if (!drawer) return { station, initialized: false as const, policy, blindCount: blind };
    const now = new Date();
    const period = await this.period(this.prisma, drawer, now);
    const pending = await this.pendingMovements(this.prisma, { stationId });
    const [counts, openCount] = await Promise.all([
      this.prisma.cashDrawerCount.findMany({
        where: { stationId },
        orderBy: { countedAt: 'desc' },
        take: 10,
      }),
      this.prisma.cashDrawerCount.findFirst({
        where: { stationId, closedAt: null },
        orderBy: { countedAt: 'desc' },
      }),
    ]);
    const names = await this.names(counts.flatMap((count) => this.countActors(count)));
    return {
      station,
      initialized: true as const,
      policy,
      blindCount: blind,
      periodStartedAt: drawer.periodStartedAt,
      openingAmount: drawer.openingAmount,
      defaultKeep: drawer.defaultKeep,
      // Đếm mù: thu ngân không thấy số dự kiến và các tổng trước khi chốt két.
      expected: blind ? null : period.totals.expected,
      totals: blind ? null : period.totals,
      activityCount: period.activities.length,
      // Chỉ là cờ đủ/thiếu, không lộ số dư khi đếm mù.
      lowFloat: period.totals.expected.lt(policy.minChangeFloat),
      activities: [...pending, ...period.activities],
      recountPending: drawer.pendingAttempt !== null,
      openCount: openCount ? this.cashierCountView(openCount, names, actor.employeeId) : null,
      counts: counts.map((count) => this.cashierCountView(count, names, actor.employeeId)),
    };
  }

  /**
   * Két có đủ tiền thối không: so tiền thối với số dự kiến trước lần thu này (tờ tiền khách vừa đưa không tự đổi được).
   * Chỉ biết tổng tiền, không biết từng mệnh giá, nên đây là cảnh báo, không chặn thanh toán.
   */
  async cashierChangeCheck(user: AuthenticatedUser, stationId: string, amount: number) {
    const actor = this.cashierActor(user);
    await this.station(this.prisma, actor.branchId, stationId);
    const drawer = await this.prisma.cashDrawer.findUnique({ where: { stationId } });
    if (!drawer) return { enough: null, lowFloat: false };
    const policy = await this.policyFor(this.prisma, actor.branchId);
    const { totals } = await this.period(this.prisma, drawer, new Date());
    return {
      enough: totals.expected.gte(amount),
      lowFloat: totals.expected.lt(policy.minChangeFloat),
    };
  }

  async cashierMovement(user: AuthenticatedUser, dto: CashierDrawerMovementDto) {
    const actor = this.cashierActor(user);
    if (!CASHIER_REASONS[dto.type].includes(dto.reason))
      throw new BadRequestException('This reason is not available for this cash movement');
    return this.prisma.$transaction(async (tx) => {
      await this.station(tx, actor.branchId, dto.stationId);
      await this.lockDrawer(tx, dto.stationId);
      const policy = await this.policyFor(tx, actor.branchId);
      const needsApproval =
        dto.type === CashDrawerMovementType.CASH_OUT && dto.amount > policy.cashierSpendLimit;
      const now = new Date();
      const movement = await tx.cashDrawerMovement.create({
        data: {
          branchId: actor.branchId,
          stationId: dto.stationId,
          type: dto.type,
          reason: dto.reason,
          amount: new Prisma.Decimal(dto.amount),
          note: dto.note,
          status: needsApproval
            ? CashDrawerMovementStatus.PENDING
            : CashDrawerMovementStatus.APPROVED,
          requestedByEmployeeId: actor.employeeId,
          requestedByRole: actor.role,
          effectiveAt: needsApproval ? null : now,
        },
      });
      return { movement, needsApproval };
    });
  }

  /**
   * Chốt két, bước đếm. Lần đầu lệch quá ngưỡng thì giữ lại lần đếm và báo đếm lại;
   * lần thứ hai (hoặc lần đầu khớp) tạo lần chốt và mở kỳ mới ngay tại thời điểm đếm.
   */
  async cashierCount(user: AuthenticatedUser, dto: DrawerCountDto) {
    const actor = this.cashierActor(user);
    const denominations = dto.denominations ?? null;
    if (denominations) {
      const total = denominationTotal(denominations);
      if (total === null) throw new BadRequestException('Invalid denominations');
      if (total !== dto.amount)
        throw new BadRequestException('Denominations do not add up to the amount');
    }
    return this.prisma.$transaction(async (tx) => {
      await this.station(tx, actor.branchId, dto.stationId);
      const drawer = await this.lockDrawer(tx, dto.stationId);
      const policy = await this.policyFor(tx, actor.branchId);
      const open = await tx.cashDrawerCount.findFirst({
        where: { stationId: dto.stationId, closedAt: null },
      });
      if (open) throw new ConflictException('Finish the previous drawer count first');
      const now = new Date();
      const { totals } = await this.period(tx, drawer, now);
      const pending = drawer.pendingAttempt as PendingAttempt | null;
      const attempt: PendingAttempt = {
        amount: dto.amount,
        denominations,
        at: now.toISOString(),
        employeeId: actor.employeeId,
      };
      if (needsRecount(dto.amount, totals.expected, pending !== null, policy)) {
        await tx.cashDrawer.update({
          where: { id: drawer.id },
          data: { pendingAttempt: attempt as unknown as Prisma.InputJsonValue },
        });
        return { result: 'RECOUNT_REQUIRED' as const };
      }
      const attempts = pending
        ? [
            { attempt: 1, ...pending },
            { attempt: 2, ...attempt },
          ]
        : [{ attempt: 1, ...attempt }];
      const counted = new Prisma.Decimal(dto.amount);
      const variance = counted.sub(totals.expected);
      const count = await tx.cashDrawerCount.create({
        data: {
          branchId: actor.branchId,
          stationId: dto.stationId,
          periodStartedAt: drawer.periodStartedAt,
          countedAt: now,
          openingAmount: drawer.openingAmount,
          expectedAmount: totals.expected,
          countedAmount: counted,
          variance,
          attempts: attempts as unknown as Prisma.InputJsonValue,
          blindCount: policy.blindCount,
          countedByEmployeeId: actor.employeeId,
          countedByRole: actor.role,
          varianceStatus: varianceStatusFor(variance, policy),
        },
      });
      // Tiền vẫn nằm nguyên trong két cho tới khi thu ngân chọn số để lại.
      await tx.cashDrawer.update({
        where: { id: drawer.id },
        data: { periodStartedAt: now, openingAmount: counted, pendingAttempt: Prisma.DbNull },
      });
      const names = await this.names([actor.employeeId], tx);
      return { result: 'COUNTED' as const, count: this.cashierCountView(count, names, actor.employeeId) };
    });
  }

  /** Chốt két, bước để lại: số còn lại là tiền nộp về cho Store Manager. */
  async cashierCloseCount(user: AuthenticatedUser, countId: string, dto: CloseDrawerCountDto) {
    const actor = this.cashierActor(user);
    return this.prisma.$transaction(async (tx) => {
      const count = await this.findCount(tx, actor.branchId, countId);
      const drawer = await this.lockDrawer(tx, count.stationId);
      if (count.closedAt) throw new ConflictException('This drawer count is already closed');
      const kept = new Prisma.Decimal(dto.keptAmount);
      if (kept.gt(count.countedAmount))
        throw new BadRequestException('Kept amount cannot exceed the counted amount');
      const explanation = dto.explanation?.trim() || null;
      const updated = await tx.cashDrawerCount.update({
        where: { id: count.id },
        data: {
          keptAmount: kept,
          handoverAmount: count.countedAmount.sub(kept),
          closedAt: new Date(),
          ...(explanation
            ? {
                explanation,
                explainedAt: new Date(),
                varianceStatus:
                  count.varianceStatus === CashDrawerVarianceStatus.NEEDS_EXPLANATION
                    ? CashDrawerVarianceStatus.EXPLAINED
                    : count.varianceStatus,
              }
            : {}),
        },
      });
      // Kỳ mới bắt đầu từ lúc đếm; đầu kỳ là số để lại (tiền nộp về đã rời két).
      if (drawer.periodStartedAt.getTime() === count.countedAt.getTime())
        await tx.cashDrawer.update({ where: { id: drawer.id }, data: { openingAmount: kept } });
      const names = await this.names([updated.countedByEmployeeId], tx);
      return this.cashierCountView(updated, names, actor.employeeId);
    });
  }

  async cashierExplain(user: AuthenticatedUser, countId: string, dto: ExplainDrawerCountDto) {
    const actor = this.cashierActor(user);
    const count = await this.findCount(this.prisma, actor.branchId, countId);
    if (
      count.varianceStatus === CashDrawerVarianceStatus.OK ||
      count.varianceStatus === CashDrawerVarianceStatus.RESOLVED
    )
      throw new ConflictException('This drawer count does not need an explanation');
    const updated = await this.prisma.cashDrawerCount.update({
      where: { id: count.id },
      data: {
        explanation: dto.explanation,
        explainedAt: new Date(),
        varianceStatus: CashDrawerVarianceStatus.EXPLAINED,
      },
    });
    const names = await this.names([updated.countedByEmployeeId]);
    return this.cashierCountView(updated, names, actor.employeeId);
  }

  // ───────────── Store Manager ─────────────

  async managerOverview(user: AuthenticatedUser) {
    const actor = this.managerActor(user);
    const stations = await this.prisma.posStation.findMany({
      where: { branchId: actor.branchId, status: 'ACTIVE' },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, cashDrawer: true },
    });
    const now = new Date();
    const policy = await this.policyFor(this.prisma, actor.branchId);
    const drawers = await Promise.all(
      stations.map(async (station) => {
        if (!station.cashDrawer)
          return { station: { id: station.id, name: station.name }, initialized: false as const };
        const period = await this.period(this.prisma, station.cashDrawer, now);
        return {
          station: { id: station.id, name: station.name },
          initialized: true as const,
          periodStartedAt: station.cashDrawer.periodStartedAt,
          openingAmount: station.cashDrawer.openingAmount,
          defaultKeep: station.cashDrawer.defaultKeep,
          totals: period.totals,
          lowFloat: period.totals.expected.lt(policy.minChangeFloat),
          activityCount: period.activities.length,
          recountPending: station.cashDrawer.pendingAttempt !== null,
        };
      }),
    );
    const counts = await this.prisma.cashDrawerCount.findMany({
      where: { branchId: actor.branchId },
      orderBy: { countedAt: 'desc' },
      take: 100,
      include: { station: { select: { name: true } } },
    });
    const requests = await this.pendingMovements(this.prisma, { branchId: actor.branchId });
    const names = await this.names(counts.flatMap((count) => this.countActors(count)));
    return {
      policy,
      drawers,
      counts: counts.map((count) => ({
        ...this.countView(count, names),
        stationName: count.station.name,
        countedBySelf: count.countedByEmployeeId === actor.employeeId,
      })),
      requests,
    };
  }

  async managerActivities(user: AuthenticatedUser, stationId: string) {
    const actor = this.managerActor(user);
    await this.station(this.prisma, actor.branchId, stationId);
    const drawer = await this.prisma.cashDrawer.findUnique({ where: { stationId } });
    if (!drawer) throw new NotFoundException('This counter has no cash drawer yet');
    const period = await this.period(this.prisma, drawer, new Date());
    return {
      periodStartedAt: drawer.periodStartedAt,
      openingAmount: drawer.openingAmount,
      ...period,
    };
  }

  async managerInit(user: AuthenticatedUser, stationId: string, dto: InitDrawerDto) {
    const actor = this.managerActor(user);
    await this.station(this.prisma, actor.branchId, stationId);
    const existing = await this.prisma.cashDrawer.findUnique({ where: { stationId } });
    if (existing) throw new ConflictException('This counter already has a cash drawer');
    return this.prisma.cashDrawer.create({
      data: {
        branchId: actor.branchId,
        stationId,
        openingAmount: new Prisma.Decimal(dto.openingAmount),
        periodStartedAt: new Date(),
        defaultKeep: new Prisma.Decimal(
          dto.defaultKeep ?? (await this.policyFor(this.prisma, actor.branchId)).defaultKeep,
        ),
        initializedById: actor.employeeId,
      },
    });
  }

  async managerUpdate(user: AuthenticatedUser, stationId: string, dto: UpdateDrawerDto) {
    const actor = this.managerActor(user);
    await this.station(this.prisma, actor.branchId, stationId);
    const drawer = await this.prisma.cashDrawer.findUnique({ where: { stationId } });
    if (!drawer) throw new NotFoundException('This counter has no cash drawer yet');
    return this.prisma.cashDrawer.update({
      where: { id: drawer.id },
      data: { defaultKeep: new Prisma.Decimal(dto.defaultKeep) },
    });
  }

  /** Nạp tiền lẻ hoặc rút cất két sắt: Store Manager làm thì có hiệu lực ngay. */
  async managerMovement(user: AuthenticatedUser, stationId: string, dto: CreateDrawerMovementDto) {
    const actor = this.managerActor(user);
    if (!MANAGER_REASONS[dto.type].includes(dto.reason))
      throw new BadRequestException('This reason is not available for this cash movement');
    return this.prisma.$transaction(async (tx) => {
      await this.station(tx, actor.branchId, stationId);
      const drawer = await this.lockDrawer(tx, stationId);
      const now = new Date();
      if (dto.type === CashDrawerMovementType.CASH_OUT) {
        const { totals } = await this.period(tx, drawer, now);
        if (totals.expected.lt(dto.amount))
          throw new BadRequestException(
            'Cannot take out more than the expected cash in the drawer',
          );
      }
      return tx.cashDrawerMovement.create({
        data: {
          branchId: actor.branchId,
          stationId,
          type: dto.type,
          reason: dto.reason,
          amount: new Prisma.Decimal(dto.amount),
          note: dto.note,
          status: CashDrawerMovementStatus.APPROVED,
          requestedByEmployeeId: actor.employeeId,
          requestedByRole: actor.role,
          reviewedByEmployeeId: actor.employeeId,
          reviewedAt: now,
          effectiveAt: now,
        },
      });
    });
  }

  async managerReviewMovement(
    user: AuthenticatedUser,
    movementId: string,
    dto: ReviewDrawerMovementDto,
  ) {
    const actor = this.managerActor(user);
    return this.prisma.$transaction(async (tx) => {
      const movement = await tx.cashDrawerMovement.findFirst({
        where: { id: movementId, branchId: actor.branchId },
      });
      if (!movement) throw new NotFoundException('Cash movement not found in your branch');
      await this.lockDrawer(tx, movement.stationId);
      if (movement.status !== CashDrawerMovementStatus.PENDING)
        throw new ConflictException('This request has already been reviewed');
      if (!dto.approve && !dto.note?.trim())
        throw new BadRequestException('A note is required to reject');
      const now = new Date();
      return tx.cashDrawerMovement.update({
        where: { id: movement.id },
        data: {
          status: dto.approve
            ? CashDrawerMovementStatus.APPROVED
            : CashDrawerMovementStatus.REJECTED,
          reviewedByEmployeeId: actor.employeeId,
          reviewNote: dto.note?.trim() || null,
          reviewedAt: now,
          effectiveAt: dto.approve ? now : null,
        },
      });
    });
  }

  /** Store Manager đếm lại tiền nộp về; lệch thì ghi nhận là lệch khi bàn giao, tách khỏi lệch két. */
  async managerReceiveHandover(user: AuthenticatedUser, countId: string, dto: ReceiveHandoverDto) {
    const actor = this.managerActor(user);
    const count = await this.findCount(this.prisma, actor.branchId, countId);
    if (!count.closedAt || count.handoverAmount === null)
      throw new ConflictException('The cashier has not finished this drawer count');
    if (count.handoverAmount.lte(0))
      throw new ConflictException('Nothing was handed over in this drawer count');
    if (count.handoverReceivedAt) throw new ConflictException('This handover was already received');
    const updated = await this.prisma.cashDrawerCount.update({
      where: { id: count.id },
      data: {
        handoverReceivedAmount: new Prisma.Decimal(dto.receivedAmount),
        handoverReceivedAt: new Date(),
        handoverReceivedById: actor.employeeId,
      },
    });
    const names = await this.names([updated.countedByEmployeeId, updated.handoverReceivedById]);
    return this.countView(updated, names);
  }

  /** Người tự đứng quầy không tự duyệt chênh lệch của mình: lần chốt đó chuyển lên Brand Manager. */
  async managerResolve(user: AuthenticatedUser, countId: string, dto: ResolveDrawerCountDto) {
    const actor = this.managerActor(user);
    const count = await this.findCount(this.prisma, actor.branchId, countId);
    if (count.countedByEmployeeId === actor.employeeId)
      throw new ForbiddenException(
        'You counted this drawer yourself; the Brand Manager must resolve it',
      );
    if (
      count.varianceStatus !== CashDrawerVarianceStatus.NEEDS_EXPLANATION &&
      count.varianceStatus !== CashDrawerVarianceStatus.EXPLAINED
    )
      throw new ConflictException('This drawer count has no open variance');
    const updated = await this.prisma.cashDrawerCount.update({
      where: { id: count.id },
      data: {
        varianceStatus: CashDrawerVarianceStatus.RESOLVED,
        resolution: dto.resolution as CashDrawerResolution,
        resolutionNote: dto.note,
        resolvedAt: new Date(),
        resolvedById: actor.employeeId,
      },
    });
    const names = await this.names(this.countActors(updated));
    return this.countView(updated, names);
  }

  // ───────────── Brand Manager ─────────────

  /**
   * Két tiền mặt của cả chuỗi: chính sách, tình hình từng chi nhánh và các lần chốt.
   * Lần chốt do chính Store Manager đứng quầy (`escalated`) chỉ Brand Manager xử lý được.
   */
  async ownerOverview(user: AuthenticatedUser, chainId: string, query: OwnerDrawerQueryDto) {
    await this.assertChainOwner(user, chainId);
    const branches = await this.prisma.branch.findMany({
      where: { chainId, deletedAt: null },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
    if (query.branchId && !branches.some((branch) => branch.id === query.branchId))
      throw new NotFoundException('Branch not found in this chain');
    const branchIds = branches.map((branch) => branch.id);
    const now = new Date();
    const [stations, openCounts, handoverCounts] = await Promise.all([
      this.prisma.posStation.findMany({
        where: { branchId: { in: branchIds }, status: 'ACTIVE' },
        select: { id: true, branchId: true, cashDrawer: true },
      }),
      this.prisma.cashDrawerCount.findMany({
        where: { branchId: { in: branchIds }, varianceStatus: { in: OPEN_VARIANCE } },
        select: { branchId: true, countedByRole: true },
      }),
      this.prisma.cashDrawerCount.findMany({
        where: {
          branchId: { in: branchIds },
          closedAt: { not: null },
          handoverAmount: { gt: 0 },
          handoverReceivedAt: null,
        },
        select: { branchId: true, handoverAmount: true },
      }),
    ]);
    const expectedByStation = new Map<string, Prisma.Decimal>();
    await Promise.all(
      stations.map(async (station) => {
        if (!station.cashDrawer) return;
        const { totals } = await this.period(this.prisma, station.cashDrawer, now);
        expectedByStation.set(station.id, totals.expected);
      }),
    );
    const zero = new Prisma.Decimal(0);
    const setting = await this.prisma.cashDrawerPolicySetting.findUnique({ where: { chainId } });
    const chainPolicy = setting ? policyFromRow(setting) : this.policy;
    const branchViews = branches.map((branch) => {
      const own = stations.filter((station) => station.branchId === branch.id);
      const drawers = own.filter((station) => station.cashDrawer);
      const handovers = handoverCounts.filter((count) => count.branchId === branch.id);
      const open = openCounts.filter((count) => count.branchId === branch.id);
      return {
        branch,
        stationCount: own.length,
        drawerCount: drawers.length,
        cashInDrawers: drawers.reduce(
          (sum, station) => sum.add(expectedByStation.get(station.id) ?? zero),
          zero,
        ),
        lowFloatCount: drawers.filter((station) =>
          (expectedByStation.get(station.id) ?? zero).lt(chainPolicy.minChangeFloat),
        ).length,
        overdueCount: drawers.filter(
          (station) => now.getTime() - station.cashDrawer!.periodStartedAt.getTime() > OVERDUE_MS,
        ).length,
        openVariances: open.length,
        escalated: open.filter((count) => count.countedByRole === AppRole.MANAGER).length,
        handoverPendingCount: handovers.length,
        handoverPendingAmount: handovers.reduce(
          (sum, count) => sum.add(count.handoverAmount ?? zero),
          zero,
        ),
      };
    });

    const filter = query.filter ?? 'open';
    const counts = await this.prisma.cashDrawerCount.findMany({
      where: {
        branchId: query.branchId ? query.branchId : { in: branchIds },
        ...(filter === 'all' ? {} : { varianceStatus: { in: OPEN_VARIANCE } }),
        ...(filter === 'escalated' ? { countedByRole: AppRole.MANAGER } : {}),
      },
      orderBy: { countedAt: 'desc' },
      take: 100,
      include: { station: { select: { name: true } } },
    });
    const names = await this.names(counts.flatMap((count) => this.countActors(count)));
    const branchName = new Map(branches.map((branch) => [branch.id, branch.name]));
    return {
      policy: chainPolicy,
      policyIsDefault: !setting,
      defaultPolicy: this.policy,
      policyUpdatedAt: setting?.updatedAt ?? null,
      branches: branchViews,
      counts: counts.map((count) => ({
        ...this.countView(count, names),
        branchId: count.branchId,
        branchName: branchName.get(count.branchId) ?? null,
        stationName: count.station.name,
        escalated: count.countedByRole === AppRole.MANAGER,
      })),
    };
  }

  /** Brand Manager đặt chính sách két cho cả chuỗi; áp dụng cho các lần đếm và khoản chi từ lúc lưu. */
  async ownerUpdatePolicy(
    user: AuthenticatedUser,
    chainId: string,
    dto: UpdateCashDrawerPolicyDto,
  ) {
    await this.assertChainOwner(user, chainId);
    if (dto.recountThreshold < dto.autoAcceptVariance)
      throw new BadRequestException(
        'The recount threshold cannot be smaller than the auto-accepted difference',
      );
    const data = {
      blindCount: dto.blindCount,
      defaultKeep: new Prisma.Decimal(dto.defaultKeep),
      cashierSpendLimit: new Prisma.Decimal(dto.cashierSpendLimit),
      autoAcceptVariance: new Prisma.Decimal(dto.autoAcceptVariance),
      recountThreshold: new Prisma.Decimal(dto.recountThreshold),
      minChangeFloat: new Prisma.Decimal(dto.minChangeFloat),
      updatedByOwnerId: user.ownerId,
    };
    const saved = await this.prisma.cashDrawerPolicySetting.upsert({
      where: { chainId },
      create: { chainId, ...data },
      update: data,
    });
    return {
      policy: policyFromRow(saved),
      policyIsDefault: false,
      policyUpdatedAt: saved.updatedAt,
    };
  }

  /** Brand Manager xử lý chênh lệch của bất kỳ lần chốt nào trong chuỗi, kể cả lần Store Manager tự chốt. */
  async ownerResolve(
    user: AuthenticatedUser,
    chainId: string,
    countId: string,
    dto: ResolveDrawerCountDto,
  ) {
    await this.assertChainOwner(user, chainId);
    const count = await this.prisma.cashDrawerCount.findFirst({
      where: { id: countId, station: { branch: { chainId, deletedAt: null } } },
    });
    if (!count) throw new NotFoundException('Drawer count not found in this chain');
    if (!OPEN_VARIANCE.includes(count.varianceStatus))
      throw new ConflictException('This drawer count has no open variance');
    const updated = await this.prisma.cashDrawerCount.update({
      where: { id: count.id },
      data: {
        varianceStatus: CashDrawerVarianceStatus.RESOLVED,
        resolution: dto.resolution as CashDrawerResolution,
        resolutionNote: dto.note,
        resolvedAt: new Date(),
        resolvedById: null,
        resolvedByOwnerId: user.ownerId,
      },
    });
    const names = await this.names(this.countActors(updated));
    return this.countView(updated, names);
  }

  // ───────────── Nội bộ ─────────────

  /** Chính sách của chuỗi chứa chi nhánh; chuỗi chưa đặt thì dùng mặc định. */
  async policyFor(db: Db, branchId: string): Promise<CashDrawerPolicy> {
    const branch = await db.branch.findUnique({
      where: { id: branchId },
      select: { chainId: true },
    });
    if (!branch) return this.policy;
    const setting = await db.cashDrawerPolicySetting.findUnique({
      where: { chainId: branch.chainId },
    });
    return setting ? policyFromRow(setting) : this.policy;
  }

  private async assertChainOwner(user: AuthenticatedUser, chainId: string) {
    if (user.role !== AppRole.OWNER || !user.ownerId)
      throw new ForbiddenException('Brand Manager required');
    const assigned = await this.prisma.ownerChainAssignment.count({
      where: { ownerId: user.ownerId, chainId, chain: { deletedAt: null } },
    });
    if (!assigned) throw new NotFoundException('Chain not found');
  }

  /** Những người có tên trên một lần chốt. */
  private countActors(count: CashDrawerCount) {
    return [
      count.countedByEmployeeId,
      count.handoverReceivedById,
      count.resolvedById,
      count.resolvedByOwnerId,
    ];
  }

  /** Giao dịch tiền mặt của kỳ hiện tại: [đầu kỳ, until). */
  async period(
    db: Db,
    drawer: Pick<CashDrawer, 'stationId' | 'openingAmount' | 'periodStartedAt'>,
    until: Date,
  ) {
    const window = { gte: drawer.periodStartedAt, lt: until };
    const [ledger, movements] = await Promise.all([
      db.cashLedgerEntry.findMany({
        where: {
          stationId: drawer.stationId,
          paymentMethod: PaymentMethod.CASH,
          occurredAt: window,
        },
        orderBy: { occurredAt: 'desc' },
        include: {
          order: { select: { id: true, orderCode: true, callNumber: true } },
          payment: { select: { processedById: true } },
          refund: { select: { completedByEmployeeId: true } },
        },
      }),
      db.cashDrawerMovement.findMany({
        where: {
          stationId: drawer.stationId,
          status: CashDrawerMovementStatus.APPROVED,
          effectiveAt: window,
        },
        orderBy: { effectiveAt: 'desc' },
      }),
    ]);
    const sales = ledger.filter((entry) => entry.direction === CashLedgerDirection.INFLOW);
    const refunds = ledger.filter((entry) => entry.direction === CashLedgerDirection.OUTFLOW);
    const totals = drawerTotals({
      opening: drawer.openingAmount,
      cashSales: sales.map((entry) => entry.amount),
      cashRefunds: refunds.map((entry) => entry.amount),
      cashIn: movements
        .filter((m) => m.type === CashDrawerMovementType.CASH_IN)
        .map((m) => m.amount),
      cashOut: movements
        .filter((m) => m.type === CashDrawerMovementType.CASH_OUT)
        .map((m) => m.amount),
    });
    const names = await this.names(
      [
        ...ledger.map(
          (entry) => entry.payment?.processedById ?? entry.refund?.completedByEmployeeId ?? null,
        ),
        ...movements.flatMap((m) => [m.requestedByEmployeeId, m.reviewedByEmployeeId]),
      ],
      db,
    );
    const activities: DrawerActivity[] = [
      ...ledger.map((entry) => {
        const actorId =
          entry.direction === CashLedgerDirection.INFLOW
            ? entry.payment?.processedById
            : entry.refund?.completedByEmployeeId;
        return {
          id: entry.id,
          kind:
            entry.direction === CashLedgerDirection.INFLOW
              ? ('SALE' as const)
              : ('REFUND' as const),
          amount: entry.amount,
          at: entry.occurredAt,
          actorName: actorId ? (names.get(actorId) ?? null) : null,
          orderId: entry.order?.id ?? null,
          orderCode: entry.order?.orderCode ?? null,
          callNumber: entry.order?.callNumber ?? null,
          reason: null,
          note: null,
          status: CashDrawerMovementStatus.APPROVED,
          actorRole: null,
          requestedAt: null,
          reviewedByName: null,
          reviewNote: null,
          reviewedAt: null,
        };
      }),
      ...movements.map((m) => this.movementActivity(m, names)),
    ].sort((a, b) => b.at.getTime() - a.at.getTime());
    return { totals, activities };
  }

  private async pendingMovements(db: Db, where: { stationId?: string; branchId?: string }) {
    const movements = await db.cashDrawerMovement.findMany({
      where: { ...where, status: CashDrawerMovementStatus.PENDING },
      orderBy: { createdAt: 'desc' },
      include: { station: { select: { name: true } } },
    });
    const names = await this.names(
      movements.flatMap((m) => [m.requestedByEmployeeId, m.reviewedByEmployeeId]),
      db,
    );
    return movements.map((m) => ({
      ...this.movementActivity(m, names),
      stationId: m.stationId,
      stationName: m.station.name,
    }));
  }

  private movementActivity(
    m: {
      id: string;
      type: CashDrawerMovementType;
      amount: Prisma.Decimal;
      effectiveAt: Date | null;
      createdAt: Date;
      requestedByEmployeeId: string;
      requestedByRole: string;
      reviewedByEmployeeId: string | null;
      reviewNote: string | null;
      reviewedAt: Date | null;
      reason: CashDrawerReason;
      note: string;
      status: CashDrawerMovementStatus;
    },
    names: Map<string, string>,
  ): DrawerActivity {
    return {
      id: m.id,
      kind: m.type,
      amount: m.amount,
      at: m.effectiveAt ?? m.createdAt,
      actorName: names.get(m.requestedByEmployeeId) ?? null,
      orderId: null,
      orderCode: null,
      callNumber: null,
      reason: m.reason,
      note: m.note,
      status: m.status,
      actorRole: m.requestedByRole,
      requestedAt: m.createdAt,
      reviewedByName: m.reviewedByEmployeeId ? (names.get(m.reviewedByEmployeeId) ?? null) : null,
      reviewNote: m.reviewNote,
      reviewedAt: m.reviewedAt,
    };
  }

  /**
   * Lần chốt cho Thu ngân: giải trình và kết quả xử lý chỉ hiện với lần do chính người đó chốt,
   * lần của thu ngân khác cùng quầy chỉ còn trạng thái (không lộ ai phải bù tiền).
   */
  private cashierCountView(count: CashDrawerCount, names: Map<string, string>, employeeId: string) {
    const view = this.countView(count, names);
    if (count.countedByEmployeeId === employeeId) return { ...view, countedBySelf: true };
    return {
      ...view,
      countedBySelf: false,
      explanation: null,
      resolution: null,
      resolutionNote: null,
      resolvedByName: null,
      resolvedByBrandManager: false,
    };
  }

  private countView(count: CashDrawerCount, names: Map<string, string>) {
    return {
      id: count.id,
      stationId: count.stationId,
      periodStartedAt: count.periodStartedAt,
      countedAt: count.countedAt,
      openingAmount: count.openingAmount,
      expectedAmount: count.expectedAmount,
      countedAmount: count.countedAmount,
      variance: count.variance,
      attempts: count.attempts,
      blindCount: count.blindCount,
      countedByName: names.get(count.countedByEmployeeId) ?? null,
      keptAmount: count.keptAmount,
      handoverAmount: count.handoverAmount,
      closedAt: count.closedAt,
      handoverReceivedAmount: count.handoverReceivedAmount,
      handoverReceivedAt: count.handoverReceivedAt,
      handoverReceivedByName: count.handoverReceivedById
        ? (names.get(count.handoverReceivedById) ?? null)
        : null,
      varianceStatus: count.varianceStatus,
      explanation: count.explanation,
      explainedAt: count.explainedAt,
      resolution: count.resolution,
      resolutionNote: count.resolutionNote,
      resolvedAt: count.resolvedAt,
      resolvedByName: names.get(count.resolvedById ?? count.resolvedByOwnerId ?? '') ?? null,
      resolvedByBrandManager: count.resolvedByOwnerId !== null,
    };
  }

  private async names(ids: Array<string | null | undefined>, db: Db = this.prisma) {
    const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    if (!unique.length) return new Map<string, string>();
    const [employees, owners] = await Promise.all([
      db.employee.findMany({
        where: { id: { in: unique } },
        select: { id: true, firstName: true, lastName: true },
      }),
      db.owner.findMany({
        where: { id: { in: unique } },
        select: { id: true, firstName: true, lastName: true },
      }),
    ]);
    return new Map(
      [...employees, ...owners].map((person) => [
        person.id,
        `${person.firstName} ${person.lastName}`.trim(),
      ]),
    );
  }

  private async station(db: Db, branchId: string, stationId: string) {
    const station = await db.posStation.findFirst({
      where: { id: stationId, branchId, status: 'ACTIVE' },
      select: { id: true, name: true },
    });
    if (!station) throw new NotFoundException('Active counter not found in your branch');
    return station;
  }

  /** Khoá két của quầy trong giao dịch để hai máy không chốt hay ghi cùng lúc. */
  private async lockDrawer(tx: Prisma.TransactionClient, stationId: string) {
    await tx.$queryRaw`SELECT id FROM cash_drawers WHERE station_id = ${stationId}::uuid FOR UPDATE`;
    const drawer = await tx.cashDrawer.findUnique({ where: { stationId } });
    if (!drawer)
      throw new ConflictException(
        'This counter has no cash drawer yet; ask the Store Manager to set it up',
      );
    return drawer;
  }

  private async findCount(db: Db, branchId: string, countId: string) {
    const count = await db.cashDrawerCount.findFirst({ where: { id: countId, branchId } });
    if (!count) throw new NotFoundException('Drawer count not found in your branch');
    return count;
  }

  private cashierActor(user: AuthenticatedUser): Actor {
    if (user.role !== AppRole.CASHIER || !user.branchId || !user.employeeId)
      throw new ForbiddenException('An assigned Cashier is required');
    return { branchId: user.branchId, employeeId: user.employeeId, role: user.role };
  }

  private managerActor(user: AuthenticatedUser): Actor {
    if (user.role !== AppRole.MANAGER || !user.branchId || !user.employeeId)
      throw new ForbiddenException('An assigned Store Manager is required');
    return { branchId: user.branchId, employeeId: user.employeeId, role: user.role };
  }
}
