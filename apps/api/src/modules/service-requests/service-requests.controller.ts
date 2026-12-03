import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  createServiceRequestSchema,
  DISCLAIMER_VERSION,
  PERMISSIONS,
  SERVICE_REQUEST_STATUSES,
  SERVICE_REQUEST_TYPE_INFO,
  SERVICE_REQUEST_TYPES,
  submitServiceRequestSchema,
  updateServiceRequestSchema,
  uploadIntentSchema,
} from '@servora/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { Idempotent } from '../../common/idempotency/idempotency.interceptor.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  CurrentUser,
  Public,
  RequirePermissions,
  RequireStepUp,
} from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { paginated, paginationSchema } from '../../common/validation/pagination.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { PricingService } from '../catalogue/pricing.service.js';
import type { Actor } from './actor.js';
import { DocumentsService } from './documents.service.js';
import { PartnersService } from './partners.service.js';
import { ServiceRequestsService } from './service-requests.service.js';

const reasonSchema = z.strictObject({ reason: z.string().trim().min(5).max(1000) });
const respondSchema = z.strictObject({
  message: z.string().trim().min(2).max(4000),
  details: z.record(z.string(), z.unknown()).optional(),
  sensitive: z.record(z.string(), z.unknown()).optional(),
});
const noteSchema = z.strictObject({
  note: z.string().trim().min(2).max(2000),
  visibleToCustomer: z.boolean().default(false),
});
const referenceSchema = z.strictObject({
  reference: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .regex(/^[A-Za-z0-9/ -]+$/, 'Letters, numbers, spaces, / and - only'),
});
const staffUploadSchema = uploadIntentSchema.extend({
  visibility: z.enum(['CUSTOMER', 'STAFF_ONLY']).default('CUSTOMER'),
});
const downloadReasonSchema = z.object({ reason: z.string().trim().min(5).max(500) });
const koboString = z
  .string()
  .regex(/^\d{1,15}$/, 'Amount in kobo')
  .transform((v) => BigInt(v));
const staffTransitionSchema = z.strictObject({
  to: z.enum([
    'UNDER_REVIEW',
    'AWAITING_CUSTOMER_INFO',
    'SUBMITTED_TO_AUTHORITY',
    'COMPLETED',
    'REJECTED',
    'CANCELLED',
  ]),
  note: z.string().trim().min(2).max(2000).optional(),
  /** Rejection/cancellation after payment: amount to refund (default: everything paid). */
  refundKobo: koboString.optional(),
});
const partnerTransitionSchema = z.strictObject({
  to: z.enum(['SUBMITTED_TO_AUTHORITY', 'AWAITING_CUSTOMER_INFO', 'COMPLETED']),
  note: z.string().trim().min(2).max(2000).optional(),
});
const assignSchema = z.strictObject({
  partnerId: z.uuid(),
  feeKobo: koboString.optional(),
  notes: z.string().trim().max(1000).optional(),
});
const staffList = paginationSchema.extend({
  status: z.enum(SERVICE_REQUEST_STATUSES).optional(),
  type: z.enum(SERVICE_REQUEST_TYPES).optional(),
  assignedToMe: z.enum(['true', 'false']).optional(),
  search: z.string().trim().max(24).optional(),
});
const partnerSchema = z.strictObject({
  type: z.enum(['CAC_AGENT', 'NIMC_PARTNER', 'LEGAL_PRACTITIONER']),
  name: z.string().trim().min(2).max(200),
  licenceNumber: z.string().trim().min(2).max(64).nullable().optional(),
  licenceExpiresAt: z.coerce.date().nullable().optional(),
  email: z.email().max(254).nullable().optional(),
  phone: z.string().trim().max(16).nullable().optional(),
});
const partnerUpdateSchema = partnerSchema
  .omit({ type: true })
  .partial()
  .extend({ status: z.enum(['ACTIVE', 'SUSPENDED']).optional() });
const portalAccountSchema = z.strictObject({
  email: z.email().max(254),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
});

const customer = (user: Principal): Actor => ({ kind: 'customer', userId: user.userId });
const staff = (user: Principal): Extract<Actor, { kind: 'staff' }> => ({
  kind: 'staff',
  userId: user.userId,
});

// ─────────────────────────────── Customers ───────────────────────────────

@ApiTags('service-requests')
@Controller('service-requests')
export class ServiceRequestsController {
  constructor(
    private readonly requests: ServiceRequestsService,
    private readonly documents: DocumentsService,
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
  ) {}

