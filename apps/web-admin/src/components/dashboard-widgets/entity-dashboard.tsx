'use client';

import { useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { Responsive } from 'react-grid-layout/legacy';
import { useMyDashboardTemplate, useDashboardTemplate, useEntityRecordCount } from '@/hooks/use-dashboard-templates';
import { useEntities } from '@/hooks/use-entities';
import { NewRecordAlert } from './new-record-alert';
import { EntityDataProvider, useEntityData, useEntityDataOptional } from '@/components/entity-data/entity-data-context';
import { DashboardFilterProvider, WidgetProvider, useDashboardFilters, useWidgetFilters } from './dashboard-filter-context';
import type { CrossFilter, FieldFilter } from '@/components/entity-data/unified-filter-types';
import { Database } from 'lucide-react';
import { DashboardFilterBar } from './dashboard-filter-bar';
import { RecordDetailModal } from './record-detail-modal';
import { WidgetWrapper } from './widget-wrapper';
import { KpiCardWidget } from './kpi-card-widget';
import { NumberCardWidget } from './number-card-widget';
import { AreaChartWidget } from './area-chart-widget';
import { LineChartWidget } from './line-chart-widget';
import { BarChartWidget } from './bar-chart-widget';
import { ColumnChartWidget } from './column-chart-widget';
import { PieChartWidget } from './pie-chart-widget';
import { DonutChartWidget } from './donut-chart-widget';
import { FunnelChartWidget } from './funnel-chart-widget';
import { GaugeChartWidget } from './gauge-chart-widget';
import { MiniTableWidget } from './mini-table-widget';
import { ActivityFeedWidget } from './activity-feed-widget';
import { FilterSlicerWidget } from './filter-slicer-widget';
import { StackedBarChartWidget } from './stacked-bar-chart-widget';
import { HeatmapChartWidget } from './heatmap-chart-widget';
import { ScatterChartWidget } from './scatter-chart-widget';
import { TreemapChartWidget } from './treemap-chart-widget';
import { GroupedBarChartWidget } from './grouped-bar-chart-widget';
import { ZoneDiagramWidget } from './zone-diagram-widget';
import { ImageGalleryWidget } from './image-gallery-widget';
import { StatListWidget } from './stat-list-widget';
import { DataTableWidget, ScopedFilterBridge } from './data-table-widget';
import SubEntityListWidget from './sub-entity-list-widget';
import SubEntityTimelineWidget from './sub-entity-timeline-widget';
import { KanbanBoardWidget } from './kanban-board-widget';
import { cn } from '@/lib/utils';
import type { WidgetConfig, WidgetType } from '@crm-builder/shared';

import 'react-grid-layout/css/styles.css';

/**
 * Grade do painel com a largura medida num contorno proprio. O WidthProvider da
 * biblioteca guardava qualquer medida, inclusive 0 (aba escondida, pagina trocando),
 * e a central chegou a ficar com metade da largura ate recarregar.
 */
function ResponsiveGridLayout({ growTables, ...props }: Omit<ComponentProps<typeof Responsive>, 'width'> & {
  /** Blocos do painel: com eles, a lista de registros que fecha o painel desce ate o fim da tela */
  growTables?: Record<string, unknown>;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [fillRows, setFillRows] = useState(0);
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    // Escondido mede 0: mantem a ultima largura boa
    const measure = () => {
      const w = box.clientWidth;
      if (w > 0) setWidth((prev) => (Math.abs(prev - w) < 1 ? prev : w));
      if (w > 0) {
        // Linhas da grade (30px + 12px de espaco) entre o topo da grade e o fim da tela
        const top = box.getBoundingClientRect().top + window.scrollY;
        const rows = Math.floor((window.innerHeight - top - GRID_BOTTOM_GAP + 12) / 42);
        setFillRows((prev) => (prev === rows ? prev : rows));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    window.addEventListener('resize', measure);
    window.addEventListener('pageshow', measure);
    document.addEventListener('visibilitychange', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('pageshow', measure);
      document.removeEventListener('visibilitychange', measure);
    };
  }, []);
  const { layouts } = props;
  const grown = useMemo(() => {
    if (!growTables || !layouts || fillRows <= 0) return layouts;
    return {
      ...layouts,
      ...(layouts.lg && { lg: growBottomTables(layouts.lg, growTables, fillRows) }),
      ...(layouts.md && { md: growBottomTables(layouts.md, growTables, fillRows) }),
    };
  }, [layouts, growTables, fillRows]);
  return <div ref={boxRef} className="w-full min-w-0">{width > 0 && <Responsive {...props} layouts={grown} width={width} />}</div>;
}

/** Espaco deixado embaixo da grade (respiro da pagina), em px. */
const GRID_BOTTOM_GAP = 24;

/**
 * Tela larga: a lista de registros que fecha o painel (nada embaixo dela) desce ate o fim
 * da tela. Com a altura salva no painel, a lista mostrava 5 ou 6 linhas e sobrava tela
 * vazia embaixo. Nunca encolhe; as outras listas ficam com a altura do painel.
 */
function growBottomTables<T extends { i: string; x: number; y: number; w: number; h: number }>(items: readonly T[], widgets: Record<string, unknown>, rows: number): T[] {
  // Numa aba, os blocos podem comecar mais abaixo na grade; a grade os sobe (compactacao)
  const top = Math.min(...items.map((item) => item.y));
  return items.map((item) => {
    if ((widgets[item.i] as { type?: string } | undefined)?.type !== 'data-table') return item;
    const below = items.some((o) => o !== item && o.y >= item.y + item.h && o.x < item.x + item.w && item.x < o.x + o.w);
    return below ? item : { ...item, h: Math.max(item.h, rows - (item.y - top)) };
  });
}

type EntityFieldLike = { slug: string; name: string; label?: string; type: string };
type EntityLike = { slug: string; name: string; fields?: EntityFieldLike[] };

interface EntityDashboardProps {
  entitySlug: string;
  entityFields?: EntityFieldLike[];
  templateId?: string;
  externalFilters?: Array<{ fieldSlug: string; operator: string; value: unknown; value2?: unknown }>;
  /** Painel ainda nao salvo (previa do assistente de IA): nao busca o modelo. */
  previewTemplate?: { layout: unknown[]; widgets: Record<string, unknown>; tabs?: unknown[]; settings?: Record<string, unknown> };
}

function renderWidget(
  widgetId: string,
  widgetConfig: WidgetConfig,
  entitySlug: string,
  entityFields?: EntityFieldLike[],
  allEntities?: EntityLike[],
) {
  const effectiveSlug = widgetConfig.config.entitySlugOverride || entitySlug;

  // Resolve entity fields for overridden entities
  let effectiveFields = entityFields;
  if (widgetConfig.config.entitySlugOverride && allEntities) {
    const overrideEntity = allEntities.find((e) => e.slug === widgetConfig.config.entitySlugOverride);
    if (overrideEntity?.fields) {
      effectiveFields = overrideEntity.fields;
    }
  }

  const commonProps = {
    entitySlug: effectiveSlug,
    config: widgetConfig.config,
    title: widgetConfig.title,
  };

  switch (widgetConfig.type as WidgetType) {
    case 'kpi-card':
      return <KpiCardWidget {...commonProps} entityFields={effectiveFields} />;
    case 'number-card':
      return <NumberCardWidget {...commonProps} />;
    case 'area-chart':
      return <AreaChartWidget {...commonProps} />;
    case 'line-chart':
      return <LineChartWidget {...commonProps} />;
    case 'bar-chart':
      return <BarChartWidget {...commonProps} />;
    case 'column-chart':
      return <ColumnChartWidget {...commonProps} />;
    case 'pie-chart':
      return <PieChartWidget {...commonProps} />;
    case 'donut-chart':
      return <DonutChartWidget {...commonProps} />;
    case 'funnel-chart':
      return <FunnelChartWidget {...commonProps} />;
    case 'gauge-chart':
      return <GaugeChartWidget {...commonProps} />;
    case 'mini-table':
      return <MiniTableWidget {...commonProps} entityFields={effectiveFields} />;
    case 'activity-feed':
      return <ActivityFeedWidget {...commonProps} />;
    case 'filter-slicer':
      return <FilterSlicerWidget {...commonProps} />;
    case 'stacked-bar-chart':
      return <StackedBarChartWidget {...commonProps} />;
    case 'heatmap-chart':
      return <HeatmapChartWidget {...commonProps} />;
    case 'scatter-chart':
      return <ScatterChartWidget {...commonProps} />;
    case 'treemap-chart':
      return <TreemapChartWidget {...commonProps} />;
    case 'grouped-bar-chart':
      return <GroupedBarChartWidget {...commonProps} />;
    case 'zone-diagram':
      return <ZoneDiagramWidget {...commonProps} />;
    case 'image-gallery':
      return <ImageGalleryWidget {...commonProps} />;
    case 'stat-list':
      return <StatListWidget {...commonProps} />;
    case 'data-table':
      return <DataTableWidget {...commonProps} />;
    case 'sub-entity-list': {
      // Re-escopa o contexto do widget para a entidade FILHA (subEntitySlug), para
      // que useWidgetFilters() traduza os filtros do pai como `parent.<campo>`
      // (resolvidos no backend via parentRecordId). Centraliza no resolvedor único.
      const childSlug = (widgetConfig.config as { subEntitySlug?: string }).subEntitySlug || effectiveSlug;
      return (
        <WidgetProvider entitySlug={childSlug} widgetId={widgetId}>
          <SubEntityListWidget config={widgetConfig.config as never} />
        </WidgetProvider>
      );
    }
    case 'sub-entity-timeline': {
      const childSlug = (widgetConfig.config as { subEntitySlug?: string }).subEntitySlug || effectiveSlug;
      return (
        <WidgetProvider entitySlug={childSlug} widgetId={widgetId}>
          <SubEntityTimelineWidget config={widgetConfig.config as never} />
        </WidgetProvider>
      );
    }
    case 'kanban-board':
      return <KanbanBoardWidget {...commonProps} config={commonProps.config as never} entityFields={effectiveFields} />;
    default:
      return (
        <WidgetWrapper title={widgetConfig.title}>
          <div className="text-xs text-muted-foreground text-center">
            Widget desconhecido: {widgetConfig.type}
          </div>
        </WidgetWrapper>
      );
  }
}

const PREVIEW_COLS = { lg: 12, md: 12, sm: 12, xs: 4, xxs: 2 };
const GRID_COLS = { lg: 12, md: 12, sm: 6, xs: 4, xxs: 2 };

type GridItem = { i: string; x: number; y: number; w: number; h: number };
/** Blocos pequenos (um numero) ficam lado a lado em telas estreitas. */
const SMALL_WIDGETS = new Set(['kpi-card', 'number-card', 'gauge-chart']);

/**
 * Tela estreita: na ordem do painel (linha a linha), numeros dois por linha e o
 * resto na largura toda. Antes cada bloco ocupava a tela inteira, um embaixo do outro.
 */
function packForNarrow<T extends GridItem>(items: T[], widgets: Record<string, unknown>, cols: number, tableRows = 0): T[] {
  const ordered = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const out: T[] = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const item of ordered) {
    const type = (widgets[item.i] as { type?: string } | undefined)?.type ?? '';
    const w = SMALL_WIDGETS.has(type) ? Math.max(1, Math.floor(cols / 2)) : cols;
    // Lista de registros ocupa a altura da tela (senao mostra 2 cards e sobra tela vazia)
    const h = type === 'data-table' ? Math.max(item.h, tableRows) : item.h;
    if (x + w > cols) {
      y += rowH;
      x = 0;
      rowH = 0;
    }
    out.push({ ...item, x, y, w, h });
    x += w;
    rowH = Math.max(rowH, h);
    if (x >= cols) {
      y += rowH;
      x = 0;
      rowH = 0;
    }
  }
  return out;
}

/** Linhas da grade (30px + 12px de espaco) que cabem na tela, tirando topo e abas. */
function screenRows(): number {
  if (typeof window === 'undefined') return 0;
  return Math.max(10, Math.floor((window.innerHeight - 160) / 42));
}

function responsiveLayouts<T extends GridItem>(items: T[], widgets: Record<string, unknown>, preview: boolean) {
  const rows = screenRows();
  return {
    lg: items,
    md: items,
    // Previa do assistente no computador: area estreita, mas com o layout de tela grande
    sm: preview ? items : packForNarrow(items, widgets, GRID_COLS.sm, rows),
    xs: packForNarrow(items, widgets, GRID_COLS.xs, rows),
    xxs: packForNarrow(items, widgets, GRID_COLS.xxs, rows),
  };
}

export function EntityDashboard({ entitySlug, entityFields, templateId, externalFilters, previewTemplate }: EntityDashboardProps) {
  const myTemplate = useMyDashboardTemplate(templateId || previewTemplate ? undefined : entitySlug);
  const specificTemplate = useDashboardTemplate(templateId);
  const fetched = templateId ? specificTemplate : myTemplate;
  const template = (previewTemplate as typeof fetched.data | undefined) ?? fetched.data;
  const isLoading = !previewTemplate && fetched.isLoading;
  const { data: entitiesData } = useEntities();

  // Check if any widget uses entitySlugOverride to decide if we need the entities list
  const allEntities = useMemo(() => {
    if (!entitiesData) return undefined;
    const list = Array.isArray(entitiesData) ? entitiesData : (entitiesData as { data?: unknown[] })?.data || [];
    return list as EntityLike[];
  }, [entitiesData]);

  // Fallback: se a entidade nao tem dashboard template (auto-create falhou, role sem
  // template, etc.), renderiza uma tabela default com todos os campos em vez de tela
  // branca. Garante que Registros sempre mostre os dados.
  const fallbackTemplate = useMemo(() => {
    const widgetId = 'w-data-table-1';
    const displayFields = (entityFields || [])
      .filter((f) => !['sub-entity', 'map', 'json', 'signature'].includes(f.type))
      .map((f) => f.slug);
    return {
      layout: [{ i: widgetId, x: 0, y: 0, w: 12, h: 10, minW: 6, minH: 6 }],
      widgets: {
        [widgetId]: {
          type: 'data-table',
          title: '',
          config: {
            displayFields,
            pageSize: 25,
            allowCreate: true,
            allowEdit: true,
            allowDelete: true,
            allowExport: true,
            allowImport: true,
            allowBatchSelect: true,
          },
        },
      },
    } as unknown as NonNullable<typeof template>;
  }, [entityFields]);

  // Enquanto carrega = null (mostra nada); carregou sem template = fallback.
  // Usa || (nao ??) porque a API retorna corpo vazio ('') quando nao ha template.
  const effectiveTemplate = template || (isLoading ? null : fallbackTemplate);

  const layouts = useMemo(() => {
    if (!effectiveTemplate?.layout) return {};
    return responsiveLayouts(effectiveTemplate.layout, effectiveTemplate.widgets || {}, !!previewTemplate);
  }, [effectiveTemplate?.layout, effectiveTemplate?.widgets, previewTemplate]);

  // Celular: desliga drag/resize (senão o toque para ROLAR arrasta/redimensiona os
  // widgets — o "dashboard bugado") e o grid cai para 2 colunas (breakpoint xxs; numeros lado a lado).
  const [isNarrow, setIsNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const update = () => setIsNarrow(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  // Tabs support
  const tabs = (effectiveTemplate as { tabs?: { id: string; label: string; icon?: string; widgetIds: string[] }[] })?.tabs;
  const hasTabs = tabs && tabs.length > 1;
  const [activeTabId, setActiveTabId] = useState<string | undefined>(undefined);
  // Track visited tabs so we can keep them mounted (avoid remount on tab switch)
  const [visitedTabs, setVisitedTabs] = useState<Set<string>>(new Set());

  // Active tab (computed before any early returns to keep hook order stable)
  const effectiveTabId = activeTabId || tabs?.[0]?.id;

  // Mark tab as visited when it becomes active
  useEffect(() => {
    if (!hasTabs || !effectiveTabId) return;
    setVisitedTabs(prev => {
      if (prev.has(effectiveTabId)) return prev;
      const next = new Set(prev);
      next.add(effectiveTabId);
      return next;
    });
  }, [hasTabs, effectiveTabId]);

  if (!effectiveTemplate) return null;

  const allWidgetEntries = Object.entries(effectiveTemplate.widgets || {});
  if (allWidgetEntries.length === 0) return null;

  // settings.headerCountEntitySlug: contador do topo reflete outra entidade (opcional)
  const headerCountSlug = ((effectiveTemplate as { settings?: { headerCountEntitySlug?: string } }).settings?.headerCountEntitySlug) || undefined;
  // settings.newRecordAlert: som e aviso quando chega registro novo (ex.: pedido)
  const alertOn = !!(effectiveTemplate as { settings?: { newRecordAlert?: boolean } }).settings?.newRecordAlert && !previewTemplate;
  const mainEntity = allEntities?.find((e) => e.slug === entitySlug) as (EntityLike & { name?: string; settings?: { titleField?: string } }) | undefined;
  const alert = alertOn ? <NewRecordAlert entitySlug={entitySlug} titleField={mainEntity?.settings?.titleField} label={mainEntity?.name} /> : null;

  // For non-tabbed dashboards, render all widgets
  if (!hasTabs) {
    return (
      <EntityDataProvider entitySlug={entitySlug}>
      <DashboardFilterProvider mainEntitySlug={entitySlug} externalFilters={externalFilters}>
        <WidgetProvider entitySlug={entitySlug} widgetId="__bridge__">
          <DashboardFilterBridge />
        </WidgetProvider>
        <div className="mb-4">

          <DashboardFilterBar entityFields={entityFields} />
          {alert}
          <RecordCountBadge countEntitySlug={headerCountSlug} mainEntitySlug={entitySlug} />
          <ResponsiveGridLayout
            className="layout"
            layouts={layouts}
            breakpoints={{ lg: 1200, md: 996, sm: 768, xs: 480, xxs: 0 }}
            cols={previewTemplate ? PREVIEW_COLS : GRID_COLS}
            rowHeight={30}
            margin={[12, 12]}
            growTables={previewTemplate ? undefined : effectiveTemplate.widgets || {}}
            isDraggable={!isNarrow}
            isResizable={!isNarrow}
            draggableHandle=".widget-drag-handle"
            compactType="vertical"
            containerPadding={[0, 0]}
            onLayoutChange={(layout) => {
              console.log('[Dashboard] Layout changed:', layout);
            }}
          >
            {allWidgetEntries.map(([widgetId, widgetConfig]) => {
              const wc = widgetConfig as WidgetConfig;
              const effectiveSlug = wc.config.entitySlugOverride || entitySlug;
              return (
                <div key={widgetId}>
                  <WidgetProvider entitySlug={effectiveSlug} widgetId={widgetId}>
                    {renderWidget(widgetId, wc, entitySlug, entityFields, allEntities)}
                  </WidgetProvider>
                </div>
              );
            })}
          </ResponsiveGridLayout>
          <DrillThroughContainer />
        </div>
      </DashboardFilterProvider>
      </EntityDataProvider>
    );
  }

  // Tabbed: render visited tabs, show only active (no remount on tab switch)
  return (
    <EntityDataProvider entitySlug={entitySlug}>
    <DashboardFilterProvider mainEntitySlug={entitySlug}>
      <WidgetProvider entitySlug={entitySlug} widgetId="__bridge__">
        <DashboardFilterBridge />
      </WidgetProvider>
      <div className="mb-4">
        <DashboardFilterBar entityFields={entityFields} />
        {alert}
        <RecordCountBadge countEntitySlug={headerCountSlug} mainEntitySlug={entitySlug} />
        <div className="flex gap-1 mb-3 border-b">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTabId(tab.id)}
              className={cn(
                'px-4 py-2 text-sm font-medium border-b-2 transition-colors',
                (effectiveTabId === tab.id)
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
        {tabs.map((tab) => {
          const isActive = effectiveTabId === tab.id;
          const wasVisited = visitedTabs.has(tab.id);
          if (!wasVisited) return null;

          const tabWidgetEntries = allWidgetEntries.filter(([id]) => tab.widgetIds.includes(id));
          const tabWidgetIds = new Set(tabWidgetEntries.map(([id]) => id));
          const tabFull = (effectiveTemplate.layout || []).filter((item) => tabWidgetIds.has(item.i));
          const tabLayouts = responsiveLayouts(tabFull, effectiveTemplate.widgets || {}, !!previewTemplate);

          return (
            <div key={tab.id} style={{ display: isActive ? undefined : 'none' }}>
              <ResponsiveGridLayout
                className="layout"
                layouts={tabLayouts}
                breakpoints={{ lg: 1200, md: 996, sm: 768, xs: 480, xxs: 0 }}
                cols={previewTemplate ? PREVIEW_COLS : GRID_COLS}
                rowHeight={30}
                margin={[12, 12]}
                growTables={previewTemplate ? undefined : effectiveTemplate.widgets || {}}
                isDraggable={!isNarrow}
                isResizable={!isNarrow}
                draggableHandle=".widget-drag-handle"
                compactType="vertical"
                containerPadding={[0, 0]}
                onLayoutChange={(layout) => {
                  console.log('[Dashboard] Layout changed:', layout);
                }}
              >
                {tabWidgetEntries.map(([widgetId, widgetConfig]) => {
                  const wc = widgetConfig as WidgetConfig;
                  const effectiveSlug = wc.config.entitySlugOverride || entitySlug;
                  return (
                    <div key={widgetId}>
                      <WidgetProvider entitySlug={effectiveSlug} widgetId={widgetId}>
                        {renderWidget(widgetId, wc, entitySlug, entityFields, allEntities)}
                      </WidgetProvider>
                    </div>
                  );
                })}
              </ResponsiveGridLayout>
            </div>
          );
        })}
        <DrillThroughContainer />
      </div>
    </DashboardFilterProvider>
    </EntityDataProvider>
  );
}

/**
 * Syncs DashboardFilterProvider cross-filters → EntityDataProvider cross-filters.
 * This ensures that when a chart widget emits a cross-filter (via DashboardFilterProvider),
 * it also applies to the data-table and other client-side computed widgets (via EntityDataProvider).
 */
function DashboardFilterBridge() {
  const { crossFilters, slicerFilters, dateRange } = useDashboardFilters();
  const entityCtx = useEntityDataOptional();
  const prevRef = useRef<string>('');
  const prevServerRef = useRef<string>('');
  const setFiltersRef = useRef(entityCtx?.setFilters);
  setFiltersRef.current = entityCtx?.setFilters;
  const setServerDashRef = useRef(entityCtx?.setServerDashFilters);
  setServerDashRef.current = entityCtx?.setServerDashFilters;

  useEffect(() => {
    if (!setFiltersRef.current) return;

    // Separate cross-entity prefixed filters (need server-side resolution)
    const clientCrossFilters: CrossFilter[] = [];
    const serverFilterItems: Array<{ fieldSlug: string; operator: string; value: unknown }> = [];

    for (const cf of crossFilters) {
      if (cf.fieldSlug.startsWith('parent.') || cf.fieldSlug.startsWith('child.') || cf.fieldSlug.startsWith('_hasChildren')) {
        // Server-side only
        serverFilterItems.push({
          fieldSlug: cf.fieldSlug,
          operator: cf.values.length > 1 ? 'in' : 'equals',
          value: cf.values.length > 1 ? cf.values : cf.values[0],
        });
      } else {
        clientCrossFilters.push({ fieldSlug: cf.fieldSlug, values: cf.values, entitySlug: cf.entitySlug });
      }
    }

    for (const sf of slicerFilters) {
      if (sf.fieldSlug.startsWith('parent.') || sf.fieldSlug.startsWith('child.') || sf.fieldSlug.startsWith('_hasChildren')) {
        // Server-side only
        serverFilterItems.push({
          fieldSlug: sf.fieldSlug,
          operator: sf.operator,
          value: sf.value,
          ...(sf.fieldType && { fieldType: sf.fieldType }),
        });
      }
    }

    // Convert same-entity slicer filters to client-side field filters
    const slicerFieldFilters: FieldFilter[] = slicerFilters
      .filter(sf => !sf.fieldSlug.startsWith('parent.') && !sf.fieldSlug.startsWith('child.') && !sf.fieldSlug.startsWith('_hasChildren'))
      .map(sf => ({
        id: `slicer-${sf.fieldSlug}`,
        fieldSlug: sf.fieldSlug,
        fieldType: sf.fieldType || 'text',
        operator: sf.operator as FieldFilter['operator'],
        value: sf.value,
      }));

    // Update client-side filters
    const clientKey = JSON.stringify({ cf: clientCrossFilters, sf: slicerFieldFilters, dr: dateRange });
    if (clientKey !== prevRef.current) {
      prevRef.current = clientKey;
      setFiltersRef.current({
        crossFilters: clientCrossFilters,
        fieldFilters: slicerFieldFilters,
        dateRange,
      });
    }

    // Update server-side dashboard filters (triggers API refetch)
    const serverKey = JSON.stringify(serverFilterItems);
    if (serverKey !== prevServerRef.current) {
      prevServerRef.current = serverKey;
      setServerDashRef.current?.(serverFilterItems.length > 0 ? serverKey : undefined);
    }
  }, [crossFilters, slicerFilters, dateRange]);

  return null;
}


function RecordCountBadge({ countEntitySlug, mainEntitySlug }: { countEntitySlug?: string; mainEntitySlug?: string } = {}) {
  // settings.headerCountEntitySlug: o contador do topo pode refletir OUTRA entidade
  // (ex.: dashboard de Operacoes mostrando a contagem de Veiculos), sem mudar o resto.
  if (countEntitySlug && countEntitySlug !== mainEntitySlug) {
    return <ScopedCountBadge countEntitySlug={countEntitySlug} />;
  }
  const ctx = useEntityDataOptional();
  if (!ctx) return null;
  // Tabela grande: total do servidor; com filtro do painel, a contagem filtrada vem dele tambem
  if (ctx.serverMode && mainEntitySlug) return <ServerCountBadge entitySlug={mainEntitySlug} total={ctx.totalServerRecords} />;
  const total = ctx.allRecords.length;
  const filtered = ctx.sortedRecords.length;
  const isFiltered = filtered < total;
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground mb-2">
      <Database className="h-3.5 w-3.5" />
      {isFiltered
        ? <span>{filtered.toLocaleString('pt-BR')} de {total.toLocaleString('pt-BR')} registros</span>
        : <span>{total.toLocaleString('pt-BR')} registros</span>
      }
    </div>
  );
}

// Contador do topo escopado a outra entidade (provider proprio + ponte de filtros).
function ScopedCountBadge({ countEntitySlug }: { countEntitySlug: string }) {
  return (
    <WidgetProvider entitySlug={countEntitySlug} widgetId="__header-count__">
      <EntityDataProvider entitySlug={countEntitySlug}>
        <ScopedFilterBridge />
        <ScopedCountInner />
      </EntityDataProvider>
    </WidgetProvider>
  );
}

function ServerCountBadge({ entitySlug, total }: { entitySlug: string; total: number }) {
  const params = useWidgetFilters();
  const hasFilters = !!(params.filters || params.dateStart || params.dateEnd);
  const { data } = useEntityRecordCount(hasFilters ? entitySlug : undefined, params);
  const filtered = hasFilters ? (data as { total?: number } | undefined)?.total : undefined;
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground mb-2">
      <Database className="h-3.5 w-3.5" />
      {filtered !== undefined && filtered < total
        ? <span>{filtered.toLocaleString('pt-BR')} de {total.toLocaleString('pt-BR')} registros</span>
        : <span>{total.toLocaleString('pt-BR')} registros</span>}
    </div>
  );
}

function ScopedCountInner() {
  const ctx = useEntityDataOptional();
  if (!ctx) return null;
  // Para datasets grandes (paginados no servidor) usa totalServerRecords (ja reflete filtros);
  // para datasets pequenos (carregados client-side) usa a contagem filtrada local.
  const count = ctx.isFullDataset ? ctx.sortedRecords.length : ctx.totalServerRecords;
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground mb-2">
      <Database className="h-3.5 w-3.5" />
      <span>{count.toLocaleString('pt-BR')} registros</span>
    </div>
  );
}

function DrillThroughContainer() {
  const { drillRecord, closeDrillThrough } = useDashboardFilters();
  if (!drillRecord) return null;
  return (
    <RecordDetailModal
      entitySlug={drillRecord.entitySlug}
      recordId={drillRecord.recordId}
      open
      onOpenChange={(open) => { if (!open) closeDrillThrough(); }}
    />
  );
}
