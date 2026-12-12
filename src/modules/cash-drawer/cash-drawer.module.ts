import { Module } from '@nestjs/common';
import {
  CashierCashDrawerController,
  ManagerCashDrawerController,
  OwnerCashDrawerController,
} from './cash-drawer.controller.js';
import { CashDrawerService } from './cash-drawer.service.js';

@Module({
  controllers: [
    CashierCashDrawerController,
    ManagerCashDrawerController,
    OwnerCashDrawerController,
  ],
  providers: [CashDrawerService],
  exports: [CashDrawerService],
})
export class CashDrawerModule {}
