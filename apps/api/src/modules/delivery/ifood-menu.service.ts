import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { Entity } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { DataService } from '../data/data.service';
import { MENU_APP_FIELDS, MENU_STORE_FIELDS, ORDER_ITEM_MENU_FIELD } from './delivery-starter';
import { effectivePrice, matchKey, mostCommon, storePrice } from './menu-model';
import { DeliveryService, type DeliveryEntities } from './delivery.service';
import { IfoodClient, type IfoodAuth, type IfoodCategory, type IfoodCategoryItem, type IfoodOptionGroup, type IfoodSellableItem } from './ifood.client';

const ACTOR = 'iFood';
/**
 * A leitura do cardapio do iFood demora alguns segundos para mostrar o que acabou de ser
 * gravado: procura de novo antes de desistir, e a importacao deixa quieto por um tempo o
 * item que o sistema acabou de mandar (senao le o valor velho e desfaz a mudanca).
 */
const READ_TRIES = 8;
const READ_WAIT_MS = 4_000;
const PUSHED_TTL_MS = 5 * 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const IMAGE_BASE = 'https://static-images.ifood.com.br/image/upload/t_medium/pratos/';

/** Resultado da ultima importacao (fica nas configuracoes, o cartao do iFood mostra). */
export interface MenuSyncResult {
  at: string;
  /** Linhas de loja lidas do iFood. */
  items: number;
  created: number;
  updated: number;
  unavailable: number;
  trashed: number;
  errors: string[];
  /** Produtos para conferir: casamento em duvida ou valores diferentes entre lojas. */
  review?: string[];
  /** Itens que viraram produto separado por duvida nesta importacao (avisa no sino). */
  separated?: number;
}

/** Item do iFood no formato da central (produto + o que e da loja). */
interface MenuItem {
  id: string;
  nome: string;
  categoria: string;
  preco: number;
  ativo: boolean;
  descricao: string;
  complementos: string;
  foto: string;
  codigo_externo: string;
}

type Row = { id: string; parentRecordId?: string | null; data: Record<string, unknown> };
type Store = { merchantId: string; storeId: string; store: string };
/** Item lido de uma loja e o produto a que pertence. */
type Hit = { s: Store; it: MenuItem; line?: Row; product?: string; group?: number };

/** Campos do produto que vem do iFood (iguais em todas as lojas). */
const PRODUCT_FIELDS = ['nome', 'categoria', 'descricao', 'complementos', 'foto', 'codigo_externo'] as const;

/** O que o iFood recebe de um produto numa loja. */
export interface PushItem {
  nome: string;
  descricao: string;
  categoria: string;
  preco: number;
  status: 'AVAILABLE' | 'UNAVAILABLE';
  externalCode: string;
}

const money = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\u00a0/g, ' ');
const image = (path?: string) => (!path ? '' : /^https?:\/\//.test(path) ? path : `${IMAGE_BASE}${path}`);
/** Igualdade de valores gravados (o banco reordena as chaves dos objetos JSON). */
const stable = (v: unknown): string => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  : JSON.stringify(v ?? ''));
/** Campos do produto que vao para o iFood quando alguem muda no sistema. */
export const MENU_PUSH_FIELDS = ['nome', 'categoria', 'preco', 'descricao', 'codigo_externo'] as const;
/** Campos da linha da loja que vao para o iFood. */
export const MENU_STORE_PUSH_FIELDS = ['preco_loja', 'ativo'] as const;
export const changed = (a: Record<string, unknown>, b: Record<string, unknown>, keys: readonly string[]) => keys.filter((k) => stable(a[k]) !== stable(b[k]));
const contextId = (it: { id: string; contextModifiers?: Array<{ catalogContext?: string; itemContextId?: string }> }) =>
  it.contextModifiers?.find((m) => m.catalogContext === 'DEFAULT')?.itemContextId ?? it.contextModifiers?.[0]?.itemContextId ?? it.id;
