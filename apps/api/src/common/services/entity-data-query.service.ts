import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { EntityService } from '../../modules/entity/entity.service';
import { CustomRoleService } from '../../modules/custom-role/custom-role.service';
import { Prisma, Entity } from '@prisma/client';
import { CurrentUser } from '../types';
import { hasFullTenantAccess } from '../utils/platform-access';
import { getEffectiveTenantId } from '../utils/tenant.util';
import { buildFilterClause } from '../utils/build-filter-clause';
import { creatorFilter } from '../utils/team-scope';
import { hiddenFieldSlugs } from '../utils/field-permissions';
import { ENTITY_QUERY_CACHE_TTL, entityQueryCache } from './entity-query-cache';

// ─── Interfaces ─────────────────────────────────────────────────────────────

/** Trava contra laco na arvore: um filtro de pai/filho atravessa quantas geracoes houver, ate aqui. */
const RELATION_MAX_DEPTH = 50;

/** "parent.parent.navio" -> { depth: 2, slug: 'navio' } (filtro pelo avo). */
function parentPath(fieldSlug: string): { depth: number; slug: string } {
  let depth = 0;
  let slug = fieldSlug;
  while (slug.startsWith('parent.') && depth < RELATION_MAX_DEPTH) {
    depth++;
    slug = slug.slice(7);
  }
  return { depth, slug };
}

/** Campos citados num JSON de filtros ([{ fieldSlug, ... }]). */
function filterFieldSlugs(json?: string): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed)
      ? parsed.map((f) => (f && typeof f === 'object' ? (f as { fieldSlug?: unknown }).fieldSlug : undefined))
        .filter((f): f is string => typeof f === 'string' && f.length > 0)
      : [];
  } catch {
    return [];
  }
}

export interface GlobalFilter {
  fieldSlug: string;
  fieldName?: string;
  fieldType: string;
  operator: string;
  value?: unknown;
  value2?: unknown;
}

export interface DashboardFilterOptions {
  filters?: string;
  dateStart?: string;
  dateEnd?: string;
}

/**
 * Registro em andamento (formulario sendo preenchido, salvo aos poucos): data._draft = true.
 * Fora de paineis, numeros e relatorios. "Vazio ou falso", nunca NOT(= true): o NOT de um
 * caminho JSON que nao existe da nulo e tiraria todos os registros normais.
 */
export const NOT_DRAFT: Prisma.EntityDataWhereInput = {
  OR: [{ data: { path: ['_draft'], equals: Prisma.AnyNull } }, { data: { path: ['_draft'], equals: false } }],
};
export const isDraftData = (data: unknown) => !!data && typeof data === 'object' && (data as Record<string, unknown>)._draft === true;

export interface BuildWhereOptions {
  entitySlug: string;
  user: CurrentUser;
  tenantId?: string;
  parentRecordId?: string;
  includeChildren?: boolean;
  filters?: string;               // JSON stringified GlobalFilter[]
  dashboardFilters?: DashboardFilterOptions;
  search?: string;
  recordIds?: string[];
  hasChildrenIn?: string;
  skipScope?: boolean;            // para operacoes de sistema
  onlyDeleted?: boolean;          // lixeira: so registros excluidos (mesmas regras de visibilidade)
  includeDrafts?: boolean;        // lista e registro: tambem os em andamento (paineis e numeros nao)
}

export interface BuildWhereResult {
  where: Prisma.EntityDataWhereInput;
  entity: Entity;
  effectiveTenantId: string;
}

// ─── Entity Cache ───────────────────────────────────────────────────────────

const entityCache = entityQueryCache;
const CACHE_TTL = ENTITY_QUERY_CACHE_TTL;

// ─── Service ────────────────────────────────────────────────────────────────

@Injectable()
export class EntityDataQueryService {
  private readonly logger = new Logger(EntityDataQueryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly entityService: EntityService,
    private readonly customRoleService: CustomRoleService,
  ) {}

