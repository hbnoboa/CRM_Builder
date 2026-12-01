import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AuthThrottlerGuard } from '../../common/guards/auth-throttler.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { CurrentUser as CurrentUserType } from '../../common/types';
import { ServiceScope } from '../../common/service-scope/service-scope.decorator';
import { hasFullTenantAccess } from '../../common/utils/platform-access';
import { AiWorkspaceApplyDto, AiWorkspacePdfPreviewDto, AiWorkspacePreviewDto, AiWorkspaceProposeDto } from './ai-workspace.dto';
import { DOC_MAX_FILES, DOCUMENT_UPLOAD } from './document-text';
import { AiWorkspaceService } from './ai-workspace.service';

/** Quem monta alguma parte do sistema (tabelas, paineis ou PDFs) usa o construtor. */
function checkBuilder(user: CurrentUserType) {
  if (hasFullTenantAccess(user.customRole?.modulePermissions)) return;
  const mp = (user.customRole?.modulePermissions || {}) as Record<string, Record<string, unknown> | undefined>;
  const can = (m: string) => ['canCreate', 'canUpdate', 'canDelete'].some((a) => mp[m]?.[a] === true);
  if (!can('entities') && !can('dashboard') && !can('templates')) {
    throw new ForbiddenException('Seu cargo não monta tabelas, painéis nem PDFs.');
  }
}

@ApiTags('AI Builder')
@Controller('ai-builder/workspace')
@ServiceScope('admin')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class AiWorkspaceController {
  constructor(private readonly service: AiWorkspaceService) {}

  @Get()
  @ApiOperation({ summary: 'Construtor: tabelas, paineis e PDFs que existem, no formato do rascunho' })
  state(@CurrentUser() user: CurrentUserType) {
    checkBuilder(user);
    return this.service.state(user);
  }

  @Get('history')
  @ApiOperation({ summary: 'Construtor: o que foi aplicado, por quem e o que foi pedido' })
  history(@CurrentUser() user: CurrentUserType) {
    checkBuilder(user);
    return this.service.history(user);
  }

  @Post('propose')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthThrottlerGuard)
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @UseInterceptors(FilesInterceptor('files', DOC_MAX_FILES, DOCUMENT_UPLOAD))
  @ApiOperation({ summary: 'Conversa: devolve o rascunho atualizado (nada muda). JSON, ou multipart: payload (JSON) + files (documentos e imagens)' })
  async propose(
    @Body() body: Record<string, unknown>, @UploadedFiles() files: Express.Multer.File[] | undefined, @CurrentUser() user: CurrentUserType,
    /** async=1: devolve { jobId } na hora e a tela acompanha em GET propose/:jobId (documento grande passa de 60 s) */
    @Query('async') async?: string,
  ) {
    checkBuilder(user);
    // Com anexos o pedido vem em multipart (payload em texto); sem anexos, JSON como antes
    let raw: unknown = body;
    if (typeof body?.payload === 'string') {
      try {
        raw = JSON.parse(body.payload);
      } catch {
        throw new BadRequestException('Pedido inválido.');
      }
    }
    const dto = plainToInstance(AiWorkspaceProposeDto, raw);
    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    if (errors.length) throw new BadRequestException('Pedido inválido.');
    if (async === '1') return this.service.startPropose(dto, user, files || []);
    return this.service.propose(dto, user, files || []);
  }

  @Get('propose/:jobId')
  @UseGuards(AuthThrottlerGuard)
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @ApiOperation({ summary: 'Andamento de uma proposta pedida com async=1: { done: false } ou { done: true, result }' })
  proposeResult(@Param('jobId', new ParseUUIDPipe()) jobId: string, @CurrentUser() user: CurrentUserType) {
    checkBuilder(user);
    return this.service.proposeResult(jobId, user);
  }

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthThrottlerGuard)
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @ApiOperation({ summary: 'Confere um rascunho mexido a mao (sem IA)' })
  preview(@Body() dto: AiWorkspacePreviewDto, @CurrentUser() user: CurrentUserType) {
    checkBuilder(user);
    return this.service.preview(dto.proposal, user);
  }

  @Post('pdf-preview')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiProduces('application/pdf')
  @ApiOperation({ summary: 'PDF de um rascunho com dados de exemplo' })
  async pdfPreview(@Body() dto: AiWorkspacePdfPreviewDto, @CurrentUser() user: CurrentUserType, @Res() res: Response) {
    checkBuilder(user);
    const buffer = await this.service.previewPdf(dto, user);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="previa.pdf"', 'Content-Length': buffer.length });
    res.end(buffer);
  }

  @Post('apply')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Aplica o rascunho (permissao conferida em cada mudanca) e registra no historico' })
  apply(@Body() dto: AiWorkspaceApplyDto, @CurrentUser() user: CurrentUserType) {
    checkBuilder(user);
    return this.service.apply(dto, user);
  }
}