export const storeOf = (d: Record<string, unknown>) => {
  const l = d.loja;
  return l && typeof l === 'object' ? String((l as { value?: unknown }).value ?? '') : String(l ?? '');
};

/** "Grupo (obrigatório, até 2): Opção (+R$ 1,00), ..." um grupo por linha. */
function groupsText(groups: Array<{ name?: string; min?: number; max?: number; options?: Array<{ name?: string; price?: number | null }> }>) {
  return groups
    .filter((g) => g.options?.length)
    .map((g) => {
      const rule = [(g.min ?? 0) > 0 ? 'obrigatório' : '', g.max ? `até ${g.max}` : ''].filter(Boolean).join(', ');
      const options = (g.options ?? []).map((o) => `${o.name ?? ''}${o.price ? ` (+${brl(o.price)})` : ''}`).join(', ');
      return `${g.name ?? 'Complementos'}${rule ? ` (${rule})` : ''}: ${options}`;
    })
    .join('\n');
}

const fromCategoryGroups = (groups: IfoodOptionGroup[] = []) => groupsText(groups.filter((g) => g.status !== 'UNAVAILABLE').map((g) => ({
  name: g.name, min: g.min, max: g.max,
  options: (g.options ?? []).filter((o) => o.status !== 'UNAVAILABLE').map((o) => ({ name: o.name, price: o.price?.value })),
})));

const fromSellableGroups = (s: IfoodSellableItem) => groupsText((s.itemOptionGroups ?? []).map((g) => ({
  name: g.name, min: g.minQuantity, max: g.maxQuantity, options: (g.options ?? []).map((o) => ({ name: o.name, price: o.price?.value })),
})));

/**
 * Cardapio do iFood <-> cardapio da central em duas camadas: o produto (o que a rede vende)
 * e, dentro dele, uma linha por loja com o preco da loja (vazio = padrao), "a venda" e o
 * codigo do produto no iFood daquela loja (o mesmo que vem nos pedidos).
 * Produto indisponivel numa loja fica "a venda: nao" na linha; o que saiu do cardapio de
 * uma loja leva a linha para a Lixeira (e o produto, quando nao sobra loja).
 */
@Injectable()
export class IfoodMenuService {
  private readonly logger = new Logger(IfoodMenuService.name);
  /** Itens que o sistema mandou ao iFood ha pouco: empresa:codigo -> quando. */
  private readonly pushed = new Map<string, number>();

  private markPushed(tenantId: string, code: string) {
    const now = Date.now();
    for (const [k, at] of this.pushed) if (now - at > PUSHED_TTL_MS) this.pushed.delete(k);
    if (code) this.pushed.set(`${tenantId}:${code}`, now);
  }

  private recentlyPushed(tenantId: string, code: string) {
    return Date.now() - (this.pushed.get(`${tenantId}:${code}`) ?? 0) < PUSHED_TTL_MS;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: IfoodClient,
    private readonly delivery: DeliveryService,
    private readonly dataService: DataService,
  ) {}

  /** Campos do produto, da linha da loja e do item do pedido que as centrais antigas nao tem. */
  async ensureFields(e: DeliveryEntities) {
    e.menu = await this.delivery.ensureFields(e.menu, MENU_APP_FIELDS, { lojas: e.stores });
    if (e.menuStores) {
      e.menuStores = await this.delivery.ensureFields(e.menuStores, MENU_STORE_FIELDS, { lojas: e.stores });
      e.menuStores = await this.delivery.ensureMenuStoresTitle(e.menuStores);
    }
    e.items = await this.delivery.ensureFields(e.items, [ORDER_ITEM_MENU_FIELD], { cardapio: e.menu });
    // Centrais migradas antes desta troca: o nome antigo "Item do cardapio" que sobrou
    if (e.menuStores) await this.delivery.renameOldMenuLabels(e.menu.tenantId, e);
  }