  // ═══════════════════════════════════════════════════════════════════════════
  // Public API
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Pipeline completo de construcao de WHERE para EntityData.
   * Aplica na ordem: entity → tenant → parentRecordId → recordIds → hasChildrenIn
   *   → scope → globalFilters → roleDataFilters → userFilters → dashboardFilters → search
   */
  async buildWhere(options: BuildWhereOptions): Promise<BuildWhereResult> {
    const {
      entitySlug,
      user,
      tenantId: queryTenantId,
      parentRecordId,
      includeChildren,
      filters,
      dashboardFilters,
      search,
      recordIds,
      hasChildrenIn,
      skipScope,
      onlyDeleted,
      includeDrafts,
    } = options;

    const effectiveTenantId = getEffectiveTenantId(user, queryTenantId);

    // 1. Resolver entidade (com cache)
    const entity = await this.getEntityCached(entitySlug, user, effectiveTenantId);

    // 2. Base where
    const where: Prisma.EntityDataWhereInput = {
      entityId: entity.id,
      // F2: soft delete — nunca retornar registros marcados como excluidos.
      // Ponto unico: toda leitura de EntityData passa por aqui.
      // A lixeira pede o inverso, com todas as outras regras iguais.
      deletedAt: onlyDeleted ? { not: null } : null,
    };

    // 3. Tenant isolation — sempre o tenant ativo do usuario (sem bypass cross-tenant).
    where.tenantId = effectiveTenantId;

    // 4. Sub-entidade / parentRecordId
    if (parentRecordId) {
      where.parentRecordId = parentRecordId;
    } else if (!includeChildren) {
      where.parentRecordId = null;
    }

    // 5. Record IDs especificos (export de selecionados)
    if (recordIds && recordIds.length > 0) {
      where.id = { in: recordIds };
    }

    // 6. hasChildrenIn — registros que tem filhos em entidade X (active + archived)
    if (hasChildrenIn) {
      const [activeChildren, archivedChildren] = await Promise.all([
        this.prisma.entityData.findMany({
          where: { entityId: hasChildrenIn, parentRecordId: { not: null } },
          select: { parentRecordId: true },
          distinct: ['parentRecordId'],
        }),
        this.prisma.archivedEntityData.findMany({
          where: { entityId: hasChildrenIn, parentRecordId: { not: null } },
          select: { parentRecordId: true },
          distinct: ['parentRecordId'],
        }),
      ]);
      const parentIds = [
        ...new Set([
          ...activeChildren.map(r => r.parentRecordId),
          ...archivedChildren.map(r => r.parentRecordId),
        ].filter(Boolean)),
      ] as string[];
      where.id = { in: parentIds.length > 0 ? parentIds : ['__none__'] };
    }

    // 7. Scope (own = apenas registros criados pelo usuario)
    if (!skipScope) {
      await this.applyScopeFromCustomRole(where, user, entity);
    }

    // 8. Filtros globais da entidade (entity.settings.globalFilters)
    const entitySettings = entity.settings as Record<string, unknown> | null;
    const entityGlobalFilters = (entitySettings?.globalFilters || []) as GlobalFilter[];
    if (entityGlobalFilters.length > 0) {
      this.applyGlobalFilters(where, entityGlobalFilters);
    }

    // 9. Filtros de dados por role (customRole.permissions[].dataFilters)
    this.applyRoleDataFilters(where, user, entitySlug);

    // 10. Filtros do usuario (query parameter)
    if (filters) {
      await this.applyUserFilters(where, filters, effectiveTenantId);
    }

    // 11. Filtros de dashboard (cross-filters, date range, relative dates)
    if (dashboardFilters) {
      await this.applyDashboardFilters(where, dashboardFilters, effectiveTenantId);
    }

    // 12. Campo oculto para o cargo nao filtra nem e buscado (senao daria para deduzir
    // o valor). Vale para o campo da tabela, do pai/avo (parent.x) e de baixo (child.<t>.x).
    let hidden = new Set<string>();
    if (!skipScope && (filters || dashboardFilters?.filters || search)) {
      hidden = await this.hiddenFieldsFor(user, entitySlug, effectiveTenantId);
      const used = [...filterFieldSlugs(filters), ...filterFieldSlugs(dashboardFilters?.filters)];
      if (used.length > 0 && await this.touchesHiddenField(user, entity, effectiveTenantId, used, hidden)) {
        if (!where.AND) where.AND = [];
        (where.AND as Prisma.EntityDataWhereInput[]).push({ id: { in: [] } }); // nenhum registro
      }
    }

    // 13. Busca textual
    if (search) {
      this.applySearchClause(where, search, entity, hidden);
    }

    // 14. Em andamento: fora dos paineis e numeros (a lista e o registro pedem includeDrafts).
    // Entra no AND sem mudar a forma do where (buildArchivedWhere e quem chama leem os campos).
    if (!includeDrafts) {
      const and = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
      where.AND = [...and, NOT_DRAFT];
    }

    return { where, entity, effectiveTenantId };
  }

  /** Campos que o cargo nao ve na tabela (vazio para acesso total). */
  async hiddenFieldsFor(user: CurrentUser, entitySlug: string, tenantId: string): Promise<Set<string>> {
    return hiddenFieldSlugs(await this.customRoleService.getFieldPermissions(user.id, entitySlug, tenantId));
  }