  @Get('catalogue')
  @Public()
  @ApiOperation({ summary: 'Assisted services: request types, notices and priced options' })
  async catalogue() {
    const services = await this.prisma.service.findMany({
      where: { kind: 'ASSISTED' },
      include: { products: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } },
    });
    const types = [];
    for (const type of SERVICE_REQUEST_TYPES) {
      const info = SERVICE_REQUEST_TYPE_INFO[type];
      const service = services.find((s) => s.code === info.serviceCode);
      const options = [];
      for (const p of service?.isActive ? service.products : []) {
        const attrs = (p.attributes ?? {}) as Record<string, unknown>;
        if (attrs.requestType !== type) continue;
        const quote = await this.pricing.quote(p.id, { audience: 'CUSTOMER' }).catch(() => null);
        if (!quote) continue;
        options.push({
          productId: p.id,
          name: p.name,
          affidavitType: (attrs.affidavitType as string | undefined) ?? null,
          totalKobo: kobo(quote.totalKobo),
          feeKobo: kobo(quote.feeKobo),
        });
      }
      types.push({ ...info, available: options.length > 0, options });
    }
    return { disclaimerVersion: DISCLAIMER_VERSION, types };
  }

  @Post()
  @Idempotent()
  @ApiOperation({ summary: 'Start a request (form is validated; documents come next)' })
  @ApiZodBody(createServiceRequestSchema)
  create(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(createServiceRequestSchema))
    body: z.output<typeof createServiceRequestSchema>,
  ) {
    return this.requests.create(user.userId, body);
  }

  @Get()
  @ApiZodQuery(paginationSchema)
  async list(
    @CurrentUser() user: Principal,
    @Query(new ZodPipe(paginationSchema)) q: z.output<typeof paginationSchema>,
  ) {
    const { rows, total } = await this.requests.listForCustomer(user.userId, q.page, q.pageSize);
    return paginated(rows, total, q.page, q.pageSize);
  }

  @Get(':id')
  get(@CurrentUser() user: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.requests.customerView(user.userId, id);
  }

  @Patch(':id')
  @ApiZodBody(updateServiceRequestSchema)
  update(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(updateServiceRequestSchema))
    body: z.output<typeof updateServiceRequestSchema>,
  ) {
    return this.requests.update(user.userId, id, body);
  }

  @Post(':id/submit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Accept the notice and get the order to pay' })
  @ApiZodBody(submitServiceRequestSchema)
  submit(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(submitServiceRequestSchema))
    body: z.output<typeof submitServiceRequestSchema>,
  ) {
    return this.requests.submit(user.userId, id, body.disclaimerVersion);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiZodBody(reasonSchema)
  cancel(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.requests.cancelByCustomer(user.userId, id, body.reason);
  }

  @Post(':id/respond')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reply to a request for information' })
  @ApiZodBody(respondSchema)
  respond(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(respondSchema)) body: z.output<typeof respondSchema>,
  ) {
    return this.requests.respond(user.userId, id, body);
  }

  // Documents

  @Post(':id/documents')
  @ApiOperation({ summary: 'Get a presigned URL to upload a document' })
  @ApiZodBody(uploadIntentSchema)
  async upload(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(uploadIntentSchema)) body: z.output<typeof uploadIntentSchema>,
  ) {
    const request = await this.requests.load(id);
    return this.documents.createUpload(customer(user), request, body);
  }

  @Post(':id/documents/:documentId/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm an upload; the file is checked and scanned' })
  async complete(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('documentId', new ParseUUIDPipe()) documentId: string,
  ) {
    const request = await this.requests.load(id);
    return this.documents.complete(customer(user), request, documentId);
  }

  @Get(':id/documents')
  async documentsList(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.documents.list(customer(user), await this.requests.load(id));
  }

  @Delete(':id/documents/:documentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeDocument(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('documentId', new ParseUUIDPipe()) documentId: string,
  ) {
    await this.documents.remove(customer(user), await this.requests.load(id), documentId);
  }

  @Get(':id/documents/:documentId/download')
  @ApiOperation({ summary: 'Short-lived download link (logged)' })
  async download(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('documentId', new ParseUUIDPipe()) documentId: string,
  ) {
    return this.documents.downloadUrl(
      customer(user),
      await this.requests.load(id),
      documentId,
      null,
    );
  }
}

// ─────────────────────────────── Staff ───────────────────────────────

@ApiTags('admin')
@Controller('admin/service-requests')
export class AdminServiceRequestsController {
  constructor(
    private readonly requests: ServiceRequestsService,
    private readonly documents: DocumentsService,
  ) {}

