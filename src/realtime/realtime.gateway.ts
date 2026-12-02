import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { createHash } from 'node:crypto';
import { DisplayDeviceType, PosStationStatus } from '../generated/prisma/client.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { AuthService } from '../modules/auth/auth.service.js';
import type { AuthenticatedUser } from '../modules/auth/auth.interfaces.js';
import { AppRole } from '../modules/auth/app-role.enum.js';
import { PasswordResetEvents } from '../modules/auth/password-reset.events.js';

export interface OperationsEvent {
  type: string;
  branchId?: string;
  chainId?: string;
  occurredAt: string;
  data?: unknown;
}

interface AuthenticatedSocket extends Socket {
  data: {
    user?: AuthenticatedUser;
    device?: { id: string; type: DisplayDeviceType; branchId: string; stationId: string | null };
  };
}

@WebSocketGateway({ namespace: '/operations' })
export class RealtimeGateway implements OnGatewayConnection {
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly authService: AuthService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly passwordResetEvents?: PasswordResetEvents,
  ) {
    this.passwordResetEvents?.changes.subscribe((event) => {
      const room = event.chainId ? this.chainRoom(event.chainId) : 'platform';
      this.server?.to(room).emit(event.type, { requestId: event.requestId });
      this.server?.to(room).emit('operations.updated', { type: event.type, chainId: event.chainId ?? undefined, occurredAt: new Date().toISOString(), data: { requestId: event.requestId } });
    });
  }

  async handleConnection(client: AuthenticatedSocket) {
    if (!this.config.get<boolean>('REALTIME_ENABLED', true)) {
      client.disconnect(true);
      return;
    }
    try {
      const token = this.extractToken(client);
      const user = await this.authenticateUser(token).catch(() => null);
      if (user) {
        client.data.user = user;
        if (user.branchId) await client.join(this.branchRoom(user.branchId));
        if (user.chainId) await client.join(this.chainRoom(user.chainId));
        for (const chainId of user.chainIds) await client.join(this.chainRoom(chainId));
        if (user.role === AppRole.ADMIN || user.role === AppRole.PLATFORM_STAFF) await client.join('platform');
        client.emit('operations.connected', {
          occurredAt: new Date().toISOString(),
          kind: 'USER',
          branchId: user.branchId,
          chainIds: user.chainIds,
        });
        return;
      }

      const device = await this.authenticateDevice(token);
      client.data.device = device;
      if (device.type === DisplayDeviceType.CUSTOMER_DISPLAY && device.stationId) {
        await client.join(this.stationRoom(device.stationId));
      } else if (device.type === DisplayDeviceType.CALLING_DISPLAY) {
        await client.join(this.callingDisplayRoom(device.branchId));
      }
      client.emit('operations.connected', {
        occurredAt: new Date().toISOString(),
        kind: 'DEVICE',
        deviceType: device.type,
        branchId: device.branchId,
        stationId: device.stationId,
      });
    } catch (error) {
      this.logger.warn(`Rejected realtime connection ${client.id}: ${(error as Error).message}`);
      client.disconnect(true);
    }
  }

  @SubscribeMessage('operations.ping')
  ping(@ConnectedSocket() client: AuthenticatedSocket, @MessageBody() data?: unknown) {
    return { event: 'operations.pong', data: { data, occurredAt: new Date().toISOString() } };
  }

  @SubscribeMessage('cart:update')
  async updateCart(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { stationId?: string; items?: unknown; totalAmount?: unknown },
  ) {
    return this.publishCart(client, data, false);
  }

  @SubscribeMessage('cart:clear')
  async clearCart(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { stationId?: string },
  ) {
    return this.publishCart(client, data, true);
  }

  @SubscribeMessage('display:update')
  async updateDisplay(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { stationId?: string; snapshot?: unknown },
  ) {
    return this.publishDisplay(client, data);
  }

  @SubscribeMessage('station:sync')
  async syncStation(@ConnectedSocket() client: AuthenticatedSocket) {
    const device = client.data.device;
    if (device?.type !== DisplayDeviceType.CUSTOMER_DISPLAY || !device.stationId) {
      throw new WsException('Only a paired customer display can sync its station');
    }

    const station = await this.prisma.posStation.findFirst({
      where: {
        id: device.stationId,
        branchId: device.branchId,
        status: PosStationStatus.ACTIVE,
      },
      select: { id: true, cartVersion: true, cartSnapshot: true },
    });
    if (!station) throw new WsException('Active POS station was not found');

    const snapshot =
      station.cartSnapshot && typeof station.cartSnapshot === 'object'
        ? station.cartSnapshot
        : { state: 'IDLE', items: [], totalAmount: 0 };
    const event: OperationsEvent = {
      type: 'station.sync',
      branchId: device.branchId,
      occurredAt: new Date().toISOString(),
      data: { stationId: station.id, version: station.cartVersion, ...snapshot },
    };
    client.emit('operations.updated', event);
    return { event: 'station.synced', data: event.data };
  }

  emitToBranch(branchId: string, event: OperationsEvent) {
    this.server?.to(this.branchRoom(branchId)).emit('operations.updated', event);
  }

  emitToChain(chainId: string, event: OperationsEvent) {
    this.server?.to(this.chainRoom(chainId)).emit('operations.updated', event);
  }

  emitToStation(stationId: string, event: OperationsEvent) {
    this.server?.to(this.stationRoom(stationId)).emit('operations.updated', event);
  }

  emitToCallingDisplay(branchId: string, event: OperationsEvent) {
    this.server?.to(this.callingDisplayRoom(branchId)).emit('operations.updated', event);
  }

  /** `reason` lets the display explain why it was dropped (e.g. `CASHIER_LOGOUT`). */
  async disconnectDevice(deviceId: string, reason?: string) {
    if (!this.server) return 0;
    const sockets = await this.server.fetchSockets();
    const matches = sockets.filter(
      (socket) => (socket.data as AuthenticatedSocket['data']).device?.id === deviceId,
    );
    for (const socket of matches) {
      socket.emit('device.revoked', { deviceId, reason, occurredAt: new Date().toISOString() });
      socket.disconnect(true);
    }
    return matches.length;
  }

  private authenticateUser(token: string) {
    return this.authService.authenticateAccessToken(token);
  }

  private async authenticateDevice(token: string) {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const device = await this.prisma.displayDevice.findFirst({
      where: { tokenHash },
      select: {
        id: true,
        type: true,
        branchId: true,
        stationId: true,
        revokedAt: true,
        tokenExpiresAt: true,
      },
    });
    if (!device) throw new Error('DEVICE_TOKEN_INVALID');
    if (device.revokedAt) throw new Error('DEVICE_TOKEN_REVOKED');
    if (device.tokenExpiresAt <= new Date()) throw new Error('DEVICE_TOKEN_EXPIRED');
    await this.prisma.displayDevice.update({
      where: { id: device.id },
      data: { lastSeenAt: new Date() },
    });
    return {
      id: device.id,
      type: device.type,
      branchId: device.branchId,
      stationId: device.stationId,
    };
  }

  private async publishCart(
    client: AuthenticatedSocket,
    data: { stationId?: string; items?: unknown; totalAmount?: unknown },
    clear: boolean,
  ) {
    const user = client.data.user;
    if (
      !user ||
      user.role !== AppRole.CASHIER ||
      !user.employeeId ||
      !user.branchId ||
      !data?.stationId
    ) {
      throw new WsException('Only an assigned cashier can update a station cart');
    }
    const station = await this.prisma.posStation.findFirst({
      where: {
        id: data.stationId,
        branchId: user.branchId,
        status: PosStationStatus.ACTIVE,
      },
      select: { id: true },
    });
    if (!station) throw new WsException('Active POS station was not found in your branch');

    const snapshot = clear
      ? { state: 'IDLE', items: [], totalAmount: 0 }
      : this.sanitizeSnapshot({ state: 'CART', items: data.items, totalAmount: data.totalAmount });
    const version = await this.prisma.posStation.update({
      where: { id: station.id },
      data: {
        cartVersion: { increment: 1 },
        cartSnapshot: snapshot as Prisma.InputJsonValue,
      },
      select: { cartVersion: true },
    });
    const event: OperationsEvent = {
      type: clear ? 'cart.clear' : 'cart.update',
      branchId: user.branchId,
      occurredAt: new Date().toISOString(),
      data: {
        stationId: station.id,
        version: version.cartVersion,
        ...snapshot,
      },
    };
    this.emitToStation(station.id, event);
    return { event: 'cart.acknowledged', data: event.data };
  }

  private async publishDisplay(
    client: AuthenticatedSocket,
    data: { stationId?: string; snapshot?: unknown },
  ) {
    const user = client.data.user;
    if (
      !user ||
      user.role !== AppRole.CASHIER ||
      !user.employeeId ||
      !user.branchId ||
      !data?.stationId
    ) {
      throw new WsException('Only an assigned cashier can update a customer display');
    }
    const station = await this.prisma.posStation.findFirst({
      where: { id: data.stationId, branchId: user.branchId, status: PosStationStatus.ACTIVE },
      select: { id: true },
    });
    if (!station) throw new WsException('Active POS station was not found in your branch');

    const snapshot = this.sanitizeSnapshot(data.snapshot);
    const version = await this.prisma.posStation.update({
      where: { id: station.id },
      data: { cartVersion: { increment: 1 }, cartSnapshot: snapshot as Prisma.InputJsonValue },
      select: { cartVersion: true },
    });
    const event: OperationsEvent = {
      type: 'display.update',
      branchId: user.branchId,
      occurredAt: new Date().toISOString(),
      data: { stationId: station.id, version: version.cartVersion, ...snapshot },
    };
    this.emitToStation(station.id, event);
    return { event: 'display.acknowledged', data: event.data };
  }

  private sanitizeSnapshot(value: unknown) {
    const input = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
    const allowedStates = new Set(['IDLE', 'CART', 'PAYMENT_PENDING', 'PAYMENT_QR', 'PAID']);
    const state =
      typeof input.state === 'string' && allowedStates.has(input.state) ? input.state : 'CART';
    const money = (raw: unknown) => {
      const number = Number(raw);
      return Number.isFinite(number) && number >= 0 ? Math.round(number) : 0;
    };
    const text = (raw: unknown, max: number) =>
      typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, max) : undefined;
    const record = (raw: unknown) =>
      raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const count = (raw: unknown, max: number) =>
      Math.max(1, Math.min(max, Math.floor(Number(raw) || 1)));
    // Ảnh món cho màn hình khách: chỉ nhận file tải lên `/uploads/...` hoặc URL http(s), không nhận data:
    const image = (raw: unknown) => {
      const url = text(raw, 500);
      return url && /^(\/uploads\/|https?:\/\/)/i.test(url) ? url : undefined;
    };
    // Chi tiết có cấu trúc cho màn hình khách: size, tuỳ chọn, topping, món trong combo.
    const detailOptions = (raw: unknown) =>
      Array.isArray(raw)
        ? raw.slice(0, 20).flatMap((option) => {
            const label = text(record(option).label, 100);
            // tên nhóm tuỳ chọn để màn hình khách hiện "Đường: Ít đường"
            const group = text(record(option).group, 50);
            return label
              ? [{ ...(group ? { group } : {}), label, isDefault: record(option).isDefault === true }]
              : [];
          })
        : [];
    const detailToppings = (raw: unknown) =>
      Array.isArray(raw)
        ? raw.slice(0, 20).flatMap((topping) => {
            const name = text(record(topping).name, 100);
            return name ? [{ name, quantity: count(record(topping).quantity, 99) }] : [];
          })
        : [];
    const detailOf = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return undefined;
      const detail = record(raw);
      const size = text(detail.size, 50);
      const sizeGroup = text(detail.sizeGroup, 50);
      const components = Array.isArray(detail.components)
        ? detail.components.slice(0, 20).flatMap((component) => {
            const part = record(component);
            const name = text(part.name, 150);
            if (!name) return [];
            const partSize = text(part.size, 50);
            const partSizeGroup = text(part.sizeGroup, 50);
            const partImage = image(part.image);
            return [
              {
                name,
                quantity: count(part.quantity, 99),
                ...(partSize ? { size: partSize } : {}),
                ...(partSize && partSizeGroup ? { sizeGroup: partSizeGroup } : {}),
                ...(partImage ? { image: partImage } : {}),
                options: detailOptions(part.options),
                toppings: detailToppings(part.toppings),
              },
            ];
          })
        : [];
      return {
        ...(size ? { size } : {}),
        ...(size && sizeGroup ? { sizeGroup } : {}),
        options: detailOptions(detail.options),
        toppings: detailToppings(detail.toppings),
        ...(components.length ? { components } : {}),
      };
    };
    const items = Array.isArray(input.items)
      ? input.items.slice(0, 100).map((raw, index) => {
          const item = record(raw);
          const quantity = count(item.quantity, 999);
          const detail = detailOf(item.detail);
          const options = Array.isArray(item.options)
            ? item.options
                .slice(0, 20)
                .map((option) => text(option, 100))
                .filter(Boolean)
            : [];
          return {
            key: text(item.key, 100) ?? String(index),
            name: text(item.name, 150) ?? 'Món',
            quantity,
            unitPrice: money(item.unitPrice),
            lineTotal: money(item.lineTotal),
            options,
            ...(detail ? { detail } : {}),
            ...(text(item.note, 500) ? { note: text(item.note, 500) } : {}),
            ...(image(item.image) ? { image: image(item.image) } : {}),
          };
        })
      : [];
    const orderCode = text(input.orderCode, 50);
    const callNumber = Number(input.callNumber);
    const paymentMethod = text(input.paymentMethod, 30);
    const qrCode = text(input.qrCode, 4000);
    const qrExpiresAt = text(input.qrExpiresAt, 50);
    return {
      state,
      items,
      totalAmount: money(input.totalAmount),
      ...(orderCode ? { orderCode } : {}),
      ...(Number.isInteger(callNumber) ? { callNumber } : {}),
      ...(paymentMethod ? { paymentMethod } : {}),
      ...(qrCode ? { qrCode } : {}),
      ...(qrExpiresAt ? { qrExpiresAt } : {}),
    };
  }

  private extractToken(client: Socket) {
    const authToken = client.handshake.auth?.token;
    if (typeof authToken === 'string' && authToken.trim()) return authToken.trim();
    const authorization = client.handshake.headers.authorization;
    const [type, token] = authorization?.trim().split(/\s+/) ?? [];
    if (type?.toLowerCase() === 'bearer' && token) return token;
    throw new Error('Bearer access token is required');
  }

  private branchRoom(branchId: string) {
    return `branch:${branchId}`;
  }

  private stationRoom(stationId: string) {
    return `station:${stationId}`;
  }

  private callingDisplayRoom(branchId: string) {
    return `calling-display:${branchId}`;
  }

  private chainRoom(chainId: string) {
    return `chain:${chainId}`;
  }
}