  /**
   * Os itens do cardapio no formato da central. Categoria comum: itens do cardapio, com a
   * situacao de cada um. Pizza e parecidos: os itens a venda (ja abertos por tamanho);
   * os que nao aparecem agora ficam como estao (podem so estar fora do horario).
   */
  async read(auth: IfoodAuth, merchantId: string): Promise<{ items: MenuItem[]; keepCategories: Set<string> }> {
    const catalogs = await this.client.catalogs(auth, merchantId);
    const catalog = catalogs.find((c) => c.context?.includes('DEFAULT')) ?? catalogs[0];
    if (!catalog) throw new Error('a loja não tem cardápio no iFood');
    const categories: IfoodCategory[] = await this.client.categories(auth, merchantId, catalog.catalogId);
    const special = categories.filter((c) => (c.template ?? 'DEFAULT') !== 'DEFAULT');
    const sellable = special.length && catalog.groupId ? await this.client.sellableItems(auth, merchantId, catalog.groupId) : [];

    const items: MenuItem[] = [];
    const keepCategories = new Set<string>();
    for (const cat of categories) {
      const name = (cat.name ?? '').trim() || 'Sem categoria';
      const catOn = cat.status !== 'UNAVAILABLE';
      if ((cat.template ?? 'DEFAULT') === 'DEFAULT') {
        for (const it of cat.items ?? []) {
          // O id que vem nos pedidos e o do item no contexto DEFAULT
          const id = contextId(it);
          items.push({
            id, nome: (it.name ?? '').trim() || 'Item', categoria: name, preco: money(it.price?.value),
            ativo: catOn && (it.status ?? 'AVAILABLE') === 'AVAILABLE',
            descricao: it.description ?? '', complementos: fromCategoryGroups(it.optionGroups), foto: image(it.imagePath), codigo_externo: it.externalCode ?? '',
          });
        }
        continue;
      }
      keepCategories.add(name);
      for (const s of sellable.filter((x) => x.categoryId === cat.id)) {
        items.push({
          id: s.itemId, nome: (s.itemName ?? '').trim() || 'Item', categoria: name,
          // Pizza: o preco vem das opcoes; "a partir de" e o minimo de venda
          preco: money(s.itemPrice?.value || s.itemMinSalePrice), ativo: catOn,
          descricao: s.itemDescription ?? '', complementos: fromSellableGroups(s), foto: image(s.logosUrls?.[0]), codigo_externo: s.itemExternalCode ?? '',
        });
      }
    }
    return { items, keepCategories };
  }

  /**
   * Importa o cardapio de todas as lojas ligadas de uma vez (um erro numa loja nao para as
   * outras): primeiro le todas, depois reconhece o mesmo produto entre lojas, decide o
   * preco padrao e grava produtos e linhas.
   */
  async sync(tenantId: string, auth: IfoodAuth, e: DeliveryEntities, stores: Store[]): Promise<MenuSyncResult> {
    const result: MenuSyncResult = { at: new Date().toISOString(), items: 0, created: 0, updated: 0, unavailable: 0, trashed: 0, errors: [], review: [] };
    if (!e.menuStores) throw new Error('o cardápio desta central ainda não tem "Lojas que vendem"');
    await this.ensureFields(e);
    const reads: Array<{ s: Store; items: MenuItem[]; keepCategories: Set<string> }> = [];
    for (const s of stores) {
      try {
        reads.push({ s, ...(await this.read(auth, s.merchantId)) });
      } catch (err) {
        this.logger.warn(`iFood cardapio tenant=${tenantId} loja=${s.merchantId}: ${(err as Error).message}`);
        result.errors.push(`${s.store}: ${(err as Error).message}`);
      }
    }
    if (reads.length) await this.apply(tenantId, e as Required<DeliveryEntities>, reads, result);
    if (!result.review?.length) delete result.review;
    return result;
  }