  /**
   * Algum dos campos citados e oculto para o cargo? Campo da propria tabela,
   * `parent.x` / `parent.parent.x` (oculto no pai, no avo...) ou `child.<tabela>.x`
   * (oculto naquela tabela de baixo, em qualquer geracao).
   */
  async touchesHiddenField(
    user: CurrentUser,
    entity: { id: string; slug: string },
    tenantId: string,
    fieldSlugs: string[],
    ownHidden?: Set<string>,
  ): Promise<boolean> {
    const hiddenBySlug = new Map<string, Set<string>>();
    const hiddenOf = async (slug: string) => {
      if (slug === entity.slug && ownHidden) return ownHidden;
      if (!hiddenBySlug.has(slug)) hiddenBySlug.set(slug, await this.hiddenFieldsFor(user, slug, tenantId));
      return hiddenBySlug.get(slug)!;
    };

    let tenantEntities: Array<{ id: string; slug: string; fields: unknown }> | null = null;
    const ancestorSlug = async (depth: number): Promise<string | null> => {
      tenantEntities ??= await this.prisma.entity.findMany({ where: { tenantId, deletedAt: null }, select: { id: true, slug: true, fields: true } });
      let current: { id: string; slug: string } = entity;
      for (let i = 0; i < depth; i++) {
        const parent = tenantEntities.find((e) => ((e.fields as Array<{ type?: string; subEntityId?: string; subEntitySlug?: string }>) || [])
          .some((f) => f.type === 'sub-entity' && (f.subEntityId === current.id || f.subEntitySlug === current.slug)));
        if (!parent) return null;
        current = parent;
      }
      return current.slug;
    };

    for (const fieldSlug of fieldSlugs) {
      if (fieldSlug.startsWith('parent.')) {
        const { depth, slug } = parentPath(fieldSlug);
        // Tabela sem pai: o filtro cai no proprio campo (ver applyDashboardFilters)
        const owner = (await ancestorSlug(depth)) ?? entity.slug;
        if ((await hiddenOf(owner)).has(slug)) return true;
      } else if (fieldSlug.startsWith('child.')) {
        const [, owner, ...rest] = fieldSlug.split('.');
        if (owner && rest.length > 0 && (await hiddenOf(owner)).has(rest.join('.'))) return true;
      } else if ((await hiddenOf(entity.slug)).has(fieldSlug)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Converte EntityDataWhereInput para ArchivedEntityDataWhereInput.
   * Copia: entityId, tenantId, createdById, parentRecordId, OR (search), AND (filters).
   */
  buildArchivedWhere(
    where: Prisma.EntityDataWhereInput,
  ): Prisma.ArchivedEntityDataWhereInput {
    const aw: Prisma.ArchivedEntityDataWhereInput = {};

    if (where.id) aw.id = where.id as string | { in: string[] };
    if (where.entityId) aw.entityId = where.entityId as string;
    if (where.tenantId) aw.tenantId = where.tenantId as string;
    if (where.createdById) aw.createdById = where.createdById as string | { in: string[] };
    if (where.parentRecordId !== undefined) aw.parentRecordId = where.parentRecordId as string | null;

    // Copy search OR clauses (data JSON path queries)
    if (where.OR) {
      aw.OR = where.OR as Prisma.ArchivedEntityDataWhereInput[];
    }

    // Copy AND clauses (global filters, role filters — all data JSON path queries)
    if (where.AND) {
      aw.AND = where.AND as Prisma.ArchivedEntityDataWhereInput[];
    }

    // Copy date filters
    if (where.createdAt) aw.createdAt = where.createdAt as Prisma.ArchivedEntityDataWhereInput['createdAt'];
    if (where.updatedAt) aw.updatedAt = where.updatedAt as Prisma.ArchivedEntityDataWhereInput['updatedAt'];

    return aw;
  }

  /**
   * Busca entidade por slug com cache de 5s para evitar queries duplicadas.
   */
  async getEntityCached(entitySlug: string, currentUser: CurrentUser, tenantId?: string): Promise<Entity> {
    const effectiveTenantId = getEffectiveTenantId(currentUser, tenantId);
    const cacheKey = `${entitySlug}:${effectiveTenantId || 'any'}`;
    const cached = entityCache.get(cacheKey);

    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      return cached.entity;
    }

    const entity = await this.entityService.findBySlug(entitySlug, currentUser, effectiveTenantId);
    entityCache.set(cacheKey, { entity, timestamp: Date.now() });

    // Clean old entries periodically
    if (entityCache.size > 100) {
      const now = Date.now();
      for (const [key, value] of entityCache.entries()) {
        if (now - value.timestamp > CACHE_TTL) {
          entityCache.delete(key);
        }
      }
    }

    return entity;
  }

  /**
   * Aplica filtros de dashboard (cross-filters, slicer filters, date range).
   * Extraido de StatsService para reutilizacao.
   */
  async applyDashboardFilters(
    where: Prisma.EntityDataWhereInput,
    options: DashboardFilterOptions,
    tenantId?: string,
  ): Promise<void> {
    // Helper: match JSONB field that could be a plain value or {value, label} object
    const jsonbFieldMatch = (fieldSlug: string, val: unknown): Prisma.EntityDataWhereInput => {
      if (typeof val === 'boolean' || typeof val === 'number') {
        return { data: { path: [fieldSlug], equals: val as Prisma.InputJsonValue } };
      }
      // String values: field could store "BMW" or {"value":"BMW","label":"BMW"}
      return {
        OR: [
          { data: { path: [fieldSlug], equals: val as Prisma.InputJsonValue } },
          { data: { path: [fieldSlug, 'value'], equals: val as Prisma.InputJsonValue } },
        ],
      };
    };

    // Parse JSON filters (cross-filters + slicer filters)
    if (options.filters) {
      let filters: Array<{ fieldSlug: string; operator: string; value: unknown; value2?: unknown; fieldType?: string }>;
      try {
        filters = JSON.parse(options.filters);
      } catch {
        filters = [];
      }

      if (Array.isArray(filters) && filters.length > 0) {
        if (!where.AND) where.AND = [];
        const andArray = where.AND as Prisma.EntityDataWhereInput[];

        // Collect parent/child field filters to resolve in batch (equals/in operators)
        const parentFilters: Array<{ slug: string; value: unknown; depth: number }> = [];
        const childFilters: Array<{ entitySlug: string; fieldSlug: string; value: unknown }> = [];

        // Collect cross-entity filters for complex operators (contains, gt, between, etc.)
        const parentComplexFilters: Array<{ slug: string; depth: number; filter: { fieldType: string; operator: string; value: unknown; value2?: unknown } }> = [];
        const childComplexFilters: Array<{ entitySlug: string; fieldSlug: string; filter: { fieldType: string; operator: string; value: unknown; value2?: unknown } }> = [];
        const hasChildrenFilters: Array<{ subEntitySlug: string; value: boolean }> = [];

        for (const filter of filters) {
          if (filter.operator === 'equals' && filter.value !== undefined) {
            // Cross-filter: exact match on JSONB field
            let val: unknown = filter.value;
            if (val === 'true') val = true;
            else if (val === 'false') val = false;
            else if (val === '(vazio)') continue;

            if (filter.fieldSlug.startsWith('parent.')) {
              // Parent field filter — collect for batch resolution
              parentFilters.push({ ...parentPath(filter.fieldSlug), value: val });
            } else if (filter.fieldSlug.startsWith('child.')) {
              // Child entity filter: child.<entitySlug>.<fieldSlug>
              const parts = filter.fieldSlug.split('.');
              if (parts.length >= 3) {
                childFilters.push({ entitySlug: parts[1], fieldSlug: parts.slice(2).join('.'), value: val });
              }
            } else if (filter.fieldSlug.startsWith('_hasChildren:')) {
              const subSlug = filter.fieldSlug.split(':')[1];
              if (subSlug) {
                hasChildrenFilters.push({
                  subEntitySlug: subSlug,
                  value: val === true || val === 'true',
                });
              }
            } else {
              andArray.push(jsonbFieldMatch(filter.fieldSlug, val));
            }
          } else if (filter.operator === 'in' && Array.isArray(filter.value)) {
            // Multi-select cross-filter: match ANY of the values in JSONB field
            const values = (filter.value as string[]).map((v) => {
              if (v === 'true') return true;
              if (v === 'false') return false;
              return v;
            });
            if (filter.fieldSlug.startsWith('parent.')) {
              // Parent multi-select: collect each value as a separate parent filter possibility
              for (const val of values) {
                parentFilters.push({ ...parentPath(filter.fieldSlug), value: val });
              }
            } else if (filter.fieldSlug.startsWith('child.')) {
              const parts = filter.fieldSlug.split('.');
              if (parts.length >= 3) {
                for (const val of values) {
                  childFilters.push({ entitySlug: parts[1], fieldSlug: parts.slice(2).join('.'), value: val });
                }
              }
            } else {
              // OR across values: record matches if field equals ANY value
              andArray.push({
                OR: values.map((val) => jsonbFieldMatch(filter.fieldSlug, val)),
              });
            }
          } else if (filter.operator === 'range') {
            // Numeric range slicer
            const range = filter.value as { min?: number; max?: number };
            if (range?.min !== undefined) {
              andArray.push({
                data: { path: [filter.fieldSlug], gte: range.min },
              });
            }
            if (range?.max !== undefined) {
              andArray.push({
                data: { path: [filter.fieldSlug], lte: range.max },
              });
            }
          } else if (filter.operator === 'relative') {
            // Relative date filter on createdAt
            const now = new Date();
            let start: Date | undefined;
            const rel = filter.value as string;
            if (rel === 'last7days') { start = new Date(now); start.setDate(start.getDate() - 7); }
            else if (rel === 'last30days') { start = new Date(now); start.setDate(start.getDate() - 30); }
            else if (rel === 'last90days') { start = new Date(now); start.setDate(start.getDate() - 90); }
            else if (rel === 'thisMonth') { start = new Date(now.getFullYear(), now.getMonth(), 1); }
            else if (rel === 'thisQuarter') { const q = Math.floor(now.getMonth() / 3); start = new Date(now.getFullYear(), q * 3, 1); }
            else if (rel === 'thisYear') { start = new Date(now.getFullYear(), 0, 1); }
            if (start) andArray.push({ createdAt: { gte: start, lte: now } });
          } else {
            // All other operators (contains, startsWith, endsWith, gt, gte, lt, lte, between, isEmpty, isNotEmpty)
            // Use buildFilterClause for proper type-aware filter construction
            const filterFieldType = (filter as { fieldType?: string }).fieldType || 'text';

            if (filter.fieldSlug.startsWith('parent.')) {
              parentComplexFilters.push({
                ...parentPath(filter.fieldSlug),
                filter: { fieldType: filterFieldType, operator: filter.operator, value: filter.value, value2: (filter as { value2?: unknown }).value2 },
              });
            } else if (filter.fieldSlug.startsWith('child.')) {
              const parts = filter.fieldSlug.split('.');
              if (parts.length >= 3) {
                childComplexFilters.push({
                  entitySlug: parts[1],
                  fieldSlug: parts.slice(2).join('.'),
                  filter: { fieldType: filterFieldType, operator: filter.operator, value: filter.value, value2: (filter as { value2?: unknown }).value2 },
                });
              }
            } else if (filter.fieldSlug.startsWith('_hasChildren:')) {
              const subSlug = filter.fieldSlug.split(':')[1];
              if (subSlug) {
                hasChildrenFilters.push({
                  subEntitySlug: subSlug,
                  value: filter.value === true || filter.value === 'true',
                });
              }
            } else {
              // Direct field filter via buildFilterClause
              const clause = buildFilterClause(filter.fieldSlug, filterFieldType, filter.operator, filter.value, (filter as { value2?: unknown }).value2);
              if (clause) andArray.push(clause);
            }
          }
        }

        // Resolve parent field filters: find parent IDs that match, then filter by parentRecordId.
        // If the entity is NOT a sub-entity (no records with parentRecordId), fall back to
        // applying the filter directly on the field (strip "parent." prefix).
        // Um grupo por nivel (pai, avo, ...): o registro do nivel casa com todas as condicoes do grupo
        for (const depth of [...new Set(parentFilters.map((pf) => pf.depth))]) {
          // Group by slug: same slug → OR (multi-select), different slugs → AND
          const bySlug = new Map<string, unknown[]>();
          for (const pf of parentFilters.filter((f) => f.depth === depth)) {
            if (!bySlug.has(pf.slug)) bySlug.set(pf.slug, []);
            bySlug.get(pf.slug)!.push(pf.value);
          }

          // Check if this entity actually has sub-entity records (parentRecordId != null)
          // Search BOTH active and archived tables
          const entityId = where.entityId as string | undefined;
          const [hasParentsActive, hasParentsArchived] = entityId
            ? await Promise.all([
                this.prisma.entityData.count({
                  where: { entityId, parentRecordId: { not: null } },
                  take: 1,
                }),
                this.prisma.archivedEntityData.count({
                  where: { entityId, parentRecordId: { not: null } },
                  take: 1,
                }),
              ])
            : [0, 0];
          const hasParents = hasParentsActive + hasParentsArchived;

          if (hasParents > 0) {
            // Entity IS a sub-entity: resolve via parentRecordId
            const parentConditions: Prisma.EntityDataWhereInput[] = [];
            for (const [slug, values] of bySlug) {
              if (values.length === 1) {
                parentConditions.push(jsonbFieldMatch(slug, values[0]));
              } else {
                parentConditions.push({
                  OR: values.map((val) => jsonbFieldMatch(slug, val)),
                });
              }
            }

            const parentWhere: Prisma.EntityDataWhereInput = { AND: parentConditions };
            if (tenantId) parentWhere.tenantId = tenantId;

            // Search parents in BOTH active and archived tables
            const [activeParents, archivedParents] = await Promise.all([
              this.prisma.entityData.findMany({
                where: parentWhere,
                select: { id: true },
              }),
              this.prisma.archivedEntityData.findMany({
                where: parentWhere as Prisma.ArchivedEntityDataWhereInput,
                select: { id: true },
              }),
            ]);
            const parentIds = [
              ...activeParents.map((p) => p.id),
              ...archivedParents.map((p) => p.id),
            ];

            // Avo/bisavo: desce ate o nivel logo acima deste registro
            const ids = depth > 1 ? await this.descendantIds(parentIds, depth - 1, tenantId) : parentIds;
            andArray.push({
              parentRecordId: ids.length > 0 ? { in: ids } : { equals: '__no_match__' },
            });
          } else {
            // Entity is NOT a sub-entity: strip "parent." prefix and apply as direct field filter
            this.logger.log(`[PARENT_FILTER] NOT sub-entity, applying direct field filter`);
            for (const [slug, values] of bySlug) {
              if (values.length === 1) {
                andArray.push(jsonbFieldMatch(slug, values[0]));
              } else {
                andArray.push({
                  OR: values.map((val) => jsonbFieldMatch(slug, val)),
                });
              }
            }
          }
        }

        // Resolve child entity filters: find children that match, then filter parent by ID
        // child.<entitySlug>.<fieldSlug> = value → show parents that have matching children
        if (childFilters.length > 0) {
          // Group child filters by entity slug
          const byEntity = new Map<string, Array<{ fieldSlug: string; value: unknown }>>();
          for (const cf of childFilters) {
            if (!byEntity.has(cf.entitySlug)) byEntity.set(cf.entitySlug, []);
            byEntity.get(cf.entitySlug)!.push({ fieldSlug: cf.fieldSlug, value: cf.value });
          }

          for (const [childEntitySlug, fieldFilters] of byEntity) {
            // Find the child entity ID (scoped to tenant)
            const childEntityWhere: Prisma.EntityWhereInput = { slug: childEntitySlug };
            if (tenantId) childEntityWhere.tenantId = tenantId;

            const childEntity = await this.prisma.entity.findFirst({
              where: childEntityWhere,
              select: { id: true },
            });
            if (!childEntity) continue;

            // Group by fieldSlug: same field → OR (multi-select), different fields → AND
            const byField = new Map<string, unknown[]>();
            for (const ff of fieldFilters) {
              if (!byField.has(ff.fieldSlug)) byField.set(ff.fieldSlug, []);
              byField.get(ff.fieldSlug)!.push(ff.value);
            }

            const childConditions: Prisma.EntityDataWhereInput[] = [];
            for (const [fieldSlug, values] of byField) {
              if (values.length === 1) {
                childConditions.push(jsonbFieldMatch(fieldSlug, values[0]));
              } else {
                childConditions.push({
                  OR: values.map((val) => jsonbFieldMatch(fieldSlug, val)),
                });
              }
            }

            // Find child records that match and collect their parentRecordIds (scoped to tenant)
            // Search BOTH active and archived tables
            const childWhere: Prisma.EntityDataWhereInput = {
              entityId: childEntity.id,
              parentRecordId: { not: null },
              AND: childConditions,
            };
            if (tenantId) childWhere.tenantId = tenantId;

            const [activeChildren, archivedChildren] = await Promise.all([
              this.prisma.entityData.findMany({
                where: childWhere,
                select: { parentRecordId: true },
                distinct: ['parentRecordId'],
              }),
              this.prisma.archivedEntityData.findMany({
                where: childWhere as Prisma.ArchivedEntityDataWhereInput,
                select: { parentRecordId: true },
                distinct: ['parentRecordId'],
              }),
            ]);
            // Todos os ancestrais dos registros que casam (filtro de neto chega ao avo, e acima)
            const matchedParentIds = await this.withAncestorIds([
              ...activeChildren.map((c) => c.parentRecordId),
              ...archivedChildren.map((c) => c.parentRecordId),
            ].filter(Boolean) as string[], tenantId);

            andArray.push({
              id: matchedParentIds.length > 0 ? { in: matchedParentIds } : { equals: '__no_match__' },
            });
          }
        }

        // Resolve complex parent filters (operators other than equals/in)
        if (parentComplexFilters.length > 0) {
          const entityId = where.entityId as string | undefined;
          const [hasParentsActive, hasParentsArchived] = entityId
            ? await Promise.all([
                this.prisma.entityData.count({
                  where: { entityId, parentRecordId: { not: null } },
                  take: 1,
                }),
                this.prisma.archivedEntityData.count({
                  where: { entityId, parentRecordId: { not: null } },
                  take: 1,
                }),
              ])
            : [0, 0];
          const hasParents = hasParentsActive + hasParentsArchived;

          if (hasParents > 0) {
            // Entity IS a sub-entity: resolve via parentRecordId (um grupo por nivel)
            for (const depth of [...new Set(parentComplexFilters.map((pf) => pf.depth))]) {
            const parentConditions: Prisma.EntityDataWhereInput[] = [];
            for (const pf of parentComplexFilters.filter((f) => f.depth === depth)) {
              const clause = buildFilterClause(pf.slug, pf.filter.fieldType, pf.filter.operator, pf.filter.value, pf.filter.value2);
              if (clause) parentConditions.push(clause);
            }

            if (parentConditions.length > 0) {
              const parentWhere: Prisma.EntityDataWhereInput = { AND: parentConditions };
              if (tenantId) parentWhere.tenantId = tenantId;

              const [activeParents, archivedParents] = await Promise.all([
                this.prisma.entityData.findMany({
                  where: parentWhere,
                  select: { id: true },
                }),
                this.prisma.archivedEntityData.findMany({
                  where: parentWhere as Prisma.ArchivedEntityDataWhereInput,
                  select: { id: true },
                }),
              ]);
              const parentIds = [
                ...activeParents.map((p) => p.id),
                ...archivedParents.map((p) => p.id),
              ];

              const ids = depth > 1 ? await this.descendantIds(parentIds, depth - 1, tenantId) : parentIds;
              andArray.push({
                parentRecordId: ids.length > 0 ? { in: ids } : { equals: '__no_match__' },
              });
            }
            }
          } else {
            // Entity is NOT a sub-entity: strip prefix and apply as direct field filter
            this.logger.log(`[PARENT_COMPLEX_FILTER] NOT sub-entity, applying direct field filter`);
            for (const pf of parentComplexFilters) {
              const clause = buildFilterClause(pf.slug, pf.filter.fieldType, pf.filter.operator, pf.filter.value, pf.filter.value2);
              if (clause) andArray.push(clause);
            }
          }
        }

        // Resolve complex child entity filters (operators other than equals/in)
        if (childComplexFilters.length > 0) {
          // Group by entity slug
          const byEntity = new Map<string, Array<{ fieldSlug: string; filter: { fieldType: string; operator: string; value: unknown; value2?: unknown } }>>();
          for (const cf of childComplexFilters) {
            if (!byEntity.has(cf.entitySlug)) byEntity.set(cf.entitySlug, []);
            byEntity.get(cf.entitySlug)!.push({ fieldSlug: cf.fieldSlug, filter: cf.filter });
          }

          for (const [childEntitySlug, fieldFilters] of byEntity) {
            const childEntityWhere: Prisma.EntityWhereInput = { slug: childEntitySlug };
            if (tenantId) childEntityWhere.tenantId = tenantId;

            const childEntity = await this.prisma.entity.findFirst({
              where: childEntityWhere,
              select: { id: true },
            });
            if (!childEntity) continue;

            const childConditions: Prisma.EntityDataWhereInput[] = [];
            for (const ff of fieldFilters) {
              const clause = buildFilterClause(ff.fieldSlug, ff.filter.fieldType, ff.filter.operator, ff.filter.value, ff.filter.value2);
              if (clause) childConditions.push(clause);
            }

            if (childConditions.length === 0) continue;

            const childWhere: Prisma.EntityDataWhereInput = {
              entityId: childEntity.id,
              parentRecordId: { not: null },
              AND: childConditions,
            };
            if (tenantId) childWhere.tenantId = tenantId;

            const [activeChildren, archivedChildren] = await Promise.all([
              this.prisma.entityData.findMany({
                where: childWhere,
                select: { parentRecordId: true },
                distinct: ['parentRecordId'],
              }),
              this.prisma.archivedEntityData.findMany({
                where: childWhere as Prisma.ArchivedEntityDataWhereInput,
                select: { parentRecordId: true },
                distinct: ['parentRecordId'],
              }),
            ]);
            // Todos os ancestrais dos registros que casam (filtro de neto chega ao avo, e acima)
            const matchedParentIds = await this.withAncestorIds([
              ...activeChildren.map((c) => c.parentRecordId),
              ...archivedChildren.map((c) => c.parentRecordId),
            ].filter(Boolean) as string[], tenantId);

            andArray.push({
              id: matchedParentIds.length > 0 ? { in: matchedParentIds } : { equals: '__no_match__' },
            });
          }
        }

        // Resolve _hasChildren filters (active + archived children)
        if (hasChildrenFilters.length > 0) {
          for (const hcf of hasChildrenFilters) {
            const childEntityWhere: Prisma.EntityWhereInput = { slug: hcf.subEntitySlug };
            if (tenantId) childEntityWhere.tenantId = tenantId;

            const childEntity = await this.prisma.entity.findFirst({
              where: childEntityWhere,
              select: { id: true },
            });
            if (!childEntity) continue;

            const childWhere = {
              entityId: childEntity.id,
              parentRecordId: { not: null } as { not: null },
              ...(tenantId && { tenantId }),
            };
            const [activeChildren, archivedChildren] = await Promise.all([
              this.prisma.entityData.findMany({
                where: childWhere,
                select: { parentRecordId: true },
                distinct: ['parentRecordId'],
              }),
              this.prisma.archivedEntityData.findMany({
                where: childWhere as Prisma.ArchivedEntityDataWhereInput,
                select: { parentRecordId: true },
                distinct: ['parentRecordId'],
              }),
            ]);
            // Todos os ancestrais: "tem NC" vale tambem para a operacao (avo da NC), e acima
            const parentIdsWithChildren = await this.withAncestorIds([
              ...new Set([
                ...activeChildren.map((c) => c.parentRecordId),
                ...archivedChildren.map((c) => c.parentRecordId),
              ].filter(Boolean)),
            ] as string[], tenantId);

            if (hcf.value) {
              // Has children
              andArray.push({
                id: parentIdsWithChildren.length > 0 ? { in: parentIdsWithChildren } : { equals: '__no_match__' },
              });
            } else {
              // No children
              if (parentIdsWithChildren.length > 0) {
                andArray.push({ id: { notIn: parentIdsWithChildren } });
              }
              // else: no records have children, so no filter needed
            }
          }
        }
      }
    }

    // Date range filter
    if (options.dateStart && options.dateEnd) {
      if (!where.AND) where.AND = [];
      const andArray = where.AND as Prisma.EntityDataWhereInput[];
      andArray.push({
        createdAt: {
          gte: new Date(options.dateStart),
          lte: new Date(options.dateEnd + 'T23:59:59.999Z'),
        },
      });
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private helpers
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Aplica escopo de acesso baseado na CustomRole.
   * scope='own' → so registros criados pelo usuario; 'team' → criados por ele ou
   * por alguem das equipes dele.
   */
  private async applyScopeFromCustomRole(
    where: Prisma.EntityDataWhereInput,
    user: CurrentUser,
    entity: { id: string; slug: string; fields: unknown },
  ): Promise<void> {
    const clientWhere = await this.clientScopeFor(user, entity);
    if (clientWhere) {
      where.AND = [...((where.AND as Prisma.EntityDataWhereInput[] | undefined) ?? []), clientWhere];
      return;
    }
    const ids = await this.customRoleService.getVisibleCreatorIds(user, entity.slug);
    const filter = creatorFilter(ids);
    if (filter) where.createdById = filter;
  }

  /**
   * Portal do cliente: com escopo 'client' na tabela, so o que e do cliente vinculado
   * (o registro dele, o que esta dentro dele e o que aponta para ele). null = outro escopo.
   */
  clientScopeFor(user: CurrentUser, entity: { id: string; slug: string; fields: unknown }): Promise<Prisma.EntityDataWhereInput | null> {
    return this.customRoleService.clientScopeFor(user, entity);
  }

  /**
   * Aplica filtros globais na query (entity.settings.globalFilters ou role dataFilters).
   */
  applyGlobalFilters(
    where: Prisma.EntityDataWhereInput,
    globalFilters: GlobalFilter[],
  ): void {
    if (!globalFilters || globalFilters.length === 0) return;

    if (!where.AND) {
      where.AND = [];
    }
    const andArray = where.AND as Prisma.EntityDataWhereInput[];

    for (const filter of globalFilters) {
      const { fieldSlug, fieldType, operator, value, value2 } = filter;
      const filterClause = buildFilterClause(fieldSlug, fieldType, operator, value, value2);
      if (filterClause) {
        andArray.push(filterClause);
      }
    }
  }

  /**
   * Aplica filtros de dados por role na query.
   * Cargos com allAccess nao recebem filtros.
   */
  applyRoleDataFilters(
    where: Prisma.EntityDataWhereInput,
    user: CurrentUser,
    entitySlug: string,
  ): void {
    // Acesso total ao tenant não recebe filtros de dados (vê todos os registros
    // do tenant); demais derivam de permissions[]/'*'.
    if (hasFullTenantAccess(user.customRole?.modulePermissions)) {
      return;
    }
    if (!user.customRole) return;

    const roleFilters = this.customRoleService.getRoleDataFilters(
      user.customRole as { permissions: unknown; modulePermissions?: unknown },
      entitySlug,
    );

    if (roleFilters.length > 0) {
      this.applyGlobalFilters(where, roleFilters as unknown as GlobalFilter[]);
      this.logger.log(`Applied ${roleFilters.length} role data filters for user ${user.id} on ${entitySlug}`);
    }
  }

  /**
   * Aplica filtros do usuario passados via query parameter (JSON stringified).
   * Suporta prefixos cross-entity: parent.<fieldSlug>, child.<entitySlug>.<fieldSlug>,
   * e filtros virtuais _hasChildren:<subEntitySlug>.
   */
  private async applyUserFilters(
    where: Prisma.EntityDataWhereInput,
    filtersJson: string,
    tenantId?: string,
  ): Promise<void> {
    try {
      const filters = JSON.parse(filtersJson) as GlobalFilter[];
      if (!Array.isArray(filters) || filters.length === 0) return;

      const normalFilters: GlobalFilter[] = [];
      const parentFilters: Array<{ slug: string; depth: number; filter: GlobalFilter }> = [];
      const childFilters: Array<{ entitySlug: string; fieldSlug: string; filter: GlobalFilter }> = [];
      const hasChildrenFilters: Array<{ subEntitySlug: string; value: boolean }> = [];

      for (const filter of filters) {
        if (filter.fieldSlug.startsWith('parent.')) {
          parentFilters.push({
            ...parentPath(filter.fieldSlug),
            filter,
          });
        } else if (filter.fieldSlug.startsWith('child.')) {
          const parts = filter.fieldSlug.split('.');
          if (parts.length >= 3) {
            childFilters.push({
              entitySlug: parts[1],
              fieldSlug: parts.slice(2).join('.'),
              filter,
            });
          }
        } else if (filter.fieldSlug.startsWith('_hasChildren:')) {
          const subSlug = filter.fieldSlug.split(':')[1];
          if (subSlug) {
            hasChildrenFilters.push({
              subEntitySlug: subSlug,
              value: filter.value === true || filter.value === 'true',
            });
          }
        } else {
          normalFilters.push(filter);
        }
      }

      // Apply normal filters via existing method
      if (normalFilters.length > 0) {
        this.applyGlobalFilters(where, normalFilters);
      }

      // Resolve cross-entity filters
      if (parentFilters.length > 0 || childFilters.length > 0 || hasChildrenFilters.length > 0) {
        if (!where.AND) where.AND = [];
        const andArray = where.AND as Prisma.EntityDataWhereInput[];

        // Parent field filters: find parent records matching condition, then filter by parentRecordId
        if (parentFilters.length > 0) {
          const entityId = where.entityId as string | undefined;
          const hasParents = entityId
            ? await this.prisma.entityData.count({
                where: { entityId, parentRecordId: { not: null } },
                take: 1,
              })
            : 0;

          if (hasParents > 0) {
            // Build filter clauses for parent records (um grupo por nivel: pai, avo, ...)
            for (const depth of [...new Set(parentFilters.map((pf) => pf.depth))]) {
              const parentConditions: Prisma.EntityDataWhereInput[] = [];
              for (const pf of parentFilters.filter((f) => f.depth === depth)) {
                const clause = buildFilterClause(pf.slug, pf.filter.fieldType, pf.filter.operator, pf.filter.value, pf.filter.value2);
                if (clause) parentConditions.push(clause);
              }
              if (parentConditions.length === 0) continue;

              const parentWhere: Prisma.EntityDataWhereInput = { AND: parentConditions };
              if (tenantId) parentWhere.tenantId = tenantId;

              const parentRecords = await this.prisma.entityData.findMany({
                where: parentWhere,
                select: { id: true },
              });
              const parentIds = parentRecords.map((p) => p.id);
              const ids = depth > 1 ? await this.descendantIds(parentIds, depth - 1, tenantId) : parentIds;
              andArray.push({
                parentRecordId: ids.length > 0 ? { in: ids } : { equals: '__no_match__' },
              });
            }
          } else {
            // Not a sub-entity: strip prefix and apply as direct field filter
            for (const pf of parentFilters) {
              const clause = buildFilterClause(pf.slug, pf.filter.fieldType, pf.filter.operator, pf.filter.value, pf.filter.value2);
              if (clause) andArray.push(clause);
            }
          }
        }

        // Child entity filters: find children matching condition, then filter parent by ID
        if (childFilters.length > 0) {
          // Group by entity slug
          const byEntity = new Map<string, Array<{ fieldSlug: string; filter: GlobalFilter }>>();
          for (const cf of childFilters) {
            if (!byEntity.has(cf.entitySlug)) byEntity.set(cf.entitySlug, []);
            byEntity.get(cf.entitySlug)!.push({ fieldSlug: cf.fieldSlug, filter: cf.filter });
          }

          for (const [childEntitySlug, fieldFilters] of byEntity) {
            const childEntityWhere: Prisma.EntityWhereInput = { slug: childEntitySlug };
            if (tenantId) childEntityWhere.tenantId = tenantId;

            const childEntity = await this.prisma.entity.findFirst({
              where: childEntityWhere,
              select: { id: true },
            });
            if (!childEntity) continue;

            const childConditions: Prisma.EntityDataWhereInput[] = [];
            for (const ff of fieldFilters) {
              const clause = buildFilterClause(ff.fieldSlug, ff.filter.fieldType, ff.filter.operator, ff.filter.value, ff.filter.value2);
              if (clause) childConditions.push(clause);
            }

            if (childConditions.length === 0) continue;

            const childWhere: Prisma.EntityDataWhereInput = {
              entityId: childEntity.id,
              parentRecordId: { not: null },
              AND: childConditions,
            };
            if (tenantId) childWhere.tenantId = tenantId;

            const childRecords = await this.prisma.entityData.findMany({
              where: childWhere,
              select: { parentRecordId: true },
              distinct: ['parentRecordId'],
            });
            const parentIds = await this.withAncestorIds(childRecords.map((c) => c.parentRecordId).filter(Boolean) as string[], tenantId);
            andArray.push({
              id: parentIds.length > 0 ? { in: parentIds } : { equals: '__no_match__' },
            });
          }
        }

        // Has children filters (active + archived children)
        if (hasChildrenFilters.length > 0) {
          for (const hcf of hasChildrenFilters) {
            const childEntityWhere: Prisma.EntityWhereInput = { slug: hcf.subEntitySlug };
            if (tenantId) childEntityWhere.tenantId = tenantId;

            const childEntity = await this.prisma.entity.findFirst({
              where: childEntityWhere,
              select: { id: true },
            });
            if (!childEntity) continue;

            const childWhere = {
              entityId: childEntity.id,
              parentRecordId: { not: null } as { not: null },
              ...(tenantId && { tenantId }),
            };
            const [activeChildren, archivedChildren] = await Promise.all([
              this.prisma.entityData.findMany({
                where: childWhere,
                select: { parentRecordId: true },
                distinct: ['parentRecordId'],
              }),
              this.prisma.archivedEntityData.findMany({
                where: childWhere as Prisma.ArchivedEntityDataWhereInput,
                select: { parentRecordId: true },
                distinct: ['parentRecordId'],
              }),
            ]);
            // Todos os ancestrais: "tem NC" vale tambem para a operacao (avo da NC), e acima
            const parentIdsWithChildren = await this.withAncestorIds([
              ...new Set([
                ...activeChildren.map((c) => c.parentRecordId),
                ...archivedChildren.map((c) => c.parentRecordId),
              ].filter(Boolean)),
            ] as string[], tenantId);

            if (hcf.value) {
              // Has children
              andArray.push({
                id: parentIdsWithChildren.length > 0 ? { in: parentIdsWithChildren } : { equals: '__no_match__' },
              });
            } else {
              // No children
              if (parentIdsWithChildren.length > 0) {
                andArray.push({ id: { notIn: parentIdsWithChildren } });
              }
              // else: no records have children, so no filter needed
            }
          }
        }
      }
    } catch (e) {
      this.logger.warn(`Failed to parse filters param: ${e}`);
    }
  }

  /** Os `ids` mais todos os seus ancestrais (pais, avos, ...; ativos e arquivados). */
  private async withAncestorIds(ids: string[], tenantId?: string): Promise<string[]> {
    const all = new Set(ids);
    const tenant = tenantId ? Prisma.sql`AND "tenantId" = ${tenantId}` : Prisma.empty;
    let level = [...all];
    for (let i = 0; i < RELATION_MAX_DEPTH && level.length > 0; i++) {
      const rows = await this.prisma.$queryRaw<Array<{ pid: string }>>(Prisma.sql`
        SELECT DISTINCT "parentRecordId" AS pid FROM (
          SELECT "parentRecordId" FROM "EntityData" WHERE id = ANY(${level}::text[]) ${tenant}
          UNION ALL
          SELECT "parentRecordId" FROM "ArchivedEntityData" WHERE id = ANY(${level}::text[]) ${tenant}
        ) x WHERE "parentRecordId" IS NOT NULL`);
      level = rows.map((r) => r.pid).filter((id) => !all.has(id));
      for (const id of level) all.add(id);
    }
    return [...all];
  }

  /** Registros (ativos e arquivados) `levels` niveis abaixo de `ids` (1 = filhos, 2 = netos). */
  private async descendantIds(ids: string[], levels: number, tenantId?: string): Promise<string[]> {
    const tenant = tenantId ? Prisma.sql`AND "tenantId" = ${tenantId}` : Prisma.empty;
    let level = ids;
    for (let i = 0; i < levels && level.length > 0; i++) {
      const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM "EntityData" WHERE "parentRecordId" = ANY(${level}::text[]) ${tenant}
        UNION ALL
        SELECT id FROM "ArchivedEntityData" WHERE "parentRecordId" = ANY(${level}::text[]) ${tenant}`);
      level = rows.map((r) => r.id);
    }
    return level;
  }

  /**
   * Aplica busca textual nos searchFields da entidade.
   */
  private applySearchClause(
    where: Prisma.EntityDataWhereInput,
    search: string,
    entity: Entity,
    hidden: Set<string> = new Set(),
  ): void {
    const settings = entity.settings as { searchFields?: string[] } | null;
    const configured = settings?.searchFields || [];
    const searchFields = configured.filter((f) => !hidden.has(f));
    if (configured.length > 0 && searchFields.length === 0) {
      where.OR = [{ id: { in: [] } }]; // so havia campo oculto para buscar
      return;
    }

    if (searchFields.length > 0) {
      const searchVariants = [search];
      if (search !== search.toUpperCase()) searchVariants.push(search.toUpperCase());
      if (search !== search.toLowerCase()) searchVariants.push(search.toLowerCase());

      where.OR = searchFields.flatMap((field: string) =>
        searchVariants.map(term => ({
          data: {
            path: [field],
            string_contains: term,
          },
        }))
      );
    }
  }
}
