import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { BranchStatus, Prisma } from '../../generated/prisma/client.js';
import { codeFromName, uniqueCode } from '../../common/auto-code.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { AuthenticatedUser } from '../auth/auth.interfaces.js';
import { auditSnapshot, writeChainAudit } from '../audit/chain-audit.js';
import { BranchAccessService } from '../branches/branch-access.service.js';
import { deleteAsset, putAsset } from '../assets/asset-storage.js';
import type {
  SetBranchMenuPriceDto,
  CreateMenuCategoryDto,
  CreateMenuItemDto,
  CreateMenuOptionDto,
  CreateMenuOptionGroupDto,
  ListMenuItemsQueryDto,
  SetMenuItemActiveDto,
  SetMenuItemBranchesDto,
  SetMenuItemOptionGroupsDto,
  UpdateBranchMenuItemDto,
  UpdateMenuCategoryDto,
  UpdateMenuItemDto,
  UpdateMenuOptionDto,
  UpdateMenuOptionGroupDto,
} from './dto/menu.dto.js';
import { RealtimePublisher } from '../../realtime/realtime.publisher.js';
import { MENU_IMAGE_MAX_BYTES, MENU_IMAGE_PUBLIC_PREFIX } from './menu-image.js';
import { assignWholeMenuToBranch } from './whole-menu.js';

