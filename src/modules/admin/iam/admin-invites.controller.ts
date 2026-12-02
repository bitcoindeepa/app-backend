import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { Audited } from '../../audit/audited.decorator';
import type { AdminSession } from '../auth/admin-auth.config';
import { AdminFeature } from '../auth/admin-permission.decorator';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import { CurrentAdmin } from '../auth/current-admin.decorator';
import { AdminInvitesService } from './admin-invites.service';
import {
  AcceptInviteDto,
  InviteAdminDto,
  InviteTokenDto,
} from './dto/invite.dto';

const uuid = new ParseUUIDPipe();

/** Managing invites (feature `iam`). */
@Controller('admin/iam/invites')
@UseGuards(AdminSessionGuard)
@AdminFeature('iam')
export class AdminInvitesController {
  constructor(private readonly invites: AdminInvitesService) {}

  @Get()
  list() {
    return this.invites.list();
  }

  @Post()
  @Audited({ action: 'CREATE', entity: 'admin_invite', idFrom: 'response' })
  create(@Body() body: InviteAdminDto, @CurrentAdmin() { user }: AdminSession) {
    return this.invites.create(user, body);
  }

  @Post(':id/resend')
  @HttpCode(200)
  @Audited({ action: 'UPDATE', entity: 'admin_invite' })
  resend(
    @Param('id', uuid) id: string,
    @CurrentAdmin() { user }: AdminSession,
  ) {
    return this.invites.resend(user, id);
  }

  @Delete(':id')
  @Audited({ action: 'DELETE', entity: 'admin_invite' })
  revoke(@Param('id', uuid) id: string) {
    return this.invites.revoke(id);
  }
}

/**
 * The invitee's side: no session yet, the link's token is the credential.
 * POST so the token stays out of URLs and access logs.
 */
@Controller('admin/invites')
export class AdminInviteAcceptController {
  constructor(private readonly invites: AdminInvitesService) {}

  @Post('lookup')
  @HttpCode(200)
  lookup(@Body() body: InviteTokenDto) {
    return this.invites.preview(body.token);
  }

  @Post('accept')
  @HttpCode(200)
  accept(@Body() body: AcceptInviteDto, @Req() req: Request) {
    const userAgent = req.headers['user-agent'];
    return this.invites.accept(body.token, body.password, {
      ipAddress: req.ip ?? null,
      userAgent: typeof userAgent === 'string' ? userAgent : null,
    });
  }
}