  @Get()
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_READ)
  @ApiZodQuery(staffList)
  async list(
    @CurrentUser() user: Principal,
    @Query(new ZodPipe(staffList)) q: z.output<typeof staffList>,
  ) {
    const { rows, total } = await this.requests.listForStaff({
      ...q,
      assignedToMe: q.assignedToMe === 'true',
      staffUserId: user.userId,
    });
    return paginated(rows, total, q.page, q.pageSize);
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_READ)
  get(@CurrentUser() user: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.requests.workView(id, staff(user));
  }

  @Post(':id/sensitive')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_READ, PERMISSIONS.DOCUMENTS_READ_SENSITIVE)
  @RequireStepUp()
  @ApiOperation({ summary: 'Reveal NIN and other encrypted fields (step-up, reason, audited)' })
  @ApiZodBody(reasonSchema)
  async sensitive(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.requests.revealSensitive(staff(user), await this.requests.load(id), body.reason);
  }

  @Post(':id/claim')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_MANAGE)
  async claim(@CurrentUser() user: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.requests.claim(user.userId, id);
  }

  @Post(':id/transition')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_MANAGE)
  @ApiZodBody(staffTransitionSchema)
  async transition(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(staffTransitionSchema)) body: z.output<typeof staffTransitionSchema>,
  ) {
    await this.requests.move(staff(user), id, body.to, body);
  }

  @Post(':id/assign')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_MANAGE)
  @ApiZodBody(assignSchema)
  async assign(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(assignSchema)) body: z.output<typeof assignSchema>,
  ) {
    await this.requests.assign(user.userId, id, body);
  }

  @Post(':id/assignment/revoke')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_MANAGE)
  @ApiZodBody(reasonSchema)
  async revoke(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    await this.requests.revokeAssignment(user.userId, id, body.reason);
  }

  @Post(':id/notes')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_MANAGE)
  @ApiZodBody(noteSchema)
  async note(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(noteSchema)) body: z.output<typeof noteSchema>,
  ) {
    await this.requests.addNote(staff(user), id, body.note, body.visibleToCustomer);
  }

  @Post(':id/reference')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_MANAGE)
  @ApiZodBody(referenceSchema)
  async reference(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(referenceSchema)) body: z.output<typeof referenceSchema>,
  ) {
    await this.requests.setReference(staff(user), id, body.reference);
  }

  @Post(':id/documents')
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_MANAGE)
  @ApiZodBody(staffUploadSchema)
  async upload(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(staffUploadSchema)) body: z.output<typeof staffUploadSchema>,
  ) {
    return this.documents.createUpload(staff(user), await this.requests.load(id), body);
  }

  @Post(':id/documents/:documentId/complete')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_MANAGE)
  async complete(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('documentId', new ParseUUIDPipe()) documentId: string,
  ) {
    return this.documents.complete(staff(user), await this.requests.load(id), documentId);
  }

  @Get(':id/documents/:documentId/download')
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_READ, PERMISSIONS.DOCUMENTS_READ_SENSITIVE)
  @ApiOperation({ summary: 'Download link for staff: needs a reason; every link is audited' })
  @ApiZodQuery(downloadReasonSchema)
  async download(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('documentId', new ParseUUIDPipe()) documentId: string,
    @Query(new ZodPipe(downloadReasonSchema)) q: z.output<typeof downloadReasonSchema>,
  ) {
    return this.documents.downloadUrl(
      staff(user),
      await this.requests.load(id),
      documentId,
      q.reason,
    );
  }
}

@ApiTags('admin')
@Controller('admin/partners')
export class AdminPartnersController {
  constructor(private readonly partners: PartnersService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.SERVICE_REQUESTS_READ)
  list(@Query('type') type?: string) {
    const parsed = z.enum(['CAC_AGENT', 'NIMC_PARTNER', 'LEGAL_PRACTITIONER']).safeParse(type);
    return this.partners.list(parsed.success ? parsed.data : undefined);
  }

  @Post()
  @RequirePermissions(PERMISSIONS.PARTNERS_MANAGE)
  @ApiZodBody(partnerSchema)
  create(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(partnerSchema)) body: z.output<typeof partnerSchema>,
  ) {
    return this.partners.create(user.userId, body);
  }

  @Patch(':id')
  @RequirePermissions(PERMISSIONS.PARTNERS_MANAGE)
  @ApiZodBody(partnerUpdateSchema)
  update(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(partnerUpdateSchema)) body: z.output<typeof partnerUpdateSchema>,
  ) {
    return this.partners.update(user.userId, id, body);
  }

  @Post(':id/portal-account')
  @RequirePermissions(PERMISSIONS.PARTNERS_MANAGE)
  @RequireStepUp()
  @ApiOperation({ summary: 'Create the partner portal login (returns a one-time password)' })
  @ApiZodBody(portalAccountSchema)
  portalAccount(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(portalAccountSchema)) body: z.output<typeof portalAccountSchema>,
  ) {
    return this.partners.createPortalAccount(user.userId, id, body);
  }
}

// ─────────────────────────────── Partner portal ───────────────────────────────