const categorySelect = {
  id: true,
  chainId: true,
  name: true,
  description: true,
  displayOrder: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.MenuCategorySelect;

const itemSelect = {
  id: true,
  categoryId: true,
  sku: true,
  name: true,
  description: true,
  price: true,
  imageUrl: true,
  preparationMinutes: true,
  allowBatching: true,
  isActive: true,
  isAvailable: true,
  createdAt: true,
  updatedAt: true,
  category: { select: { id: true, name: true, chainId: true, isActive: true } },
} satisfies Prisma.MenuItemSelect;

const optionSelect = {
  id: true,
  groupId: true,
  code: true,
  name: true,
  priceDelta: true,
  displayOrder: true,
  isActive: true,
  isDefault: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.MenuOptionSelect;

const OPTION_AUDIT_KEYS = ['groupId', 'code', 'name', 'priceDelta', 'isActive', 'isDefault'] as const;

const GROUP_AUDIT_KEYS = ['code', 'name', 'isRequired', 'minSelections', 'maxSelections', 'displayOrder', 'isActive'] as const;

const optionGroupSelect = {
  id: true,
  chainId: true,
  code: true,
  name: true,
  isRequired: true,
  minSelections: true,
  maxSelections: true,
  displayOrder: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  options: {
    select: optionSelect,
    orderBy: [{ displayOrder: 'asc' as const }, { name: 'asc' as const }],
  },
} satisfies Prisma.MenuOptionGroupSelect;

/**
 * The catalogue belongs to the chain. BranchMenuItem contains branch availability
 * and an optional base-price override; null inherits the current chain price.
 */
@Injectable()
export class MenuService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly branchAccess: BranchAccessService,
    private readonly realtime: RealtimePublisher,
  ) {}

  // --- Categories -----------------------------------------------------------

  async listCategories(chainId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    return this.prisma.menuCategory.findMany({
      where: { chainId, deletedAt: null },
      select: {
        ...categorySelect,
        _count: { select: { items: { where: { deletedAt: null } } } },
      },
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    });
  }

  async createCategory(chainId: string, dto: CreateMenuCategoryDto, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    return this.withUniqueConflict('A category with this name already exists in the chain', () =>
      this.prisma.menuCategory.create({
        data: { ...dto, chainId },
        select: categorySelect,
      }),
    );
  }

  async updateCategory(
    chainId: string,
    categoryId: string,
    dto: UpdateMenuCategoryDto,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.getCategoryOrFail(chainId, categoryId);
    return this.withUniqueConflict('A category with this name already exists in the chain', () =>
      this.prisma.menuCategory.update({
        where: { id: categoryId },
        data: dto,
        select: categorySelect,
      }),
    );
  }

  async deleteCategory(chainId: string, categoryId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.getCategoryOrFail(chainId, categoryId);

    const itemCount = await this.prisma.menuItem.count({
      where: { categoryId, deletedAt: null },
    });
    if (itemCount > 0) {
      throw new ConflictException(
        `Move or delete the ${itemCount} item(s) in this category before deleting it`,
      );
    }

    await this.prisma.menuCategory.update({
      where: { id: categoryId },
      data: { deletedAt: new Date(), isActive: false },
    });
    return { message: 'Menu category deleted successfully' };
  }

  // --- Option groups and options ------------------------------------------

  async listBranchOptionStates(chainId: string, branchId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, chainId, deletedAt: null },
      select: { id: true },
    });
    if (!branch) throw new NotFoundException('Branch not found in this chain');
    const options = await this.prisma.menuOption.findMany({
      where: { group: { chainId } },
      select: {
        id: true,
        branchAvailability: { where: { branchId }, select: { isAvailable: true } },
      },
    });
    return options.map((option) => ({
      branchId,
      optionId: option.id,
      isAvailable: option.branchAvailability[0]?.isAvailable ?? true,
    }));
  }

  async listOptionGroups(chainId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    return this.prisma.menuOptionGroup.findMany({
      where: { chainId },
      select: {
        ...optionGroupSelect,
        _count: { select: { menuItems: true } },
      },
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    });
  }

  async createOptionGroup(chainId: string, dto: CreateMenuOptionGroupDto, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    const minSelections = dto.minSelections ?? (dto.isRequired ? 1 : 0);
    const isRequired = dto.isRequired ?? minSelections > 0;
    const maxSelections = dto.maxSelections ?? 1;
    this.assertOptionGroupRules(isRequired, minSelections, maxSelections);

    return this.withUniqueConflict(
      'An option group with this code already exists in the chain',
      () => this.prisma.$transaction(async tx => {
        // Users no longer type a code: derive it from the name, unique within the chain.
        const code = dto.code ?? uniqueCode(
          codeFromName(dto.name, 'GROUP'),
          (await tx.menuOptionGroup.findMany({ where: { chainId }, select: { code: true } })).map((g) => g.code),
        );
        const group = await tx.menuOptionGroup.create({
          data: { ...dto, code, chainId, isRequired, minSelections, maxSelections }, select: optionGroupSelect,
        });
        await writeChainAudit(tx, user, chainId, { action: 'OPTION_GROUP_CREATED', entityType: 'MenuOptionGroup', entityId: group.id, after: auditSnapshot(group, GROUP_AUDIT_KEYS) });
        return group;
      }),
    );
  }

  async updateOptionGroup(
    chainId: string,
    groupId: string,
    dto: UpdateMenuOptionGroupDto,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    return this.withUniqueConflict('An option group with this code already exists in the chain', () =>
      this.prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM menu_option_groups WHERE id = ${groupId}::uuid FOR UPDATE`;
        const group = await tx.menuOptionGroup.findFirst({ where: { id: groupId, chainId } });
        if (!group) throw new NotFoundException('Option group not found');
        let minSelections = dto.minSelections ?? group.minSelections;
        if (dto.isRequired === true && dto.minSelections === undefined && minSelections === 0) {
          minSelections = 1;
        }
        if (dto.isRequired === false && dto.minSelections === undefined) {
          minSelections = 0;
        }
        const isRequired =
          dto.isRequired ?? (dto.minSelections !== undefined ? minSelections > 0 : group.isRequired);
        const maxSelections = dto.maxSelections ?? group.maxSelections;
        this.assertOptionGroupRules(isRequired, minSelections, maxSelections);
        if (maxSelections < group.maxSelections) {
          const defaults = await tx.menuOption.count({ where: { groupId, isDefault: true } });
          if (defaults > maxSelections) {
            throw new BadRequestException('Clear extra default options before lowering maxSelections');
          }
        }
        const updated = await tx.menuOptionGroup.update({
          where: { id: groupId }, data: { ...dto, isRequired, minSelections, maxSelections }, select: optionGroupSelect,
        });
        await writeChainAudit(tx, user, chainId, { action: 'OPTION_GROUP_UPDATED', entityType: 'MenuOptionGroup', entityId: groupId, before: auditSnapshot(group, GROUP_AUDIT_KEYS), after: auditSnapshot(updated, GROUP_AUDIT_KEYS) });
        return updated;
      }),
    );
  }

  async deleteOptionGroup(chainId: string, groupId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM menu_option_groups WHERE id = ${groupId}::uuid FOR UPDATE`;
      const group = await tx.menuOptionGroup.findFirst({ where: { id: groupId, chainId } });
      if (!group) throw new NotFoundException('Option group not found');
      await tx.menuOptionGroup.delete({ where: { id: groupId } });
      await writeChainAudit(tx, user, chainId, { action: 'OPTION_GROUP_DELETED', entityType: 'MenuOptionGroup', entityId: groupId, before: auditSnapshot(group, GROUP_AUDIT_KEYS) });
    });
    return { message: 'Menu option group deleted successfully' };
  }

  async createOption(
    chainId: string,
    groupId: string,
    dto: CreateMenuOptionDto,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.getOptionGroupOrFail(chainId, groupId);
    if (dto.isDefault) {
      throw new BadRequestException('Create the option before setting it as the group default');
    }
    return this.withUniqueConflict('An option with this code already exists in the group', () =>
      this.prisma.$transaction(async (tx) => {
        // Users no longer type a code: derive it from the name, unique within the group.
        const code = dto.code ?? uniqueCode(
          codeFromName(dto.name, 'OPTION'),
          (await tx.menuOption.findMany({ where: { groupId }, select: { code: true } })).map((o) => o.code),
        );
        const created = await tx.menuOption.create({ data: { ...dto, code, groupId }, select: optionSelect });
        await writeChainAudit(tx, user, chainId, { action: 'MENU_OPTION_CREATED', entityType: 'MenuOption', entityId: created.id, after: auditSnapshot(created, OPTION_AUDIT_KEYS) });
        return created;
      }),
    );
  }

  async updateOption(
    chainId: string,
    groupId: string,
    optionId: string,
    dto: UpdateMenuOptionDto,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    const current = await this.getOptionOrFail(chainId, groupId, optionId);
    if (
      dto.isDefault &&
      (dto.isActive === false || (dto.isActive === undefined && !current.isActive))
    ) {
      throw new BadRequestException('An inactive option cannot be the default');
    }
    return this.withUniqueConflict('An option with this code already exists in the group', () =>
      this.prisma.$transaction(async (tx) => {
        if (dto.isDefault) {
          await tx.$queryRaw`SELECT id FROM menu_option_groups WHERE id = ${groupId}::uuid FOR UPDATE`;
          const group = await tx.menuOptionGroup.findUniqueOrThrow({
            where: { id: groupId },
            select: { maxSelections: true },
          });
          const defaults = await tx.menuOption.count({
            where: { groupId, isDefault: true, id: { not: optionId } },
          });
          if (defaults >= group.maxSelections) {
            throw new BadRequestException('Default options exceed maxSelections');
          }
        }
        const updated = await tx.menuOption.update({
          where: { id: optionId },
          data: { ...dto, ...(dto.isActive === false ? { isDefault: false } : {}) },
          select: optionSelect,
        });
        // BR-06: option price (and visibility) changes are audited with before/after.
        if (String(current.priceDelta) !== String(updated.priceDelta) || current.isActive !== updated.isActive)
          await writeChainAudit(tx, user, chainId, {
            action: String(current.priceDelta) !== String(updated.priceDelta) ? 'MENU_OPTION_PRICE_CHANGED' : 'MENU_OPTION_UPDATED',
            entityType: 'MenuOption', entityId: optionId,
            before: auditSnapshot(current, OPTION_AUDIT_KEYS), after: auditSnapshot(updated, OPTION_AUDIT_KEYS),
          });
        return updated;
      }),
    );
  }

  async deleteOption(chainId: string, groupId: string, optionId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    const current = await this.getOptionOrFail(chainId, groupId, optionId);
    await this.prisma.$transaction(async (tx) => {
      await tx.menuOption.delete({ where: { id: optionId } });
      await writeChainAudit(tx, user, chainId, { action: 'MENU_OPTION_DELETED', entityType: 'MenuOption', entityId: optionId, before: auditSnapshot(current, OPTION_AUDIT_KEYS) });
    });
    return { message: 'Menu option deleted successfully' };
  }

  // --- Items ----------------------------------------------------------------

  async listItems(chainId: string, query: ListMenuItemsQueryDto, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    const search = query.search;

    const items = await this.prisma.menuItem.findMany({
      where: {
        deletedAt: null,
        isActive: query.isActive,
        categoryId: query.categoryId,
        category: { chainId, deletedAt: null },
        ...(search
          ? {
              OR: [
                { name: { contains: search, mode: Prisma.QueryMode.insensitive } },
                { sku: { contains: search, mode: Prisma.QueryMode.insensitive } },
              ],
            }
          : {}),
      },
      select: {
        ...itemSelect,
        branchAvailability: {
          where: { branch: { deletedAt: null } },
          select: {
            branchId: true,
            isEnabled: true,
            isAvailable: true,
            remainingPortions: true,
            branch: { select: { id: true, code: true, name: true, status: true } },
          },
        },
      },
      orderBy: [{ category: { displayOrder: 'asc' } }, { name: 'asc' }],
    });

    return items.map(({ branchAvailability, ...item }) => ({
      ...item,
      branches: branchAvailability,
      enabledBranchCount: branchAvailability.filter(({ isEnabled }) => isEnabled).length,
    }));
  }

  private async newSku(name: string): Promise<string> {
    const base = codeFromName(name, 'ITEM', 40);
    const taken = await this.prisma.menuItem.findMany({ where: { sku: { startsWith: base } }, select: { sku: true } });
    return uniqueCode(base, taken.map((item) => item.sku));
  }

  async createItem(chainId: string, dto: CreateMenuItemDto, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    const { categoryId, branchIds, sku: requestedSku, ...rest } = dto;
    await this.getCategoryOrFail(chainId, categoryId);
    // Users no longer type a SKU: derive it from the name, unique across the platform (TRA-DAO, TRA-DAO-2, …).
    const itemData = { ...rest, sku: requestedSku ?? (await this.newSku(rest.name)) };

    // Omitting branchIds means "sell it everywhere", which is the common case.
    const targetBranchIds = branchIds
      ? await this.assertBranchesInChain(chainId, branchIds)
      : await this.getChainBranchIds(chainId);

    return this.withUniqueConflict('A menu item with this SKU already exists', () =>
      this.prisma.menuItem.create({
        data: {
          ...itemData,
          categoryId,
          branchAvailability: {
            create: targetBranchIds.map((branchId) => ({ branchId })),
          },
        },
        select: itemSelect,
      }),
    );
  }

  async updateItem(
    chainId: string,
    itemId: string,
    dto: UpdateMenuItemDto,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.getItemOrFail(chainId, itemId);
    if (dto.categoryId) {
      await this.getCategoryOrFail(chainId, dto.categoryId);
    }

    const saved = await this.prisma.$transaction(async (tx) => {
      const before = await tx.menuItem.findUniqueOrThrow({ where: { id: itemId }, select: itemSelect });
      const after = await tx.menuItem.update({ where: { id: itemId }, data: dto, select: itemSelect });
      // BR-06: chain price change of an item; branch overrides are audited separately.
      if (String(before.price) !== String(after.price))
        await writeChainAudit(tx, user, chainId, { action: 'MENU_CHAIN_PRICE_CHANGED', entityType: 'MenuItem', entityId: itemId, before: { price: String(before.price) }, after: { price: String(after.price) } });
      return after;
    });
    if (dto.price !== undefined) {
      const branches = await this.prisma.branchMenuItem.findMany({
        where: { menuItemId: itemId },
        select: { branchId: true },
      });
      for (const branch of branches) {
        this.realtime.branch(branch.branchId, 'menu.prices-updated', { menuItemId: itemId });
      }
    }
    return saved;
  }

  async uploadItemImage(
    chainId: string,
    itemId: string,
    file: { buffer: Buffer; mimetype: string; size: number } | undefined,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    const item = await this.getItemOrFail(chainId, itemId);
    if (!file?.buffer?.length) throw new BadRequestException('An image file is required');
    if (file.size > MENU_IMAGE_MAX_BYTES || file.buffer.length > MENU_IMAGE_MAX_BYTES) {
      throw new BadRequestException('Menu image must not exceed 5 MB');
    }
    const signatures = [
      {
        mime: 'image/jpeg',
        ext: 'jpg',
        valid:
          file.buffer.length >= 3 &&
          file.buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
      },
      {
        mime: 'image/png',
        ext: 'png',
        valid:
          file.buffer.length >= 8 &&
          file.buffer
            .subarray(0, 8)
            .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      },
      {
        mime: 'image/webp',
        ext: 'webp',
        valid:
          file.buffer.length >= 12 &&
          file.buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
          file.buffer.subarray(8, 12).toString('ascii') === 'WEBP',
      },
    ];
    const format = signatures.find(({ mime, valid }) => mime === file.mimetype && valid);
    if (!format)
      throw new BadRequestException('Menu image must be a valid JPEG, PNG, or WebP file');

    const fileName = `${chainId}-${itemId}-${randomUUID()}.${format.ext}`;
    const key = `menu/${fileName}`;
    const imageUrl = `${MENU_IMAGE_PUBLIC_PREFIX}/${fileName}`;
    await putAsset(key, file.buffer);
    let saved;
    try {
      saved = await this.prisma.menuItem.update({
        where: { id: itemId },
        data: { imageUrl },
        select: itemSelect,
      });
    } catch (error) {
      await deleteAsset(key).catch(() => undefined);
      throw error;
    }
    if (item.imageUrl?.startsWith(`${MENU_IMAGE_PUBLIC_PREFIX}/`)) {
      const oldName = item.imageUrl.slice(MENU_IMAGE_PUBLIC_PREFIX.length + 1);
      if (oldName && basename(oldName) === oldName) {
        await deleteAsset(`menu/${oldName}`).catch(() => undefined);
      }
    }
    return saved;
  }

  /**
   * The chain-wide kill switch. Turning an item off here stops every branch from
   * selling it, whatever each branch has configured.
   */
  async setItemActive(
    chainId: string,
    itemId: string,
    dto: SetMenuItemActiveDto,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.getItemOrFail(chainId, itemId);

    const saved = await this.prisma.menuItem.update({
      where: { id: itemId },
      data: { isActive: dto.isActive },
      select: itemSelect,
    });
    await this.notifyItemBranches(itemId, { isActive: saved.isActive });
    return saved;
  }

  async deleteItem(chainId: string, itemId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.getItemOrFail(chainId, itemId);

    // Order history keeps a foreign key to the item, so this is a soft delete.
    await this.prisma.$transaction(async (transaction) => {
      await transaction.menuItem.update({
        where: { id: itemId },
        data: { deletedAt: new Date(), isActive: false },
      });
      await transaction.branchMenuItem.updateMany({
        where: { menuItemId: itemId },
        data: { isEnabled: false, isAvailable: false },
      });
    });
    await this.notifyItemBranches(itemId, { deleted: true });
    return { message: 'Menu item deleted successfully' };
  }

  async listItemBranches(chainId: string, itemId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    const item = await this.getItemOrFail(chainId, itemId);
    const branches = await this.prisma.branch.findMany({
      where: { chainId, deletedAt: null },
      select: {
        id: true,
        code: true,
        name: true,
        city: true,
        status: true,
        branchMenuItems: {
          where: { menuItemId: itemId },
          select: { isEnabled: true, isAvailable: true, remainingPortions: true, updatedAt: true },
        },
      },
      orderBy: [{ city: 'asc' }, { name: 'asc' }],
    });

    return {
      item: { id: item.id, sku: item.sku, name: item.name, isActive: item.isActive },
      branches: branches.map(({ branchMenuItems, ...branch }) => ({
        ...branch,
        isEnabled: branchMenuItems[0]?.isEnabled ?? false,
        isAvailable: branchMenuItems[0]?.isAvailable ?? false,
        remainingPortions: branchMenuItems[0]?.remainingPortions ?? null,
        updatedAt: branchMenuItems[0]?.updatedAt ?? null,
      })),
    };
  }

  /**
   * Sells every menu item and combo of the chain at one branch in a single step (typically a branch just opened),
   * instead of assigning the branch item by item. Branch prices already set are kept.
   */
  async assignWholeMenu(chainId: string, branchId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    const [branchId_] = await this.assertBranchesInChain(chainId, [branchId]);
    const result = await this.prisma.$transaction((tx) => assignWholeMenuToBranch(tx, user, chainId, branchId_));
    // POS and barista screens of that branch reload their menu.
    this.realtime.branch(branchId_, 'menu.prices-updated', { wholeMenu: true });
    return result;
  }

  /** Replaces the set of branches that carry an item; branches left out are switched off. */
  async setItemBranches(
    chainId: string,
    itemId: string,
    dto: SetMenuItemBranchesDto,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.getItemOrFail(chainId, itemId);
    const selectedIds = await this.assertBranchesInChain(chainId, dto.branchIds);

    await this.prisma.$transaction(async (transaction) => {
      await transaction.branchMenuItem.updateMany({
        where: { menuItemId: itemId, branchId: { notIn: selectedIds } },
        data: { isEnabled: false },
      });
      for (const branchId of selectedIds) {
        await transaction.branchMenuItem.upsert({
          where: { branchId_menuItemId: { branchId, menuItemId: itemId } },
          create: { branchId, menuItemId: itemId, isEnabled: true },
          update: { isEnabled: true },
        });
      }
    });
    // both the branches just switched off and the ones that now carry the item
    await this.notifyItemBranches(itemId, { branchesChanged: true });

    return this.listItemBranches(chainId, itemId, user);
  }

  /**
   * POS and barista screens of every branch that carries (or just stopped carrying) the item
   * reload their menu. Best effort: the change is already saved, so a failed lookup is not an error.
   */
  private async notifyItemBranches(itemId: string, data: Record<string, unknown>) {
    const branches = await this.prisma.branchMenuItem
      .findMany({ where: { menuItemId: itemId }, select: { branchId: true } })
      .catch(() => []);
    for (const { branchId } of branches) {
      this.realtime.branch(branchId, 'menu.availability.changed', { menuItemId: itemId, ...data });
    }
  }

  async listItemOptionGroups(chainId: string, itemId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.getItemOrFail(chainId, itemId);
    const links = await this.prisma.menuItemOptionGroup.findMany({
      where: { menuItemId: itemId, group: { chainId } },
      select: {
        displayOrder: true,
        group: { select: optionGroupSelect },
      },
      orderBy: { displayOrder: 'asc' },
    });
    return links.map(({ displayOrder, group }) => ({ ...group, displayOrder }));
  }

  async setItemOptionGroups(
    chainId: string,
    itemId: string,
    dto: SetMenuItemOptionGroupsDto,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.getItemOrFail(chainId, itemId);
    const selectedIds = await this.assertOptionGroupsInChain(chainId, dto.optionGroupIds);

    await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM menu_items WHERE id = ${itemId}::uuid FOR UPDATE`;
      const previous = await transaction.menuItemOptionGroup.findMany({ where: { menuItemId: itemId }, orderBy: { displayOrder: 'asc' }, select: { groupId: true } });
      await writeChainAudit(transaction, user, chainId, {
        action: 'MENU_ITEM_OPTION_GROUPS_CHANGED', entityType: 'MenuItem', entityId: itemId,
        before: { groupIds: previous.map(link => link.groupId) }, after: { groupIds: selectedIds },
      });
      await transaction.menuItemOptionGroup.deleteMany({
        where: { menuItemId: itemId, groupId: { notIn: selectedIds } },
      });
      for (const [displayOrder, groupId] of selectedIds.entries()) {
        await transaction.menuItemOptionGroup.upsert({
          where: { menuItemId_groupId: { menuItemId: itemId, groupId } },
          create: { menuItemId: itemId, groupId, displayOrder },
          update: { displayOrder },
        });
      }
    });

    return this.listItemOptionGroups(chainId, itemId, user);
  }

  // --- Branch view ----------------------------------------------------------

  /** The menu as one branch actually sells it, after both switches are applied. */
  async getBranchMenu(branchId: string, user: AuthenticatedUser) {
    await this.branchAccess.assertCanAccessBranch(user, branchId);
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, deletedAt: null },
      select: { id: true, code: true, name: true, chainId: true, status: true },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found');
    }

    const categories = await this.prisma.menuCategory.findMany({
      where: { chainId: branch.chainId, deletedAt: null, isActive: true },
      select: {
        ...categorySelect,
        items: {
          where: {
            deletedAt: null,
            isActive: true,
            branchAvailability: { some: { branchId, isEnabled: true } },
          },
          select: {
            id: true,
            sku: true,
            name: true,
            description: true,
            price: true,
            imageUrl: true,
            preparationMinutes: true,
            branchAvailability: {
              where: { branchId },
              select: { isAvailable: true, remainingPortions: true, priceOverride: true },
            },
          },
          orderBy: { name: 'asc' },
        },
      },
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    });

    return {
      branch,
      categories: categories.map(({ items, ...category }) => ({
        ...category,
        items: items.map(({ branchAvailability, ...item }) => ({
          ...item,
          chainPrice: item.price,
          price: branchAvailability[0]?.priceOverride ?? item.price,
          priceOverride: branchAvailability[0]?.priceOverride ?? null,
          isAvailable: branchAvailability[0]?.isAvailable ?? false,
          remainingPortions: branchAvailability[0]?.remainingPortions ?? null,
        })),
      })),
    };
  }

  async updateBranchMenuItem(
    branchId: string,
    itemId: string,
    dto: UpdateBranchMenuItemDto,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageBranch(user, branchId);
    if (Object.keys(dto).length === 0) {
      throw new BadRequestException('Provide at least one field to update');
    }

    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, deletedAt: null },
      select: { chainId: true },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found');
    }
    await this.getItemOrFail(branch.chainId, itemId);

    const saved = await this.prisma.branchMenuItem.upsert({
      where: { branchId_menuItemId: { branchId, menuItemId: itemId } },
      create: {
        branchId,
        menuItemId: itemId,
        isEnabled: dto.isEnabled ?? true,
        isAvailable: dto.isAvailable ?? true,
        remainingPortions: dto.remainingPortions ?? null,
        updatedById: user.employeeId,
      },
      update: { ...dto, updatedById: user.employeeId },
    });
    // POS and barista screens of the branch reload their menu.
    this.realtime.branch(branchId, 'menu.availability.changed', {
      menuItemId: itemId,
      isEnabled: saved.isEnabled,
      isAvailable: saved.isAvailable,
      remainingPortions: saved.remainingPortions,
    });
    return saved;
  }

  async setBranchPrice(
    chainId: string,
    itemId: string,
    branchId: string,
    dto: SetBranchMenuPriceDto,
    user: AuthenticatedUser,
  ) {
    await this.branchAccess.assertCanManageChain(user, chainId);
    await this.assertBranchesInChain(chainId, [branchId]);
    const item = await this.getItemOrFail(chainId, itemId);
    const price = dto.priceOverride;
    // Defense in depth for direct service callers; never coerce absent/string values to zero.
    if (
      price !== null &&
      (typeof price !== 'number' ||
        !Number.isFinite(price) ||
        price < 0 ||
        price > 99_999_999_999 ||
        Math.abs(price * 100 - Math.round(price * 100)) > 0.001)
    ) {
      throw new BadRequestException('priceOverride must be a nonnegative price or null');
    }
    const saved = await this.prisma.$transaction(async (tx) => {
      const before = await tx.branchMenuItem.findUnique({
        where: { branchId_menuItemId: { branchId, menuItemId: itemId } },
      });
      if (!before) throw new NotFoundException('Item is not assigned to this branch');
      const result = await tx.branchMenuItem.update({
        where: { branchId_menuItemId: { branchId, menuItemId: itemId } },
        data: { priceOverride: price },
      });
      // Owner has no Employee profile; record its user ID without manufacturing an employee ID.
      await tx.branchAuditLog.create({
        data: {
          branchId,
          actorUserId: user.id,
          actorRole: user.role,
          action: 'MENU_BRANCH_PRICE_CHANGED',
          entityType: 'MenuItem',
          entityId: itemId,
          before: { priceOverride: before.priceOverride?.toString() ?? null },
          after: { priceOverride: result.priceOverride?.toString() ?? null },
        },
      });
      return result;
    });
    this.realtime.branch(branchId, 'menu.prices-updated', { menuItemId: itemId });
    const base = Number(item.price);
    return {
      ...saved,
      chainPrice: item.price,
      effectivePrice: saved.priceOverride ?? item.price,
      warnings:
        price !== null && (price < base * 0.5 || price > base * 2)
          ? ['PRICE_OUTSIDE_CHAIN_RANGE']
          : [],
    };
  }

  // --- Helpers --------------------------------------------------------------

  private assertOptionGroupRules(
    isRequired: boolean,
    minSelections: number,
    maxSelections: number,
  ) {
    if (minSelections > maxSelections) {
      throw new BadRequestException('minSelections cannot exceed maxSelections');
    }
    if (isRequired !== minSelections > 0) {
      throw new BadRequestException(
        'isRequired must be true exactly when minSelections is greater than zero',
      );
    }
  }

  private async getOptionGroupOrFail(chainId: string, groupId: string) {
    const group = await this.prisma.menuOptionGroup.findFirst({
      where: { id: groupId, chainId },
      select: optionGroupSelect,
    });
    if (!group) {
      throw new NotFoundException('Menu option group not found in this chain');
    }
    return group;
  }

  private async getOptionOrFail(chainId: string, groupId: string, optionId: string) {
    const option = await this.prisma.menuOption.findFirst({
      where: { id: optionId, groupId, group: { chainId } },
      select: optionSelect,
    });
    if (!option) {
      throw new NotFoundException('Menu option not found in this chain and group');
    }
    return option;
  }

  private async assertOptionGroupsInChain(chainId: string, groupIds: string[]): Promise<string[]> {
    if (groupIds.length === 0) {
      return [];
    }
    const groups = await this.prisma.menuOptionGroup.findMany({
      where: { id: { in: groupIds }, chainId },
      select: { id: true },
    });
    if (groups.length !== groupIds.length) {
      const found = new Set(groups.map(({ id }) => id));
      const missing = groupIds.filter((id) => !found.has(id));
      throw new BadRequestException(
        `These option groups do not belong to this chain: ${missing.join(', ')}`,
      );
    }
    return groupIds;
  }

  private async getCategoryOrFail(chainId: string, categoryId: string) {
    const category = await this.prisma.menuCategory.findFirst({
      where: { id: categoryId, chainId, deletedAt: null },
      select: categorySelect,
    });
    if (!category) {
      throw new NotFoundException('Menu category not found in this chain');
    }
    return category;
  }

  private async getItemOrFail(chainId: string, itemId: string) {
    const item = await this.prisma.menuItem.findFirst({
      where: { id: itemId, deletedAt: null, category: { chainId, deletedAt: null } },
      select: itemSelect,
    });
    if (!item) {
      throw new NotFoundException('Menu item not found in this chain');
    }
    return item;
  }

  private async getChainBranchIds(chainId: string): Promise<string[]> {
    const branches = await this.prisma.branch.findMany({
      where: { chainId, deletedAt: null, status: { not: BranchStatus.INACTIVE } },
      select: { id: true },
    });
    return branches.map(({ id }) => id);
  }

  /** Rejects the whole request if any branch id belongs to another chain. */
  private async assertBranchesInChain(chainId: string, branchIds: string[]): Promise<string[]> {
    if (branchIds.length === 0) {
      return [];
    }
    const branches = await this.prisma.branch.findMany({
      where: { id: { in: branchIds }, chainId, deletedAt: null },
      select: { id: true },
    });
    if (branches.length !== branchIds.length) {
      const found = new Set(branches.map(({ id }) => id));
      const missing = branchIds.filter((id) => !found.has(id));
      throw new BadRequestException(
        `These branches do not belong to this chain: ${missing.join(', ')}`,
      );
    }
    return branches.map(({ id }) => id);
  }

  private async withUniqueConflict<T>(message: string, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(message);
      }
      throw error;
    }
  }
}
