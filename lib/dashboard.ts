import type { Pool } from 'mysql2/promise';

// Shared pieces of the DASHBOARD: filter WHERE builder, the metric whitelist,
// age-bucket normalization and the region_name → UF map.
//
// Read-only over the gold layer. Every value the client sends is either bound
// as a parameter or looked up in a whitelist here — nothing is interpolated.

// Todo filtro de dimensão é multi-valor: N valores viram OR (`IN`) dentro do
// próprio filtro e AND entre filtros. Array vazio ou ausente = sem filtro.
export type DashboardFilters = {
  /** Inclusive date range over `date`, YYYY-MM-DD. */
  from?: string;
  to?: string;
  /** Rótulos dos GRUPOS de campanha (ver lib/campaignGroups), não os nomes crus. */
  campaigns?: string[];
  /** Os `campaign_name` crus que os grupos cobrem — é o que vai para o WHERE. */
  campaignNames?: string[];
  platform?: string[];
  /** Sub-rede dentro da plataforma (facebook/instagram, YOUTUBE/SEARCH…). */
  network?: string[];
  /** Conta de anúncio (`account_name`) — no Kwai é o nome da agência. */
  account?: string[];
  ad?: string[];
  /** Conjunto de anúncios / ad group (`ad_group_name`) — o nível abaixo da campanha. */
  adGroup?: string[];
  objective?: string[];
  /** Tipos de compra escolhidos (CPM/CPC/CPV/CPE) — ver BUYING_TYPE_SQL. */
  buyingType?: string[];
  /** Os `campaign_id` que esses tipos cobrem — é o que vai para o WHERE. */
  buyingCampaignIds?: string[];
  /** Eixos temáticos do Framework v4 (códigos, ex. 'ECO'). Só existem nas views classificadas. */
  tema?: string[];
};

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Parameterized WHERE shared by every dashboard query. */
export function buildWhere(f: DashboardFilters): { sql: string; params: unknown[] } {
  const conds: string[] = ['1=1'];
  const params: unknown[] = [];
  if (f.from && ISO_DATE.test(f.from)) { conds.push('date >= ?'); params.push(f.from); }
  if (f.to && ISO_DATE.test(f.to))     { conds.push('date <= ?'); params.push(f.to); }
  // mysql2 expande o array num único `?`, então `IN (?)` serve para 1 ou N valores.
  const inList = (col: string, vals?: string[]) => {
    if (vals?.length) { conds.push(`${col} IN (?)`); params.push(vals); }
  };
  // `campaigns` são rótulos de grupo; quem filtra é a lista de nomes crus que eles
  // cobrem. Aqui, e SÓ aqui, lista vazia significa "grupo sem nenhum nome na janela"
  // (rótulo obsoleto) e tem de zerar — `IN ()` é erro de sintaxe no MySQL, daí o 1=0.
  if (f.campaignNames) {
    if (f.campaignNames.length) { conds.push('campaign_name IN (?)'); params.push(f.campaignNames); }
    else conds.push('1=0');
  }
  // Tipo de compra também vira lista de ids resolvida (ver withBuyingCampaigns): o
  // CASE não pode ser aplicado por linha porque cada tabela guarda um vocabulário
  // diferente de `objective` para a mesma campanha. Vazio = nenhum id no tipo.
  if (f.buyingCampaignIds) {
    if (f.buyingCampaignIds.length) { conds.push('campaign_id IN (?)'); params.push(f.buyingCampaignIds); }
    else conds.push('1=0');
  }
  inList('platform', f.platform);
  inList('network', f.network);
  inList('account_name', f.account);
  inList('ad_name', f.ad);
  inList('ad_group_name', f.adGroup);
  inList('objective', f.objective);
  inList('eixo', f.tema);
  return { sql: conds.join(' AND '), params };
}

