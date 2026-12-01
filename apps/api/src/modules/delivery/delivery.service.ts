import { BadRequestException, ConflictException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, type Entity } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CurrentUser } from '../../common/types';
import { getEffectiveTenantId } from '../../common/utils/tenant.util';
import { EntityDataQueryService } from '../../common/services/entity-data-query.service';
import { DataService } from '../data/data.service';
import { DashboardTemplateService } from '../dashboard-template/dashboard-template.service';
import { AiWorkspaceService } from '../ai-builder/ai-workspace.service';
import { DEFAULT_STORES, MENU, MENU_STORES_KEY, deliveryStarterDraft, fakeCustomer, menuStoresTable, type StarterField } from './delivery-starter';
import { matchKey, mostCommon, storePrice } from './menu-model';
import { invalidateEntityQueryCache } from '../../common/services/entity-query-cache';
import { slugify } from '../ai-builder/ai-proposal-normalizer';
import { IfoodClient } from './ifood.client';
import { Food99Client } from './food99.client';
import type { MenuSyncResult } from './ifood-menu.service';

/** Onde o modelo ficou (slugs das tabelas criadas) e o modo demonstracao. */
export interface DeliveryConfig {
  /** menuStores: "Lojas que vendem" dentro do produto (centrais montadas antes dela nao tem). */
  tables: { stores: string; menu: string; orders: string; items: string; menuStores?: string };
  dashboardId?: string;
  /** Pedidos de demonstracao chegando sozinhos ate `until` (epoch ms), um a cada `every` min. */
  demo?: { until: number; every: number; last: number };
  /** Lojas ligadas ao iFood: codigo da loja no iFood -> loja da central. */
  ifood?: IfoodLinks;
  /** Lojas ligadas a 99Food: app_shop_id -> loja da central. */
  food99?: Food99Links;
}

export interface Food99Links {
  on: boolean;
  stores: Record<string, { storeId: string; store: string; name?: string }>;
  /** Link de autorizacao aberto: so lojas autorizadas enquanto ele vale aparecem para esta empresa. */
  pending?: { url: string; at: number; until: number; candidates?: Array<{ appShopId: string; name: string }> };
  /** Lojas ja autorizadas achadas pelo ID da loja na 99 (autorizadas fora da janela do link). */
  found?: Array<{ appShopId: string; name: string }>;
  /** Token de cada loja (cifrado com secret-box). */
  tokens?: Record<string, { token: string; until: number }>;
}

export interface IfoodLinks {
  on: boolean;
  merchants: Record<string, { storeId: string; store: string; name?: string }>;
  /** Autorizacao do dono (tokens cifrados com secret-box) e as lojas que ele liberou. */
  auth?: {
    access: string; refresh: string; accessUntil: number;
    merchants: Array<{ id: string; name: string }>;
    at: string; by?: string | null; broken?: string | null;
  };
  /** Ultima importacao do cardapio do iFood. */
  menu?: MenuSyncResult;
  /** Codigo esperando o dono confirmar no Portal do Parceiro (verificador cifrado). */
  pending?: { verifier: string; userCode: string; url: string; until: number };
}

export type DeliveryEntities = { stores: Entity; menu: Entity; orders: Entity; items: Entity; menuStores?: Entity };

type Option = { value: string; label: string };
type RawField = { slug: string; type: string; options?: Array<string | Option> };

const DEMO_TICK_MS = 30_000;
const SPAN = { quarter: 3, third: 4, half: 6, full: 12 } as const;
const KEYS = { stores: 'lojas', menu: 'cardapio', orders: 'pedidos', items: 'itens-do-pedido', menuStores: MENU_STORES_KEY } as const;
/** Campos do item do cardapio antigo (uma linha por loja) que passam para a linha da loja. */
const OLD_MENU_FIELDS = ['loja', 'codigo_app', 'ativo'];

/** Sorteio simples (Math.random basta: so dados de demonstracao). */
const rand = () => Math.random();
const pick = <T,>(list: readonly T[]) => list[Math.floor(rand() * list.length)];
const money = (n: number) => Math.round(n * 100) / 100;

/**
 * Central de pedidos de delivery (fase 1): monta o modelo pelo construtor, guarda a
 * configuracao na empresa e gera pedidos de demonstracao (como se viessem do iFood e
 * da 99Food) ate os conectores de verdade existirem.
 */
