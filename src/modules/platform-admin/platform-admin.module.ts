import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { EmailModule } from '../email/email.module.js';
import { PlatformAdminController } from './platform-admin.controller.js';
import { PlatformAdminService } from './platform-admin.service.js';
import { PlatformStaffController } from './platform-staff.controller.js';
import { PlatformStaffAccountsController } from './platform-staff-accounts.controller.js';
import { PlatformStaffAccountsService } from './platform-staff-accounts.service.js';
import { PayosApiService } from '../payos/payos-api.service.js';
import { PublicServicePlansController } from './public-service-plans.controller.js';
import { RegistrationApplicationsController } from './registration-applications.controller.js';
import { SubscriptionModule } from '../subscription/subscription.module.js';
import { ReceiptDocumentsModule } from '../receipt-documents/receipt-documents.module.js';
import { RegistrationDocumentsService } from './registration/registration-documents.service.js';
import { RegistrationIntakeController, RegistrationDocumentFilesController } from './registration/registration-intake.controller.js';
import { RegistrationIntakeService } from './registration/registration-intake.service.js';
import { RegistrationIpLimitService } from './registration/registration-ip-limit.service.js';
import { RegistrationMaintenanceWorker } from './registration/registration-maintenance.worker.js';
import { RegistrationOtpService } from './registration/registration-otp.service.js';
import { TurnstileService } from './registration/turnstile.service.js';

@Module({
  imports: [AuthModule, EmailModule, SubscriptionModule, ReceiptDocumentsModule],
  controllers: [
    RegistrationApplicationsController,
    RegistrationIntakeController,
    RegistrationDocumentFilesController,
    PublicServicePlansController,
    PlatformAdminController,
    PlatformStaffController,
    PlatformStaffAccountsController,
  ],
  providers: [
    PlatformAdminService,
    PlatformStaffAccountsService,
    PayosApiService,
    RegistrationDocumentsService,
    RegistrationIntakeService,
    RegistrationIpLimitService,
    RegistrationMaintenanceWorker,
    RegistrationOtpService,
    TurnstileService,
  ],
  exports: [PlatformAdminService],
})
export class PlatformAdminModule {}