// As views `*_classified` são supersets das tabelas-base (mesmas colunas + eixo/programa/…,
// sem JOIN). Conferido ao vivo em 2026-08-26: elas batem impressão por impressão com o fato
// em todo mês desde abril — o que está defasado é a COBERTURA de `eixo` (abr 84,6% · mai 97,2%
// · jun 93,9% · jul 46,9% · ago 0,0%), porque o job `creative_classifier` (repo mysql) parou.
// A troca é condicional ao filtro mesmo assim: sem tema o dashboard não ganha nada lendo a
// view, e assim nenhuma defasagem futura dela pode mexer nos totais gerais sem ninguém pedir.
const CLASSIFIED: Record<string, string> = {
  gold_platforms_campaigns:  'gold_campaigns_classified',
  gold_platforms_regions:    'gold_regions_classified',
  gold_platforms_age_gender: 'gold_age_gender_classified',
};

/** Tabela a consultar: a base, ou a view classificada quando há filtro de tema. */
export const fromTable = (base: string, f: DashboardFilters) =>
  f.tema?.length ? CLASSIFIED[base] ?? base : base;

/** The window of equal length immediately before [from, to], for the deltas. */
export function previousWindow(f: DashboardFilters): { from: string; to: string } | null {
  if (!f.from || !f.to || !ISO_DATE.test(f.from) || !ISO_DATE.test(f.to)) return null;
  const from = new Date(f.from + 'T00:00:00Z');
  const to = new Date(f.to + 'T00:00:00Z');
  const days = Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1;
  const prevTo = new Date(from.getTime() - 86_400_000);
  const prevFrom = new Date(prevTo.getTime() - (days - 1) * 86_400_000);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(prevFrom), to: iso(prevTo) };
}

// ── Métricas ──────────────────────────────────────────────────────────────
// `engagements` is NOT usable: the platforms fill it with wildly different
// definitions (40,3 mi against 380 k of real interactions in the same window).
// ENGAJAMENTO REAL = reactions + comments + shares + saves + new_followers.
// COALESCE each term inside the total: new_followers is NULL where the
// platform did not report it, and NULL + n would drop the whole row.
// Nas views *_classified o total já está em interactions_real — use a coluna.

/** Componentes de interactions_real. A ordem é a da pilha e a das colunas.
 *  reactions (rótulo Reações) já consolida a reação de post (Meta post_reaction;
 *  TikTok e LinkedIn no grão de campanha; Kwai em todos os grãos).
 *  new_followers é BIGINT NULL: NULL = não reportado. No breakdown só o Kwai
 *  preenche; Meta e TikTok ficam NULL, nunca 0. */
const engagementTerm = (key: string) => `COALESCE(${key}, 0)`;

export const ENGAGEMENT_PARTS = [
  { key: 'reactions',     label: 'Reações' },
  { key: 'comments',      label: 'Comentários' },
  { key: 'shares',        label: 'Compart.' },
  { key: 'saves',         label: 'Salvos' },
  { key: 'new_followers', label: 'Seguidores' },
] as const;

export type EngagementPartKey = (typeof ENGAGEMENT_PARTS)[number]['key'];

/** Definição termo a termo. Não referencia coluna que o DROP vai remover. */
export const ENGAGEMENT_EXPR = ENGAGEMENT_PARTS.map((p) => engagementTerm(p.key)).join(' + ');

/** Soma do total nas tabelas gold_platforms_* (a fórmula explícita). */
export const REAL_ENGAGEMENT = `SUM(${ENGAGEMENT_EXPR})`;

/** Views classificadas já trazem a definição pronta. */
export function usesInteractionsReal(table: string): boolean {
  return table.includes('_classified');
}

export function engagementTotalSql(table: string): string {
  return usesInteractionsReal(table) ? 'SUM(interactions_real)' : REAL_ENGAGEMENT;
}

/** new_followers e profile_visits: NULL = não reportado.
 *  Breakdowns (região, idade/gênero) só têm fonte no Kwai — Meta e TikTok
 *  não entram como 0. Totais dessas plataformas vêm do grão de campanha. */
export function nullableMetricSql(column: 'new_followers' | 'profile_visits', table: string): string {
  if (/regions|age_gender/.test(table)) {
    return `SUM(CASE WHEN platform = 'kwai' THEN ${column} END)`;
  }
  return `SUM(${column})`;
}

function partSelect(key: string, table: string): string {
  if (key === 'new_followers') return `${nullableMetricSql('new_followers', table)} AS ${key}`;
  return `SUM(${engagementTerm(key)}) AS ${key}`;
}

