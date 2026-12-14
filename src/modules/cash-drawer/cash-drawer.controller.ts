import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppRole } from '../auth/app-role.enum.js';
import { SWAGGER_ACCESS_TOKEN } from '../auth/auth.constants.js';
import type { AuthenticatedUser } from '../auth/auth.interfaces.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import {
  CashierDrawerMovementDto,
  ChangeCheckQueryDto,
  CashierDrawerQueryDto,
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
import { CashDrawerService } from './cash-drawer.service.js';

@ApiBearerAuth(SWAGGER_ACCESS_TOKEN)
@ApiTags('Cashier · Cash drawer')
@Roles(AppRole.CASHIER)
@Controller('cashier/cash-drawer')
export class CashierCashDrawerController {
  constructor(private readonly drawers: CashDrawerService) {}

  @Get()
  @ApiOperation({
    summary:
      'Drawer of the counter the cashier stands at; expected cash is hidden when blind count is on',
  })
  view(@CurrentUser() user: AuthenticatedUser, @Query() query: CashierDrawerQueryDto) {
    return this.drawers.cashierView(user, query.stationId);
  }

  @Get('change-check')
  @ApiOperation({
    summary: 'Whether the drawer likely holds enough cash to give this change',
    description:
      'Compares the change with the expected cash before this payment. Returns only yes/no so blind count still hides the balance; enough is null when the counter has no drawer.',
  })
  changeCheck(@CurrentUser() user: AuthenticatedUser, @Query() query: ChangeCheckQueryDto) {
    return this.drawers.cashierChangeCheck(user, query.stationId, query.amount);
  }

  @Post('movements')
  @ApiOperation({
    summary: 'Put cash in or take cash out; cash out above the limit waits for the Store Manager',
  })
  movement(@CurrentUser() user: AuthenticatedUser, @Body() dto: CashierDrawerMovementDto) {
    return this.drawers.cashierMovement(user, dto);
  }

  @Post('counts')
  @ApiOperation({
    summary: 'Blind count; returns RECOUNT_REQUIRED once when the first count is off',
  })
  count(@CurrentUser() user: AuthenticatedUser, @Body() dto: DrawerCountDto) {
    return this.drawers.cashierCount(user, dto);
  }

  @Post('counts/:countId/close')
  @ApiOperation({
    summary: 'Choose how much stays in the drawer; the rest is handed to the Store Manager',
  })
  close(
    @CurrentUser() user: AuthenticatedUser,
    @Param('countId', ParseUUIDPipe) countId: string,
    @Body() dto: CloseDrawerCountDto,
  ) {
    return this.drawers.cashierCloseCount(user, countId, dto);
  }

  @Post('counts/:countId/explanation')
  @ApiOperation({ summary: 'Explain a variance after the drawer count is closed' })
  explain(
    @CurrentUser() user: AuthenticatedUser,
    @Param('countId', ParseUUIDPipe) countId: string,
    @Body() dto: ExplainDrawerCountDto,
  ) {
    return this.drawers.cashierExplain(user, countId, dto);
  }
}

@ApiBearerAuth(SWAGGER_ACCESS_TOKEN)
@ApiTags('Store Manager · Cash drawers')
@Roles(AppRole.MANAGER)
@Controller('manager/cash-drawers')
export class ManagerCashDrawerController {
  constructor(private readonly drawers: CashDrawerService) {}

  @Get()
  @ApiOperation({
    summary: 'Drawers of every counter, drawer counts and requests waiting for approval',
  })
  overview(@CurrentUser() user: AuthenticatedUser) {
    return this.drawers.managerOverview(user);
  }

  @Get('stations/:stationId/activities')
  @ApiOperation({ summary: 'Cash activity of the current period at one counter' })
  activities(
    @CurrentUser() user: AuthenticatedUser,
    @Param('stationId', ParseUUIDPipe) stationId: string,
  ) {
    return this.drawers.managerActivities(user, stationId);
  }

  @Post('stations/:stationId')
  @ApiOperation({ summary: 'Set up the cash drawer of a counter with the cash put in it' })
  init(
    @CurrentUser() user: AuthenticatedUser,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Body() dto: InitDrawerDto,
  ) {
    return this.drawers.managerInit(user, stationId, dto);
  }

  @Patch('stations/:stationId')
  @ApiOperation({ summary: 'Change how much cash this counter keeps after a drawer count' })
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Body() dto: UpdateDrawerDto,
  ) {
    return this.drawers.managerUpdate(user, stationId, dto);
  }

  @Post('stations/:stationId/movements')
  @ApiOperation({ summary: 'Add change or move cash to the safe' })
  movement(
    @CurrentUser() user: AuthenticatedUser,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Body() dto: CreateDrawerMovementDto,
  ) {
    return this.drawers.managerMovement(user, stationId, dto);
  }

  @Post('movements/:movementId/review')
  @ApiOperation({ summary: 'Approve or reject a cash out above the cashier limit' })
  review(
    @CurrentUser() user: AuthenticatedUser,
    @Param('movementId', ParseUUIDPipe) movementId: string,
    @Body() dto: ReviewDrawerMovementDto,
  ) {
    return this.drawers.managerReviewMovement(user, movementId, dto);
  }

  @Post('counts/:countId/handover')
  @ApiOperation({ summary: 'Confirm the cash handed over after a drawer count' })
  handover(
    @CurrentUser() user: AuthenticatedUser,
    @Param('countId', ParseUUIDPipe) countId: string,
    @Body() dto: ReceiveHandoverDto,
  ) {
    return this.drawers.managerReceiveHandover(user, countId, dto);
  }

  @Post('counts/:countId/resolve')
  @ApiOperation({ summary: 'Resolve a drawer variance; not allowed on a count you made yourself' })
  resolve(
    @CurrentUser() user: AuthenticatedUser,
    @Param('countId', ParseUUIDPipe) countId: string,
    @Body() dto: ResolveDrawerCountDto,
  ) {
    return this.drawers.managerResolve(user, countId, dto);
  }
}

@ApiBearerAuth(SWAGGER_ACCESS_TOKEN)
@ApiTags('Brand Manager · Cash drawers')
@Roles(AppRole.OWNER)
@Controller('restaurant-chains/:chainId/cash-drawers')
export class OwnerCashDrawerController {
  constructor(private readonly drawers: CashDrawerService) {}

  @Get()
  @ApiOperation({
    summary: 'Cash drawer policy, per-branch status and drawer counts of an assigned chain',
  })
  overview(
    @CurrentUser() user: AuthenticatedUser,
    @Param('chainId', ParseUUIDPipe) chainId: string,
    @Query() query: OwnerDrawerQueryDto,
  ) {
    return this.drawers.ownerOverview(user, chainId, query);
  }

  @Put('policy')
  @ApiOperation({ summary: 'Set the cash drawer policy for every branch of the chain' })
  updatePolicy(
    @CurrentUser() user: AuthenticatedUser,
    @Param('chainId', ParseUUIDPipe) chainId: string,
    @Body() dto: UpdateCashDrawerPolicyDto,
  ) {
    return this.drawers.ownerUpdatePolicy(user, chainId, dto);
  }

  @Post('counts/:countId/resolve')
  @ApiOperation({
    summary: 'Resolve a drawer variance in the chain, including counts a Store Manager made',
  })
  resolve(
    @CurrentUser() user: AuthenticatedUser,
    @Param('chainId', ParseUUIDPipe) chainId: string,
    @Param('countId', ParseUUIDPipe) countId: string,
    @Body() dto: ResolveDrawerCountDto,
  ) {
    return this.drawers.ownerResolve(user, chainId, countId, dto);
  }
}