@ApiTags('partner')
@Controller('partner')
@RequirePermissions(PERMISSIONS.PARTNER_PORTAL)
export class PartnerPortalController {
  constructor(
    private readonly requests: ServiceRequestsService,
    private readonly documents: DocumentsService,
    private readonly partners: PartnersService,
    private readonly prisma: PrismaService,
  ) {}

  private async actor(user: Principal): Promise<Extract<Actor, { kind: 'partner' }>> {
    const partner = await this.partners.forUser(user.userId);
    return { kind: 'partner', userId: user.userId, partnerId: partner.id };
  }

  @Get('me')
  async me(@CurrentUser() user: Principal) {
    const p = await this.partners.forUser(user.userId);
    return { id: p.id, name: p.name, type: p.type, licenceNumber: p.licenceNumber };
  }

  @Get('assignments')
  async assignments(@CurrentUser() user: Principal, @Query('status') status?: string) {
    const actor = await this.actor(user);
    const parsed = z.enum(['OFFERED', 'ACCEPTED', 'COMPLETED']).safeParse(status);
    return this.requests.listAssignments(actor.partnerId, parsed.success ? parsed.data : undefined);
  }

  @Post('assignments/:id/accept')
  @HttpCode(HttpStatus.NO_CONTENT)
  async accept(@CurrentUser() user: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.requests.respondToOffer(await this.actor(user), id, true);
  }

  @Post('assignments/:id/decline')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiZodBody(reasonSchema)
  async decline(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    await this.requests.respondToOffer(await this.actor(user), id, false, body.reason);
  }

  /** Full request only while the partner holds an accepted assignment; otherwise the summary. */
  @Get('requests/:id')
  async request(@CurrentUser() user: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    const actor = await this.actor(user);
    const assignment = await this.prisma.partnerAssignment.findFirst({
      where: {
        serviceRequestId: id,
        partnerId: actor.partnerId,
        status: { in: ['OFFERED', 'ACCEPTED', 'COMPLETED'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!assignment) throw notFound();
    const request = await this.requests.load(id);
    // Open offers and finished work show the summary only: personal data and documents are
    // available to a partner only while they are doing the work.
    if (assignment.status !== 'ACCEPTED')
      return {
        ...this.requests.summary(request),
        assignment: { id: assignment.id, status: assignment.status, notes: assignment.notes },
        offerOnly: assignment.status === 'OFFERED',
      };
    return {
      ...(await this.requests.workView(id, actor)),
      assignment: { id: assignment.id, status: assignment.status, notes: assignment.notes },
      offerOnly: false,
    };
  }

  @Post('requests/:id/sensitive')
  @HttpCode(HttpStatus.OK)
  @ApiZodBody(reasonSchema)
  async sensitive(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    const actor = await this.actor(user);
    const request = await this.requests.load(id);
    await this.documents.assertCanRead(actor, request);
    return this.requests.revealSensitive(actor, request, body.reason);
  }

  @Post('requests/:id/transition')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiZodBody(partnerTransitionSchema)
  async transition(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(partnerTransitionSchema)) body: z.output<typeof partnerTransitionSchema>,
  ) {
    await this.requests.move(await this.actor(user), id, body.to, body);
  }

  @Post('requests/:id/notes')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiZodBody(noteSchema)
  async note(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(noteSchema)) body: z.output<typeof noteSchema>,
  ) {
    const actor = await this.actor(user);
    await this.documents.assertCanRead(actor, await this.requests.load(id));
    await this.requests.addNote(actor, id, body.note, body.visibleToCustomer);
  }

  @Post('requests/:id/reference')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiZodBody(referenceSchema)
  async reference(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(referenceSchema)) body: z.output<typeof referenceSchema>,
  ) {
    const actor = await this.actor(user);
    await this.documents.assertCanRead(actor, await this.requests.load(id));
    await this.requests.setReference(actor, id, body.reference);
  }

  @Post('requests/:id/documents')
  @ApiZodBody(staffUploadSchema)
  async upload(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(staffUploadSchema)) body: z.output<typeof staffUploadSchema>,
  ) {
    const actor = await this.actor(user);
    return this.documents.createUpload(actor, await this.requests.load(id), body);
  }

  @Post('requests/:id/documents/:documentId/complete')
  @HttpCode(HttpStatus.OK)
  async complete(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('documentId', new ParseUUIDPipe()) documentId: string,
  ) {
    const actor = await this.actor(user);
    return this.documents.complete(actor, await this.requests.load(id), documentId);
  }

  @Get('requests/:id/documents/:documentId/download')
  async download(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('documentId', new ParseUUIDPipe()) documentId: string,
  ) {
    const actor = await this.actor(user);
    return this.documents.downloadUrl(actor, await this.requests.load(id), documentId, null);
  }
}

function notFound() {
  return AppError.notFound('REQUEST_NOT_FOUND', 'Request not found');
}