@Injectable()
export class DeliveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DeliveryService.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly workspace: AiWorkspaceService,
    private readonly dataService: DataService,
    private readonly dashboardService: DashboardTemplateService,
    private readonly queryService: EntityDataQueryService,
    private readonly ifood: IfoodClient,
    private readonly food99: Food99Client,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.demoTick(), DEMO_TICK_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async config(tenantId: string): Promise<DeliveryConfig | null> {
    const t = await this.prisma.tenant.findFirst({ where: { id: tenantId }, select: { settings: true } });
    const d = ((t?.settings || {}) as { delivery?: DeliveryConfig }).delivery;
    return d?.tables ? d : null;
  }

  async saveConfig(tenantId: string, patch: Partial<DeliveryConfig> | null) {
    const t = await this.prisma.tenant.findFirst({ where: { id: tenantId }, select: { settings: true } });
    const settings = { ...((t?.settings || {}) as Record<string, unknown>) };
    const current = (settings.delivery || {}) as DeliveryConfig;
    settings.delivery = patch === null ? undefined : { ...current, ...patch };
    await this.prisma.tenant.update({ where: { id: tenantId }, data: { settings: settings as Prisma.InputJsonValue } });
  }

  async entities(tenantId: string, cfg: DeliveryConfig): Promise<DeliveryEntities> {
    const rows = await this.prisma.entity.findMany({ where: { tenantId, slug: { in: Object.values(cfg.tables) } } });
    const by = (slug: string) => {
      const e = rows.find((r) => r.slug === slug);
      if (!e) throw new BadRequestException('A estrutura de delivery foi apagada ou renomeada. Monte de novo.');
      return e;
    };
    return {
      stores: by(cfg.tables.stores), menu: by(cfg.tables.menu), orders: by(cfg.tables.orders), items: by(cfg.tables.items),
      ...(cfg.tables.menuStores ? { menuStores: by(cfg.tables.menuStores) } : {}),
    };
  }

  /** Valor gravado de uma opcao pelo nome (o construtor gera o valor a partir do nome). */
  optionValue(entity: Entity, field: string, label: string): string {
    const f = ((entity.fields as unknown as RawField[]) || []).find((x) => x.slug === field);
    const o = (f?.options || []).map((x) => (typeof x === 'string' ? { value: x, label: x } : x)).find((x) => x.label === label);
    return o?.value ?? label;
  }

  /**
   * Inclui no fim do formulario os campos que faltam numa tabela ja montada (centrais
   * criadas antes do campo existir). `related` resolve as tabelas das relacoes.
   */
  async ensureFields(entity: Entity, defs: StarterField[], related: Partial<Record<string, Entity>> = {}): Promise<Entity> {
    const fields = (entity.fields as unknown as Array<{ slug: string; gridRow?: number }>) || [];
    const missing = defs.filter((d) => !fields.some((f) => f.slug === d.key));
    if (missing.length === 0) return entity;
    let row = Math.max(0, ...fields.map((f) => f.gridRow ?? 0)) + 1;
    let col = 1;
    const added = missing.map((d) => {
      const span = SPAN[d.width ?? 'full'];
      if (col + span > 13) { row++; col = 1; }
      const target = d.relatedTable ? related[d.relatedTable] : undefined;
      const field = {
        name: d.key, slug: d.key, type: d.type === 'relation' && !target ? 'text' : d.type, label: d.label,
        ...(d.helpText ? { helpText: d.helpText } : {}),
        ...(target ? { relatedEntitySlug: target.slug, relatedEntityId: target.id, relatedDisplayField: (target.settings as { titleField?: string } | null)?.titleField || 'nome' } : {}),
        gridRow: row, gridColStart: col, gridColSpan: span,
      };
      col += span;
      return field;
    });
    const updated = await this.prisma.entity.update({ where: { id: entity.id }, data: { fields: [...fields, ...added] as unknown as Prisma.InputJsonValue } });
    invalidateEntityQueryCache(entity.slug);
    return updated;
  }

  /** Inclui uma opcao que falta num campo de lista (ex.: loja ou categoria nova vinda do app). */
  async ensureOption(entity: Entity, field: string, label: string): Promise<Entity> {
    if (!label || this.optionLabels(entity, field).includes(label)) return entity;
    const fields = ((entity.fields as unknown as Array<{ slug: string; options?: Array<string | { value: string; label: string; color?: string }> }>) || []).map((f) => ({ ...f }));
    const target = fields.find((f) => f.slug === field);
    if (!target) return entity;
    const options = (target.options || []).map((o) => (typeof o === 'string' ? { value: o, label: o } : o));
    const base = slugify(label, '_') || 'opcao';
    let value = base;
    for (let i = 2; options.some((o) => o.value === value); i++) value = `${base}_${i}`;
    target.options = [...options, { value, label, color: '#64748b' }];
    const updated = await this.prisma.entity.update({ where: { id: entity.id }, data: { fields: fields as unknown as Prisma.InputJsonValue } });
    invalidateEntityQueryCache(entity.slug);
    return updated;
  }

  /**
   * "Lojas que vendem" com a loja como titulo (o construtor so aceita texto e escolhia o
   * codigo do iFood, que aparecia no cabecalho da linha).
   */
  async ensureMenuStoresTitle(entity: Entity): Promise<Entity> {
    const settings = (entity.settings || {}) as Record<string, unknown>;
    if (settings.titleField === 'loja') return entity;
    const updated = await this.prisma.entity.update({ where: { id: entity.id }, data: { settings: { ...settings, titleField: 'loja' } as Prisma.InputJsonValue } });
    invalidateEntityQueryCache(entity.slug);
    return updated;
  }

  /**
   * Nome antigo "Item do cardapio" que sobra depois da migracao: o painel automatico da
   * tabela (nome e titulo da lista) e o campo do item do pedido. So troca o texto antigo
   * exato (nome mudado pela empresa fica como esta).
   */
  async renameOldMenuLabels(tenantId: string, e: DeliveryEntities) {
    const OLD = 'Item do cardápio';
    const dashboards = await this.prisma.dashboardTemplate.findMany({ where: { tenantId, entitySlug: e.menu.slug }, select: { id: true, name: true, widgets: true } });
    for (const d of dashboards) {
      const widgets = (d.widgets || {}) as Record<string, Record<string, unknown>>;
      const stale = Object.values(widgets).some((w) => w?.title === OLD);
      if (!d.name.startsWith(OLD) && !stale) continue;
      const renamed = Object.fromEntries(Object.entries(widgets).map(([k, w]) => [k, w?.title === OLD ? { ...w, title: e.menu.name } : w]));
      await this.prisma.dashboardTemplate.update({
        where: { id: d.id },
        data: { name: d.name.startsWith(OLD) ? `${e.menu.name}${d.name.slice(OLD.length)}` : d.name, widgets: renamed as Prisma.InputJsonValue },
      });
    }
    const fields = (e.items.fields as unknown as Array<Record<string, unknown>>) || [];
    if (fields.some((f) => f.slug === 'item_cardapio' && f.label === OLD)) {
      e.items = await this.prisma.entity.update({
        where: { id: e.items.id },
        data: { fields: fields.map((f) => (f.slug === 'item_cardapio' && f.label === OLD ? { ...f, label: 'Produto do cardápio' } : f)) as unknown as Prisma.InputJsonValue },
      });
      invalidateEntityQueryCache(e.items.slug);
    }
  }

  private optionLabels(entity: Entity, field: string): string[] {
    const f = ((entity.fields as unknown as RawField[]) || []).find((x) => x.slug === field);
    return (f?.options || []).map((x) => (typeof x === 'string' ? x : x.label));
  }

  async status(user: CurrentUser) {
    const tenantId = getEffectiveTenantId(user);
    const cfg = await this.config(tenantId);
    // O cartao do app mostra o estado mesmo antes de montar a central
    const connectors = (c?: DeliveryConfig) => ({
      ifood: !this.ifood.configured ? 'waiting-access'
        : c?.ifood?.auth?.broken ? 'reconnect'
          : c?.ifood?.auth && Object.keys(c.ifood.merchants ?? {}).length ? 'connected' : 'ready',
      food99: !this.food99.configured ? 'waiting-access'
        : Object.keys(c?.food99?.stores ?? {}).length ? 'connected' : 'ready',
    });
    if (!cfg) return { configured: false, defaultStores: DEFAULT_STORES, connectors: connectors() };
    // Central antiga: o cardapio passa para duas camadas na primeira vez que alguem abre
    if (!cfg.tables.menuStores) {
      const next = await this.ensureMenuModel(user, tenantId, cfg).catch((err) => {
        this.logger.warn(`Cardapio em duas camadas tenant=${tenantId}: ${(err as Error).message}`);
        return cfg;
      });
      cfg.tables = next.tables;
    }
    const e = await this.entities(tenantId, cfg).catch(() => null);
    if (!e) return { configured: false, broken: true, defaultStores: DEFAULT_STORES, connectors: connectors() };
    // Lojas pelo cargo de quem pede (pipeline central de leitura)
    const { where } = await this.queryService.buildWhere({ entitySlug: e.stores.slug, user });
    const stores = await this.prisma.entityData.findMany({ where, select: { id: true, data: true }, orderBy: { createdAt: 'asc' }, take: 50 });
    const demo = cfg.demo && cfg.demo.until > Date.now() ? cfg.demo : null;
    return {
      configured: true,
      tables: cfg.tables,
      dashboardId: cfg.dashboardId ?? null,
      stores: stores.map((s) => {
        const d = (s.data || {}) as Record<string, unknown>;
        return { id: s.id, name: String(d.nome ?? ''), active: d.ativa !== false, ifoodId: String(d.ifood_id ?? ''), food99Id: String(d.food99_id ?? '') };
      }),
      // Conectores: iFood e 99Food
      connectors: connectors(cfg),
      demo: demo ? { until: new Date(demo.until).toISOString(), every: demo.every } : null,
    };
  }

  /**
   * Monta o modelo: tabelas, painel com som, cargos e automacao pelo construtor (fica no
   * historico), depois lojas, cardapio e, se pedido, pedidos de exemplo das ultimas semanas.
   */
  async setup(user: CurrentUser, stores: string[] | undefined, history: boolean) {
    const tenantId = getEffectiveTenantId(user);
    if (await this.config(tenantId)) throw new ConflictException('A central de pedidos já está montada.');
    const names = [...new Set((stores?.length ? stores : DEFAULT_STORES).map((s) => s.trim()).filter(Boolean))].slice(0, 20);
    if (names.length === 0) throw new BadRequestException('Informe pelo menos uma loja.');

    const result = await this.workspace.apply({
      proposal: deliveryStarterDraft(names) as unknown as Record<string, unknown>,
      conversation: ['Montar a central de pedidos de delivery (Integrações → Apps conectados)'],
    }, user);
    if (result.failed) throw new BadRequestException(`Não deu para montar: ${result.failed.name}: ${result.failed.message}`);

    const tableIds = new Map(result.applied.filter((a) => a.module === 'table' && a.kind === 'create').map((a) => [a.key, a.id]));
    const rows = await this.prisma.entity.findMany({ where: { tenantId, id: { in: [...tableIds.values()] } }, select: { id: true, slug: true } });
    const slugOf = (key: string) => rows.find((r) => r.id === tableIds.get(key))?.slug;
    const tables = { stores: slugOf(KEYS.stores), menu: slugOf(KEYS.menu), orders: slugOf(KEYS.orders), items: slugOf(KEYS.items), menuStores: slugOf(KEYS.menuStores) };
    if (!tables.stores || !tables.menu || !tables.orders || !tables.items || !tables.menuStores) throw new BadRequestException('As tabelas de delivery não foram criadas.');
    const dashboardId = result.applied.find((a) => a.module === 'dashboard' && a.kind === 'create')?.id;
    if (dashboardId) await this.dashboardService.update(dashboardId, { settings: { newRecordAlert: true } }, user);
    const cfg: DeliveryConfig = { tables: tables as DeliveryConfig['tables'], dashboardId };
    await this.saveConfig(tenantId, cfg);

    // Lojas e cardapio (dados iniciais, gravados direto como numa importacao)
    const e = await this.entities(tenantId, cfg);
    e.menuStores = await this.ensureMenuStoresTitle(e.menuStores!);
    const seed = (entity: Entity, data: Record<string, unknown>, parentRecordId?: string) =>
      this.prisma.entityData.create({ data: { tenantId, entityId: entity.id, data: data as Prisma.InputJsonValue, parentRecordId: parentRecordId ?? null, createdById: user.id, updatedById: user.id } });
    const storeRows = [];
    for (const [i, name] of names.entries()) {
      storeRows.push(await seed(e.stores, { nome: name, ativa: true, telefone: `(11) 3${String(100 + i).padStart(3, '0')}-${String(1000 + i * 37).slice(-4)}`, endereco: `Endereço da ${name}` }));
    }
    // Cada produto vendido em todas as lojas pelo preco padrao
    for (const m of MENU) {
      const product = await seed(e.menu, { nome: m.nome, categoria: this.optionValue(e.menu, 'categoria', m.categoria), preco: m.preco });
      for (const [i, store] of storeRows.entries()) await seed(e.menuStores!, { loja: { value: store.id, label: names[i] }, preco_loja: null, ativo: true }, product.id);
    }
    if (history) await this.backfill(tenantId, e, user.id);
    return this.status(user);
  }

  private readonly migrating = new Map<string, Promise<DeliveryConfig>>();

  /**
   * Central montada antes do cardapio em duas camadas: cria "Lojas que vendem" dentro do
   * produto (pelo construtor, com historico, dando aos cargos que veem o cardapio o mesmo
   * acesso) e converte os itens. Cada item vira produto + a linha da loja dele, com o mesmo
   * id (os itens dos pedidos continuam ligados); o mesmo produto em lojas diferentes
   * (mesmo codigo PDV, ou mesmo nome e categoria sem duvida) vira um produto so.
   */
  async ensureMenuModel(user: CurrentUser, tenantId: string, cfg: DeliveryConfig): Promise<DeliveryConfig> {
    if (cfg.tables.menuStores) return cfg;
    const running = this.migrating.get(tenantId);
    if (running) return running;
    const job = this.migrateMenu(user, tenantId, cfg).finally(() => this.migrating.delete(tenantId));
    this.migrating.set(tenantId, job);
    return job;
  }

  private async migrateMenu(user: CurrentUser, tenantId: string, cfg: DeliveryConfig): Promise<DeliveryConfig> {
    const e = await this.entities(tenantId, cfg);
    const roles = await this.prisma.customRole.findMany({ where: { tenantId }, select: { id: true, name: true, permissions: true } });
    const roleDrafts = roles.flatMap((r) => {
      const p = ((r.permissions as Array<Record<string, unknown>> | null) || []).find((x) => x.entitySlug === e.menu.slug);
      if (!p?.canRead) return [];
      const edit = !!(p.canCreate || p.canUpdate);
      return [{ key: r.id, existing: true, name: r.name, tables: [{ table: MENU_STORES_KEY, read: true, create: edit, update: edit, delete: edit, scope: 'all' }] }];
    });
    const result = await this.workspace.apply({
      proposal: { reply: '', tables: [menuStoresTable(e.menu.slug, e.stores.slug)], dashboards: [], pdfs: [], roles: roleDrafts, automations: [] } as unknown as Record<string, unknown>,
      conversation: ['Cardápio em duas camadas: produto + lojas que vendem (central de pedidos)'],
    }, user);
    if (result.failed) throw new BadRequestException(`Não deu para atualizar o cardápio: ${result.failed.name}: ${result.failed.message}`);
    const createdId = result.applied.find((a) => a.module === 'table' && a.kind === 'create')?.id;
    const created = createdId ? await this.prisma.entity.findFirst({ where: { tenantId, id: createdId } }) : null;
    if (!created) throw new BadRequestException('A tabela "Lojas que vendem" não foi criada.');
    await this.ensureMenuStoresTitle(created);

    // Produto: preco vira o padrao; loja, codigo e "a venda" saem (vao para a linha da loja)
    const fields = ((e.menu.fields as unknown as Array<Record<string, unknown>>) || [])
      .filter((f) => !OLD_MENU_FIELDS.includes(String(f.slug)))
      .map((f) => (f.slug === 'preco' ? { ...f, label: 'Preço padrão', helpText: 'O preço nas lojas que não têm preço próprio.' } : f));
    // A lista "Lojas que vendem" no formulario do produto (como o construtor faz com tabela dentro de tabela)
    const listSlug = slugify(created.slug, '_') || 'lojas_que_vendem';
    if (!fields.some((f) => f.type === 'sub-entity' && f.subEntityId === created.id)) {
      fields.push({
        slug: listSlug, name: listSlug, label: created.namePlural, type: 'sub-entity', required: false,
        gridRow: Math.max(0, ...fields.map((f) => Number(f.gridRow) || 0)) + 1, gridColStart: 1, gridColSpan: 12,
        subEntitySlug: created.slug, subEntityId: created.id, subEntityDisplayFields: ['loja', 'preco_loja', 'ativo', 'codigo_ifood'],
        parentDisplayField: (e.menu.settings as { titleField?: string } | null)?.titleField || 'nome',
      });
    }
    const menu = await this.prisma.entity.update({
      where: { id: e.menu.id },
      data: { fields: fields as unknown as Prisma.InputJsonValue, ...(e.menu.name === 'Item do cardápio' ? { name: 'Produto' } : {}) },
    });
    invalidateEntityQueryCache(e.menu.slug);
    await this.convertMenuRows(tenantId, { ...e, menu, menuStores: created }, user.id);
    await this.renameOldMenuLabels(tenantId, { ...e, menu });

    const next = { ...cfg, tables: { ...cfg.tables, menuStores: created.slug } };
    await this.saveConfig(tenantId, { tables: next.tables });
    this.logger.log(`Cardapio em duas camadas tenant=${tenantId}: tabela ${created.slug}`);
    return next;
  }

  private async convertMenuRows(tenantId: string, e: DeliveryEntities, userId: string) {
    const rows = (await this.prisma.entityData.findMany({ where: { tenantId, entityId: e.menu.id, deletedAt: null }, select: { id: true, data: true }, orderBy: { createdAt: 'asc' } }))
      .map((r) => ({ id: r.id, data: (r.data || {}) as Record<string, unknown> }));
    const stores = (await this.prisma.entityData.findMany({ where: { tenantId, entityId: e.stores.id, deletedAt: null }, select: { id: true, data: true }, orderBy: { createdAt: 'asc' } }))
      .map((r) => ({ id: r.id, nome: String(((r.data || {}) as Record<string, unknown>).nome ?? '') }));
    const storeOfRow = (d: Record<string, unknown>) => {
      const l = d.loja;
      return l && typeof l === 'object' ? String((l as { value?: unknown }).value ?? '') : String(l ?? '');
    };
    const categoryLabel = (v: unknown) => {
      const f = ((e.menu.fields as unknown as RawField[]) || []).find((x) => x.slug === 'categoria');
      const o = (f?.options || []).map((x) => (typeof x === 'string' ? { value: x, label: x } : x)).find((x) => x.value === v || x.label === v);
      return o?.label ?? String(v ?? '');
    };

    // Agrupa o mesmo produto de lojas diferentes (nome sem PDV so casa se for unico na loja)
    const groups: Array<{ key: string; rows: typeof rows }> = [];
    const countInStore = new Map<string, number>();
    for (const r of rows) {
      const m = matchKey(r.data.codigo_externo, r.data.nome, categoryLabel(r.data.categoria));
      const k = `${storeOfRow(r.data)}|${m.key}`;
      countInStore.set(k, (countInStore.get(k) ?? 0) + 1);
    }
    for (const r of rows) {
      const store = storeOfRow(r.data);
      const m = matchKey(r.data.codigo_externo, r.data.nome, categoryLabel(r.data.categoria));
      const doubt = !m.exact && (countInStore.get(`${store}|${m.key}`) ?? 0) > 1;
      const g = !store || doubt ? undefined : groups.find((x) => x.key === m.key && !x.rows.some((y) => storeOfRow(y.data) === store));
      if (g) g.rows.push(r);
      else groups.push({ key: store && !doubt ? m.key : `so:${r.id}`, rows: [r] });
    }

    for (const g of groups) {
      const [keep, ...merged] = g.rows;
      const priced = g.rows.filter((r) => storeOfRow(r.data));
      const standard = mostCommon(priced.map((r) => Number(r.data.preco) || 0)) ?? (Number(keep.data.preco) || 0);
      for (const r of g.rows) {
        const store = storeOfRow(r.data);
        // Item sem loja (central de demonstracao): vendido em todas as lojas
        const targets = store ? [{ id: store, label: (r.data.loja as { label?: string })?.label ?? stores.find((s) => s.id === store)?.nome ?? '' }] : stores.map((s) => ({ id: s.id, label: s.nome }));
        for (const t of targets) {
          await this.prisma.entityData.create({
            data: {
              tenantId, entityId: e.menuStores!.id, parentRecordId: keep.id, createdById: userId, updatedById: userId,
              data: {
                loja: { value: t.id, label: t.label },
                preco_loja: store ? storePrice(Number(r.data.preco) || 0, standard) : null,
                ativo: r.data.ativo !== false,
                ...(r.data.codigo_app ? { codigo_ifood: String(r.data.codigo_app) } : {}),
              } as Prisma.InputJsonValue,
            },
          });
        }
      }
      const clean = Object.fromEntries(Object.entries(keep.data).filter(([k]) => !OLD_MENU_FIELDS.includes(k)));
      await this.prisma.entityData.update({ where: { id: keep.id }, data: { data: { ...clean, preco: standard } as Prisma.InputJsonValue } });
      if (merged.length === 0) continue;
      // Itens de pedido dos produtos juntados passam a apontar para o que ficou
      const ids = merged.map((r) => r.id);
      const linked = await this.prisma.entityData.findMany({
        where: { tenantId, entityId: e.items.id, OR: ids.map((id) => ({ data: { path: ['item_cardapio', 'value'], equals: id } })) },
        select: { id: true, data: true },
      });
      for (const it of linked) {
        const d = (it.data || {}) as Record<string, unknown>;
        await this.prisma.entityData.update({ where: { id: it.id }, data: { data: { ...d, item_cardapio: { value: keep.id, label: String(keep.data.nome ?? '') } } as Prisma.InputJsonValue } });
      }
      await this.prisma.entityData.updateMany({ where: { id: { in: ids } }, data: { deletedAt: new Date(), deletedById: userId } });
    }
  }

  /** Pedido de mentira montado com as lojas e o cardapio da empresa. */
  private async fakeOrder(tenantId: string, e: DeliveryEntities, when: Date, status: string) {
    const storeRows = await this.prisma.entityData.findMany({ where: { tenantId, entityId: e.stores.id, deletedAt: null }, select: { data: true } });
    const menuRows = await this.prisma.entityData.findMany({ where: { tenantId, entityId: e.menu.id, deletedAt: null }, select: { data: true } });
    const storeNames = storeRows.map((r) => (r.data as Record<string, unknown>)).filter((d) => d.ativa !== false).map((d) => String(d.nome));
    const labels = this.optionLabels(e.orders, 'loja');
    const store = pick(storeNames.filter((s) => labels.includes(s)).length ? storeNames.filter((s) => labels.includes(s)) : labels);
    const menu = menuRows.map((r) => r.data as { nome: string; preco: number; categoria?: string; ativo?: boolean }).filter((m) => m.ativo !== false);
    if (!store || menu.length === 0) throw new BadRequestException('Cadastre lojas e o cardápio antes de simular pedidos.');
    const roll = rand();
    const app = roll < 0.55 ? 'iFood' : roll < 0.9 ? '99Food' : 'Balcão';
    const mains = menu.filter((m) => m.categoria === this.optionValue(e.menu, 'categoria', 'Marmita'));
    const others = menu.filter((m) => !mains.includes(m));
    const items: Array<{ produto: string; quantidade: number; preco: number }> = [];
    for (let i = 0, n = 1 + Math.floor(rand() * 2); i < n; i++) items.push({ produto: pick(mains.length ? mains : menu).nome, quantidade: 1 + Math.floor(rand() * 2), preco: 0 });
    if (others.length && rand() < 0.6) items.push({ produto: pick(others).nome, quantidade: 1, preco: 0 });
    for (const it of items) it.preco = menu.find((m) => m.nome === it.produto)?.preco ?? 0;
    const fee = app === 'Balcão' ? 0 : money(4.99 + Math.floor(rand() * 5));
    const total = money(items.reduce((s, it) => s + it.preco * it.quantidade, 0) + fee);
    const payment = app === 'Balcão' ? pick(['Dinheiro na entrega', 'Cartão na entrega']) : rand() < 0.8 ? 'Pago no app' : pick(['Dinheiro na entrega', 'Cartão na entrega']);
    const prefix = app === 'iFood' ? 'IF' : app === '99Food' ? '99' : 'BL';
    const minutes = (m: number) => new Date(when.getTime() + m * 60_000).toISOString();
    const customer = fakeCustomer(rand);
    const data: Record<string, unknown> = {
      numero: `${prefix}-${Math.floor(10000 + rand() * 89999)}`,
      app: this.optionValue(e.orders, 'app', app),
      loja: this.optionValue(e.orders, 'loja', store),
      situacao: this.optionValue(e.orders, 'situacao', status),
      ...customer,
      ...(app === 'Balcão' ? { endereco: 'Retirada no balcão' } : {}),
      pagamento: this.optionValue(e.orders, 'pagamento', payment),
      recebido_em: when.toISOString(),
      entregar_ate: minutes(45),
      ...(status === 'Entregue' ? { entregue_em: minutes(25 + Math.floor(rand() * 30)) } : {}),
      ...(status === 'Cancelado' ? { motivo_cancelamento: pick(['Cliente desistiu', 'Endereço fora da área', 'Item em falta']) } : {}),
      total,
      taxa_entrega: fee,
      ...(app !== 'Balcão' ? { codigo_app: `${app === 'iFood' ? 'ifd' : '99f'}-${Math.floor(rand() * 1e9).toString(36)}` } : {}),
    };
    return { data, items, app };
  }

  /** Pedidos de exemplo das ultimas 3 semanas (para os graficos) e alguns em andamento agora. */
  private async backfill(tenantId: string, e: DeliveryEntities, userId: string) {
    const now = Date.now();
    const create = async (when: Date, status: string) => {
      const o = await this.fakeOrder(tenantId, e, when, status);
      const order = await this.prisma.entityData.create({
        data: { tenantId, entityId: e.orders.id, data: o.data as Prisma.InputJsonValue, createdAt: when, updatedAt: when, createdById: userId },
      });
      for (const it of o.items) {
        await this.prisma.entityData.create({
          data: { tenantId, entityId: e.items.id, parentRecordId: order.id, data: it as Prisma.InputJsonValue, createdAt: when, updatedAt: when, createdById: userId },
        });
      }
    };
    for (let day = 21; day >= 1; day--) {
      const perDay = 4 + Math.floor(rand() * 6);
      for (let i = 0; i < perDay; i++) {
        const when = new Date(now - day * 86_400_000);
        when.setHours(11 + Math.floor(rand() * 3), Math.floor(rand() * 60), 0, 0);
        await create(when, rand() < 0.92 ? 'Entregue' : 'Cancelado');
      }
    }
    for (const status of ['Aceito', 'Em preparo', 'Em preparo', 'Saiu para entrega', 'Entregue', 'Entregue']) {
      await create(new Date(now - (5 + Math.floor(rand() * 50)) * 60_000), status);
    }
  }

  /**
   * Pedido(s) novo(s) chegando agora, como se viessem dos apps: passam pelo mesmo caminho
   * de um pedido de fora (aviso em tempo real, som no painel, automacoes).
   */
  async simulateForTenant(tenantId: string, count: number): Promise<number> {
    const cfg = await this.config(tenantId);
    if (!cfg) throw new BadRequestException('Monte a central de pedidos antes.');
    const e = await this.entities(tenantId, cfg);
    let made = 0;
    for (let i = 0; i < Math.min(Math.max(count, 1), 10); i++) {
      const o = await this.fakeOrder(tenantId, e, new Date(), 'Novo');
      const actor = o.app === 'Balcão' ? 'Balcão (demonstração)' : `${o.app} (demonstração)`;
      // Sem o aviso generico: o painel da central ja toca e mostra o pedido
      const order = await this.dataService.createFromSite(e.orders, o.data, actor, undefined, { notify: false });
      for (const it of o.items) await this.dataService.createFromSite(e.items, it, actor, order.id, { notify: false });
      made++;
    }
    return made;
  }

  async simulate(user: CurrentUser, count: number) {
    return { created: await this.simulateForTenant(getEffectiveTenantId(user), count) };
  }

  async startDemo(user: CurrentUser, minutes: number, every: number) {
    const tenantId = getEffectiveTenantId(user);
    if (!(await this.config(tenantId))) throw new BadRequestException('Monte a central de pedidos antes.');
    const m = Math.min(Math.max(Math.round(minutes), 5), 240);
    const ev = Math.min(Math.max(Math.round(every), 1), 30);
    await this.saveConfig(tenantId, { demo: { until: Date.now() + m * 60_000, every: ev, last: 0 } });
    await this.simulateForTenant(tenantId, 1);
    await this.saveConfig(tenantId, { demo: { until: Date.now() + m * 60_000, every: ev, last: Date.now() } });
    return this.status(user);
  }

  async stopDemo(user: CurrentUser) {
    const tenantId = getEffectiveTenantId(user);
    const cfg = await this.config(tenantId);
    if (cfg?.demo) await this.saveConfig(tenantId, { demo: undefined });
    return this.status(user);
  }

  /** A cada 30 s: empresas em modo demonstracao recebem um pedido quando chega a hora. */
  private async demoTick() {
    try {
      const now = Date.now();
      const tenants = await this.prisma.tenant.findMany({
        where: { settings: { path: ['delivery', 'demo', 'until'], gt: now } },
        select: { id: true, settings: true },
      });
      for (const t of tenants) {
        const demo = ((t.settings || {}) as { delivery?: DeliveryConfig }).delivery?.demo;
        if (!demo || now - demo.last < demo.every * 60_000) continue;
        // Marca antes de criar: outra instancia da API nao repete o pedido
        const claimed = await this.prisma.$executeRaw`
          UPDATE "Tenant" SET settings = jsonb_set(settings::jsonb, '{delivery,demo,last}', to_jsonb(${now}::bigint))
          WHERE id = ${t.id} AND COALESCE((settings::jsonb #>> '{delivery,demo,last}')::bigint, 0) = ${demo.last}::bigint`;
        if (!claimed) continue;
        await this.simulateForTenant(t.id, rand() < 0.25 ? 2 : 1).catch((err) => this.logger.warn(`demo delivery tenant=${t.id}: ${(err as Error).message}`));
      }
    } catch (err) {
      this.logger.error(`demo delivery: ${(err as Error).message}`);
    }
  }
}
