import { Controller, Get, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { dateRangeSchema, PERMISSIONS } from '@servora/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { RequirePermissions } from '../../common/security/decorators.js';
import { sendCsv } from '../../common/reporting/send-csv.js';
import { ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { ReportsService } from './reports.service.js';

const agentsQuery = dateRangeSchema.extend({
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
type RangeQ = z.output<typeof dateRangeSchema>;

@ApiTags('admin: reports')
@Controller('admin/reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('overview')
  @ApiOperation({ summary: 'Today, last 7 days, and what needs attention' })
  @RequirePermissions(PERMISSIONS.REPORTS_READ)
  overview() {
    return this.reports.overview();
  }

  @Get('revenue')
  @ApiOperation({ summary: 'Sales, margin, fees and commission by day and service' })
  @ApiZodQuery(dateRangeSchema)
  @RequirePermissions(PERMISSIONS.REPORTS_READ)
  revenue(@Query(new ZodPipe(dateRangeSchema)) q: RangeQ) {
    return this.reports.revenue(q);
  }

  @Get('revenue.csv')
  @ApiZodQuery(dateRangeSchema)
  @RequirePermissions(PERMISSIONS.REPORTS_EXPORT)
  async revenueCsv(@Query(new ZodPipe(dateRangeSchema)) q: RangeQ, @Res() res: Response) {
    sendCsv(res, await this.reports.revenueCsv(q));
  }

  @Get('providers')
  @ApiOperation({ summary: 'Provider success rate, latency and requeries' })
  @ApiZodQuery(dateRangeSchema)
  @RequirePermissions(PERMISSIONS.REPORTS_READ)
  providers(@Query(new ZodPipe(dateRangeSchema)) q: RangeQ) {
    return this.reports.providers(q);
  }

  @Get('providers.csv')
  @ApiZodQuery(dateRangeSchema)
  @RequirePermissions(PERMISSIONS.REPORTS_EXPORT)
  async providersCsv(@Query(new ZodPipe(dateRangeSchema)) q: RangeQ, @Res() res: Response) {
    sendCsv(res, await this.reports.providersCsv(q));
  }

  @Get('agents')
  @ApiOperation({ summary: 'Agent sales and commission, top first' })
  @ApiZodQuery(agentsQuery)
  @RequirePermissions(PERMISSIONS.REPORTS_READ)
  agents(@Query(new ZodPipe(agentsQuery)) q: z.output<typeof agentsQuery>) {
    return this.reports.agents(q);
  }

  @Get('agents.csv')
  @ApiZodQuery(dateRangeSchema)
  @RequirePermissions(PERMISSIONS.REPORTS_EXPORT)
  async agentsCsv(@Query(new ZodPipe(dateRangeSchema)) q: RangeQ, @Res() res: Response) {
    sendCsv(res, await this.reports.agentsCsv(q));
  }
}