  private async apply(
    tenantId: string, e: Required<DeliveryEntities>, reads: Array<{ s: Store; items: MenuItem[]; keepCategories: Set<string> }>, result: MenuSyncResult,
  ) {
    const rowsOf = async (entityId: string, deleted: boolean) => (await this.prisma.entityData.findMany({
      where: { tenantId, entityId, deletedAt: deleted ? { not: null } : null }, select: { id: true, parentRecordId: true, data: true }, orderBy: { createdAt: 'asc' },
    })).map((r) => ({ id: r.id, parentRecordId: r.parentRecordId, data: (r.data || {}) as Record<string, unknown> }));
    const products = new Map((await rowsOf(e.menu.id, false)).map((r) => [r.id, r]));
    const lines = (await rowsOf(e.menuStores.id, false)).filter((l) => l.parentRecordId && products.has(l.parentRecordId));
    // Excluido aqui fica indisponivel no iFood: nao volta para o cardapio enquanto estiver assim
    const gone = new Set((await rowsOf(e.menuStores.id, true)).map((l) => `${storeOf(l.data)}:${String(l.data.codigo_ifood ?? '')}`));
    const lineByCode = new Map(lines.filter((l) => l.data.codigo_ifood).map((l) => [`${storeOf(l.data)}:${String(l.data.codigo_ifood)}`, l]));
    const linesOf = (productId: string) => lines.filter((l) => l.parentRecordId === productId);
    const label = (v: unknown) => this.label(e.menu, 'categoria', v);

    // 1. Cada item lido: linha que ja existe, ou um produto para casar
    const hits: Hit[] = [];
    for (const r of reads) {
      const seen = new Set<string>();
      for (const it of r.items) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        const key = `${r.s.storeId}:${it.id}`;
        const line = lineByCode.get(key);
        if (line) { hits.push({ s: r.s, it, line, product: line.parentRecordId! }); continue; }
        if (gone.has(key) && (!it.ativo || this.recentlyPushed(tenantId, it.id))) continue;
        hits.push({ s: r.s, it });
      }
    }

    // 2. Casamento: codigo PDV; sem ele, nome + categoria (so sem duvida). Produto que ja
    // vende na loja nao recebe outro item da mesma loja.
    const storesOf = new Map<string, Set<string>>();
    const sells = (productId: string) => {
      let set = storesOf.get(productId);
      if (!set) storesOf.set(productId, (set = new Set(linesOf(productId).map((l) => storeOf(l.data)))));
      return set;
    };
    const index = new Map<string, string[]>();
    for (const p of products.values()) {
      const k = matchKey(p.data.codigo_externo, p.data.nome, label(p.data.categoria)).key;
      index.set(k, [...(index.get(k) ?? []), p.id]);
    }
    // O que acabou de chegar do iFood tambem identifica o produto (ex.: codigo PDV preenchido
    // numa loja casa o mesmo produto de outra loja ja nesta importacao)
    for (const h of hits.filter((x) => x.product)) {
      const k = matchKey(h.it.codigo_externo, h.it.nome, h.it.categoria).key;
      const ids = index.get(k) ?? [];
      if (!ids.includes(h.product!)) index.set(k, [...ids, h.product!]);
    }
    const sameInStore = new Map<string, number>();
    for (const h of hits.filter((x) => !x.product)) {
      const k = `${h.s.storeId}|${matchKey(h.it.codigo_externo, h.it.nome, h.it.categoria).key}`;
      sameInStore.set(k, (sameInStore.get(k) ?? 0) + 1);
    }
    const groups: Array<{ key: string; stores: Set<string> }> = [];
    for (const h of hits.filter((x) => !x.product)) {
      const m = matchKey(h.it.codigo_externo, h.it.nome, h.it.categoria);
      const candidates = index.get(m.key) ?? [];
      const free = candidates.filter((id) => !sells(id).has(h.s.storeId));
      const doubt = free.length > 1 || (!m.exact && (candidates.length > 1 || (sameInStore.get(`${h.s.storeId}|${m.key}`) ?? 0) > 1));
      if (!doubt && free.length === 1) {
        h.product = free[0];
        sells(free[0]).add(h.s.storeId);
        continue;
      }
      if (doubt) {
        result.review!.push(`${h.it.nome} (${h.s.store}): mais de um produto com esse nome; ficou separado, confira`);
        result.separated = (result.separated ?? 0) + 1;
      }
      const g = doubt ? -1 : groups.findIndex((x) => x.key === m.key && !x.stores.has(h.s.storeId));
      if (g >= 0) { groups[g].stores.add(h.s.storeId); h.group = g; continue; }
      groups.push({ key: doubt ? `duvida:${groups.length}` : m.key, stores: new Set([h.s.storeId]) });
      h.group = groups.length - 1;
    }

