import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { validateEnvironment } from './config/environment.validation.js';
import { PrismaModule } from './database/prisma.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { BranchesModule } from './modules/branches/branches.module.js';
import { EmployeesModule } from './modules/employees/employees.module.js';
import { MenuModule } from './modules/menu/menu.module.js';
import { PaymentsModule } from './modules/payments/payments.module.js';
import { CashDrawerModule } from './modules/cash-drawer/cash-drawer.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { PlatformAdminModule } from './modules/platform-admin/platform-admin.module.js';
import { ReportsModule } from './modules/reports/reports.module.js';
import { BrandingModule } from './modules/branding/branding.module.js';
import { RealtimeModule } from './realtime/realtime.module.js';
import { CounterOperationsModule } from './modules/counter-operations/counter-operations.module.js';
import { PayosModule } from './modules/payos/payos.module.js';
import { BranchManagerModule } from './modules/branch-manager/branch-manager.module.js';
import { OrderTrackingModule } from './modules/order-tracking/order-tracking.module.js';
import { PlatformBillingModule } from './modules/platform-billing/platform-billing.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: validateEnvironment,
    }),
    PrismaModule,
    AuthModule,
    UsersModule,
    BranchesModule,
    EmployeesModule,
    MenuModule,
    CounterOperationsModule,
    OrderTrackingModule,
    PayosModule,
    PaymentsModule,
    CashDrawerModule,
    BrandingModule,
    RealtimeModule,
    PlatformAdminModule,
    ReportsModule,
    BranchManagerModule,
    PlatformBillingModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
