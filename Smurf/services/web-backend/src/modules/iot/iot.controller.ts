import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { Sessions, type SessionUser } from '../../session';
import { IotService } from './iot.service';

@Controller('api/v1/iot')
export class IotController {
  constructor(
    private readonly iotService: IotService,
    private readonly sessions: Sessions,
  ) {}

  private requireUser(req: Request): SessionUser {
    const user = this.sessions.currentUser(req.headers.cookie);
    if (!user) throw new UnauthorizedException('Vui lòng đăng nhập.');
    return user;
  }

  private parseId(rawId: string): number {
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException('Mã thiết bị không hợp lệ.');
    }
    return id;
  }

  // Public hardware webhook endpoint authenticated strictly by X-Device-Key / Bearer token
  @Post('ingest')
  ingestTelemetry(
    @Headers('x-device-key') deviceKeyHeader: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: any,
  ) {
    let apiKey = deviceKeyHeader?.trim();
    if (!apiKey && authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
      apiKey = authHeader.slice(7).trim();
    }
    return this.iotService.ingestByDeviceKey(apiKey, body);
  }

  @Get('devices')
  getOverview(@Req() req: Request) {
    this.requireUser(req);
    return this.iotService.getOverview();
  }

  @Post('devices')
  createDevice(@Req() req: Request, @Body() body: any) {
    const user = this.requireUser(req);
    return this.iotService.createDevice(user, body);
  }

  @Patch('devices/:id')
  updateDevice(@Req() req: Request, @Param('id') rawId: string, @Body() body: any) {
    this.requireUser(req);
    return this.iotService.updateDevice(this.parseId(rawId), body);
  }

  @Post('devices/:id/rotate-key')
  rotateKey(@Req() req: Request, @Param('id') rawId: string) {
    this.requireUser(req);
    return this.iotService.rotateKey(this.parseId(rawId));
  }

  @Delete('devices/:id')
  deleteDevice(@Req() req: Request, @Param('id') rawId: string) {
    this.requireUser(req);
    return this.iotService.deleteDevice(this.parseId(rawId));
  }

  @Post('devices/:id/test')
  testIngest(@Req() req: Request, @Param('id') rawId: string, @Body() body: any) {
    this.requireUser(req);
    const payload = body?.payload !== undefined ? body.payload : body;
    return this.iotService.testIngest(this.parseId(rawId), payload);
  }

  @Get('logs')
  getLogs(
    @Req() req: Request,
    @Query('deviceCode') deviceCode?: string,
    @Query('limit') limit?: string,
  ) {
    this.requireUser(req);
    return {
      data: this.iotService.getIngestLogs(deviceCode, limit ? Number(limit) : 30),
    };
  }
}