    // 3. Produtos novos (um por grupo), com o preco mais comum entre as lojas como padrao
    for (let g = 0; g < groups.length; g++) {
      const members = hits.filter((h) => h.group === g);
      const first = members[0].it;
      e.menu = await this.delivery.ensureOption(e.menu, 'categoria', first.categoria);
      const data = {
        nome: first.nome, categoria: this.delivery.optionValue(e.menu, 'categoria', first.categoria),
        preco: mostCommon(members.map((h) => h.it.preco)) ?? first.preco,
        descricao: first.descricao, complementos: first.complementos, foto: first.foto, codigo_externo: first.codigo_externo,
      };
      const created = await this.dataService.createFromSite(e.menu, data, ACTOR, undefined, { notify: false });
      const row = { id: created.id, parentRecordId: null, data };
      products.set(row.id, row);
      for (const h of members) h.product = row.id;
    }

    // 4. Produto: o que vem do iFood so muda quando todas as lojas lidas concordam
    const readStores = new Set(reads.map((r) => r.s.storeId));
    const byProduct = new Map<string, Hit[]>();
    for (const h of hits) byProduct.set(h.product!, [...(byProduct.get(h.product!) ?? []), h]);
    for (const [productId, members] of byProduct) {
      const product = products.get(productId)!;
      if (members.some((h) => this.recentlyPushed(tenantId, h.it.id))) continue;
      // Loja ligada que nao foi lida agora (erro): melhor nao mexer no produto
      const covered = linesOf(productId).every((l) => !l.data.codigo_ifood || readStores.has(storeOf(l.data)));
      const patch: Record<string, unknown> = {};
      const diverge: string[] = [];
      for (const k of PRODUCT_FIELDS) {
        const values = [...new Set(members.map((h) => (k === 'categoria' ? h.it.categoria : h.it[k])))];
        const current = k === 'categoria' ? label(product.data.categoria) : product.data[k] ?? '';
        if (values.length > 1) { if (k === 'nome' || k === 'categoria') diverge.push(`${k === 'nome' ? 'nome' : 'categoria'}: ${values.join(' / ')}`); continue; }
        if (!covered || stable(values[0]) === stable(current)) continue;
        if (k === 'categoria') {
          e.menu = await this.delivery.ensureOption(e.menu, 'categoria', String(values[0]));
          patch.categoria = this.delivery.optionValue(e.menu, 'categoria', String(values[0]));
        } else patch[k] = values[0];
      }
      if (diverge.length) result.review!.push(`${String(product.data.nome ?? '')}: diferente entre as lojas (${diverge.join('; ')}); o produto ficou como estava`);
      // Todas as lojas com o mesmo preco: vira o padrao
      const prices = [...new Set(members.map((h) => h.it.preco))];
      if (covered && prices.length === 1 && members.length >= linesOf(productId).filter((l) => l.data.codigo_ifood).length && money(Number(product.data.preco)) !== prices[0]) patch.preco = prices[0];
      if (Object.keys(patch).length) {
        await this.dataService.updateFromSite(e.menu, productId, patch, ACTOR, { notify: false });
        product.data = { ...product.data, ...patch };
        result.updated++;
      }
    }