/** Soma que preserva "não reportado": null+null continua null; null+n = n. */
export function sumNullable(a: number | null, b: number | null): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

export type MetricKey =
  | 'investimento' | 'impressoes' | 'alcance' | 'cliques' | 'visualizacoes' | 'engajamento' | 'ctr'
  | 'cpc' | 'cpv' | 'cpe' | 'vtr' | 'tx_eng';

// `sql` é histórico e opcional — nada consome (o SELECT é metricSelect e as
// razões se calculam no cliente, ver metricValue). Métricas derivadas nem o têm.
type MetricDef = { label: string; sql?: string; kind: 'currency' | 'count' | 'pct' };

export const METRICS: Record<MetricKey, MetricDef> = {
  investimento:  { label: 'Investimento',  sql: 'SUM(cost)',          kind: 'currency' },
  impressoes:    { label: 'Impressões',    sql: 'SUM(impressions)',   kind: 'count' },
  alcance:       { label: 'Alcance',       sql: 'SUM(reach)',         kind: 'count' },
  cliques:       { label: 'Cliques',       sql: 'SUM(clicks)',        kind: 'count' },
  visualizacoes: { label: 'Visualizações', sql: 'SUM(video_views)',   kind: 'count' },
  engajamento:   { label: 'Engajamento',   sql: REAL_ENGAGEMENT,      kind: 'count' },
  ctr:           { label: 'CTR',           sql: 'SUM(clicks) / NULLIF(SUM(impressions), 0) * 100', kind: 'pct' },
  // Derivadas: cost/clicks, cost/video_views, cost/engagement, video_views/impressions, engagement/impressions.
  cpc:           { label: 'CPC',           kind: 'currency' },
  cpv:           { label: 'CPV',           kind: 'currency' },
  cpe:           { label: 'CPE',           kind: 'currency' },
  vtr:           { label: 'VTR',           kind: 'pct' },
  tx_eng:        { label: 'Tx. Eng.',      kind: 'pct' },
};

export function isMetricKey(v: unknown): v is MetricKey {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(METRICS, v);
}

/** SELECT list every aggregate query shares.
 *  `table` decide o total (interactions_real nas views classificadas) e se
 *  new_followers fica restrito ao Kwai. */
export function metricSelect(table: string): string {
  return `
  SUM(cost)          AS cost,
  SUM(impressions)   AS impressions,
  SUM(reach)         AS reach,
  SUM(clicks)        AS clicks,
  SUM(video_views)   AS video_views,
  ${engagementTotalSql(table)} AS engagement,
  ${ENGAGEMENT_PARTS.map((p) => partSelect(p.key, table)).join(',\n  ')}`;
}

/** Video quartiles — the block the Oracle table carries, as counts, not rates.
    Coverage is uneven: p25-p100 come from Meta, TikTok, GloboAds, Pinterest and
    Amazon; p95 only from Meta; `video_completions` only from Kwai and LinkedIn
    (Facebook uses p100 instead). A zero is "not reported", not "nobody watched". */
export const VIDEO_SELECT = `
  SUM(video_p25)         AS p25,
  SUM(video_p50)         AS p50,
  SUM(video_p75)         AS p75,
  SUM(video_p95)         AS p95,
  SUM(video_p100)        AS p100,
  SUM(video_completions) AS completions`;

// ── Faixas etárias ────────────────────────────────────────────────────────
// The gold table keeps each platform's native buckets, and they do not line up:
// Kwai reports "25 a 36" / "37 a 50" / "50+" and TikTok "55 a 100". Folding them
// onto the six standard bands is an approximation at the Kwai boundaries — the
// UI says so, rather than pretending the buckets are exact.
export const AGE_BUCKET_SQL = `CASE
  WHEN age IN ('13 a 17', '< 17')             THEN '13-17'
  WHEN age = '18 a 24'                        THEN '18-24'
  WHEN age IN ('25 a 34', '25 a 36')          THEN '25-34'
  WHEN age IN ('35 a 44', '37 a 50')          THEN '35-44'
  WHEN age = '45 a 54'                        THEN '45-54'
  WHEN age IN ('55 a 64', '55 a 100', '50+')  THEN '55+'
  ELSE 'n/d'
END`;

