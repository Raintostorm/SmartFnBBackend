import { Module } from '@nestjs/common';
import {
  CashierCashDrawerController,
  ManagerCashDrawerController,
} from './cash-drawer.controller.js';
import { CashDrawerService } from './cash-drawer.service.js';

@Module({
  controllers: [CashierCashDrawerController, ManagerCashDrawerController],
  providers: [CashDrawerService],
  exports: [CashDrawerService],
})
export class CashDrawerModule {}