    // 5. Linha da loja: preco proprio (vazio = padrao), "a venda" e o codigo
    for (const h of hits) {
      const product = products.get(h.product!)!;
      const data: Record<string, unknown> = {
        loja: { value: h.s.storeId, label: h.s.store },
        preco_loja: storePrice(h.it.preco, product.data.preco),
        ativo: h.it.ativo,
        codigo_ifood: h.it.id,
      };
      result.items++;
      if (!h.it.ativo) result.unavailable++;
      if (h.line && this.recentlyPushed(tenantId, h.it.id)) continue;
      if (!h.line) {
        await this.dataService.createFromSite(e.menuStores, data, ACTOR, h.product, { notify: false });
        result.created++;
        continue;
      }
      // So grava o que mudou (nao enche o historico a cada hora)
      const patch = Object.fromEntries(Object.entries(data).filter(([k, v]) => stable(h.line!.data[k]) !== stable(v)));
      if (Object.keys(patch).length === 0) continue;
      await this.dataService.updateFromSite(e.menuStores, h.line.id, patch, ACTOR, { notify: false });
      result.updated++;
    }

    // 6. O que saiu do cardapio de uma loja lida: a linha vai para a Lixeira; o produto
    // tambem, quando era vendido so por linhas do iFood e nao sobrou nenhuma
    for (const r of reads) {
      const seen = new Set(r.items.map((it) => it.id));
      for (const line of lines.filter((l) => storeOf(l.data) === r.s.storeId)) {
        const code = String(line.data.codigo_ifood ?? '');
        if (!code || seen.has(code) || this.recentlyPushed(tenantId, code)) continue;
        const product = products.get(line.parentRecordId!)!;
        // Pizza e parecidos: fora da lista agora nao quer dizer que saiu do cardapio
        if (r.keepCategories.has(label(product.data.categoria))) continue;
        await this.dataService.removeFromSite(e.menuStores, line.id, ACTOR, { notify: false });
        lines.splice(lines.indexOf(line), 1);
        result.trashed++;
        if (linesOf(product.id).length === 0 && !hits.some((h) => h.product === product.id)) {
          await this.dataService.removeFromSite(e.menu, product.id, ACTOR, { notify: false });
          result.trashed++;
        }
      }
    }
  }

  // ---- Sistema -> iFood ----------------------------------------------------

  /** Cardapio DEFAULT da loja e onde o item esta nele (pelo id dos pedidos ou pelo id do item). */
  private async locate(auth: IfoodAuth, merchantId: string, code: string) {
    const catalogs = await this.client.catalogs(auth, merchantId);
    const catalog = catalogs.find((c) => c.context?.includes('DEFAULT')) ?? catalogs[0];
    if (!catalog) throw new Error('a loja não tem cardápio no iFood');
    // Item gravado ha pouco pode ainda nao aparecer na leitura
    for (let attempt = 1; ; attempt++) {
      const categories = await this.client.categories(auth, merchantId, catalog.catalogId);
      let found: { category: IfoodCategory; item: IfoodCategoryItem } | null = null;
      for (const category of categories) {
        const item = (category.items ?? []).find((it) => it.id === code || contextId(it) === code);
        if (item) found = { category, item };
      }
      if (found || !code || attempt >= READ_TRIES) return { catalogId: catalog.catalogId, categories, found };
      await sleep(READ_WAIT_MS);
    }
  }

  /** Categoria do iFood com o nome da categoria do sistema (cria se nao existir). */
  private async categoryId(auth: IfoodAuth, merchantId: string, catalogId: string, categories: IfoodCategory[], name: string) {
    const wanted = name.trim().toLowerCase();
    const hit = categories.find((c) => (c.template ?? 'DEFAULT') === 'DEFAULT' && (c.name ?? '').trim().toLowerCase() === wanted);
    if (hit) return hit.id;
    const created = await this.client.createCategory(auth, merchantId, catalogId, name.trim(), categories.length);
    if (!created?.id) throw new Error(`o iFood não criou a categoria ${name}`);
    return created.id;
  }

  /** O que vai para o iFood de um produto numa loja (preco da loja ou, vazio, o padrao). */
  pushItem(e: DeliveryEntities, product: Record<string, unknown>, line: Record<string, unknown>): PushItem {
    return {
      nome: String(product.nome ?? '').trim(),
      descricao: String(product.descricao ?? ''),
      categoria: this.label(e.menu, 'categoria', product.categoria) || 'Outros',
      preco: effectivePrice(line, product),
      status: line.ativo === false ? 'UNAVAILABLE' : 'AVAILABLE',
      externalCode: String(product.codigo_externo ?? '').trim(),
    };
  }

  /** O que o iFood gravou (ele ajusta maiusculas do nome e da descricao) para guardar de volta no produto. */
  private savedBack(saved: Awaited<ReturnType<IfoodClient['saveItem']>>, productId: string) {
    const product = saved?.products?.find((p) => p.id === productId);
    return {
      ...(product?.name !== undefined ? { nome: product.name } : {}),
      ...(product?.description !== undefined ? { descricao: product.description } : {}),
    };
  }

  /** Produto passou a ser vendido numa loja ligada: cria no iFood dela. Devolve o codigo e o que o iFood ajustou. */
  async pushCreate(tenantId: string, auth: IfoodAuth, merchantId: string, f: PushItem) {
    if (!f.nome) throw new Error('o produto precisa de nome');
    const { catalogId, categories } = await this.locate(auth, merchantId, '');
    const categoryId = await this.categoryId(auth, merchantId, catalogId, categories, f.categoria);
    const id = randomUUID();
    const productId = randomUUID();
    const saved = await this.client.saveItem(auth, merchantId, {
      item: {
        id, type: 'DEFAULT', categoryId, status: f.status, price: { value: f.preco }, productId, shifts: [], contextModifiers: [],
        ...(f.externalCode ? { externalCode: f.externalCode } : {}),
      },
      products: [{ id: productId, name: f.nome, description: f.descricao, optionGroups: [] }],
      optionGroups: [],
      options: [],
    });
    const code = saved?.item ? contextId(saved.item) : id;
    this.markPushed(tenantId, code);
    return { code, product: this.savedBack(saved, productId) };
  }

  /**
   * Mudanca feita no sistema (no produto ou na linha da loja): preco e "a venda" vao pelas
   * rotas proprias; nome, descricao, categoria e codigo PDV regravam o item inteiro
   * (mantendo os complementos). Devolve o que o iFood ajustou no produto.
   */
  async pushUpdate(tenantId: string, auth: IfoodAuth, merchantId: string, code: string, previous: PushItem, current: PushItem) {
    const keys = (Object.keys(current) as Array<keyof PushItem>).filter((k) => stable(previous[k]) !== stable(current[k]));
    if (keys.length === 0) return {};
    const { catalogId, categories, found } = await this.locate(auth, merchantId, code);
    const f = current;
    // Pizza e parecidos: os tamanhos sao montados pelo iFood a partir de opcoes
    const special = (name: string) => categories.some((c) => (c.template ?? 'DEFAULT') !== 'DEFAULT' && (c.name ?? '').trim().toLowerCase() === name.trim().toLowerCase());
    if (found ? (found.category.template ?? 'DEFAULT') !== 'DEFAULT' : special(previous.categoria)) {
      throw new Error('itens de pizza se mudam no Portal do Parceiro do iFood');
    }
    if (!found) throw new Error('o produto não está mais no cardápio do iFood desta loja');
    const itemId = found.item.id;
    if (keys.every((k) => k === 'preco' || k === 'status')) {
      if (keys.includes('preco')) await this.client.itemPrice(auth, merchantId, itemId, f.preco);
      if (keys.includes('status')) await this.client.itemStatus(auth, merchantId, itemId, f.status);
      this.markPushed(tenantId, code);
      return {};
    }
    // Item inteiro como esta no iFood (corpo do PUT), com as mudancas
    let full = await this.client.categoryItems(auth, merchantId, found.category.id);
    for (let attempt = 1; attempt < READ_TRIES && !(full.items ?? []).some((it) => it.id === itemId); attempt++) {
      await sleep(READ_WAIT_MS);
      full = await this.client.categoryItems(auth, merchantId, found.category.id);
    }
    const item = (full.items ?? []).find((it) => it.id === itemId);
    const product = (full.products ?? []).find((p) => p.id === item?.productId);
    if (!item || !product) throw new Error('o iFood não devolveu o produto para editar');
    const groupIds = new Set((product.optionGroups ?? []).map((g) => g.id));
    const optionGroups = (full.optionGroups ?? []).filter((g) => groupIds.has(g.id));
    const optionIds = new Set(optionGroups.flatMap((g) => g.optionIds ?? []));
    const options = (full.options ?? []).filter((o) => optionIds.has(o.id));
    const optionProducts = new Set(options.map((o) => o.productId));
    const categoryId = keys.includes('categoria') ? await this.categoryId(auth, merchantId, catalogId, categories, f.categoria) : item.categoryId;
    const status = f.status;
    const price = { ...((item.price as object) ?? {}), value: f.preco };
    const saved = await this.client.saveItem(auth, merchantId, {
      item: {
        ...item, categoryId, status, price,
        ...(f.externalCode ? { externalCode: f.externalCode } : { externalCode: undefined }),
        contextModifiers: (item.contextModifiers ?? []).map((m) => (m.catalogContext === 'DEFAULT'
          ? { ...m, status, price: { ...(((m as { price?: object }).price) ?? {}), value: f.preco }, ...(f.externalCode ? { externalCode: f.externalCode } : { externalCode: undefined }) }
          : m)),
      },
      products: [{ ...product, name: f.nome, description: f.descricao }, ...(full.products ?? []).filter((p) => optionProducts.has(p.id))],
      optionGroups,
      options,
    });
    this.markPushed(tenantId, code);
    return this.savedBack(saved, product.id);
  }

  /** Linha (ou produto) excluida no sistema: fica indisponivel no iFood da loja (o historico de vendas continua la). */
  async pushDelete(tenantId: string, auth: IfoodAuth, merchantId: string, code: string) {
    const { found } = await this.locate(auth, merchantId, code);
    if (!found) return;
    // Sempre manda (a leitura pode estar velha e mostrar o item ja indisponivel)
    await this.client.itemStatus(auth, merchantId, found.item.id, 'UNAVAILABLE');
    this.markPushed(tenantId, code);
  }

  /** Produtos pelo codigo do iFood de uma loja (para ligar os itens dos pedidos ao produto). */
  async byCode(tenantId: string, e: DeliveryEntities, storeId: string, codes: string[]): Promise<Map<string, { id: string; nome: string }>> {
    const wanted = codes.filter(Boolean);
    if (wanted.length === 0 || !e.menuStores) return new Map();
    const lines = (await this.prisma.entityData.findMany({
      where: { tenantId, entityId: e.menuStores.id, deletedAt: null, OR: wanted.map((c) => ({ data: { path: ['codigo_ifood'], equals: c } })) },
      select: { parentRecordId: true, data: true },
    })).filter((l) => l.parentRecordId && storeOf((l.data || {}) as Record<string, unknown>) === storeId);
    const products = await this.prisma.entityData.findMany({
      where: { tenantId, entityId: e.menu.id, deletedAt: null, id: { in: lines.map((l) => l.parentRecordId!) } }, select: { id: true, data: true },
    });
    const names = new Map(products.map((p) => [p.id, String(((p.data || {}) as Record<string, unknown>).nome ?? '')]));
    return new Map(lines
      .filter((l) => names.has(l.parentRecordId!))
      .map((l) => [String(((l.data || {}) as Record<string, unknown>).codigo_ifood), { id: l.parentRecordId!, nome: names.get(l.parentRecordId!)! }]));
  }

  private label(entity: Entity, field: string, value: unknown): string {
    const f = ((entity.fields as unknown as Array<{ slug: string; options?: Array<string | { value: string; label: string }> }>) || []).find((x) => x.slug === field);
    const o = (f?.options || []).map((x) => (typeof x === 'string' ? { value: x, label: x } : x)).find((x) => x.value === value || x.label === value);
    return o?.label ?? String(value ?? '');
  }
}
