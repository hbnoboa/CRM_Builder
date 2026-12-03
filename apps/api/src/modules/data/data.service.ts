import { Injectable, NotFoundException, ForbiddenException, BadRequestException, ConflictException, Logger, Inject, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { PrismaService } from '../../prisma/prisma.service';
import { hasFullTenantAccess } from '../../common/utils/platform-access';
import { EntityService } from '../entity/entity.service';
import { ComputedFieldMaterializerService } from '../entity/computed-field-materializer.service';
import { NotificationService } from '../notification/notification.service';
import { CustomRoleService } from '../custom-role/custom-role.service';
import { ComputedFieldsService } from './computed-fields.service';
import { WebhookService } from '../webhook/webhook.service';
import { ActionChainService } from '../action-chain/action-chain.service';
import { EntityAutomationService } from '../entity-automation/entity-automation.service';
import { AutomationTrigger, Prisma, EntityData, Entity } from '@prisma/client';
import {
  CurrentUser,
  createPaginationMeta,
  encodeCursor,
  decodeCursor,
  DEFAULT_LIMIT,
  MAX_LIMIT,
} from '../../common/types';
import { DASHBOARD_MAX_LIMIT } from '@crm-builder/shared';
import { runStats, scopeSql } from '../stats/stats-sql';
import { getEffectiveTenantId } from '../../common/utils/tenant.util';
import { EntityDataQueryService } from '../../common/services/entity-data-query.service';
import { clientRelationFields } from '../../common/utils/client-scope';
import { hasDefault, isDefaultValue, resolveDefault } from '../../common/utils/field-defaults';
import { AuditService } from '../audit/audit.service';
import { formatRecordData } from '../../common/utils/format-record';
import { TenantPlanService } from '../../common/services/tenant-plan.service';
import { hiddenFieldSlugs, omitFields, readOnlyFieldSlugs } from '../../common/utils/field-permissions';
import { titleText } from '../../common/utils/title-text';
import { isDraftData } from '../../common/services/entity-data-query.service';

interface CreateDataDto {
  // Gerado pelo app offline: reenviar o mesmo POST nao duplica o registro.
  id?: string;
  data: Record<string, unknown>;
  parentRecordId?: string;
}

export interface QueryDataDto {
  page?: number;
  limit?: number;
  search?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  parentRecordId?: string; // Para filtrar sub-registros de um registro pai
  includeChildren?: string; // 'true' para incluir registros filhos (sub-entidades)
  hasChildrenIn?: string; // ID da entidade filha - retorna apenas registros que tem filhos nessa entidade
  // Cursor pagination (melhor performance para listas grandes)
  cursor?: string;
  // Sparse fieldsets - reduz payload
  fields?: string; // Ex: "id,data,createdAt"
  // Filtros - JSON stringified array de GlobalFilter
  filters?: string; // Ex: '[{"fieldSlug":"status","operator":"equals","value":"ativo"}]'
  // IDs especificos para export
  recordIds?: string; // JSON stringified array de IDs: '["id1","id2"]'
  // Dashboard mode: fetch all records (up to DASHBOARD_MAX_LIMIT)
  all?: string; // 'true' para buscar todos os registros de uma vez
  /** 'true': inclui os em andamento mesmo com all (o painel separa lista de graficos no navegador) */
  includeDrafts?: string;
  // Dashboard filters — JSON stringified array of { fieldSlug, operator, value } with cross-entity prefixes
  dashboardFilters?: string;
  // Periodo do painel (data de criacao), junto dos filtros do painel
  dateStart?: string;
  dateEnd?: string;
  // Internal flag — bypasses MAX_LIMIT cap (used by export, not exposed via API)
  _skipMaxLimit?: boolean;
}

interface BusinessHoursConfig {
  timezone: string;
  schedule: Record<string, { start: string; end: string } | null>;
}

interface EntitySettings {
  searchFields?: string[];
  titleField?: string;
  subtitleField?: string;
  globalFilters?: GlobalFilter[];
  slaConfig?: {
    businessHours?: BusinessHoursConfig;
  };
  lockField?: string;
}

interface GlobalFilter {
  fieldSlug: string;
  fieldName: string;
  fieldType: string;
  operator: 'equals' | 'contains' | 'startsWith' | 'endsWith' | 'gt' | 'gte' | 'lt' | 'lte' | 'between' | 'isEmpty' | 'isNotEmpty';
  value?: unknown;
  value2?: unknown;
}

interface EntityField {
  slug: string;
  name: string;
  label?: string;
  type: string;
  required?: boolean;
  unique?: boolean;
  subEntityId?: string;
  subEntitySlug?: string;
  parentDisplayField?: string;
  relatedEntityId?: string;
  relatedEntitySlug?: string;
  default?: string | number | boolean | null;
  relatedDisplayField?: string;
}

export type RecordUpdateListener = (change: {
  tenantId: string; entity: Entity; recordId: string;
  previous: Record<string, unknown>; current: Record<string, unknown>; user: CurrentUser;
}) => unknown;

export type RecordCreateListener = (change: {
  tenantId: string; entity: Entity; recordId: string; current: Record<string, unknown>; user: CurrentUser;
}) => unknown;

export type RecordDeleteListener = (change: {
  tenantId: string; entity: Entity; recordId: string; previous: Record<string, unknown>; user: CurrentUser;
}) => unknown;

@Injectable()
export class DataService {
  private readonly logger = new Logger(DataService.name);
  private readonly updateListeners: RecordUpdateListener[] = [];
  private readonly createListeners: RecordCreateListener[] = [];
  private readonly deleteListeners: RecordDeleteListener[] = [];

  /** Avisa outro modulo quando uma pessoa altera um registro (ex.: pedido do iFood aceito no painel). */
  onRecordUpdated(listener: RecordUpdateListener) {
    this.updateListeners.push(listener);
  }

  /** Avisa outro modulo quando uma pessoa cria um registro (ex.: item do cardapio que vai para o iFood). */
  onRecordCreated(listener: RecordCreateListener) {
    this.createListeners.push(listener);
  }

  /** Avisa outro modulo quando uma pessoa manda um registro para a Lixeira. */
  onRecordDeleted(listener: RecordDeleteListener) {
    this.deleteListeners.push(listener);
  }

  private emitListeners<T>(listeners: Array<(change: T) => unknown>, change: T) {
    for (const listener of listeners) {
      Promise.resolve(listener(change)).catch((err) => this.logger.error(`Erro no ouvinte de alteracao: ${(err as Error).message}`));
    }
  }

  constructor(
    private prisma: PrismaService,
    private entityService: EntityService,
    private materializer: ComputedFieldMaterializerService,
    private notificationService: NotificationService,
    private customRoleService: CustomRoleService,
    private auditService: AuditService,
    private computedFieldsService: ComputedFieldsService,
    private queryService: EntityDataQueryService,
    @InjectQueue('automation-execution') private automationQueue: Queue,
    private tenantPlan: TenantPlanService,
    @Optional() @Inject(WebhookService) private webhookService?: WebhookService,
    @Optional() @Inject(ActionChainService) private actionChainService?: ActionChainService,
    @Optional() @Inject(EntityAutomationService) private entityAutomationService?: EntityAutomationService,
  ) {}

  /**
   * Dispara webhooks e action chains para eventos de dados
   */
  private async triggerAutomations(
    event: 'created' | 'updated' | 'deleted' | 'status-changed',
    tenantId: string,
    entity: { id: string; slug: string; name: string },
    record: Record<string, unknown>,
    user: CurrentUser,
    previousRecord?: Record<string, unknown>,
  ): Promise<void> {
    const context = {
      event,
      recordId: record.id as string,
      record,
      previousRecord,
      user: { id: user.id, name: user.name, email: user.email },
      entity: { id: entity.id, slug: entity.slug, name: entity.name },
    };

    // Disparar webhooks (legado) - ainda síncrono pois são fire-and-forget
    if (this.webhookService) {
      this.webhookService.triggerWebhooks(tenantId, context).catch((err) => {
        this.logger.error(`Erro ao disparar webhooks: ${err.message}`);
      });
    }

    // Disparar action chains (legado) - ainda síncrono pois são fire-and-forget
    if (this.actionChainService) {
      this.actionChainService.triggerByEvent(tenantId, event, {
        recordId: record.id as string,
        record,
        user: context.user,
        entity: context.entity,
      }).catch((err) => {
        this.logger.error(`Erro ao disparar action chains: ${err.message}`);
      });
    }

    // Buscar automações que devem ser disparadas
    // NOVO: Adicionar à fila ao invés de executar diretamente
    try {
      // Buscar automações ativas para este evento
      // Alteracao pode disparar "ao alterar", "quando o campo X mudar (para Y)" e "quando a situacao mudar";
      // quem decide e o matchesTrigger (olha o campo, de/para e se o valor mudou de fato).
      const triggers: AutomationTrigger[] = event === 'created' ? [AutomationTrigger.ON_CREATE]
        : event === 'deleted' ? [AutomationTrigger.ON_DELETE]
          : [AutomationTrigger.ON_UPDATE, AutomationTrigger.ON_FIELD_CHANGE, AutomationTrigger.ON_STATUS_CHANGE];
      const candidates = await this.prisma.entityAutomation.findMany({
        where: { entityId: entity.id, tenantId, isActive: true, trigger: { in: triggers } },
        select: { id: true, name: true, trigger: true, triggerConfig: true },
      });
      const automations = candidates.filter((automation) =>
        !this.entityAutomationService
        || this.entityAutomationService.matchesTrigger(automation, event, {
          event, recordId: record.id as string, record, previousRecord,
        }),
      );

      if (automations.length > 0) {
        this.logger.log(
          `[Automations] Enfileirando ${automations.length} automation(s) para ${event} em ${entity.slug} (record: ${record.id})`
        );

        // Adicionar cada automation à fila
        for (const automation of automations) {
          await this.automationQueue.add({
            automationId: automation.id,
            recordId: record.id as string,
            trigger: event,
            userId: user.id,
            tenantId,
            entitySlug: entity.slug,
            metadata: {
              automationName: automation.name,
              previousRecord,
            },
          }, {
            attempts: 3, // Retry até 3x
            backoff: {
              type: 'exponential',
              delay: 2000, // 2s, 4s, 8s
            },
            removeOnComplete: 100, // Manter últimos 100 jobs completados
            removeOnFail: 500, // Manter últimos 500 erros para debug
          });
        }

        this.logger.log(
          `[Automations] ${automations.length} automation(s) enfileirada(s) com sucesso`
        );
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : undefined;
      this.logger.error(
        `[Automations] Erro ao enfileirar automations: ${errorMessage}`,
        errorStack
      );
      // Não lançar erro para não bloquear a operação principal
    }
  }

  /**
   * Verifica se usuario tem permissao para acao na entidade
   * Lanca ForbiddenException se nao tiver
   */
  private async checkEntityPermission(
    user: { id: string; tenantId: string },
    entitySlug: string,
    action: 'canCreate' | 'canRead' | 'canUpdate' | 'canDelete',
  ): Promise<void> {
    const hasPermission = await this.customRoleService.hasEntityPermission(user.id, entitySlug, action, user.tenantId);
    if (!hasPermission) {
      const actionLabels = {
        canCreate: 'criar registros em',
        canRead: 'visualizar',
        canUpdate: 'editar registros em',
        canDelete: 'excluir registros em',
      };
      throw new ForbiddenException(
        `Voce nao tem permissao para ${actionLabels[action]} "${entitySlug}"`,
      );
    }
  }

  async create(entitySlug: string, dto: CreateDataDto, currentUser: CurrentUser) {
    // Verificar permissao de criacao na entidade
    await this.checkEntityPermission(currentUser, entitySlug, 'canCreate');

    const targetTenantId = getEffectiveTenantId(currentUser);

    // Buscar entidade (cached)
    const entity = await this.queryService.getEntityCached(entitySlug, currentUser, targetTenantId);

    if (dto.id !== undefined && !/^[A-Za-z0-9_-]{8,64}$/.test(String(dto.id))) {
      throw new BadRequestException('Identificador de registro invalido');
    }
    if (dto.id) {
      const existing = await this.prisma.entityData.findUnique({ where: { id: dto.id } });
      if (existing) {
        if (existing.tenantId !== targetTenantId || existing.entityId !== entity.id || existing.createdById !== currentUser.id) {
          throw new ConflictException('Identificador de registro ja utilizado');
        }
        return existing;
      }
    }

    // Field-level permissions: campo somente leitura nao recebe valor na criacao.
    const fieldPerms = await this.customRoleService.getFieldPermissions(currentUser.id, entitySlug, currentUser.tenantId);
    const readOnly = readOnlyFieldSlugs(fieldPerms);
    const entityFields = (entity.fields as unknown) as EntityField[];
    const sent = { ...((dto.data as Record<string, unknown>) || {}) };
    for (const key of Object.keys(sent)) {
      if (readOnly.has(key)) {
        // O formulario manda os valores padrao: o proprio padrao nao conta como edicao
        const field = entityFields.find((f) => f.slug === key);
        if (field && isDefaultValue(field, sent[key])) { delete sent[key]; continue; }
        throw new ForbiddenException(`Sem permissao para editar o campo: ${key}`);
      }
    }
    // Valor padrao da tabela no que veio vazio (inclusive campo que o cargo nao edita)
    for (const field of entityFields) {
      if (hasDefault(field) && (sent[field.slug] === undefined || sent[field.slug] === null || sent[field.slug] === '')) {
        sent[field.slug] = resolveDefault(field.default);
      }
    }

    // Portal do cliente: o registro novo fica preso ao cliente da pessoa
    const bound = await this.bindToClient(currentUser, entity, sent, dto.parentRecordId, true);

    // Processar campos calculados (formula, rollup, timer, sla-status)
    const fields = (entity.fields as unknown) as EntityField[];
    const settings = entity.settings as EntitySettings;
    const inputData = bound.data;
    const dataWithComputedFields = await this.computedFieldsService.processComputedFields(
      inputData,
      fields,
      entity.id,
      targetTenantId,
      undefined, // recordId ainda nao existe no create
      undefined, // previousData
      settings,
    );

    // Em andamento (formulario salvo aos poucos): nao cobra obrigatorio e nao avisa ninguem
    // ate concluir (ver update)
    const draft = isDraftData(dataWithComputedFields);

    // Validar dados (apos aplicar Custom API e campos calculados)
    const errors = this.entityService.validateData(fields, dataWithComputedFields, { draft });
    if (errors.length > 0) {
      throw new BadRequestException(errors);
    }

    // Validar campos unicos
    await this.validateUniqueFields(fields, dataWithComputedFields, entity.id, targetTenantId);
    await this.tenantPlan.assertCanAddRecords(targetTenantId);

    const record = await this.prisma.entityData.create({
      data: {
        ...(dto.id ? { id: dto.id } : {}),
        tenantId: targetTenantId,
        entityId: entity.id,
        data: dataWithComputedFields as Prisma.InputJsonValue,
        parentRecordId: bound.parentRecordId || null,
        createdById: currentUser.id,
        updatedById: currentUser.id,
      },
    });

    // Materializar computed fields (async, não bloqueia)
    this.materializer.materialize(entity as any, record).catch((err) => {
      this.logger.error(`Erro ao materializar computed fields: ${err.message}`);
    });

    // Enviar notificacao para o tenant
    const titleField = settings?.titleField || 'nome';
    const recordName = titleText((dataWithComputedFields as Record<string, unknown>)[titleField]) || record.id;

    if (!draft) {
      this.notificationService.notifyRecordCreated(
        targetTenantId,
        entity.name,
        recordName,
        currentUser.name,
        entitySlug,
        dataWithComputedFields as Record<string, unknown>,
        { actorId: currentUser.id, creatorId: currentUser.id },
      ).catch((err) => this.logger.error('Failed to send notification', err));
    }

    this.auditService.log(currentUser, {
      action: 'create', resource: 'entity_data', resourceId: record.id,
      newData: dataWithComputedFields as Record<string, unknown>,
      metadata: { entitySlug, entityId: entity.id },
    }).catch(() => {});

    // Real-time: a sala e da empresa inteira, entao vai so o id. Cada cliente busca de
    // novo e recebe o que o proprio cargo pode ver.
    this.notificationService.emitDataChanged(targetTenantId, {
      operation: 'created',
      entitySlug,
      recordId: record.id,
      userId: currentUser.id,
      originSocketId: currentUser.originSocketId ?? null,
    });

    // Disparar webhooks e action chains (em andamento: so quando concluir)
    if (!draft) {
      this.triggerAutomations(
        'created',
        targetTenantId,
        { id: entity.id, slug: entitySlug, name: entity.name },
        { id: record.id, ...dataWithComputedFields },
        currentUser,
      );

      this.emitListeners(this.createListeners, {
        tenantId: targetTenantId, entity: entity as Entity, recordId: record.id, current: dataWithComputedFields as Record<string, unknown>, user: currentUser,
      });
    }

    return { ...record, data: omitFields(record.data, hiddenFieldSlugs(fieldPerms)) };
  }

  async findAll(
    entitySlug: string,
    query: QueryDataDto,
    currentUser: CurrentUser,
  ) {
    // Verificar permissao de leitura na entidade
    await this.checkEntityPermission(currentUser, entitySlug, 'canRead');

    // Campo oculto para o cargo nao ordena (senao daria para deduzir o valor). Filtro e
    // busca por campo oculto ja sao barrados no buildWhere.
    const hiddenForRole = hiddenFieldSlugs(await this.customRoleService.getFieldPermissions(currentUser.id, entitySlug, currentUser.tenantId));
    if (query.sortBy && hiddenForRole.has(query.sortBy)) query = { ...query, sortBy: 'createdAt' };

    // Parse parameters
    const isDashboardAll = query.all === 'true';
    const page = isDashboardAll ? 1 : (parseInt(String(query.page || '1'), 10) || 1);
    const dashboardLimit = DASHBOARD_MAX_LIMIT > 0 ? DASHBOARD_MAX_LIMIT : undefined; // 0 = sem limite
    const rawLimit = isDashboardAll
      ? (dashboardLimit ?? 999999999)
      : Math.max(1, parseInt(String(query.limit || DEFAULT_LIMIT), 10) || DEFAULT_LIMIT);
    const limit = query._skipMaxLimit ? rawLimit : (isDashboardAll ? (dashboardLimit ?? 999999999) : Math.min(MAX_LIMIT, rawLimit));
    const { search, sortBy = 'createdAt', sortOrder = 'desc', parentRecordId, includeChildren, hasChildrenIn, cursor, fields } = query;

    // Parse recordIds se fornecidos
    let parsedRecordIds: string[] | undefined;
    if (query.recordIds) {
      try {
        const ids = JSON.parse(query.recordIds) as string[];
        if (Array.isArray(ids) && ids.length > 0) {
          parsedRecordIds = ids;
        }
      } catch { /* ignore parse error */ }
    }

    // Parse dashboardFilters se fornecidos
    let dashboardFilterOptions: { filters?: string; dateStart?: string; dateEnd?: string } | undefined;
    if (query.dashboardFilters || query.dateStart || query.dateEnd) {
      dashboardFilterOptions = { filters: query.dashboardFilters, dateStart: query.dateStart, dateEnd: query.dateEnd };
    }

    // Construir WHERE via servico centralizado
    const { where, entity, effectiveTenantId } = await this.queryService.buildWhere({
      entitySlug,
      user: currentUser,
      parentRecordId,
      includeChildren: includeChildren === 'true',
      filters: query.filters,
      search,
      recordIds: parsedRecordIds,
      hasChildrenIn,
      dashboardFilters: dashboardFilterOptions,
      // Lista mostra os em andamento (com etiqueta); painel que puxa tudo para contar, nao
      includeDrafts: query.includeDrafts === 'true' || !isDashboardAll,
    });

    // =========================================================================
    // CURSOR-BASED PAGINATION (mais eficiente para listas grandes)
    // =========================================================================
    const useCursor = !!cursor;
    let cursorClause: { id: string } | undefined;
    let skipClause: number | undefined;

    if (useCursor) {
      const decodedCursor = decodeCursor(cursor);
      if (decodedCursor) {
        cursorClause = { id: decodedCursor.id };
        skipClause = 1; // Pula o item do cursor
      }
    } else {
      // Offset pagination tradicional
      skipClause = (page - 1) * limit;
    }

    // =========================================================================
    // ARCHIVED DATA: construir where equivalente para ArchivedEntityData
    // =========================================================================
    const archivedWhere = this.queryService.buildArchivedWhere(where);

    // =========================================================================
    // ORDENACAO E QUERIES
    // =========================================================================
    const TOP_LEVEL_SORT_FIELDS = new Set(['createdAt', 'updatedAt', 'id', 'parentRecordId']);
    const isParentDisplaySort = sortBy === '_parentDisplay';
    // Detectar se o sortBy e um campo sub-entity (ordenar por contagem de filhos)
    const entityFields = (entity.fields as unknown) as EntityField[];
    const sortSubEntityField = entityFields.find(f => f.slug === sortBy && f.type === 'sub-entity' && f.subEntityId);
    const isSubEntitySort = !!sortSubEntityField;
    const isJsonFieldSort = !isParentDisplaySort && !isSubEntitySort && !TOP_LEVEL_SORT_FIELDS.has(sortBy);

    // Include padrao para relacionamentos
    const includeClause = {
      tenant: {
        select: { id: true, name: true, slug: true },
      },
      createdBy: {
        select: { id: true, name: true, email: true },
      },
      updatedBy: {
        select: { id: true, name: true, email: true },
      },
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let data: any[];
    let total: number;
    let hasNextPage: boolean;
    let hasPreviousPage: boolean;

    if (isParentDisplaySort && !useCursor) {
      // Ordenacao por campo de display do pai: buscar IDs + parentRecordId, resolver displays, ordenar em memoria
      const [activeItems, archivedItems, activeCount, archivedCount] = await Promise.all([
        this.prisma.entityData.findMany({
          where,
          select: { id: true, parentRecordId: true },
        }),
        this.prisma.archivedEntityData.findMany({
          where: archivedWhere,
          select: { id: true, parentRecordId: true },
        }),
        this.prisma.entityData.count({ where }),
        this.prisma.archivedEntityData.count({ where: archivedWhere }),
      ]);

      const allItems: Array<{ id: string; parentRecordId: string | null; _isArchived?: boolean }> = [
        ...activeItems,
        ...archivedItems.map(r => ({ ...r, _isArchived: true })),
      ];

      // Buscar registros pai para resolver o display
      const parentIds = [...new Set(allItems.map(r => r.parentRecordId).filter(Boolean))] as string[];
      const parentDisplayMap = new Map<string, string>();

      if (parentIds.length > 0) {
        const parentRecords = await this.prisma.entityData.findMany({
          where: { id: { in: parentIds } },
          select: { id: true, data: true },
        });

        // Descobrir parentDisplayField
        const parentEntitiesForSort = await this.prisma.entity.findMany({
          where: { tenantId: effectiveTenantId },
          select: { fields: true, settings: true },
        });

        let displayField: string | undefined;
        for (const pe of parentEntitiesForSort) {
          const peFields = (pe.fields as unknown) as EntityField[];
          const subField = peFields?.find(f => f.type === 'sub-entity' && f.subEntityId === entity.id);
          if (subField?.parentDisplayField) {
            displayField = subField.parentDisplayField;
            break;
          }
        }
        if (!displayField) {
          for (const pe of parentEntitiesForSort) {
            const peSettings = pe.settings as EntitySettings;
            if (peSettings?.titleField) {
              displayField = peSettings.titleField;
              break;
            }
          }
        }

        for (const pr of parentRecords) {
          const prData = pr.data as Record<string, unknown>;
          parentDisplayMap.set(pr.id, displayField ? String(prData[displayField] || pr.id) : pr.id);
        }
      }

      // Ordenar em memoria pelo display do pai
      allItems.sort((a, b) => {
        const aVal = a.parentRecordId ? parentDisplayMap.get(a.parentRecordId) : null;
        const bVal = b.parentRecordId ? parentDisplayMap.get(b.parentRecordId) : null;
        if (aVal == null && bVal == null) return 0;
        if (aVal == null) return 1;
        if (bVal == null) return -1;
        const comp = aVal.localeCompare(bVal, undefined, { numeric: true, sensitivity: 'base' });
        return sortOrder === 'desc' ? -comp : comp;
      });

      // Paginar
      const offset = skipClause || (page - 1) * limit;
      const paginatedIds = allItems.slice(offset, offset + limit);
      const activeIds = paginatedIds.filter(r => !r._isArchived).map(r => r.id);
      const archivedIds = paginatedIds.filter(r => r._isArchived).map(r => r.id);

      // Buscar registros completos de ambas tabelas
      const [fullActive, fullArchived] = await Promise.all([
        activeIds.length > 0
          ? this.prisma.entityData.findMany({
              where: { id: { in: activeIds } },
              include: includeClause,
            })
          : [],
        this.fetchArchivedRecordsFull(archivedIds),
      ]);

      const allFull = [...fullActive, ...fullArchived];
      const idOrder = new Map(paginatedIds.map((r, i) => [r.id, i]));
      data = allFull.sort((a, b) => (idOrder.get(a.id as string) ?? 0) - (idOrder.get(b.id as string) ?? 0));
      total = activeCount + archivedCount;
      hasNextPage = offset + limit < total;
      hasPreviousPage = page > 1;
    } else if (isSubEntitySort && !useCursor) {
      // Ordenacao por contagem de filhos (sub-entity): contar filhos, ordenar em memoria, paginar
      const [activeIds, archivedIds2, activeCount, archivedCount, childCounts] = await Promise.all([
        this.prisma.entityData.findMany({
          where,
          select: { id: true },
        }),
        this.prisma.archivedEntityData.findMany({
          where: archivedWhere,
          select: { id: true },
        }),
        this.prisma.entityData.count({ where }),
        this.prisma.archivedEntityData.count({ where: archivedWhere }),
        // Buscar TODAS as contagens de filhos da sub-entidade (sem IN clause)
        this.prisma.entityData.groupBy({
          by: ['parentRecordId'],
          where: {
            entityId: sortSubEntityField.subEntityId!,
            parentRecordId: { not: null },
            deletedAt: null, // nao contar filhos soft-deletados
          },
          _count: { id: true },
        }),
      ]);

      const allIds: Array<{ id: string; _isArchived?: boolean }> = [
        ...activeIds,
        ...archivedIds2.map(r => ({ ...r, _isArchived: true })),
      ];

      const countMap = new Map<string, number>();
      for (const c of childCounts) {
        if (c.parentRecordId) {
          countMap.set(c.parentRecordId, c._count.id);
        }
      }

      // Ordenar por contagem de filhos
      allIds.sort((a, b) => {
        const aCount = countMap.get(a.id) ?? 0;
        const bCount = countMap.get(b.id) ?? 0;
        const comp = aCount - bCount;
        return sortOrder === 'desc' ? -comp : comp;
      });

      // Paginar
      const offset = skipClause || (page - 1) * limit;
      const paginatedItems = allIds.slice(offset, offset + limit);
      const activePageIds = paginatedItems.filter(r => !r._isArchived).map(r => r.id);
      const archivedPageIds = paginatedItems.filter(r => r._isArchived).map(r => r.id);

      const [fullActive, fullArchived] = await Promise.all([
        activePageIds.length > 0
          ? this.prisma.entityData.findMany({
              where: { id: { in: activePageIds } },
              include: includeClause,
            })
          : [],
        this.fetchArchivedRecordsFull(archivedPageIds),
      ]);

      const allFull = [...fullActive, ...fullArchived];
      const idOrder = new Map(paginatedItems.map((r, i) => [r.id, i]));
      data = allFull.sort((a, b) => (idOrder.get(a.id as string) ?? 0) - (idOrder.get(b.id as string) ?? 0));
      total = activeCount + archivedCount;
      hasNextPage = offset + limit < total;
      hasPreviousPage = page > 1;
    } else if (isJsonFieldSort && !useCursor) {
      // Ordenacao por campo JSON: o banco devolve so id + valor do campo (nao o registro
      // inteiro); ordena em memoria e busca completos so os da pagina
      const recs = await scopeSql(this.prisma, where, archivedWhere);
      const sortRows = await runStats<{ id: string; v: unknown; arch: boolean }>(this.prisma, Prisma.sql`
        WITH recs AS (${recs}), arch AS (SELECT id FROM "ArchivedEntityData" WHERE "tenantId" = ${where.tenantId as string} AND "entityId" = ${where.entityId as string})
        SELECT r.id, r.data -> ${sortBy}::text AS v, (r.id IN (SELECT id FROM arch)) AS arch FROM recs r`);
      const activeCount = sortRows.filter((r) => !r.arch).length;
      const archivedCount = sortRows.length - activeCount;
      const allItems: Array<{ id: string; data: unknown; _isArchived?: boolean }> = sortRows.map((r) => ({
        id: r.id,
        data: { [sortBy]: r.v },
        ...(r.arch ? { _isArchived: true } : {}),
      }));

      // Ordenar em memoria pelo campo JSON (um comparador so: localeCompare com opcoes
      // recria o comparador a cada comparacao e levava segundos em 29 mil registros)
      const jsonSortCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      allItems.sort((a, b) => {
        const aVal = (a.data as Record<string, unknown>)?.[sortBy];
        const bVal = (b.data as Record<string, unknown>)?.[sortBy];
        if (aVal == null && bVal == null) return 0;
        if (aVal == null) return 1;
        if (bVal == null) return -1;
        const comp = jsonSortCollator.compare(String(aVal), String(bVal));
        return sortOrder === 'desc' ? -comp : comp;
      });

      // Paginar
      const offset = skipClause || (page - 1) * limit;
      const paginatedItems = allItems.slice(offset, offset + limit);
      const activePageIds = paginatedItems.filter(r => !r._isArchived).map(r => r.id);
      const archivedPageIds = paginatedItems.filter(r => r._isArchived).map(r => r.id);

      // Buscar registros completos de ambas tabelas
      const [fullActive, fullArchived] = await Promise.all([
        activePageIds.length > 0
          ? this.prisma.entityData.findMany({
              where: { id: { in: activePageIds } },
              include: includeClause,
            })
          : [],
        this.fetchArchivedRecordsFull(archivedPageIds),
      ]);

      const allFull = [...fullActive, ...fullArchived];
      // Reordenar conforme IDs paginados
      const idOrder = new Map(paginatedItems.map((r, i) => [r.id, i]));
      data = allFull.sort((a, b) => (idOrder.get(a.id as string) ?? 0) - (idOrder.get(b.id as string) ?? 0));
      total = activeCount + archivedCount;
      hasNextPage = offset + limit < total;
      hasPreviousPage = page > 1;
    } else {
      // Ordenacao por campo top-level: usar Prisma orderBy nativo
      // Com merge transparente de dados arquivados via boundary calculation
      const orderBy: Prisma.EntityDataOrderByWithRelationInput[] = [
        { [sortBy]: sortOrder },
      ];
      if (sortBy !== 'id') {
        orderBy.push({ id: sortOrder });
      }

      const archivedOrderBy: Prisma.ArchivedEntityDataOrderByWithRelationInput[] = [
        { [sortBy]: sortOrder } as Prisma.ArchivedEntityDataOrderByWithRelationInput,
      ];
      if (sortBy !== 'id') {
        archivedOrderBy.push({ id: sortOrder } as Prisma.ArchivedEntityDataOrderByWithRelationInput);
      }

      const [activeCount, archivedCount] = await Promise.all([
        this.prisma.entityData.count({ where }),
        this.prisma.archivedEntityData.count({ where: archivedWhere }),
      ]);
      const combinedTotal = activeCount + archivedCount;

      if (useCursor && cursorClause) {
        // Cursor pagination: manter comportamento original (apenas active)
        const findManyArgs: Prisma.EntityDataFindManyArgs = {
          where,
          take: limit + 1,
          orderBy,
          include: includeClause,
          cursor: cursorClause,
          skip: 1,
        };

        const rawData = await this.prisma.entityData.findMany(findManyArgs);
        hasNextPage = rawData.length > limit;
        data = hasNextPage ? rawData.slice(0, limit) : rawData;
        hasPreviousPage = true;
        total = combinedTotal;
      } else {
        // Offset pagination: boundary calculation across active + archived
        const offset = skipClause || (page - 1) * limit;

        // Para createdAt/updatedAt: active records sao mais recentes, archived sao mais antigos
        // DESC: active primeiro, archived depois
        // ASC: archived primeiro, active depois
        // Nota: id e parentRecordId (CUIDs) nao tem ordem temporal garantida,
        // mas a boundary e uma aproximacao aceitavel para paginacao
        const activeFirst = sortOrder === 'desc';
        const firstCount = activeFirst ? activeCount : archivedCount;

        if (offset + limit <= firstCount) {
          // Todos os registros desta pagina vem da primeira tabela
          if (activeFirst) {
            const rawData = await this.prisma.entityData.findMany({
              where, skip: offset, take: limit, orderBy, include: includeClause,
            });
            data = rawData;
          } else {
            const rawArchived = await this.prisma.archivedEntityData.findMany({
              where: archivedWhere, skip: offset, take: limit, orderBy: archivedOrderBy,
            });
            data = await this.fetchArchivedRecordsFull(rawArchived.map(r => r.id));
            // Manter ordem
            const idOrder = new Map(rawArchived.map((r, i) => [r.id, i]));
            data.sort((a: Record<string, unknown>, b: Record<string, unknown>) =>
              (idOrder.get(a.id as string) ?? 0) - (idOrder.get(b.id as string) ?? 0));
          }
        } else if (offset >= firstCount) {
          // Todos os registros vem da segunda tabela
          const secondOffset = offset - firstCount;
          if (activeFirst) {
            // Segunda tabela = archived
            const rawArchived = await this.prisma.archivedEntityData.findMany({
              where: archivedWhere, skip: secondOffset, take: limit, orderBy: archivedOrderBy,
            });
            data = await this.fetchArchivedRecordsFull(rawArchived.map(r => r.id));
            const idOrder = new Map(rawArchived.map((r, i) => [r.id, i]));
            data.sort((a: Record<string, unknown>, b: Record<string, unknown>) =>
              (idOrder.get(a.id as string) ?? 0) - (idOrder.get(b.id as string) ?? 0));
          } else {
            // Segunda tabela = active
            const rawData = await this.prisma.entityData.findMany({
              where, skip: secondOffset, take: limit, orderBy, include: includeClause,
            });
            data = rawData;
          }
        } else {
          // Boundary: precisa de registros de ambas tabelas
          const firstTake = firstCount - offset;
          const secondTake = limit - firstTake;

          if (activeFirst) {
            const [activeData, rawArchived] = await Promise.all([
              this.prisma.entityData.findMany({
                where, skip: offset, take: firstTake, orderBy, include: includeClause,
              }),
              this.prisma.archivedEntityData.findMany({
                where: archivedWhere, skip: 0, take: secondTake, orderBy: archivedOrderBy,
              }),
            ]);
            const archivedData = await this.fetchArchivedRecordsFull(rawArchived.map(r => r.id));
            const idOrder = new Map(rawArchived.map((r, i) => [r.id, i]));
            archivedData.sort((a, b) =>
              (idOrder.get(a.id as string) ?? 0) - (idOrder.get(b.id as string) ?? 0));
            data = [...activeData, ...archivedData];
          } else {
            const [rawArchived, activeData] = await Promise.all([
              this.prisma.archivedEntityData.findMany({
                where: archivedWhere, skip: offset, take: firstTake, orderBy: archivedOrderBy,
              }),
              this.prisma.entityData.findMany({
                where, skip: 0, take: secondTake, orderBy, include: includeClause,
              }),
            ]);
            const archivedData = await this.fetchArchivedRecordsFull(rawArchived.map(r => r.id));
            const idOrder = new Map(rawArchived.map((r, i) => [r.id, i]));
            archivedData.sort((a, b) =>
              (idOrder.get(a.id as string) ?? 0) - (idOrder.get(b.id as string) ?? 0));
            data = [...archivedData, ...activeData];
          }
        }

        hasNextPage = offset + limit < combinedTotal;
        hasPreviousPage = page > 1;
        total = combinedTotal;
      }
    }

    // =========================================================================
    // CONTAGEM DINAMICA DE FILHOS (sub-entidades)
    // =========================================================================
    let enrichedData: Array<Record<string, unknown>> = data;
    let parentEntityName: string | undefined;
    let parentEntitySlug: string | undefined;

    if (!parentRecordId && data.length > 0) {
      const entityFields = (entity.fields as unknown) as EntityField[];
      const subEntityFields = entityFields.filter(f => f.type === 'sub-entity' && f.subEntityId);

      if (subEntityFields.length > 0) {
        const recordIds = data.map(r => r.id);
        const childCountsMap = new Map<string, Record<string, number>>();

        for (const subField of subEntityFields) {
          // Contar filhos em ambas tabelas (active + archived)
          const [activeCounts, archivedCounts] = await Promise.all([
            this.prisma.entityData.groupBy({
              by: ['parentRecordId'],
              where: {
                entityId: subField.subEntityId!,
                parentRecordId: { in: recordIds },
                deletedAt: null, // badge "N filhos" nao conta soft-deletados
              },
              _count: { id: true },
            }),
            this.prisma.archivedEntityData.groupBy({
              by: ['parentRecordId'],
              where: {
                entityId: subField.subEntityId!,
                parentRecordId: { in: recordIds },
              },
              _count: { id: true },
            }),
          ]);

          for (const c of [...activeCounts, ...archivedCounts]) {
            if (!c.parentRecordId) continue;
            const existing = childCountsMap.get(c.parentRecordId) || {};
            existing[subField.slug] = (existing[subField.slug] || 0) + c._count.id;
            childCountsMap.set(c.parentRecordId, existing);
          }
        }

        enrichedData = data.map(record => ({
          ...record,
          _childCounts: childCountsMap.get(record.id) || {},
        }));
      }
    }

    // =========================================================================
    // ENRIQUECER SUB-REGISTROS COM INFO DO PAI
    // =========================================================================
    if (includeChildren === 'true' && data.length > 0) {
      const parentIds = [...new Set(data.map(r => r.parentRecordId).filter(Boolean))] as string[];

      if (parentIds.length > 0) {
        // Buscar registros pai para exibir campo de display
        const parentRecordsData = await this.prisma.entityData.findMany({
          where: { id: { in: parentIds } },
          select: { id: true, data: true },
        });

        // Descobrir o parentDisplayField das entidades pai
        // Encontrar entidades que tem sub-entity apontando para esta
        const parentEntities = await this.prisma.entity.findMany({
          where: { tenantId: effectiveTenantId },
          select: { id: true, name: true, slug: true, fields: true, settings: true },
        });

        let parentDisplayField: string | undefined;

        for (const pe of parentEntities) {
          const peFields = (pe.fields as unknown) as EntityField[];
          const subField = peFields?.find(
            f => f.type === 'sub-entity' && f.subEntityId === entity.id,
          );
          if (subField) {
            parentEntityName = pe.name;
            parentEntitySlug = pe.slug;
            if (subField.parentDisplayField) {
              parentDisplayField = subField.parentDisplayField;
            }
            break;
          }
        }

        // Fallback: usar titleField do settings da entidade pai
        if (!parentDisplayField) {
          for (const pe of parentEntities) {
            const peSettings = pe.settings as EntitySettings;
            if (peSettings?.titleField) {
              parentDisplayField = peSettings.titleField;
              break;
            }
          }
        }

        const parentMap = new Map<string, string>();
        for (const pr of parentRecordsData) {
          const prData = pr.data as Record<string, unknown>;
          const displayValue = parentDisplayField
            ? String(prData[parentDisplayField] || pr.id)
            : pr.id;
          parentMap.set(pr.id, displayValue);
        }

        enrichedData = (enrichedData.length > 0 ? enrichedData : data).map(record => ({
          ...record,
          _parentDisplay: record.parentRecordId
            ? parentMap.get(record.parentRecordId as string) || null
            : null,
          _parentEntityName: parentEntityName || null,
          _parentEntitySlug: parentEntitySlug || null,
        }));
      }
    }

    // =========================================================================
    // RESOLVER DISPLAY VALUES DE CAMPOS RELATION
    // =========================================================================
    if (enrichedData.length > 0) {
      const allEntityFields = (entity.fields as unknown) as EntityField[];
      const relationFields = allEntityFields.filter(f => f.type === 'relation' && f.relatedEntitySlug);

      if (relationFields.length > 0) {
        // Coletar todos os IDs de relacao por campo
        const idsByField = new Map<string, Set<string>>();
        for (const rf of relationFields) {
          const ids = new Set<string>();
          for (const record of enrichedData) {
            const recordData = (record as Record<string, unknown>).data as Record<string, unknown>;
            const val = recordData?.[rf.slug];
            if (val && typeof val === 'string') ids.add(val);
          }
          if (ids.size > 0) idsByField.set(rf.slug, ids);
        }

        // Batch-fetch registros relacionados
        const allRelationIds = [...new Set([...idsByField.values()].flatMap(s => [...s]))];
        if (allRelationIds.length > 0) {
          const relatedRecords = await this.prisma.entityData.findMany({
            where: { id: { in: allRelationIds } },
            select: { id: true, data: true, entityId: true },
          });
          const relatedMap = new Map(relatedRecords.map(r => [r.id, r]));

          // Construir mapa de displayField por campo relacao
          const displayFieldBySlug = new Map<string, string>();
          for (const rf of relationFields) {
            if (rf.relatedDisplayField) {
              displayFieldBySlug.set(rf.slug, rf.relatedDisplayField);
            } else {
              // Fallback: buscar entidade relacionada e pegar primeiro campo texto
              const relEntity = await this.prisma.entity.findFirst({
                where: { slug: rf.relatedEntitySlug, tenantId: effectiveTenantId },
                select: { fields: true },
              });
              if (relEntity) {
                const relFields = (relEntity.fields as unknown) as EntityField[];
                const firstTextField = relFields?.find(f => ['text', 'email'].includes(f.type));
                if (firstTextField) displayFieldBySlug.set(rf.slug, firstTextField.slug);
              }
            }
          }

          // Enriquecer registros substituindo IDs por { value, label }
          enrichedData = enrichedData.map(record => {
            const recordData = { ...((record as Record<string, unknown>).data as Record<string, unknown>) };
            let changed = false;

            for (const rf of relationFields) {
              const val = recordData[rf.slug];
              if (val && typeof val === 'string') {
                const related = relatedMap.get(val);
                if (related) {
                  const relData = related.data as Record<string, unknown>;
                  const displayField = displayFieldBySlug.get(rf.slug);
                  const label = displayField ? String(relData?.[displayField] || val) : val;
                  recordData[rf.slug] = { value: val, label };
                  changed = true;
                }
              }
            }

            return changed ? { ...record, data: recordData } : record;
          });
        }
      }
    }

    // Gerar cursores para navegacao
    let nextCursor: string | undefined;
    let previousCursor: string | undefined;

    if (data.length > 0) {
      const lastItem = data[data.length - 1];
      const firstItem = data[0];

      if (hasNextPage) {
        nextCursor = encodeCursor({
          id: lastItem.id,
          sortField: sortBy,
          sortValue: (lastItem as Record<string, unknown>)[sortBy] as string,
        });
      }

      if (hasPreviousPage && useCursor) {
        previousCursor = encodeCursor({
          id: firstItem.id,
          sortField: sortBy,
          sortValue: (firstItem as Record<string, unknown>)[sortBy] as string,
        });
      }
    }

    // =========================================================================
    // FIELD-LEVEL PERMISSIONS: filtrar campos que o usuario nao pode ver
    // =========================================================================
    const fieldPerms = await this.customRoleService.getFieldPermissions(currentUser.id, entitySlug, currentUser.tenantId);
    let visibleFields: string[] | undefined;
    let editableFields: string[] | undefined;

    if (fieldPerms && fieldPerms.length > 0) {
      const hidden = hiddenFieldSlugs(fieldPerms);
      const readOnly = readOnlyFieldSlugs(fieldPerms);
      const allSlugs = ((entity.fields as unknown) as Array<{ slug: string }>).map(f => f.slug);
      visibleFields = allSlugs.filter(slug => !hidden.has(slug));
      editableFields = allSlugs.filter(slug => !readOnly.has(slug));

      enrichedData = enrichedData.map(record => {
        const recordData = (record as Record<string, unknown>).data as Record<string, unknown>;
        if (!recordData) return record;
        return { ...record, data: omitFields(recordData, hidden) };
      });
    }

    // =========================================================================
    // FORMATACAO: adicionar _formatted com valores formatados para display
    // =========================================================================
    enrichedData = enrichedData.map(record => {
      const recordData = (record as Record<string, unknown>).data as Record<string, unknown>;
      return {
        ...record,
        _formatted: formatRecordData(recordData, entityFields, {
          visibleFields: visibleFields,
        }),
      };
    });

    return {
      data: enrichedData,
      meta: createPaginationMeta(total, page, limit, {
        hasNextPage,
        hasPreviousPage,
        nextCursor,
        previousCursor,
      }),
      entity: {
        id: entity.id,
        name: entity.name,
        namePlural: entity.namePlural,
        slug: entity.slug,
        fields: entity.fields,
        settings: entity.settings,
        ...(parentEntitySlug ? {
          _parentEntity: { name: parentEntityName, slug: parentEntitySlug },
        } : {}),
      },
      ...(visibleFields ? { visibleFields, editableFields } : {}),
    };
  }

  /**
   * Lista dados arquivados de uma entidade com paginacao simples.
   */
  async findAllArchived(
    entitySlug: string,
    query: QueryDataDto,
    currentUser: CurrentUser,
  ) {
    await this.checkEntityPermission(currentUser, entitySlug, 'canRead');

    const page = parseInt(String(query.page || '1'), 10) || 1;
    const rawArchivedLimit = Math.max(1, parseInt(String(query.limit || DEFAULT_LIMIT), 10) || DEFAULT_LIMIT);
    const limit = query._skipMaxLimit ? rawArchivedLimit : Math.min(MAX_LIMIT, rawArchivedLimit);
    const { search, sortBy = 'createdAt', sortOrder = 'desc' } = query;

    const effectiveTenantId = getEffectiveTenantId(currentUser);
    const { where: activeWhere, entity } = await this.queryService.buildWhere({ entitySlug, user: currentUser });

    // Mesmo pipeline da lista ativa: escopo, filtro global e filtro de dados do cargo.
    const where = this.queryService.buildArchivedWhere(activeWhere);
    where.tenantId = effectiveTenantId;

    // Busca textual simples no JSON
    if (search) {
      const settings = entity.settings as EntitySettings;
      const searchFields = settings?.searchFields || [];
      if (searchFields.length > 0) {
        const searchVariants = [search];
        if (search !== search.toUpperCase()) searchVariants.push(search.toUpperCase());
        if (search !== search.toLowerCase()) searchVariants.push(search.toLowerCase());
        where.OR = searchFields.flatMap((field: string) =>
          searchVariants.map(term => ({
            data: { path: [field], string_contains: term },
          }))
        );
      }
    }

    const TOP_LEVEL_SORT_FIELDS = new Set(['createdAt', 'updatedAt', 'id', 'archivedAt']);
    const isTopLevel = TOP_LEVEL_SORT_FIELDS.has(sortBy);

    let data: Array<Record<string, unknown>>;
    let total: number;

    if (isTopLevel) {
      const [rawData, totalCount] = await Promise.all([
        this.prisma.archivedEntityData.findMany({
          where,
          take: limit,
          skip: (page - 1) * limit,
          orderBy: { [sortBy]: sortOrder },
        }),
        this.prisma.archivedEntityData.count({ where }),
      ]);
      data = rawData.map(r => ({ ...r, _isArchived: true }));
      total = totalCount;
    } else {
      // JSON field sort: fetch all, sort in memory, paginate
      const [allItems, totalCount] = await Promise.all([
        this.prisma.archivedEntityData.findMany({
          where,
          select: { id: true, data: true },
        }),
        this.prisma.archivedEntityData.count({ where }),
      ]);

      allItems.sort((a, b) => {
        const aVal = (a.data as Record<string, unknown>)?.[sortBy];
        const bVal = (b.data as Record<string, unknown>)?.[sortBy];
        if (aVal == null && bVal == null) return 0;
        if (aVal == null) return 1;
        if (bVal == null) return -1;
        const comp = String(aVal).localeCompare(String(bVal), undefined, { numeric: true, sensitivity: 'base' });
        return sortOrder === 'desc' ? -comp : comp;
      });

      const offset = (page - 1) * limit;
      const paginatedIds = allItems.slice(offset, offset + limit).map(r => r.id);

      const fullRecords = paginatedIds.length > 0
        ? await this.prisma.archivedEntityData.findMany({
            where: { id: { in: paginatedIds } },
          })
        : [];

      const idOrder = new Map(paginatedIds.map((id, i) => [id, i]));
      data = fullRecords
        .sort((a, b) => (idOrder.get(a.id) ?? 0) - (idOrder.get(b.id) ?? 0))
        .map(r => ({ ...r, _isArchived: true }));
      total = totalCount;
    }

    const archivedHidden = hiddenFieldSlugs(
      await this.customRoleService.getFieldPermissions(currentUser.id, entitySlug, currentUser.tenantId),
    );
    data = data.map(r => ({ ...r, data: omitFields(r.data, archivedHidden) }));

    // Adicionar _formatted
    const archivedFields = (entity.fields as unknown) as Array<{ slug: string; type: string }>;
    const formattedData = data.map(record => ({
      ...record,
      _formatted: formatRecordData(record.data as Record<string, unknown>, archivedFields),
    }));

    return {
      data: formattedData,
      meta: createPaginationMeta(total, page, limit, {
        hasNextPage: page * limit < total,
        hasPreviousPage: page > 1,
      }),
      entity: {
        id: entity.id,
        name: entity.name,
        namePlural: entity.namePlural,
        slug: entity.slug,
        fields: entity.fields,
        settings: entity.settings,
      },
    };
  }

  async findOne(entitySlug: string, id: string, currentUser: CurrentUser, tenantId?: string) {
    // Verificar permissao de leitura na entidade
    await this.checkEntityPermission(currentUser, entitySlug, 'canRead');

    const effectiveTenantId = getEffectiveTenantId(currentUser, tenantId);
    const entity = await this.queryService.getEntityCached(entitySlug, currentUser, effectiveTenantId);

    const whereClause: Prisma.EntityDataWhereInput = {
      id,
      entityId: entity.id,
      deletedAt: null, // registro soft-deletado nao deve abrir como ativo
    };

    whereClause.tenantId = currentUser.tenantId;

    let record = await this.prisma.entityData.findFirst({
      where: whereClause,
      include: {
        tenant: {
          select: { id: true, name: true, slug: true },
        },
        createdBy: {
          select: { id: true, name: true, email: true },
        },
        updatedBy: {
          select: { id: true, name: true, email: true },
        },
      },
    });

    // Fallback: buscar em ArchivedEntityData se nao encontrado
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let recordResult: any = record;
    if (!record) {
      const archivedWhereClause: Prisma.ArchivedEntityDataWhereInput = {
        id,
        entityId: entity.id,
      };
      archivedWhereClause.tenantId = currentUser.tenantId;

      const archivedRecord = await this.prisma.archivedEntityData.findFirst({
        where: archivedWhereClause,
      });

      if (!archivedRecord) {
        throw new NotFoundException('Registro nao encontrado');
      }

      // Enriquecer com info de user/tenant manualmente
      const [users, tenantInfo] = await Promise.all([
        this.prisma.user.findMany({
          where: { id: { in: [archivedRecord.createdById, archivedRecord.updatedById].filter(Boolean) as string[] } },
          select: { id: true, name: true, email: true },
        }),
        this.prisma.tenant.findFirst({
          where: { id: archivedRecord.tenantId },
          select: { id: true, name: true, slug: true },
        }),
      ]);
      const userMap = new Map(users.map(u => [u.id, u]));

      recordResult = {
        ...archivedRecord,
        _isArchived: true,
        tenant: tenantInfo,
        createdBy: archivedRecord.createdById ? userMap.get(archivedRecord.createdById) || null : null,
        updatedBy: archivedRecord.updatedById ? userMap.get(archivedRecord.updatedById) || null : null,
      };
    }

    if (!recordResult) {
      throw new NotFoundException('Registro nao encontrado');
    }

    // Verificar scope: se usuario tem scope 'own', so pode ver proprios registros
    await this.assertCreatorVisible(currentUser, entitySlug, recordResult, !!recordResult._isArchived);

    // Verificar filtros de dados por role (apenas para registros ativos — archived nao tem role filters)
    if (!recordResult._isArchived) {
      const roleFilterWhere: Prisma.EntityDataWhereInput = { id: recordResult.id };
      this.queryService.applyRoleDataFilters(roleFilterWhere, currentUser, entitySlug);

      // Se filtros foram adicionados, verificar se o registro passa
      if (roleFilterWhere.AND && (roleFilterWhere.AND as Prisma.EntityDataWhereInput[]).length > 0) {
        const allowed = await this.prisma.entityData.findFirst({ where: roleFilterWhere, select: { id: true } });
        if (!allowed) {
          throw new ForbiddenException('Acesso negado a este registro');
        }
      }
    }

    // Field-level permissions: filtrar campos que o usuario nao pode ver
    const fieldPerms = await this.customRoleService.getFieldPermissions(currentUser.id, entitySlug, currentUser.tenantId);
    let filteredRecord = recordResult;
    let visibleFields: string[] | undefined;
    let editableFields: string[] | undefined;

    if (fieldPerms && fieldPerms.length > 0) {
      const hidden = hiddenFieldSlugs(fieldPerms);
      const readOnly = readOnlyFieldSlugs(fieldPerms);
      const allSlugs = ((entity.fields as unknown) as Array<{ slug: string }>).map(f => f.slug);
      visibleFields = allSlugs.filter(slug => !hidden.has(slug));
      editableFields = allSlugs.filter(slug => !readOnly.has(slug));

      filteredRecord = { ...recordResult, data: omitFields(recordResult.data as Record<string, unknown>, hidden) };
    }

    // Adicionar _formatted
    const findOneFields = (entity.fields as unknown) as Array<{ slug: string; type: string }>;
    const _formatted = formatRecordData(
      filteredRecord.data as Record<string, unknown>,
      findOneFields,
      { visibleFields },
    );

    return {
      ...filteredRecord,
      _formatted,
      entity: {
        id: entity.id,
        name: entity.name,
        slug: entity.slug,
        fields: entity.fields,
      },
      ...(visibleFields ? { visibleFields, editableFields } : {}),
    };
  }

  /**
   * Registro vindo de uma pagina para clientes (formulario publico), sem ninguem
   * logado. Mesmo caminho do create (calculados, validacao, unicos, limite do plano,
   * notificacao, auditoria, automacoes); quem chama ja limitou os campos ao que a
   * pagina libera. O autor aparece como o nome da pagina.
   */
  async createFromSite(
    entity: Entity, data: Record<string, unknown>, actorName: string, parentRecordId?: string,
    /** notify=false: sem o aviso "fulano criou" (ex.: pedido que chega dos apps ja toca no painel). */
    options: { notify?: boolean } = {},
  ): Promise<EntityData> {
    const tenantId = entity.tenantId;
    const actor = { id: null, tenantId, name: actorName, email: '' } as unknown as CurrentUser;
    const settings = entity.settings as EntitySettings;
    const withComputed = await this.validateFromSite(entity, data);
    await this.tenantPlan.assertCanAddRecords(tenantId);

    const record = await this.prisma.entityData.create({
      data: { tenantId, entityId: entity.id, data: withComputed as Prisma.InputJsonValue, parentRecordId: parentRecordId ?? null },
    });
    this.materializer.materialize(entity as any, record).catch((err) => this.logger.error(`Erro ao materializar computed fields: ${err.message}`));

    const titleField = settings?.titleField || 'nome';
    if (options.notify !== false) {
      this.notificationService.notifyRecordCreated(
        tenantId, entity.name, titleText(withComputed[titleField]) || record.id, actorName, entity.slug,
        withComputed as Record<string, unknown>, { actorId: undefined as unknown as string, creatorId: undefined as unknown as string },
      ).catch((err) => this.logger.error('Failed to send notification', err));
    }
    this.auditService.log(actor, {
      action: 'create', resource: 'entity_data', resourceId: record.id, newData: withComputed as Record<string, unknown>,
      metadata: { entitySlug: entity.slug, entityId: entity.id, source: 'site', actorName },
    }).catch(() => {});
    this.notificationService.emitDataChanged(tenantId, { operation: 'created', entitySlug: entity.slug, recordId: record.id, userId: undefined as unknown as string });
    this.triggerAutomations('created', tenantId, { id: entity.id, slug: entity.slug, name: entity.name }, { id: record.id, ...withComputed }, actor);
    return record;
  }

  /** Confere um registro de pagina publica sem gravar (calculados, obrigatorios, unicos). */
  async validateFromSite(entity: Entity, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const fields = (entity.fields as unknown) as EntityField[];
    const withComputed = await this.computedFieldsService.processComputedFields(
      data, fields, entity.id, entity.tenantId, undefined, undefined, entity.settings as EntitySettings,
    );
    const errors = this.entityService.validateData(fields, withComputed);
    if (errors.length > 0) throw new BadRequestException(errors);
    await this.validateUniqueFields(fields, withComputed, entity.id, entity.tenantId);
    return withComputed as Record<string, unknown>;
  }

  /** Alteracao vinda do link de acompanhamento (ex.: cliente enviou um documento). */
  async updateFromSite(
    entity: Entity, recordId: string, patch: Record<string, unknown>, actorName: string,
    /** notify=false: sem o aviso "fulano alterou" (ex.: situacao que muda sozinha no app de delivery). */
    options: { notify?: boolean } = {},
  ): Promise<EntityData> {
    const tenantId = entity.tenantId;
    const actor = { id: null, tenantId, name: actorName, email: '' } as unknown as CurrentUser;
    const current = await this.prisma.entityData.findFirst({ where: { id: recordId, tenantId, entityId: entity.id, deletedAt: null } });
    if (!current) throw new NotFoundException('Registro nao encontrado');
    const fields = (entity.fields as unknown) as EntityField[];
    const settings = entity.settings as EntitySettings;
    const previousData = current.data as Record<string, unknown>;
    const withComputed = await this.computedFieldsService.processComputedFields(
      { ...previousData, ...patch }, fields, entity.id, tenantId, recordId, previousData, settings,
    );
    const errors = this.entityService.validateData(fields, withComputed);
    if (errors.length > 0) throw new BadRequestException(errors);
    const merged = { ...previousData, ...withComputed };
    const updated = await this.prisma.entityData.update({ where: { id: recordId }, data: { data: merged as Prisma.InputJsonValue } });
    this.materializer.materialize(entity as any, updated).catch((err) => this.logger.error(`Erro ao materializar computed fields: ${err.message}`));

    const titleField = settings?.titleField || 'nome';
    if (options.notify !== false) {
      this.notificationService.notifyRecordUpdated(
        tenantId, entity.name, titleText(merged[titleField]) || recordId, actorName, entity.slug, merged,
        { actorId: undefined as unknown as string, creatorId: current.createdById },
      ).catch((err) => this.logger.error('Failed to send notification', err));
    }
    this.auditService.log(actor, {
      action: 'update', resource: 'entity_data', resourceId: recordId, oldData: previousData, newData: merged,
      metadata: { entitySlug: entity.slug, entityId: entity.id, source: 'site', actorName },
    }).catch(() => {});
    this.notificationService.emitDataChanged(tenantId, { operation: 'updated', entitySlug: entity.slug, recordId, userId: undefined as unknown as string });
    this.triggerAutomations('updated', tenantId, { id: entity.id, slug: entity.slug, name: entity.name }, { id: recordId, ...merged }, actor, previousData);
    return updated;
  }

  /**
   * Manda para a Lixeira um registro que o sistema tirou (ex.: item que saiu do cardapio
   * do iFood). Mesmo soft delete em cascata da tela, com historico; restaura pela Lixeira.
   */
  async removeFromSite(
    entity: Entity, recordId: string, actorName: string,
    /** notify=false: sem o aviso "fulano excluiu" (ex.: sincronizacao que tira varios itens). */
    options: { notify?: boolean } = {},
  ): Promise<void> {
    const tenantId = entity.tenantId;
    const actor = { id: null, tenantId, name: actorName, email: '' } as unknown as CurrentUser;
    const record = await this.prisma.entityData.findFirst({ where: { id: recordId, tenantId, entityId: entity.id, deletedAt: null } });
    if (!record) throw new NotFoundException('Registro nao encontrado');
    const ids = [recordId, ...(await this.collectDescendantIds([recordId], tenantId))];
    await this.prisma.entityData.updateMany({ where: { id: { in: ids }, deletedAt: null }, data: { deletedAt: new Date(), deletedById: null } });

    const recordData = record.data as Record<string, unknown>;
    const titleField = (entity.settings as EntitySettings)?.titleField || 'nome';
    if (options.notify !== false) {
      this.notificationService.notifyRecordDeleted(
        tenantId, entity.name, titleText(recordData[titleField]) || recordId, actorName, entity.slug, recordData,
        { actorId: undefined as unknown as string, creatorId: record.createdById ?? null },
      ).catch((err) => this.logger.error('Failed to send notification', err));
    }
    this.auditService.log(actor, {
      action: 'delete', resource: 'entity_data', resourceId: recordId, oldData: recordData,
      metadata: { entitySlug: entity.slug, entityId: entity.id, source: 'site', actorName },
    }).catch(() => {});
    this.notificationService.emitDataChanged(tenantId, { operation: 'deleted', entitySlug: entity.slug, recordId, userId: undefined as unknown as string });
    this.triggerAutomations('deleted', tenantId, { id: entity.id, slug: entity.slug, name: entity.name }, { id: recordId, ...recordData }, actor);
  }

  async update(entitySlug: string, id: string, dto: CreateDataDto, currentUser: CurrentUser) {
    // Verificar permissao de edicao na entidade
    await this.checkEntityPermission(currentUser, entitySlug, 'canUpdate');

    const effectiveTenantId = getEffectiveTenantId(currentUser);
    const entity = await this.queryService.getEntityCached(entitySlug, currentUser, effectiveTenantId);

    const whereClause: Prisma.EntityDataWhereInput = {
      id,
      entityId: entity.id,
      deletedAt: null, // nao editar registro soft-deletado
    };

    whereClause.tenantId = currentUser.tenantId;

    // Buscar registro (active ou archived)
    let record = await this.prisma.entityData.findFirst({
      where: whereClause,
    });

    let isArchivedRecord = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let archivedRecord: any = null;

    if (!record) {
      // Fallback: buscar em ArchivedEntityData
      const archivedWhereClause: Prisma.ArchivedEntityDataWhereInput = {
        id,
        entityId: entity.id,
      };
      archivedWhereClause.tenantId = currentUser.tenantId;
      archivedRecord = await this.prisma.archivedEntityData.findFirst({
        where: archivedWhereClause,
      });
      if (!archivedRecord) {
        throw new NotFoundException('Registro nao encontrado');
      }
      isArchivedRecord = true;
    }

    const activeRecord = record || archivedRecord;

    // Verificar permissao de escopo
    // Para archived: verificar scope manualmente (checkScope espera EntityData)
    if (isArchivedRecord) {
      await this.assertCreatorVisible(currentUser, entitySlug, archivedRecord, true);
    } else {
      await this.checkScope(record!, currentUser, entitySlug);
    }

    // Lock check: se a entidade tem lockField e o registro esta travado, bloquear edicao
    const lockSettings = entity.settings as EntitySettings;
    if (lockSettings?.lockField) {
      const recordData = activeRecord.data as Record<string, unknown>;
      if (recordData[lockSettings.lockField] === true) {
        // Privilégio: canEditLocked na permission da
        // entidade (match exato ou coringa '*'). Sem roleType.
        const permissions = currentUser.customRole?.permissions as Array<Record<string, unknown>> | undefined;
        const entityPerm = permissions?.find((p) => p.entitySlug === entitySlug)
          ?? permissions?.find((p) => p.entitySlug === '*');
        if (!entityPerm?.canEditLocked && !hasFullTenantAccess(currentUser.customRole?.modulePermissions)) {
          throw new ForbiddenException('Este registro esta finalizado e nao pode ser editado');
        }
      }
    }

    // Field-level permissions: validar que o usuario so edita campos permitidos
    const fieldPerms = await this.customRoleService.getFieldPermissions(currentUser.id, entitySlug, currentUser.tenantId);
    if (fieldPerms && fieldPerms.length > 0) {
      const readOnly = readOnlyFieldSlugs(fieldPerms);
      const dtoData = dto.data as Record<string, unknown> || {};
      const currentData = activeRecord.data as Record<string, unknown>;
      for (const key of Object.keys(dtoData)) {
        // O app envia o registro inteiro: recusa so o que realmente mudaria.
        if (readOnly.has(key) && JSON.stringify(dtoData[key]) !== JSON.stringify(currentData[key])) {
          throw new ForbiddenException(`Sem permissao para editar o campo: ${key}`);
        }
      }
    }

    // Processar campos calculados (formula, rollup, timer, sla-status)
    const fields = (entity.fields as unknown) as EntityField[];
    const settings = entity.settings as EntitySettings;
    const previousData = activeRecord.data as Record<string, unknown>;
    // Portal do cliente: a relacao com o cliente nao muda de dono
    const inputData = (await this.bindToClient(currentUser, entity, (dto.data as Record<string, unknown>) || {}, undefined, false)).data;
    const dataWithComputedFields = await this.computedFieldsService.processComputedFields(
      { ...previousData, ...inputData },
      fields,
      entity.id,
      effectiveTenantId,
      id,
      previousData,
      settings,
    );

    // Em andamento: continua sem cobrar obrigatorio; ao concluir (sem _draft) cobra tudo e
    // conta como registro novo (avisos e automacoes de criacao)
    const wasDraft = isDraftData(previousData);
    const stillDraft = isDraftData(dataWithComputedFields);
    const finishing = wasDraft && !stillDraft;
    if (finishing) delete (dataWithComputedFields as Record<string, unknown>)._draft;

    // Validar dados (apos aplicar Custom API e campos calculados)
    const errors = this.entityService.validateData(fields, dataWithComputedFields, { draft: stillDraft });
    if (errors.length > 0) {
      throw new BadRequestException(errors);
    }

    // Validar campos unicos (excluindo o proprio registro)
    await this.validateUniqueFields(fields, dataWithComputedFields, entity.id, effectiveTenantId, id);

    // Merge dos dados existentes com os novos (incluindo Custom API e campos calculados)
    const mergedData = {
      ...(activeRecord.data as Record<string, unknown>),
      ...dataWithComputedFields,
    };
    if (finishing) delete (mergedData as Record<string, unknown>)._draft;

    let updatedRecord;
    if (isArchivedRecord) {
      // Update na tabela ArchivedEntityData
      updatedRecord = await this.prisma.archivedEntityData.update({
        where: { id },
        data: {
          data: mergedData as Prisma.InputJsonValue,
          updatedById: currentUser.id,
        },
      });
    } else {
      // Update na tabela EntityData (comportamento original)
      updatedRecord = await this.prisma.entityData.update({
        where: { id },
        data: {
          data: mergedData as Prisma.InputJsonValue,
          updatedById: currentUser.id,
        },
      });

      // Materializar computed fields (async, não bloqueia)
      this.materializer.materialize(entity as any, updatedRecord).catch((err) => {
        this.logger.error(`Erro ao materializar computed fields: ${err.message}`);
      });

      // Invalidar rollups de registros pais (se este registro foi alterado)
      const changedFields = Object.keys(inputData);
      if (changedFields.length > 0) {
        this.materializer.invalidateParentRollups(entity as any, updatedRecord).catch((err) => {
          this.logger.error(`Erro ao invalidar rollups pais: ${err.message}`);
        });
      }
    }

    // Enviar notificacao para o tenant
    const titleField = settings?.titleField || 'nome';
    const recordName = titleText((mergedData as Record<string, unknown>)[titleField]) || activeRecord.id;

    if (finishing) {
      this.notificationService.notifyRecordCreated(
        effectiveTenantId, entity.name, recordName, currentUser.name, entitySlug, mergedData as Record<string, unknown>,
        { actorId: currentUser.id, creatorId: activeRecord.createdById ?? currentUser.id },
      ).catch((err) => this.logger.error('Failed to send notification', err));
    } else if (!stillDraft) {
      this.notificationService.notifyRecordUpdated(
        effectiveTenantId,
        entity.name,
        recordName,
        currentUser.name,
        entitySlug,
        mergedData as Record<string, unknown>,
        { actorId: currentUser.id, creatorId: activeRecord.createdById },
      ).catch((err) => this.logger.error('Failed to send notification', err));
    }

    // Salvamento automatico de quem esta preenchendo nao enche o historico: fica a criacao e a conclusao
    if (!stillDraft) {
      this.auditService.log(currentUser, {
        action: 'update', resource: 'entity_data', resourceId: id,
        oldData: activeRecord.data as Record<string, unknown>,
        newData: mergedData as Record<string, unknown>,
        metadata: { entitySlug, entityId: entity.id, ...(finishing ? { finished: true } : {}) },
      }).catch(() => {});
    }

    // Real-time: so o id (ver create). Concluir o que estava em andamento conta como criar
    // (o som de registro novo do painel toca agora, nao no primeiro salvamento automatico)
    this.notificationService.emitDataChanged(effectiveTenantId, {
      operation: finishing ? 'created' : 'updated',
      entitySlug,
      recordId: updatedRecord.id,
      userId: currentUser.id,
      originSocketId: currentUser.originSocketId ?? null,
    });

    // Disparar webhooks e action chains
    // Detectar se houve mudanca de status para evento 'status-changed'
    const statusFields = fields.filter((f: EntityField) => f.type === 'workflow-status' || f.type === 'select');
    let hasStatusChange = false;
    for (const statusField of statusFields) {
      const oldStatus = previousData[statusField.slug];
      const newStatus = (mergedData as Record<string, unknown>)[statusField.slug];
      if (oldStatus !== newStatus) {
        hasStatusChange = true;
        break;
      }
    }

    if (finishing) {
      // Concluiu o que estava em andamento: e agora que o registro "nasce"
      this.emitListeners(this.createListeners, { tenantId: effectiveTenantId, entity, recordId: updatedRecord.id, current: mergedData as Record<string, unknown>, user: currentUser });
      this.triggerAutomations('created', effectiveTenantId, { id: entity.id, slug: entitySlug, name: entity.name }, { id: updatedRecord.id, ...mergedData }, currentUser);
    } else if (!stillDraft) {
      this.emitListeners(this.updateListeners, { tenantId: effectiveTenantId, entity, recordId: updatedRecord.id, previous: previousData, current: mergedData as Record<string, unknown>, user: currentUser });

      this.triggerAutomations(
        hasStatusChange ? 'status-changed' : 'updated',
        effectiveTenantId,
        { id: entity.id, slug: entitySlug, name: entity.name },
        { id: updatedRecord.id, ...mergedData },
        currentUser,
        previousData,
      );
    }

    return { ...updatedRecord, data: omitFields(updatedRecord.data, hiddenFieldSlugs(fieldPerms)) };
  }

  /**
   * Restaura um registro soft-deletado. GUARDA: não reativa se já existir um
   * registro VIVO com o mesmo valor de campo único (politica A + guard de restore).
   */
  async restore(entitySlug: string, id: string, currentUser: CurrentUser, tenantId?: string) {
    // Desfazer uma exclusao: quem pode excluir pode desfazer.
    await this.checkEntityPermission(currentUser, entitySlug, 'canDelete');

    const effectiveTenantId = getEffectiveTenantId(currentUser, tenantId);
    const entity = await this.queryService.getEntityCached(entitySlug, currentUser, effectiveTenantId);

    const whereClause: Prisma.EntityDataWhereInput = {
      id,
      entityId: entity.id,
      deletedAt: { not: null },
    };
    whereClause.tenantId = currentUser.tenantId;

    const record = await this.prisma.entityData.findFirst({ where: whereClause });
    if (!record) {
      throw new NotFoundException('Registro soft-deletado nao encontrado');
    }
    // Sub-registro de um pai que tambem esta na lixeira: restaura-se pelo pai.
    if (record.parentRecordId) {
      const parent = await this.prisma.entityData.findFirst({
        where: { id: record.parentRecordId, tenantId: record.tenantId },
        select: { deletedAt: true },
      });
      if (parent?.deletedAt) {
        throw new BadRequestException({ code: 'PARENT_DELETED', message: 'O registro principal tambem esta na lixeira: restaure ele primeiro' });
      }
    }

    // Escopo (own/team)
    await this.assertCreatorVisible(currentUser, entitySlug, record);

    // RESTORE-CASCATA: reativa o pai + descendentes que cairam na MESMA operacao
    // (mesmo deletedAt timestamp). Nao toca em filhos deletados separadamente.
    const ts = record.deletedAt as Date;
    const descendantIds = await this.collectDeletedDescendantIds([id], record.tenantId, ts);
    const allIds = [id, ...descendantIds];

    const recs = await this.prisma.entityData.findMany({
      where: { id: { in: allIds } },
      select: { id: true, entityId: true, tenantId: true, data: true },
    });

    // GUARDA atomica: se QUALQUER registro a restaurar conflitar com um VIVO
    // num campo unico, bloqueia o restore inteiro. Valida com os fields da entidade certa.
    const fieldsByEntity = new Map<string, EntityField[]>();
    fieldsByEntity.set(entity.id, ((entity.fields as unknown) as EntityField[]) || []);
    for (const r of recs) {
      if (!fieldsByEntity.has(r.entityId)) {
        const ent = await this.prisma.entity.findFirst({ where: { id: r.entityId }, select: { fields: true } });
        fieldsByEntity.set(r.entityId, ((ent?.fields as unknown) as EntityField[]) || []);
      }
      await this.validateUniqueFields(
        fieldsByEntity.get(r.entityId)!,
        r.data as Record<string, unknown>,
        r.entityId,
        r.tenantId,
        r.id,
      );
    }

    await this.tenantPlan.assertCanAddRecords(record.tenantId, allIds.length);

    await this.prisma.entityData.updateMany({
      where: { id: { in: allIds } },
      data: { deletedAt: null, deletedById: null },
    });

    const recordData = record.data as Record<string, unknown>;
    this.auditService.log(currentUser, {
      action: 'restore', resource: 'entity_data', resourceId: id,
      newData: recordData,
      metadata: { entitySlug, entityId: entity.id, restored: allIds.length },
    }).catch(() => {});
    this.notificationService.emitDataChanged(effectiveTenantId, {
      operation: 'created',
      entitySlug,
      recordId: id,
      userId: currentUser.id,
      originSocketId: currentUser.originSocketId ?? null,
    });
    return { restored: allIds.length };
  }

  /**
   * Apaga de vez um registro que esta na lixeira (sub-registros caem junto pela FK).
   * Recusa se algum sub-registro ainda estiver em uso.
   */
  async purge(entitySlug: string, id: string, currentUser: CurrentUser) {
    await this.checkEntityPermission(currentUser, entitySlug, 'canDelete');
    const entity = await this.queryService.getEntityCached(entitySlug, currentUser, currentUser.tenantId);
    const record = await this.prisma.entityData.findFirst({
      where: { id, entityId: entity.id, tenantId: currentUser.tenantId, deletedAt: { not: null } },
    });
    if (!record) throw new NotFoundException('Registro nao esta na lixeira');
    await this.checkScope(record, currentUser, entitySlug);

    const alive = await this.prisma.entityData.count({ where: { parentRecordId: id, deletedAt: null } });
    if (alive > 0) {
      throw new BadRequestException({ code: 'HAS_ACTIVE_CHILDREN', message: 'Este registro tem sub-registros em uso; restaure ou exclua-os antes' });
    }

    await this.prisma.entityData.delete({ where: { id } });
    this.auditService.log(currentUser, {
      action: 'purge', resource: 'entity_data', resourceId: id,
      oldData: record.data as Record<string, unknown>,
      metadata: { entitySlug, entityId: entity.id },
    }).catch(() => {});
    return { success: true };
  }

  async remove(entitySlug: string, id: string, currentUser: CurrentUser, tenantId?: string) {
    // Verificar permissao de exclusao na entidade
    await this.checkEntityPermission(currentUser, entitySlug, 'canDelete');

    const effectiveTenantId = getEffectiveTenantId(currentUser, tenantId);
    const entity = await this.queryService.getEntityCached(entitySlug, currentUser, effectiveTenantId);

    const whereClause: Prisma.EntityDataWhereInput = {
      id,
      entityId: entity.id,
    };

    whereClause.tenantId = currentUser.tenantId;

    const record = await this.prisma.entityData.findFirst({
      where: whereClause,
    });

    let isArchivedDeletion = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let targetRecord: any = record;

    if (!record) {
      // Fallback: buscar em ArchivedEntityData
      const archivedWhereClause: Prisma.ArchivedEntityDataWhereInput = {
        id,
        entityId: entity.id,
      };
      archivedWhereClause.tenantId = currentUser.tenantId;
      const archivedRecord = await this.prisma.archivedEntityData.findFirst({
        where: archivedWhereClause,
      });
      if (!archivedRecord) {
        throw new NotFoundException('Registro nao encontrado');
      }
      targetRecord = archivedRecord;
      isArchivedDeletion = true;
    }

    // Verificar permissao de escopo
    if (isArchivedDeletion) {
      await this.assertCreatorVisible(currentUser, entitySlug, targetRecord, true);
    } else {
      await this.checkScope(record!, currentUser, entitySlug);
    }

    // Extrair nome do registro antes de deletar
    const settings = entity.settings as EntitySettings;
    const titleField = settings?.titleField || 'nome';
    const recordData = targetRecord.data as Record<string, unknown>;
    const recordName = titleText(recordData[titleField]) || targetRecord.id;

    if (isArchivedDeletion) {
      await this.prisma.archivedEntityData.delete({ where: { id } });
    } else {
      // Soft delete em CASCATA: marca deletedAt no registro e em todos os
      // descendentes (sub-entidades via parentRecordId). A leitura ja filtra
      // deletedAt:null (EntityDataQueryService.buildWhere) -> filhos somem juntos.
      const now = new Date();
      const ids = [id, ...(await this.collectDescendantIds([id], record!.tenantId))];
      await this.prisma.entityData.updateMany({
        where: { id: { in: ids }, deletedAt: null },
        data: { deletedAt: now, deletedById: currentUser.id },
      });
      this.emitListeners(this.deleteListeners, { tenantId: effectiveTenantId, entity: entity as Entity, recordId: id, previous: recordData, user: currentUser });
    }

    // Enviar notificacao para o tenant
    this.notificationService.notifyRecordDeleted(
      effectiveTenantId,
      entity.name,
      recordName,
      currentUser.name,
      entitySlug,
      recordData,
      { actorId: currentUser.id, creatorId: targetRecord.createdById ?? null },
    ).catch((err) => this.logger.error('Failed to send notification', err));

    this.auditService.log(currentUser, {
      action: 'delete', resource: 'entity_data', resourceId: id,
      oldData: recordData,
      metadata: { entitySlug, entityId: entity.id },
    }).catch(() => {});

    // Real-time: granular update for all tenant clients
    this.notificationService.emitDataChanged(effectiveTenantId, {
      operation: 'deleted',
      entitySlug,
      recordId: id,
      userId: currentUser.id,
      originSocketId: currentUser.originSocketId ?? null,
    });

    // Disparar webhooks e action chains
    this.triggerAutomations(
      'deleted',
      effectiveTenantId,
      { id: entity.id, slug: entitySlug, name: entity.name },
      { id, ...recordData },
      currentUser,
    );

    return { message: 'Registro excluido com sucesso' };
  }

  /**
   * Busca registros completos de ArchivedEntityData por IDs, retorna com _isArchived flag
   * e dados de user/tenant enriquecidos manualmente (ArchivedEntityData nao tem relations Prisma).
   */
  private async fetchArchivedRecordsFull(
    ids: string[],
  ): Promise<Array<Record<string, unknown>>> {
    if (ids.length === 0) return [];

    const records = await this.prisma.archivedEntityData.findMany({
      where: { id: { in: ids } },
    });

    // Coletar user IDs para buscar nomes
    const userIds = new Set<string>();
    const tenantIds = new Set<string>();
    for (const r of records) {
      if (r.createdById) userIds.add(r.createdById);
      if (r.updatedById) userIds.add(r.updatedById);
      tenantIds.add(r.tenantId);
    }

    const [users, tenants] = await Promise.all([
      userIds.size > 0
        ? this.prisma.user.findMany({
            where: { id: { in: [...userIds] } },
            select: { id: true, name: true, email: true },
          })
        : [],
      tenantIds.size > 0
        ? this.prisma.tenant.findMany({
            where: { id: { in: [...tenantIds] } },
            select: { id: true, name: true, slug: true },
          })
        : [],
    ]);

    const userMap = new Map(users.map(u => [u.id, u]));
    const tenantMap = new Map(tenants.map(t => [t.id, t]));

    return records.map(r => ({
      ...r,
      _isArchived: true,
      createdBy: r.createdById ? userMap.get(r.createdById) || null : null,
      updatedBy: r.updatedById ? userMap.get(r.updatedById) || null : null,
      tenant: tenantMap.get(r.tenantId) || null,
    }));
  }

  /** Coleta descendentes deletados na MESMA operacao (deletedAt = ts) — para restore-cascata. */
  private async collectDeletedDescendantIds(parentIds: string[], tenantId: string, ts: Date): Promise<string[]> {
    const all: string[] = [];
    let frontier = parentIds;
    for (let depth = 0; depth < 20 && frontier.length > 0; depth++) {
      const children = await this.prisma.entityData.findMany({
        where: { parentRecordId: { in: frontier }, tenantId, deletedAt: ts },
        select: { id: true },
      });
      const childIds = children
        .map((c) => c.id)
        .filter((cid) => !all.includes(cid) && !parentIds.includes(cid));
      if (childIds.length === 0) break;
      all.push(...childIds);
      frontier = childIds;
    }
    return all;
  }

  /** Coleta recursivamente os ids de descendentes VIVOS (sub-entidades via parentRecordId). */
  private async collectDescendantIds(parentIds: string[], tenantId: string): Promise<string[]> {
    const all: string[] = [];
    let frontier = parentIds;
    for (let depth = 0; depth < 20 && frontier.length > 0; depth++) {
      const children = await this.prisma.entityData.findMany({
        where: { parentRecordId: { in: frontier }, tenantId, deletedAt: null },
        select: { id: true },
      });
      const childIds = children
        .map((c) => c.id)
        .filter((cid) => !all.includes(cid) && !parentIds.includes(cid));
      if (childIds.length === 0) break;
      all.push(...childIds);
      frontier = childIds;
    }
    return all;
  }

  // Validar campos marcados como unique
  private async validateUniqueFields(
    fields: EntityField[],
    data: Record<string, unknown>,
    entityId: string,
    tenantId: string,
    excludeRecordId?: string,
  ) {
    const uniqueFields = fields.filter(f => f.unique);
    if (uniqueFields.length === 0) return;

    for (const field of uniqueFields) {
      const value = data[field.slug];
      if (value === undefined || value === null || value === '') continue;

      const duplicates = await this.prisma.entityData.findMany({
        where: {
          entityId,
          tenantId,
          deletedAt: null, // unicidade so considera registros VIVOS (soft-deletado libera o valor)
          ...(excludeRecordId ? { id: { not: excludeRecordId } } : {}),
        },
        select: { id: true, data: true },
      });

      const duplicate = duplicates.find(record => {
        const recordData = record.data as Record<string, unknown>;
        return String(recordData[field.slug]) === String(value);
      });

      if (duplicate) {
        throw new BadRequestException(
          `O campo "${field.label || field.name}" deve ser unico. O valor "${value}" ja existe.`,
        );
      }
    }
  }

  /**
   * Portal do cliente: com escopo 'client', o registro precisa ser do cliente vinculado.
   * Devolve false quando o escopo e outro (quem chamou segue com as regras dele).
   */
  private async assertClientScope(user: CurrentUser, entitySlug: string, recordId: string, archived: boolean): Promise<boolean> {
    const entity = await this.queryService.getEntityCached(entitySlug, user, user.tenantId);
    const clientWhere = await this.queryService.clientScopeFor(user, entity);
    if (!clientWhere) return false;
    const found = archived
      ? await this.prisma.archivedEntityData.findFirst({
        where: { id: recordId, tenantId: user.tenantId, AND: [this.queryService.buildArchivedWhere(clientWhere)] }, select: { id: true },
      })
      : await this.prisma.entityData.findFirst({ where: { id: recordId, tenantId: user.tenantId, AND: [clientWhere] }, select: { id: true } });
    if (!found) throw new ForbiddenException('Acesso negado a este registro');
    return true;
  }

  /**
   * Portal do cliente: o que a pessoa cria fica preso ao cliente dela. Dentro do
   * registro do cliente (ou de um registro que esta dentro dele) ou com a relacao
   * apontando para ele. Nao cria outro cadastro de cliente.
   */
  private async bindToClient(
    user: CurrentUser, entity: Entity, data: Record<string, unknown>, parentRecordId: string | null | undefined, creating: boolean,
  ): Promise<{ data: Record<string, unknown>; parentRecordId: string | null | undefined }> {
    const clientWhere = await this.queryService.clientScopeFor(user, entity);
    if (!clientWhere) return { data, parentRecordId };
    const link = await this.customRoleService.getClientLink(user.id, user.tenantId);
    if (!link) throw new ForbiddenException('Seu acesso nao esta vinculado a um cliente');
    if (entity.id === link.entityId) {
      if (creating) throw new ForbiddenException('Voce nao pode criar outro cadastro de cliente');
      return { data, parentRecordId };
    }
    const relations = clientRelationFields(entity.fields, link);
    const bound = { ...data };
    for (const slug of relations) if (creating || slug in bound) bound[slug] = link.recordId;
    if (!creating) return { data: bound, parentRecordId };

    if (parentRecordId) {
      // O pai precisa ser o cliente ou estar dentro dele
      const parent = await this.prisma.entityData.findFirst({
        where: { id: parentRecordId, tenantId: user.tenantId, OR: [{ id: link.recordId }, { parentRecordId: link.recordId }] },
        select: { id: true },
      });
      if (!parent) throw new ForbiddenException('Voce so pode criar registros dentro do seu cadastro');
      return { data: bound, parentRecordId };
    }
    // Tabela que fica dentro da tabela do cliente: entra dentro do registro dele
    const clientEntity = await this.prisma.entity.findFirst({ where: { id: link.entityId, tenantId: user.tenantId }, select: { fields: true } });
    const isChild = ((clientEntity?.fields as unknown as EntityField[] | null) ?? [])
      .some((f) => f.type === 'sub-entity' && (f.subEntityId === entity.id || f.subEntitySlug === entity.slug));
    if (isChild) return { data: bound, parentRecordId: link.recordId };
    if (relations.length) return { data: bound, parentRecordId };
    throw new ForbiddenException('Esta tabela nao fica ligada ao seu cadastro');
  }

  // Verificar se usuario pode modificar o registro
  private async checkScope(record: EntityData, user: CurrentUser, entitySlug: string) {
    if (await this.assertClientScope(user, entitySlug, record.id, false)) return;
    // Permission-driven: escopo vem de permissions[]/'*'. 'all' => livre;
    // 'team' => registros da equipe; 'own'/sem-acesso => só os do proprio usuario.
    const ids = await this.customRoleService.getVisibleCreatorIds(user, entitySlug);
    if (!ids) return;
    if (!record.createdById || !ids.includes(record.createdById)) {
      throw new ForbiddenException(
        ids.length > 1 ? 'Voce so pode modificar registros da sua equipe' : 'Voce so pode modificar registros criados por voce',
      );
    }
  }

  /** Leitura/restauracao: o registro precisa estar no escopo (own/team/client) da pessoa. */
  private async assertCreatorVisible(
    user: CurrentUser, entitySlug: string, record: { id: string; createdById: string | null }, archived = false,
  ) {
    if (await this.assertClientScope(user, entitySlug, record.id, archived)) return;
    const createdById = record.createdById;
    const ids = await this.customRoleService.getVisibleCreatorIds(user, entitySlug);
    if (ids && (!createdById || !ids.includes(createdById))) {
      throw new ForbiddenException('Acesso negado a este registro');
    }
  }
}