export const AGE_ORDER = ['13-17', '18-24', '25-34', '35-44', '45-54', '55+', 'n/d'] as const;
export const GENDERS = ['MULHER', 'HOMEM', 'DESCONHECIDO'] as const;
export const GENDER_LABEL: Record<string, string> = {
  MULHER: 'Mulher', HOMEM: 'Homem', DESCONHECIDO: 'Desconhecido',
};

// ── Regiões ───────────────────────────────────────────────────────────────
// ChartWidget's choropleth matches features by UF code, but the warehouse
// stores the state's full name. Anything not in this map (34 distinct values
// come back, so a few are noise or outside Brazil) is dropped from the map and
// grouped as "Outras" in the ranking.
export const UF_BY_NAME: Record<string, string> = {
  'Acre': 'AC', 'Alagoas': 'AL', 'Amapá': 'AP', 'Amazonas': 'AM', 'Bahia': 'BA',
  'Ceará': 'CE', 'Distrito Federal': 'DF', 'Espírito Santo': 'ES', 'Goiás': 'GO',
  'Maranhão': 'MA', 'Mato Grosso': 'MT', 'Mato Grosso do Sul': 'MS', 'Minas Gerais': 'MG',
  'Pará': 'PA', 'Paraíba': 'PB', 'Paraná': 'PR', 'Pernambuco': 'PE', 'Piauí': 'PI',
  'Rio de Janeiro': 'RJ', 'Rio Grande do Norte': 'RN', 'Rio Grande do Sul': 'RS',
  'Rondônia': 'RO', 'Roraima': 'RR', 'Santa Catarina': 'SC', 'São Paulo': 'SP',
  'Sergipe': 'SE', 'Tocantins': 'TO',
};

/** Macrorregião IBGE de cada UF. */
export const MACRO_BY_UF: Record<string, string> = {
  AC: 'Norte', AP: 'Norte', AM: 'Norte', PA: 'Norte', RO: 'Norte', RR: 'Norte', TO: 'Norte',
  AL: 'Nordeste', BA: 'Nordeste', CE: 'Nordeste', MA: 'Nordeste', PB: 'Nordeste',
  PE: 'Nordeste', PI: 'Nordeste', RN: 'Nordeste', SE: 'Nordeste',
  DF: 'Centro-Oeste', GO: 'Centro-Oeste', MT: 'Centro-Oeste', MS: 'Centro-Oeste',
  ES: 'Sudeste', MG: 'Sudeste', RJ: 'Sudeste', SP: 'Sudeste',
  PR: 'Sul', RS: 'Sul', SC: 'Sul',
};

/** População residente por UF — IBGE, Censo 2022 (resultados do universo). Base do índice
 *  de penetração (% da entrega ÷ % da população); estimativa, não audiência-alvo. */
export const POP_BY_UF: Record<string, number> = {
  SP: 44_411_238, MG: 20_539_989, RJ: 16_055_174, BA: 14_141_626, PR: 11_444_380,
  RS: 10_882_965, PE: 9_058_931, CE: 8_794_957, PA: 8_120_131, SC: 7_610_361,
  GO: 7_056_495, MA: 6_776_699, PB: 3_974_687, AM: 3_941_613, ES: 3_833_712,
  MT: 3_658_649, RN: 3_302_729, PI: 3_271_199, AL: 3_127_683, DF: 2_817_381,
  MS: 2_757_013, SE: 2_210_004, RO: 1_581_196, TO: 1_511_460, AC: 830_018,
  AP: 733_759, RR: 636_707,
};

export const PLATFORM_LABEL: Record<string, string> = {
  meta: 'Meta', google: 'Google', tiktok: 'TikTok', kwai: 'Kwai',
  linkedin: 'LinkedIn', pinterest: 'Pinterest', amazon_dsp: 'Amazon DSP', globoads: 'GloboAds',
};
export const platformLabel = (p: string) => PLATFORM_LABEL[p] ?? p;

// `network` é a sub-rede dentro da plataforma: no Meta é o publisher_platform
// (facebook/instagram/…), no Google o network_type (YOUTUBE/SEARCH/…), e string
// vazia em todas as outras — conferido ao vivo em 2026-08-28.
export const NETWORK_LABEL: Record<string, string> = {
  facebook: 'Facebook', instagram: 'Instagram', audience_network: 'Audience Network',
  messenger: 'Messenger', threads: 'Threads', unknown: 'n/d',
  YOUTUBE: 'YouTube', YOUTUBE_WATCH: 'YouTube', YOUTUBE_BUMPER: 'YouTube Bumper',
  SEARCH: 'Busca', SEARCH_PARTNERS: 'Parceiros de busca', DISPLAY: 'Display',
};
/** Plataforma sem sub-rede mostra um traço, não uma célula vazia. */
export const networkLabel = (n: string) => NETWORK_LABEL[n] ?? (n || '—');

// ── Granularidade da série temporal ───────────────────────────────────────
export type Granularity = 'dia' | 'semana' | 'mes';
export function isGranularity(v: unknown): v is Granularity {
  return v === 'dia' || v === 'semana' || v === 'mes';
}
/** Bucket expression + the label the client shows for it. */
export const GRAIN_SQL: Record<Granularity, string> = {
  dia: 'DATE(date)',
  semana: 'DATE(DATE_SUB(date, INTERVAL WEEKDAY(date) DAY))',
  mes: 'DATE(DATE_FORMAT(date, "%Y-%m-01"))',
};

/** Linhas sem entrega nenhuma (plataforma reportou a campanha, mas zerada)
    poluem as tabelas — o dashboard só mostra quem teve algum valor. */
export const HAS_DELIVERY = `cost > 0 OR impressions > 0 OR video_views > 0`;

// ── Tipo de compra ────────────────────────────────────────────────────────
// Não existe coluna no gold layer: é derivado do `objective`, com a mesma ordem
// do CASE do Oracle. O mapa é MAIOR que o de lá porque aqui o `objective` guarda
// o vocabulário cru de cada plataforma — o CASE original (ENGAGEMENT/AWARENESS/
// TRAFFIC/VIDEO…) deixava 72% das impressões sem tipo, já que os dois maiores
// valores da base são `TARGET_CPV` (Google) e `THRUPLAY` (Meta). Conferido ao vivo
// em 2026-08-31: com os termos abaixo sobram 2,3% sem tipo (DIGITAL/Audio/DAI do
// globoads e `objective` nulo).
export const BUYING_TYPE_SQL = `CASE
  WHEN UPPER(objective) REGEXP 'ENGAGEMENT|INCREASE FANS' THEN 'CPE'
  WHEN UPPER(objective) REGEXP 'AWARENESS|REACH|IMPRESSION|CPM' THEN 'CPM'
  WHEN UPPER(objective) REGEXP 'INTERACTION|TRAFFIC|CLICK|CONSIDERATION|VISIT|CONVERSION|LANDING_PAGE|CPA' THEN 'CPC'
  WHEN UPPER(objective) REGEXP 'VIDEO|THRUPLAY|CPV' THEN 'CPV'
  ELSE ''
END`;

/** Rótulo → `campaign_id[]`, como `withCampaignNames` faz com os grupos.
 *
 *  O tipo sai SEMPRE da tabela de campanhas e as outras abas filtram pelos ids que
 *  ele resolve. Aplicar o CASE por linha em cada tabela daria resposta diferente por
 *  aba: a mesma campanha do Meta é `THRUPLAY` em gold_platforms_campaigns e
 *  `OUTCOME_ENGAGEMENT` em gold_platforms_regions (3,3 bi de impressões trocando de
 *  CPV para CPE só de mudar de aba). Campanha com objetivos misturados entre os
 *  anúncios entra em mais de um tipo — inteira, é o preço de as abas concordarem. */
export async function withBuyingCampaigns<T extends DashboardFilters>(
  pool: Pool,
  f: T,
  table: string,
): Promise<T> {
  if (!f.buyingType?.length) return f;
  const w = buildWhere({ from: f.from, to: f.to });
  const [rows] = await pool.query(
    `SELECT DISTINCT campaign_id FROM ${table}
      WHERE ${w.sql} AND campaign_id IS NOT NULL AND (${HAS_DELIVERY})
        AND ${BUYING_TYPE_SQL} IN (?)`,
    [...w.params, f.buyingType]
  );
  return { ...f, buyingCampaignIds: (rows as { campaign_id: unknown }[]).map((r) => String(r.campaign_id)) };
}

// ── Ranking da tabela de Performance ──────────────────────────────────────
// Ordenar por uma coluna precisa acontecer no banco: reordenar no cliente só
// embaralha as 50 linhas de maior investimento e esconde o líder real.

/** Taxa só entra no ranking com volume — senão 3 impressões lideram o VTR. */
export const RANK_MIN_IMPRESSIONS = 10_000;

const ratio = (a: string, b: string) => `${a} / NULLIF(${b}, 0)`;
const COST_OR_NULL = 'NULLIF(SUM(cost), 0)';
const RATE_KEYS = new Set(['cpm', 'cpc', 'ctr', 'cpe', 'txeng', 'cpv', 'vtr']);

function orderMaps(table: string): { rate: Record<string, string>; sum: Record<string, string> } {
  const eng = engagementTotalSql(table);
  const partOrder = (key: string) =>
    key === 'new_followers'
      ? `NULLIF(${nullableMetricSql('new_followers', table)}, 0)`
      : `NULLIF(SUM(${engagementTerm(key)}), 0)`;
  return {
    rate: {
      cpm: ratio(COST_OR_NULL, 'SUM(impressions)'),
      cpc: ratio(COST_OR_NULL, 'SUM(clicks)'),
      ctr: ratio('SUM(clicks)', 'SUM(impressions)'),
      cpe: ratio(COST_OR_NULL, eng),
      txeng: ratio(eng, 'SUM(impressions)'),
      cpv: ratio(COST_OR_NULL, 'SUM(video_views)'),
      vtr: ratio('SUM(video_views)', 'SUM(impressions)'),
    },
    sum: {
      cost: 'SUM(cost)', impressions: 'SUM(impressions)', clicks: 'SUM(clicks)',
      videoViews: 'SUM(video_views)', engagement: eng,
      // Zero / não reportado vai para o fim (traço na tela).
      ...Object.fromEntries(ENGAGEMENT_PARTS.map((p) => [p.key, partOrder(p.key)])),
      p25: 'NULLIF(SUM(video_p25), 0)', p50: 'NULLIF(SUM(video_p50), 0)', p75: 'NULLIF(SUM(video_p75), 0)',
      p95: 'NULLIF(SUM(video_p95), 0)', p100: 'NULLIF(SUM(video_p100), 0)',
      completions: 'NULLIF(SUM(video_completions), 0)',
    },
  };
}

export const isRateKey = (key: string): boolean => RATE_KEYS.has(key);

/** ORDER BY (e piso de volume) da coluna clicada; `null` = coluna ou direção desconhecida.
 *  Só devolve texto desta whitelist — `key`/`dir` do cliente nunca entram no SQL.
 *  `table` alinha o total com metricSelect (interactions_real nas views classificadas). */
export function tableOrder(
  key: unknown,
  dir: unknown,
  dim: string,
  table = 'gold_platforms_campaigns',
): { orderBy: string; minImpressions: number } | null {
  if (typeof key !== 'string' || (dir !== 'asc' && dir !== 'desc')) return null;
  const { rate, sum } = orderMaps(table);
  const text: Record<string, string> = { platform: 'platform', network: 'network', nome: dim };
  const has = (o: Record<string, string>) => Object.prototype.hasOwnProperty.call(o, key);
  const expr = has(rate) ? rate[key] : has(sum) ? sum[key] : has(text) ? text[key] : null;
  if (!expr) return null;
  return {
    orderBy: `(${expr}) IS NULL, ${expr} ${dir === 'asc' ? 'ASC' : 'DESC'}, SUM(cost) DESC`,
    minImpressions: isRateKey(key) ? RANK_MIN_IMPRESSIONS : 0,
  };
}
