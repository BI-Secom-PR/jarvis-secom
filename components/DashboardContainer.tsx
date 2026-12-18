"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import CampaignRulesModal from "./CampaignRulesModal";
import DashboardExportModal from "./DashboardExportModal";
import ChartWidget from "./ChartWidget";
import HudBackground from "./HudBackground";
import BudgetsModal from "./BudgetsModal";
import HudCorners from "./HudCorners";
import SearchableSelect from "./SearchableSelect";
import ThemeToggle from "./ThemeToggle";
import { postJson } from "@/lib/fetchUtils";
import { AGE_ORDER, ENGAGEMENT_PARTS, GENDERS, GENDER_LABEL, METRICS, networkLabel, platformLabel, sumNullable, type EngagementPartKey, type MetricKey, isRateKey, RANK_MIN_IMPRESSIONS,
} from "@/lib/dashboard";
import { BLOCOS, buildAchados, kpiDeltaLabel, type AlvoRow, type Bloco, type FocoDim, type Referencia } from "@/lib/dashboardInsights";
import { PRESET_DAYS, parsePrefs, prefsKey, type Prefs } from "@/lib/dashboardPrefs";
import type { ChartData } from "@/types/chat";

type Tab = "campanhas" | "demografia" | "regiao";
type Gran = "dia" | "semana" | "mes";
type EngMode = "total" | "partes";
type Leitura = { bloco: Bloco; frase: string };

type Totals = { cost: number; impressions: number; reach: number; clicks: number; videoViews: number; engagement: number }
  & Record<EngagementPartKey, number | null>;
type Row = Totals & { platform: string; network: string; nome: string;
  p25: number; p50: number; p75: number; p95: number; p100: number; completions: number };

type Payload = {
  totals?: Totals & { campaigns: number; ads: number; adGroups: number };
  previous?: Totals | null;
  previousByPlatform?: (Totals & { platform: string })[];
  redes?: (Totals & { platform: string; network: string })[];
  previousByRede?: (Totals & { platform: string; network: string })[];
  referencia?: Referencia | null;
  daily?: (Totals & { date: string })[];
  campanhas?: Row[];
  conjuntos?: Row[];
  anuncios?: Row[];
  limit?: number;
  demografia?: (Totals & { faixa: string; gender: string })[];
  regioes?: (Totals & { estado: string; uf: string | null })[];
  // Só para a leitura das abas dimensionais (ver /api/dashboard/data).
  demografiaPlat?: (Totals & { platform: string; faixa: string; gender: string })[];
  previousDemografia?: (Totals & { faixa: string; gender: string })[] | null;
  refDemografia?: (Totals & { faixa: string; gender: string })[];
  alvo?: AlvoRow[];
  regioesPlat?: (Totals & { platform: string; estado: string; uf: string | null })[];
  previousRegioes?: (Totals & { estado: string; uf: string | null })[] | null;
  refRegioes?: (Totals & { estado: string; uf: string | null })[];
  focoDim?: FocoDim | null;
  campanhasDim?: (Totals & { platform: string; nome: string })[];
  error?: string;
};

type FiltersData = {
  platforms: string[];
  networks: string[];
  accounts: string[];
  objectives: string[];
  buyingTypes: string[];
  temas: { code: string; label: string }[];
  campaigns: string[];
  ads: { campaign: string | null; ad: string }[];
  adGroups?: { campaign: string | null; adGroup: string }[];
};

type PacingItem = { platform: string; campaignId: string; name: string; total: number | null; used: number; left: number | null; pacing: number | null };
type Pacing = {
  total: number; used: number; left: number; pacing: number | null;
  noBudget?: string[];
  campaigns?: PacingItem[];
  adGroups?: (PacingItem & { campaignName: string; adGroupId: string })[];
  byPlatform: { platform: string; total: number; used: number; left: number; pacing: number | null }[];
};

const METRIC_KEYS: MetricKey[] = ["alcance", "impressoes", "cliques", "visualizacoes", "engajamento", "investimento", "ctr", "cpc", "cpv", "cpe", "vtr", "tx_eng"];

const nf = (v: number, d = 0) => v.toLocaleString("pt-BR", { minimumFractionDigits: d, maximumFractionDigits: d });
const brl = (v: number) => `R$ ${nf(v, 2)}`;
const pct = (v: number, d = 2) => `${nf(v, d)}%`;
const compact = (v: number) => {
  const a = Math.abs(v);
  if (a >= 1e9) return `${nf(v / 1e9, 2)} bi`;
  if (a >= 1e6) return `${nf(v / 1e6, 1)} mi`;
  if (a >= 1e3) return `${nf(v / 1e3, 0)} mil`;
  return nf(v);
};
const div = (a: number, b: number) => (b ? a / b : 0);
/** Razão com denominador zero volta NaN de metricValue; onde um gráfico precisa de
 *  número (sort, choropleth, larguras) o não-finito vira 0. A tabela usa fmtMetric,
 *  que mostra traço. */
const finite = (v: number) => (Number.isFinite(v) ? v : 0);
const dash = "—";
/** Componentes com algum valor na janela filtrada. Reações só vêm do Facebook e
 *  salvos de Facebook + Pinterest — sem esse filtro a maioria dos recortes
 *  carregaria duas séries e duas colunas cravadas em zero. */
const activeParts = (rows: Totals[]) => ENGAGEMENT_PARTS.filter((p) => rows.some((r) => (r[p.key] ?? 0) > 0));
/** new_followers NULL = não reportado (traço). 0 reportado continua 0. As outras partes usam traço no zero. */
const fmtPart = (key: EngagementPartKey, v: number | null) =>
  key === "new_followers" ? (v == null ? dash : nf(v)) : (v ? nf(v) : dash);
const partNum = (v: number | null) => v ?? 0;
const isoDaysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

/** Colunas somáveis da tabela — razão (CPM, CTR…) se recalcula do total, não se soma. */
const SUMMABLE: (keyof Totals | "p25" | "p50" | "p75" | "p95" | "p100" | "completions")[] = [
  "cost", "impressions", "reach", "clicks", "videoViews", "engagement",
  ...ENGAGEMENT_PARTS.map((p) => p.key),
  "p25", "p50", "p75", "p95", "p100", "completions",
];
const zeroRow = (): Row => ({
  platform: "", network: "", nome: "",
  cost: 0, impressions: 0, reach: 0, clicks: 0, videoViews: 0, engagement: 0,
  p25: 0, p50: 0, p75: 0, p95: 0, p100: 0, completions: 0,
  ...(Object.fromEntries(ENGAGEMENT_PARTS.map((p) => [p.key, p.key === "new_followers" ? null : 0])) as Record<EngagementPartKey, number | null>),
});

// ── Ordenação por cabeçalho: desc → asc → padrão (null) ──
type Sort = { key: string; dir: "asc" | "desc" } | null;
const nextSort = (cur: Sort, key: string): Sort =>
  cur?.key !== key ? { key, dir: "desc" } : cur.dir === "desc" ? { key, dir: "asc" } : null;
// Verde até 90% do orçado, amarelo de 90% a 100%, vermelho acima (estourou o orçamento).
const pacingColor = () => "var(--hud-cyan)";

/** Texto compara em pt-BR; não-finito (razão sem denominador, traço na tela) fica no fim nas duas direções. */
function sortRows<T>(rows: T[], sort: Sort, get: (r: T, key: string) => number | string): T[] {
  if (!sort) return rows;
  const sign = sort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = get(a, sort.key), y = get(b, sort.key);
    if (typeof x === "string" || typeof y === "string") return sign * String(x).localeCompare(String(y), "pt-BR");
    const bad = !Number.isFinite(x), badY = !Number.isFinite(y);
    if (bad || badY) return bad === badY ? 0 : bad ? 1 : -1;
    return sign * (x - y);
  });
}
const DASH_WHEN_ZERO = new Set<string>(["p25", "p50", "p75", "p95", "p100", "completions", ...ENGAGEMENT_PARTS.map((p) => p.key)]);
/** Valor que a célula da tabela de Performance mostra (mesmas razões do render). */
function perfValue(r: Row, key: string): number | string {
  switch (key) {
    case "platform": return platformLabel(r.platform);
    case "network": return networkLabel(r.network);
    case "nome": return r.nome;
    case "cpm": return div(r.cost, r.impressions) * 1000;
    case "cpc": return r.clicks ? r.cost / r.clicks : NaN;
    case "ctr": return div(r.clicks, r.impressions);
    case "cpe": return r.engagement ? r.cost / r.engagement : NaN;
    case "txeng": return div(r.engagement, r.impressions);
    case "cpv": return r.videoViews ? r.cost / r.videoViews : NaN;
    case "vtr": return div(r.videoViews, r.impressions);
    default: {
      const v = r[key as keyof Totals | "p25" | "p50" | "p75" | "p95" | "p100" | "completions"];
      if (v == null) return NaN;
      return DASH_WHEN_ZERO.has(key) && !v ? NaN : v;
    }
  }
}

function SortTh({ label, k, sort, onSort, className }: {
  label: string; k: string; sort: Sort; onSort: (k: string) => void; className: string;
}) {
  const on = sort?.key === k;
  return (
    <th className={className} aria-sort={on ? (sort!.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button type="button" onClick={() => onSort(k)}
        className={`inline-flex items-center gap-1 cursor-pointer uppercase tracking-[0.16em] font-hud hover:text-ink ${on ? "text-accent-text" : ""}`}>
        {label}<span aria-hidden className="text-[8px]">{on ? (sort!.dir === "asc" ? "▲" : "▼") : ""}</span>
      </button>
    </th>
  );
}

/** Value of a metric over one aggregate row — mirrors metricValue in lib/dashboardInsights.
 *  Razões com denominador zero devolvem NaN (um "R$ 0,00" de CPV numa fatia sem view é
 *  ruído): fmtMetric e o scatter tratam o não-finito como traço / ponto omitido. */
function metricValue(t: Totals, m: MetricKey): number {
  switch (m) {
    case "investimento": return t.cost;
    case "impressoes": return t.impressions;
    case "alcance": return t.reach;
    case "cliques": return t.clicks;
    case "visualizacoes": return t.videoViews;
    case "engajamento": return t.engagement;
    case "ctr": return div(t.clicks, t.impressions) * 100;
    case "cpc": return t.clicks ? t.cost / t.clicks : NaN;
    case "cpv": return t.videoViews ? t.cost / t.videoViews : NaN;
    case "cpe": return t.engagement ? t.cost / t.engagement : NaN;
    case "vtr": return t.impressions ? (t.videoViews / t.impressions) * 100 : NaN;
    case "tx_eng": return t.impressions ? (t.engagement / t.impressions) * 100 : NaN;
  }
}
/** Métrica de uma fatia com várias sub-linhas. Para razão (kind != count) soma
 *  numerador e denominador ANTES de dividir — nunca a média das razões. */
function aggMetric(rows: Totals[], m: MetricKey): number {
  if (METRICS[m].kind === "count") return rows.reduce((s, r) => s + metricValue(r, m), 0);
  const t = rows.reduce(
    (a, r) => {
      a.cost += r.cost; a.impressions += r.impressions; a.reach += r.reach;
      a.clicks += r.clicks; a.videoViews += r.videoViews; a.engagement += r.engagement;
      return a;
    },
    { cost: 0, impressions: 0, reach: 0, clicks: 0, videoViews: 0, engagement: 0 },
  );
  return metricValue(t as Totals, m);
}
const fmtMetric = (v: number, m: MetricKey) =>
  !Number.isFinite(v) ? dash
    : METRICS[m].kind === "currency" ? brl(v)
    : METRICS[m].kind === "pct" ? pct(v)
    : nf(Math.round(v));

/** 72×24 sparkline for a KPI tile. */
function Spark({ values }: { values: number[] }) {
  if (values.length < 2) return <svg width="72" height="24" aria-hidden="true" />;
  const max = Math.max(...values), min = Math.min(...values);
  const x = (i: number) => 2 + i * (68 / (values.length - 1));
  const y = (v: number) => 22 - ((v - min) / (max - min || 1)) * 18;
  const d = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join("");
  return (
    <svg width="72" height="24" viewBox="0 0 72 24" fill="none" aria-hidden="true">
      <path d={`${d}L${x(values.length - 1).toFixed(1)} 24L${x(0).toFixed(1)} 24Z`} fill="var(--hud-cyan)" opacity="0.13" />
      <path d={d} stroke="var(--hud-cyan)" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function DashboardContainer({ isAdmin = false, userId }: { isAdmin?: boolean; userId: string }) {
  const [from, setFrom] = useState(isoDaysAgo(30));
  const [to, setTo] = useState(isoDaysAgo(0));
  // Todo filtro é multi-valor: [] = sem filtro, N valores = OR dentro do filtro
  // e AND entre filtros (Meta OU TikTok, E objetivo "tráfego").
  const [campaigns, setCampaigns] = useState<string[]>([]);
  const [platforms, setPlatforms] = useState<string[]>([]);
  const [networks, setNetworks] = useState<string[]>([]);
  // Conta de anúncio (`account_name`); no Kwai é o nome da agência.
  const [accounts, setAccounts] = useState<string[]>([]);
  const [ads, setAds] = useState<string[]>([]);
  // Conjunto de anúncios (ad set / ad group): o nível em que o orçamento também existe.
  // Só vale na sessão — não entra nos filtros lembrados.
  const [adGroups, setAdGroups] = useState<string[]>([]);
  const [pacing, setPacing] = useState<Pacing | null>(null);
  const [pacingOpen, setPacingOpen] = useState(false);
  const [objectives, setObjectives] = useState<string[]>([]);
  // Tipo de compra (CPM/CPC/CPV/CPE) é derivado do objetivo no servidor — ver
  // BUYING_TYPE_SQL em lib/dashboard.
  const [buyingTypes, setBuyingTypes] = useState<string[]>([]);
  const [temas, setTemas] = useState<string[]>([]);

  const [tab, setTab] = useState<Tab>("campanhas");
  const [metric, setMetric] = useState<MetricKey>("impressoes");
  const [gran, setGran] = useState<Gran>("dia");
  const [tmode, setTmode] = useState<"campanha" | "conjunto" | "anuncio">("campanha");
  // Nível do scatter (independente da tabela): campanha ou anúncio.
  const [scatterBy, setScatterBy] = useState<"campanha" | "anuncio">("campanha");
  const [pacingBy, setPacingBy] = useState<"campanha" | "conjunto">("campanha");
  const [engMode, setEngMode] = useState<EngMode>("total");
  // Quebra a tabela por sub-rede: Meta vira Facebook/Instagram, Google vira YouTube/Busca.
  const [byNetwork, setByNetwork] = useState(false);
  const [rowLimit, setRowLimit] = useState(50);

  // Editor de regras de grupo (só admin). `rulesVersion` força o refetch dos filtros
  // depois de salvar — o dropdown É o preview das regras.
  const [rulesOpen, setRulesOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  // Orçamentos do pacing: salvar bumpa a versão para os cards rebuscarem.
  const [budgetsOpen, setBudgetsOpen] = useState(false);
  const [budgetsVersion, setBudgetsVersion] = useState(0);
  const [rulesVersion, setRulesVersion] = useState(0);

  const [perfSort, setPerfSort] = useState<Sort>(null);
  const [regSort, setRegSort] = useState<Sort>(null);
  const [filtersData, setFiltersData] = useState<FiltersData | null>(null);
  const [data, setData] = useState<Payload | null>(null);
  // Ranking vindo do banco para a coluna ordenada; `chave` amarra a resposta ao pedido.
  const [ranking, setRanking] = useState<{ chave: string; rows: Row[] | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // ── Filtros lembrados (localStorage, por usuário) ──
  // Restaura num efeito, não no inicializador do useState: o componente renderiza no
  // servidor e ler o storage ali geraria mismatch de hidratação. Os fetches esperam
  // `ready`, senão sairia uma requisição com os padrões antes da restauração.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    try {
      const p = parsePrefs(localStorage.getItem(prefsKey(userId)));
      if (p.days) { setFrom(isoDaysAgo(p.days)); setTo(isoDaysAgo(0)); }
      else if (p.from && p.to) { setFrom(p.from); setTo(p.to); }
      if (p.campaigns) setCampaigns(p.campaigns);
      if (p.platforms) setPlatforms(p.platforms);
      if (p.networks) setNetworks(p.networks);
      if (p.accounts) setAccounts(p.accounts);
      if (p.ads) setAds(p.ads);
      if (p.objectives) setObjectives(p.objectives);
      if (p.buyingTypes) setBuyingTypes(p.buyingTypes);
      if (p.temas) setTemas(p.temas);
      if (p.tab) setTab(p.tab);
      if (p.metric) setMetric(p.metric);
      if (p.gran) setGran(p.gran);
      if (p.tmode) setTmode(p.tmode);
      if (p.pacingBy) setPacingBy(p.pacingBy);
      if (p.engMode) setEngMode(p.engMode);
      if (p.byNetwork !== undefined) setByNetwork(p.byNetwork);
    } catch { /* storage bloqueado (janela privada): abre nos padrões */ }
    setReady(true);
  }, [userId]);

  useEffect(() => {
    if (!ready) return;
    // "últimos N dias" salvo como atalho: amanhã continua sendo os últimos N dias.
    const days = PRESET_DAYS.find((d) => from === isoDaysAgo(d) && to === isoDaysAgo(0));
    const prefs: Prefs = { ...(days ? { days } : { from, to }), campaigns, platforms, networks, accounts, ads,
      objectives, buyingTypes, temas, tab, metric, gran, tmode, pacingBy, engMode, byNetwork };
    try { localStorage.setItem(prefsKey(userId), JSON.stringify(prefs)); } catch { /* idem */ }
  }, [ready, userId, from, to, campaigns, platforms, networks, accounts, ads, objectives, buyingTypes, temas, tab, metric, gran, tmode, pacingBy, engMode, byNetwork]);

  // ── Opções dos dropdowns (facetadas) ──
  useEffect(() => {
    if (!ready) return;
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      const qs = new URLSearchParams({ from, to, tab });
      // Repetido por valor (`platform=meta&platform=tiktok`) — a rota lê com getAll.
      for (const v of campaigns) qs.append("campaign", v);
      for (const v of platforms) qs.append("platform", v);
      for (const v of networks) qs.append("network", v);
      for (const v of accounts) qs.append("account", v);
      for (const v of adGroups) qs.append("adGroup", v);
      for (const v of objectives) qs.append("objective", v);
      for (const v of buyingTypes) qs.append("buyingType", v);
      for (const v of temas) qs.append("tema", v);
      try {
        const res = await fetch(`/api/dashboard/filters?${qs}`, { signal: ctrl.signal });
        if (!res.ok) throw new Error();
        setFiltersData(await res.json());
      } catch {
        if (!ctrl.signal.aborted) setFiltersData({ platforms: [], networks: [], accounts: [], objectives: [], buyingTypes: [], temas: [], campaigns: [], ads: [] });
      }
    }, 250);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [ready, from, to, campaigns, platforms, networks, accounts, adGroups, objectives, buyingTypes, temas, tab, rulesVersion]);

  // ── Dados da aba ativa ──
  useEffect(() => {
    if (!ready) return;
    const ctrl = new AbortController();
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const res = await postJson("/api/dashboard/data",
          { from, to, campaign: campaigns, platform: platforms, networks, account: accounts, ad: ads, adGroup: adGroups, objective: objectives,
            buyingType: buyingTypes, tema: temas, tab, gran, network: byNetwork, limit: rowLimit },
          { signal: ctrl.signal });
        const json = (await res.json()) as Payload;
        if (ctrl.signal.aborted) return;
        if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
        setError("");
        // Keep the other tabs' slices so switching back doesn't blank the screen.
        setData((prev) => ({ ...prev, ...json }));
      } catch (e) {
        if (ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
        setError(e instanceof Error ? e.message : "Falha ao carregar os dados.");
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    }, 250);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [ready, from, to, campaigns, platforms, networks, accounts, ads, adGroups, objectives, buyingTypes, temas, tab, gran, byNetwork, rowLimit]);

  // ── Ranking da tabela: o banco ordena TODAS as linhas, não só as 50 já carregadas ──
  const rankBody = perfSort && tab === "campanhas" && (byNetwork || perfSort.key !== "network")
    ? JSON.stringify({ from, to, campaign: campaigns, platform: platforms, networks, account: accounts, ad: ads, adGroup: adGroups,
        objective: objectives, buyingType: buyingTypes, tema: temas, network: byNetwork, limit: rowLimit, rank: { mode: tmode, ...perfSort } })
    : null;
  useEffect(() => {
    if (!ready || !rankBody) return;
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await postJson("/api/dashboard/data", JSON.parse(rankBody), { signal: ctrl.signal });
        const json = (await res.json()) as { ranking?: Row[] };
        if (!ctrl.signal.aborted) setRanking({ chave: rankBody, rows: res.ok ? json.ranking ?? null : null });
      } catch {
        if (!ctrl.signal.aborted) setRanking({ chave: rankBody, rows: null });
      }
    }, 250);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [ready, rankBody]);

  // ── Pacing: orçado × utilizado sob os mesmos filtros (sem anúncio: orçamento não tem esse nível) ──
  useEffect(() => {
    if (!ready) return;
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await postJson("/api/dashboard/pacing",
          { from, to, campaign: campaigns, platform: platforms, networks, account: accounts, adGroup: adGroups,
            objective: objectives, buyingType: buyingTypes, tema: temas },
          { signal: ctrl.signal });
        if (!res.ok) throw new Error();
        const json = (await res.json()) as Pacing;
        if (!ctrl.signal.aborted) setPacing(json);
      } catch {
        if (!ctrl.signal.aborted) setPacing(null);
      }
    }, 250);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [ready, from, to, campaigns, platforms, networks, accounts, adGroups, objectives, buyingTypes, temas, budgetsVersion]);

  const adOptions = useMemo(
    () => (filtersData?.ads ?? [])
      .filter((a) => !campaigns.length || (a.campaign && campaigns.includes(a.campaign)))
      .map((a) => a.ad),
    [filtersData, campaigns]
  );

  const adGroupOptions = useMemo(
    () => [...new Set((filtersData?.adGroups ?? [])
      .filter((a) => !campaigns.length || (a.campaign && campaigns.includes(a.campaign)))
      .map((a) => a.adGroup))],
    [filtersData, campaigns]
  );

  // Os mesmos filtros do pacing alimentam o modal de orçamentos (memo: o modal recarrega ao mudar).
  const pacingFilters = useMemo(() => ({
    from, to, campaign: campaigns, platform: platforms, networks, account: accounts, adGroup: adGroups,
    objective: objectives, buyingType: buyingTypes, tema: temas,
  }), [from, to, campaigns, platforms, networks, accounts, adGroups, objectives, buyingTypes, temas]);

  // O select de tema guarda o código (`ECO`) e mostra o rótulo humano.
  const temaLabel = useMemo(() => {
    const byCode = new Map((filtersData?.temas ?? []).map((t) => [t.code, t.label]));
    return (code: string) => byCode.get(code) ?? code;
  }, [filtersData?.temas]);

  const totals = data?.totals;
  const daily = data?.daily ?? [];

  // ── KPIs + faixa de razões ──
  const kpis = useMemo(() => {
    if (!totals) return [];
    const prev = data?.previous ?? null;
    const defs: { label: string; value: string; key: "cost" | "impressions" | "reach" | "clicks" | "videoViews" | "engagement" }[] = [
      { label: "Investimento", value: brl(totals.cost), key: "cost" },
      { label: "Impressões", value: nf(totals.impressions), key: "impressions" },
      { label: "Alcance", value: nf(totals.reach), key: "reach" },
      { label: "Cliques", value: nf(totals.clicks), key: "clicks" },
      { label: "Visualizações", value: nf(totals.videoViews), key: "videoViews" },
      { label: "Engajamento", value: nf(totals.engagement), key: "engagement" },
    ];
    return defs.map((d) => {
      const now = totals[d.key];
      const delta = kpiDeltaLabel(now, prev ? prev[d.key] : null);
      return {
        ...d,
        delta: delta.text,
        deltaColor: delta.color === "up" ? "var(--success)" : delta.color === "down" ? "var(--danger)" : "var(--ink-3)",
        spark: daily.map((r) => r[d.key]),
      };
    });
  }, [totals, data?.previous, daily]);

  const ratios = useMemo(() => {
    if (!totals) return [];
    return [
      { label: "CPM", value: brl(div(totals.cost, totals.impressions) * 1000) },
      { label: "CPC", value: brl(div(totals.cost, totals.clicks)) },
      { label: "CTR", value: pct(div(totals.clicks, totals.impressions) * 100) },
      { label: "CPV", value: brl(div(totals.cost, totals.videoViews)) },
      { label: "VTR", value: pct(div(totals.videoViews, totals.impressions) * 100) },
      { label: "CPE", value: brl(div(totals.cost, totals.engagement)) },
      { label: "Tx. Eng.", value: pct(div(totals.engagement, totals.impressions) * 100) },
    ];
  }, [totals]);

  // ── Gráficos ──
  const trendChart = useMemo<ChartData | null>(() => {
    if (!daily.length) return null;
    return {
      type: "line",
      title: "Alcance, impressões e visualizações",
      labels: daily.map((r) => r.date.slice(8, 10) + "/" + r.date.slice(5, 7)),
      datasets: [
        { label: "Alcance", data: daily.map((r) => r.reach) },
        { label: "Impressões", data: daily.map((r) => r.impressions) },
        { label: "Visualizações", data: daily.map((r) => r.videoViews) },
      ],
    };
  }, [daily]);

  // Engajamento vive num gráfico próprio: a ordem de grandeza é outra e um
  // segundo eixo y no mesmo plot distorce a leitura.
  const engChart = useMemo<ChartData | null>(() => {
    if (!daily.length) return null;
    const labels = daily.map((r) => r.date.slice(8, 10) + "/" + r.date.slice(5, 7));
    const parts = engMode === "partes" ? activeParts(daily) : [];
    // Cada tipo sai do zero, NÃO empilhado. Empilhando, a curva de cima ficava
    // desenhada na soma acumulada com a cor da série menor — num dia de 2.858
    // reações e 26 compartilhamentos as duas curvas saíam a 26 de distância e
    // o "Compart." aparecia colado no total. Do zero, cada uma marca o seu valor.
    if (parts.length) return {
      type: "line",
      title: "Engajamento por tipo",
      labels,
      datasets: parts.map((p) => ({ label: p.label, data: daily.map((r) => partNum(r[p.key])) })),
    };
    return {
      type: "area",
      title: "Engajamento (reações + comentários + compart. + salvos + seguidores)",
      labels,
      datasets: [{ label: "Engajamento", data: daily.map((r) => r.engagement) }],
    };
  }, [daily, engMode]);

  const scatterChart = useMemo<ChartData | null>(() => {
    const porAnuncio = scatterBy === "anuncio";
    const rows = (porAnuncio ? data?.anuncios : data?.campanhas) ?? [];
    if (!rows.length) return null;
    // Eixo x = impressões; só quando a métrica É impressões o x vira investimento
    // (impressões × impressões seria uma diagonal).
    const byCost = metric === "impressoes";
    return {
      type: "scatter",
      title: `${METRICS[metric].label} por ${byCost ? "investimento" : "impressões"}`,
      xLabel: byCost ? "Investimento (R$)" : "Impressões",
      yLabel: METRICS[metric].label,
      datasets: [{
        label: METRICS[metric].label,
        data: rows.map((r) => ({ x: byCost ? r.cost : r.impressions, y: metricValue(r, metric) })),
        meta: rows.map((r) => ({
          [porAnuncio ? "Anúncio" : "Campanha"]: r.nome.length > 60 ? r.nome.slice(0, 60) + "…" : r.nome,
          Plataforma: platformLabel(r.platform),
          Investimento: brl(r.cost),
          Impressões: compact(r.impressions),
          CPM: brl(div(r.cost, r.impressions) * 1000),
        })),
      }],
    };
  }, [data?.campanhas, data?.anuncios, metric, scatterBy]);

  const ageChart = useMemo<ChartData | null>(() => {
    const rows = data?.demografia ?? [];
    if (!rows.length) return null;
    const faixas = AGE_ORDER.filter((f) => rows.some((r) => r.faixa === f));
    // Discriminado, a barra empilha por tipo de interação; o recorte por gênero
    // sai do gráfico (a rosca ao lado continua respondendo por ele).
    const parts = engMode === "partes" && metric === "engajamento" ? activeParts(rows) : [];
    if (parts.length) return {
      type: "bar",
      stacked: true,
      title: "Engajamento por faixa etária e tipo",
      labels: [...faixas],
      datasets: parts.map((p) => ({
        label: p.label,
        data: faixas.map((f) => rows.filter((r) => r.faixa === f).reduce((s, r) => s + partNum(r[p.key]), 0)),
      })),
    };
    return {
      type: "bar",
      title: `${METRICS[metric].label} por faixa etária e gênero`,
      labels: [...faixas],
      datasets: GENDERS.map((g) => ({
        label: GENDER_LABEL[g],
        data: faixas.map((f) => {
          const r = rows.find((x) => x.faixa === f && x.gender === g);
          return finite(r ? metricValue(r, metric) : 0);
        }),
      })),
    };
  }, [data?.demografia, metric, engMode]);

  const genderChart = useMemo<ChartData | null>(() => {
    const rows = data?.demografia ?? [];
    if (!rows.length) return null;
    // Fatia sem denominador (razão → NaN) entra na pizza como 0: some, não quebra o path.
    const byGender = GENDERS.map((g) => finite(aggMetric(rows.filter((r) => r.gender === g), metric)));
    return {
      type: "pie",
      title: `${METRICS[metric].label} por gênero`,
      labels: GENDERS.map((g) => GENDER_LABEL[g]),
      datasets: [{ label: METRICS[metric].label, data: byGender }],
    };
  }, [data?.demografia, metric]);

  const regiaoRows = useMemo(() => {
    const rows = (data?.regioes ?? []).filter((r) => r.uf);
    return rows
      .map((r) => ({ ...r, uf: r.uf as string, value: metricValue(r, metric) }))
      .sort((a, b) => finite(b.value) - finite(a.value));
  }, [data?.regioes, metric]);

  const geoChart = useMemo<ChartData | null>(() => {
    if (!regiaoRows.length) return null;
    return {
      type: "geo",
      title: `${METRICS[metric].label} por UF`,
      labels: regiaoRows.map((r) => r.uf),
      datasets: [{
        label: METRICS[metric].label,
        data: regiaoRows.map((r) => finite(r.value)),
        meta: regiaoRows.map((r) => ({ Estado: r.estado, [METRICS[metric].label]: fmtMetric(r.value, metric) })),
      }],
    };
  }, [regiaoRows, metric]);

  // Achados pré-computados: a IA só redige; se ela cair, estas frases vão para a tela.
  const achados = useMemo(() => buildAchados({
    tab, metric, totals, previous: data?.previous ?? null,
    previousByPlatform: data?.previousByPlatform, redes: data?.redes, previousByRede: data?.previousByRede,
    referencia: data?.referencia, campanhas: data?.campanhas, anuncios: data?.anuncios,
    daily, gran, demografia: data?.demografia, regioes: data?.regioes,
    previousDemografia: data?.previousDemografia, demografiaPlat: data?.demografiaPlat,
    refDemografia: data?.refDemografia, alvo: data?.alvo,
    previousRegioes: data?.previousRegioes, regioesPlat: data?.regioesPlat, refRegioes: data?.refRegioes,
    focoDim: data?.focoDim, campanhasDim: data?.campanhasDim, redeFiltrada: networks.length > 0,
  }), [tab, metric, totals, data?.previous, data?.previousByPlatform, data?.redes, data?.previousByRede, data?.referencia,
    data?.campanhas, data?.anuncios, daily, gran, data?.demografia, data?.regioes,
    data?.previousDemografia, data?.demografiaPlat, data?.refDemografia, data?.alvo,
    data?.previousRegioes, data?.regioesPlat, data?.refRegioes, data?.focoDim, data?.campanhasDim, networks.length]);
  const focoAtivo = tab === "campanhas"
    ? data?.referencia ? { foco: data.referencia.foco, nome: data.referencia.nome } : null
    : data?.focoDim ?? null;
  const foco = focoAtivo
    ? focoAtivo.foco === "campanha" ? focoAtivo.nome : platformLabel(focoAtivo.nome)
    : undefined;
  const observacoes = useMemo<Leitura[]>(() => achados.map(({ bloco, frase }) => ({ bloco, frase })), [achados]);
  const insightsInput = useMemo(() => (achados.length ? { achados } : null), [achados]);

  // A IA só roda quando pedem (botão "Fazer análise") — recorte novo volta a mostrar o botão.
  const payload = { tab, metric, periodo: { from, to },
    filtros: { campaign: campaigns, platform: platforms, network: networks, account: accounts, ad: ads, objective: objectives,
      buyingType: buyingTypes, tema: temas },
    resumo: insightsInput };
  const insightsKey = JSON.stringify(payload);
  const [askedKey, setAskedKey] = useState<string | null>(null);
  const [aiCache, setAiCache] = useState<Record<string, Leitura[]>>({});
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const aiInsights = aiCache[insightsKey];
  const aiFailed = failedKey === insightsKey;
  const aiLoading = !!insightsInput && askedKey === insightsKey && !aiInsights && !aiFailed;

  useEffect(() => {
    if (!aiLoading) return;
    const ctrl = new AbortController();
    (async () => {
      try {
        const res = await postJson("/api/dashboard/insights", payload, { signal: ctrl.signal });
        const json = (await res.json()) as { insights?: Leitura[] };
        if (ctrl.signal.aborted) return;
        // A IA só redige: bloco que não foi enviado é invenção — cai no determinístico.
        const enviados = new Set(achados.map((a) => a.bloco));
        if (!res.ok || !json.insights?.length || !json.insights.every((x) => enviados.has(x.bloco)))
          throw new Error("sem insights");
        const items = json.insights;
        setAiCache((c) => ({ ...c, [insightsKey]: items }));
      } catch {
        if (!ctrl.signal.aborted) setFailedKey(insightsKey); // cai nas observações determinísticas
      }
    })();
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiLoading, insightsKey]);

  // Sem achados não há o que pedir: o painel mostra o aviso de "sem achados".
  const analise: Leitura[] | null = !insightsInput ? [] : aiInsights ?? (aiFailed ? observacoes : null);
  const pedirAnalise = () => { setFailedKey(null); setAskedKey(insightsKey); };

  // ── Estilos herdados do SentimentosContainer ──
  const selectClass =
    "bg-fill border border-separator rounded-lg px-3 py-2 text-[13px] text-ink focus:outline-none focus:border-accent-border appearance-none cursor-pointer w-full min-w-0 truncate";
  const dateClass =
    "bg-fill border border-separator rounded-lg px-3 py-2 text-[13px] text-ink focus:outline-none focus:border-accent-border cursor-pointer";
  const pill = (on: boolean) =>
    `px-3 py-1.5 rounded-lg text-[12px] font-semibold border transition-colors ${
      on ? "bg-accent-soft border-accent-border text-accent-text" : "bg-fill border-separator text-ink-3 hover:text-ink"
    }`;
  const engSwitch = (
    <div className="flex items-center gap-2">
      <span className="font-hud text-[9px] uppercase tracking-[0.2em] text-ink-3">Engajamento</span>
      <button className={pill(engMode === "total")} onClick={() => setEngMode("total")}>Total</button>
      <button className={pill(engMode === "partes")} onClick={() => setEngMode("partes")}>Discriminado</button>
    </div>
  );
  const tabCls = (on: boolean) =>
    `px-4 py-2.5 rounded-lg font-hud text-[10px] uppercase tracking-[0.16em] border transition-colors ${
      on ? "bg-accent-soft border-accent-border text-accent-text" : "border-separator text-ink-3 hover:text-ink-2"
    }`;
  const panel = "relative hud-panel rounded-[16px]";
  const panelTitle = "font-hud text-[11px] uppercase tracking-[0.24em] text-ink flex items-center gap-2";

  const rawRows = (tmode === "campanha" ? data?.campanhas : tmode === "conjunto" ? data?.conjuntos : data?.anuncios) ?? [];
  const tLabel = { campanha: ["Campanha", "campanhas"], conjunto: ["Conjunto", "conjuntos"], anuncio: ["Anúncio", "anúncios"] }[tmode];
  const tCount = tmode === "campanha" ? totals?.campaigns : tmode === "conjunto" ? totals?.adGroups : totals?.ads;
  const rankAtual = rankBody && ranking?.chave === rankBody ? ranking : null;
  const rankPendente = !!rankBody && !rankAtual;
  // Sem resposta (carregando ou falha) vale a reordenação local das linhas já na tela.
  const localRows = useMemo(() => sortRows(rawRows, perfSort, perfValue), [rawRows, perfSort]);
  const tableRows = rankAtual?.rows ?? localRows;
  const regiaoSorted = useMemo(() => sortRows(regiaoRows, regSort, (r, k) =>
    k === "uf" ? r.uf : k === "estado" ? r.estado : k === "value" ? r.value
      : (k === "new_followers"
          ? (r.new_followers == null ? NaN : r.new_followers)
          : ((r[k as EngagementPartKey] ?? 0) || NaN))), [regiaoRows, regSort]);
  // Comentários fica sempre na tabela (traço quando a plataforma não reporta); as demais
  // partes só aparecem no modo Discriminado e se tiverem valor na janela.
  const tableParts = ENGAGEMENT_PARTS.filter((p) =>
    p.key === "comments" || (engMode === "partes" && tableRows.some((r) => (r[p.key] ?? 0) > 0)));
  // Linha de total: soma das linhas MOSTRADAS (a tabela é cortada nas 50 maiores),
  // com as razões recalculadas dos somatórios — média de médias não é o CPM.
  const tableTotal = tableRows.reduce((a, r) => {
    for (const k of SUMMABLE) {
      if (k === "new_followers") a.new_followers = sumNullable(a.new_followers, r.new_followers);
      else (a[k] as number) = (a[k] as number) + ((r[k] as number) ?? 0);
    }
    return a;
  }, zeroRow());
  // Plataformas que não reportam a métrica escolhida (ex.: Kwai não tem alcance): sem o
  // aviso o gráfico fica zerado e parece erro de filtro. Só nas abas dimensionais, onde
  // a quebra por plataforma já vem no payload.
  const semMetrica = useMemo(() => {
    const rows = tab === "demografia" ? data?.demografiaPlat : tab === "regiao" ? data?.regioesPlat : undefined;
    if (!rows?.length) return [];
    const by = new Map<string, Totals[]>();
    for (const r of rows) by.set(r.platform, [...(by.get(r.platform) ?? []), r]);
    return [...by].filter(([, rs]) => { const v = aggMetric(rs, metric); return !Number.isFinite(v) || v === 0; })
      .map(([pl]) => platformLabel(pl));
  }, [tab, metric, data?.demografiaPlat, data?.regioesPlat]);

  const regiaoParts = engMode === "partes" && metric === "engajamento" ? activeParts(regiaoRows) : [];

  return (
    <div className="h-dvh w-full flex flex-col overflow-hidden relative hud-theme hud-void-bg">
      <HudBackground variant="subtle" />
      {rulesOpen && (
        <CampaignRulesModal onClose={() => setRulesOpen(false)} onSaved={() => setRulesVersion((v) => v + 1)} />
      )}
      {budgetsOpen && (
        <BudgetsModal filters={pacingFilters} onClose={() => setBudgetsOpen(false)} onSaved={() => setBudgetsVersion((v) => v + 1)} />
      )}
      {exportOpen && (
        <DashboardExportModal
          onClose={() => setExportOpen(false)}
          initial={tab === "campanhas" ? "campanhas" : tab}
          filters={{ from, to, campaign: campaigns, platform: platforms, account: accounts, ad: ads, objective: objectives,
            buyingType: buyingTypes, tema: temas }}
        />
      )}

      <header className="relative z-10 shrink-0 flex items-center justify-between gap-3 px-4 md:px-6 pb-3 md:pb-4 pt-[max(0.75rem,env(safe-area-inset-top))] md:pt-4 border-b border-separator">
        <div className="flex items-center gap-2.5 min-w-0">
          <Link href="/" className="font-hud text-[10px] uppercase tracking-[0.2em] text-ink-3 hover:text-ink transition-colors py-3 -my-3 shrink-0">
            Início
          </Link>
          <span className="text-ink-4 text-xs shrink-0">›</span>
          <h1 className="font-hud text-[10px] uppercase tracking-[0.16em] text-ink truncate"
              style={{ textShadow: "0 0 10px color-mix(in srgb, var(--hud-cyan) 30%, transparent)" }}>
            Dashboard
          </h1>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <button onClick={() => setBudgetsOpen(true)}
            className="font-hud text-[10px] uppercase tracking-[0.16em] px-3 py-1.5 rounded-lg border border-separator text-ink-3 hover:text-ink hover:border-accent-border transition-colors">
            Orçamentos
          </button>
          <button onClick={() => setExportOpen(true)}
            className="font-hud text-[10px] uppercase tracking-[0.16em] px-3 py-1.5 rounded-lg border border-separator text-ink-3 hover:text-ink hover:border-accent-border transition-colors">
            Exportar
          </button>
          <ThemeToggle />
          <span className="text-[15px] leading-none animate-hud-flicker motion-reduce:animate-none"
                style={{ color: "var(--hud-cyan)", textShadow: "0 0 12px var(--hud-cyan)" }}>◇</span>
        </div>
      </header>

      <div className="relative z-10 flex-1 overflow-y-auto">
        <div className="max-w-6xl mx-auto px-4 py-6 md:px-6 space-y-5">

          {/* ── Abas ── */}
          <div className="flex gap-2 overflow-x-auto">
            <button className={tabCls(tab === "campanhas")} onClick={() => setTab("campanhas")}>Campanhas</button>
            <button className={tabCls(tab === "demografia")} onClick={() => setTab("demografia")}>Idade &amp; Gênero</button>
            <button className={tabCls(tab === "regiao")} onClick={() => setTab("regiao")}>Região</button>
          </div>

          {/* ── Filtros ── */}
          <section className={`${panel} z-20 px-4 py-5 md:px-6`}>
            <HudCorners accent="cyan" size={16} inset={8} />
            <div className="space-y-5">
              <div className={panelTitle} style={{ textShadow: "0 0 12px color-mix(in srgb, var(--hud-cyan) 35%, transparent)" }}>
                <span style={{ color: "var(--hud-cyan)" }}>◇</span> Filtros
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <SearchableSelect multiple className={selectClass} value={campaigns} options={filtersData?.campaigns ?? []}
                    emptyLabel="Todas as campanhas" onChange={(v) => { setCampaigns(v); setAds([]); setAdGroups([]); }} />
                  {/* As campanhas aparecem agrupadas por regra (lib/campaignGroups); só
                      admin edita as regras, que valem para todo mundo. */}
                  {isAdmin && (
                    <button onClick={() => setRulesOpen(true)} title="Editar os grupos de campanha"
                      className="shrink-0 px-2 py-2 rounded-lg border border-separator text-ink-3 hover:text-ink transition-colors text-[13px] leading-none">
                      ⚙
                    </button>
                  )}
                </div>
                <SearchableSelect multiple className={selectClass} value={adGroups} options={adGroupOptions}
                  emptyLabel="Todos os conjuntos" onChange={setAdGroups} />
                <SearchableSelect multiple className={selectClass} value={ads} options={adOptions}
                  emptyLabel="Todos os anúncios" onChange={setAds} />
                <SearchableSelect multiple className={selectClass} value={platforms}
                  options={filtersData?.platforms ?? []} labelOf={platformLabel}
                  emptyLabel="Todas as plataformas" onChange={setPlatforms} />
                <SearchableSelect multiple className={selectClass} value={networks}
                  options={filtersData?.networks ?? []} labelOf={networkLabel}
                  emptyLabel="Todas as redes" onChange={setNetworks} />
                {networks.length > 0 && tab !== "campanhas" && (
                  <p className="text-[11px] text-ink-3 self-center">
                    Rede só filtra a aba Campanhas — região e idade/gênero não trazem a rede do Meta.
                  </p>
                )}
                <SearchableSelect multiple className={selectClass} value={objectives}
                  options={filtersData?.objectives ?? []}
                  emptyLabel="Todos os objetivos" onChange={setObjectives} />
                {/* Tipo de compra sai do objetivo, mas por campanha inteira (o servidor
                    resolve para campaign_id), senão a mesma campanha do Meta cairia em
                    tipos diferentes em Campanhas e em Região. */}
                <SearchableSelect multiple className={selectClass} value={buyingTypes}
                  options={filtersData?.buyingTypes ?? []}
                  emptyLabel="Todos os tipos de compra" onChange={setBuyingTypes} />
                {/* A classificação criativa está defasada (o job `creative_classifier` do repo
                    mysql parou), então em janelas recentes a lista vem vazia — o hint diz o
                    porquê em vez de deixar um dropdown vazio parecendo quebrado. Tema que sai
                    da janela continua visível no campo, porque ele desenha a partir do valor
                    selecionado, não das opções. */}
                <SearchableSelect multiple className={selectClass} value={temas}
                  options={(filtersData?.temas ?? []).map((t) => t.code)} labelOf={temaLabel}
                  emptyLabel="Todos os temas"
                  noOptionsHint="Nenhum tema classificado nesta janela; amplie o período"
                  onChange={setTemas} />
                <SearchableSelect multiple className={selectClass} value={accounts}
                  options={filtersData?.accounts ?? []}
                  emptyLabel="Todas as contas / agências" onChange={setAccounts} />
                <div className="md:col-span-2 flex flex-wrap gap-2.5 items-center">
                  <label className="flex items-center gap-1.5 text-[12px] text-ink-3">
                    de <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} className={dateClass} />
                  </label>
                  <label className="flex items-center gap-1.5 text-[12px] text-ink-3">
                    até <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} className={dateClass} />
                  </label>
                  {[7, 14, 30, 90].map((d) => (
                    <button key={d} className={pill(from === isoDaysAgo(d) && to === isoDaysAgo(0))}
                      onClick={() => { setFrom(isoDaysAgo(d)); setTo(isoDaysAgo(0)); }}>
                      {d} dias
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>

          {/* ── Seletor de métrica (abas dimensionais) ── */}
          {tab !== "campanhas" && (
            <div className="flex flex-wrap items-center gap-2">
              {METRIC_KEYS.map((k) => (
                <button key={k} className={pill(metric === k)} onClick={() => setMetric(k)}>{METRICS[k].label}</button>
              ))}
              {/* fora da métrica de engajamento o interruptor não teria o que discriminar */}
              {metric === "engajamento" && <span className="ml-2">{engSwitch}</span>}
            </div>
          )}
          {tab !== "campanhas" && semMetrica.length > 0 && (
            <p className="text-xs font-medium text-danger">
              {semMetrica.join(", ")} não {semMetrica.length > 1 ? "reportam" : "reporta"} {METRICS[metric].label} nesta aba — {semMetrica.length > 1 ? "ficam" : "fica"} zerado{semMetrica.length > 1 ? "s" : ""} no gráfico.
            </p>
          )}

          {/* ══ CAMPANHAS ══ */}
          {tab === "campanhas" && (
            <>
              {pacing && (pacing.total > 0 || (pacing.noBudget?.length ?? 0) > 0) && (
                <section className="hud-panel rounded-[12px] px-4 py-3.5" aria-label="Pacing do orçamento">
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-x-4 gap-y-3">
                    {([
                      ["Orçado", brl(pacing.total)],
                      ["Utilizado", brl(pacing.used)],
                      ["Sobra", brl(pacing.left)],
                      ["Pacing", pacing.pacing == null ? dash : pct(pacing.pacing * 100)],
                    ] as const).map(([label, value]) => (
                      <div key={label}>
                        <div className="font-hud text-[9px] uppercase tracking-[0.22em] text-ink-3">{label}</div>
                        <div className="mt-1 text-[20px] font-bold tabular-nums text-ink truncate" title={value}>{value}</div>
                      </div>
                    ))}
                  </div>
                  {pacing.total === 0 && (
                    <p className="mt-2 text-[11px] text-ink-3">
                      {adGroups.length ? "Sem orçamento cadastrado para este(s) conjunto(s)." : "Sem orçamento cadastrado neste recorte."} Use “Orçamentos” para cadastrar.
                    </p>
                  )}
                  <div className="mt-3 h-1.5 rounded-full bg-separator overflow-hidden" role="progressbar"
                       aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round((pacing.pacing ?? 0) * 100))}>
                    <div className="h-full rounded-full" style={{ width: `${Math.min(100, (pacing.pacing ?? 0) * 100)}%`, background: pacingColor() }} />
                  </div>
                  {(pacing.byPlatform.length > 1 || (pacing.noBudget?.length ?? 0) > 0) && (
                    <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-[11px] tabular-nums text-ink-3">
                      {pacing.byPlatform.map((p) => (
                        <div key={p.platform} className="flex items-baseline gap-1.5">
                          <span>{platformLabel(p.platform)}</span>
                          <span className="text-ink font-semibold">{p.pacing == null ? dash : pct(p.pacing * 100, 1)}</span>
                        </div>
                      ))}
                      {pacing.noBudget?.map((p) => (
                        <div key={p} className="flex items-baseline gap-1.5" title="Sem orçamento cadastrado — use Orçamentos">
                          <span>{platformLabel(p)}</span>
                          <span className="italic">sem orçamento</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {((pacing.campaigns?.length ?? 0) > 1 || (pacing.adGroups?.length ?? 0) > 1) && (() => {
                    const items: (PacingItem & { campaignName?: string })[] =
                      (pacingBy === "conjunto" ? pacing.adGroups : pacing.campaigns) ?? [];
                    const noun = pacingBy === "conjunto" ? "conjuntos" : "campanhas";
                    return (
                    <>
                      <button onClick={() => setPacingOpen((o) => !o)} aria-expanded={pacingOpen}
                        className="mt-3 inline-flex items-center gap-2 px-4 py-2.5 rounded-lg font-hud text-[11px] tracking-[0.08em] border bg-accent-soft border-accent-border text-accent-text hover:brightness-125 transition">
                        {pacingOpen ? "Recolher" : `Detalhar os ${items.length} ${noun}`}
                        <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.8"
                          strokeLinecap="round" strokeLinejoin="round" aria-hidden
                          className={`transition-transform duration-200 ease-out ${pacingOpen ? "-rotate-90" : ""}`}>
                          <path d="M2 4l4 4 4-4" />
                        </svg>
                      </button>
                      {pacingOpen && (
                        <div className="mt-2 flex gap-2">
                          <button className={pill(pacingBy === "campanha")} onClick={() => setPacingBy("campanha")}>Por campanha</button>
                          <button className={pill(pacingBy === "conjunto")} onClick={() => setPacingBy("conjunto")}>Por conjunto</button>
                        </div>
                      )}
                      {pacingOpen && (
                        <div className="mt-2 border-t border-separator divide-y divide-separator text-[11px] tabular-nums">
                          {items.map((c) => (
                            <div key={`${c.platform}|${c.campaignId}|${"adGroupId" in c ? c.adGroupId : ""}`} className="py-2 grid grid-cols-[1fr_auto] md:grid-cols-[minmax(0,1fr)_repeat(4,7rem)] gap-x-4 gap-y-1 items-center">
                              <div className="min-w-0">
                                <div className="text-ink truncate" title={c.name}>{c.name}</div>
                                <div className="text-ink-3 truncate">{platformLabel(c.platform)}{c.campaignName ? ` · ${c.campaignName}` : ""}</div>
                              </div>
                              {c.total == null ? (
                                <div className="md:col-span-4 text-ink-3 italic md:text-right">
                                  sem orçamento · gasto {brl(c.used)}
                                </div>
                              ) : (
                                <>
                                  <div className="text-ink-2 md:text-right"><span className="md:hidden text-ink-3">Orçado </span>{brl(c.total)}</div>
                                  <div className="text-ink-2 md:text-right"><span className="md:hidden text-ink-3">Utilizado </span>{brl(c.used)}</div>
                                  <div className="text-ink-2 md:text-right"><span className="md:hidden text-ink-3">Sobra </span>{brl(c.left ?? 0)}</div>
                                  <div className="md:text-right">
                                    <span className="font-semibold" style={{ color: pacingColor() }}>{c.pacing == null ? dash : pct(c.pacing * 100, 1)}</span>
                                  </div>
                                </>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                    );
                  })()}
                </section>
              )}

              <section className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
                {(kpis.length ? kpis : Array.from({ length: 6 }, () => null)).map((k, i) => (
                  <div key={k?.label ?? i} className="relative hud-panel rounded-[12px] px-4 py-3.5">
                    <div className="font-hud text-[9px] uppercase tracking-[0.22em] text-ink-3">{k?.label ?? "—"}</div>
                    <div className="mt-1 text-[20px] font-bold tabular-nums text-ink truncate"
                         style={{ textShadow: "0 0 14px color-mix(in srgb, var(--hud-cyan) 28%, transparent)" }}
                         title={k?.value}>
                      {loading && !k ? "…" : k?.value ?? "—"}
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold tabular-nums" style={{ color: k?.deltaColor }}>{k?.delta ?? ""}</span>
                      {k && <Spark values={k.spark} />}
                    </div>
                  </div>
                ))}
              </section>

              <section className="hud-panel rounded-[12px] grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7">
                {ratios.map((r) => (
                  <div key={r.label} className="px-4 py-3 border-l border-separator">
                    <div className="font-hud text-[9px] uppercase tracking-[0.2em] text-ink-3">{r.label}</div>
                    <div className="mt-0.5 text-[15px] font-semibold tabular-nums text-ink">{r.value}</div>
                  </div>
                ))}
              </section>

              <div className="flex flex-wrap items-center gap-2">
                {(["dia", "semana", "mes"] as Gran[]).map((g) => (
                  <button key={g} className={pill(gran === g)} onClick={() => setGran(g)}>
                    {{ dia: "Diário", semana: "Semanal", mes: "Mensal" }[g]}
                  </button>
                ))}
                {/* no mobile o interruptor desce para cima do gráfico que ele controla */}
                <span className="ml-2 hidden lg:inline">{engSwitch}</span>
              </div>

              <section className="grid grid-cols-1 lg:grid-cols-2 auto-rows-fr gap-4">
                {trendChart && <ChartWidget chart={trendChart} fill />}
                {engChart && (
                  <div className="flex flex-col gap-3 min-h-0">
                    <div className="lg:hidden">{engSwitch}</div>
                    <div className="flex-1 min-h-0"><ChartWidget chart={engChart} fill /></div>
                  </div>
                )}
              </section>

              <div className="flex flex-wrap gap-2">
                {METRIC_KEYS.map((k) => (
                  <button key={k} className={pill(metric === k)} onClick={() => setMetric(k)}>{METRICS[k].label}</button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <span className="font-hud text-[9px] uppercase tracking-[0.2em] text-ink-3">Gráfico por</span>
                <button className={pill(scatterBy === "campanha")} onClick={() => setScatterBy("campanha")}>Campanha</button>
                <button className={pill(scatterBy === "anuncio")} onClick={() => setScatterBy("anuncio")}>Anúncio</button>
              </div>

              <section className="grid grid-cols-1 lg:grid-cols-2 auto-rows-fr gap-4">
                {scatterChart && <ChartWidget chart={scatterChart} fill />}
                <Observacoes items={analise} onShow={pedirAnalise} loading={aiLoading} ia={!!aiInsights} scroll={!!scatterChart} foco={foco} />
              </section>

              <section className={`${panel} overflow-hidden`}>
                <div className="px-4 md:px-6 pt-5 pb-3 flex items-center justify-between gap-3 flex-wrap">
                  <div className={panelTitle} style={{ textShadow: "0 0 12px color-mix(in srgb, var(--hud-cyan) 35%, transparent)" }}>
                    <span style={{ color: "var(--hud-cyan)" }}>◇</span> Performance
                    {totals && (
                      <span className="normal-case tracking-normal tabular-nums text-ink-3" style={{ textShadow: "none" }}>
                        · {nf(tCount ?? 0)} {tLabel[1]}
                      </span>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <button className={pill(tmode === "campanha")} onClick={() => setTmode("campanha")}>Por campanha</button>
                    <button className={pill(tmode === "conjunto")} onClick={() => setTmode("conjunto")}>Por conjunto</button>
                    <button className={pill(tmode === "anuncio")} onClick={() => setTmode("anuncio")}>Por anúncio</button>
                    <button className={pill(byNetwork)} onClick={() => setByNetwork((v) => !v)}
                      title="Quebrar cada linha pela sub-rede: Meta em Facebook/Instagram, Google em YouTube/Busca">
                      Rede
                    </button>
                    <select value={rowLimit} onChange={(e) => setRowLimit(Number(e.target.value))}
                      aria-label="Quantidade de linhas" title="Quantas linhas mostrar"
                      className={`${pill(false)} cursor-pointer`}>
                      {[50, 100, 200, 300, 500].map((n) => <option key={n} value={n}>{n} linhas</option>)}
                    </select>
                  </div>
                </div>
                <div className={`overflow-auto max-h-[70vh] transition-opacity${rankPendente ? " opacity-50" : ""}`} aria-busy={rankPendente}>
                  <table className="w-full text-[13px]">
                    <thead className="sticky top-0 z-20 bg-surface-opaque shadow-[0_1px_0_var(--separator)]">
                      <tr className="text-left text-[10px] font-hud uppercase tracking-[0.16em] text-ink-3">
                        {(() => {
                          const th = (label: string, k: string, cls = "px-3 py-2.5 text-right") =>
                            <SortTh key={k} label={label} k={k} sort={perfSort} className={cls}
                              onSort={(key) => setPerfSort((c) => nextSort(c, key))} />;
                          return (<>
                            {th("Plataforma", "platform", "px-4 md:px-6 py-2.5 sticky left-0 z-10 bg-surface-opaque w-[140px] min-w-[140px] max-w-[140px]")}
                            {byNetwork && th("Rede", "network", "px-3 py-2.5 sticky left-[140px] z-10 bg-surface-opaque w-[110px] min-w-[110px] max-w-[110px]")}
                            {th(tLabel[0], "nome", "px-3 py-2.5 w-[300px] min-w-[300px] max-w-[300px] sticky "+(byNetwork ? "left-[250px]" : "left-[140px]")+" z-10 bg-surface-opaque shadow-[1px_0_0_var(--separator)]")}
                            {th("Investimento", "cost")}
                            {th("Impressões", "impressions")}
                            {th("CPM", "cpm")}
                            {th("Cliques", "clicks")}
                            {th("CPC", "cpc")}
                            {th("CTR", "ctr")}
                            {th("Engajamento", "engagement")}
                            {tableParts.map((p) => th(p.label, p.key))}
                            {th("CPE", "cpe")}
                            {th("Tx. Eng.", "txeng")}
                            {th("Visualizações", "videoViews")}
                            {th("CPV", "cpv")}
                            {th("VTR", "vtr")}
                            {th("25%", "p25")}
                            {th("50%", "p50")}
                            {th("75%", "p75")}
                            {th("95%", "p95")}
                            {th("100%", "p100")}
                            {th("Completa", "completions", "px-3 py-2.5 pr-4 md:pr-6 text-right")}
                          </>);
                        })()}
                      </tr>
                    </thead>
                    <tbody>
                      {tableRows.map((r, i) => (
                        <tr key={`${r.platform}-${r.nome}-${i}`} className="border-b border-separator/60 hover:bg-fill/40">
                          <td className="px-4 md:px-6 py-3 sticky left-0 z-10 bg-surface-opaque w-[140px] min-w-[140px] max-w-[140px]">
                            <span className="inline-flex items-center gap-2">
                              <span className="w-1.5 h-1.5 rounded-full shrink-0"
                                    style={{ background: "var(--hud-cyan)", boxShadow: "0 0 8px var(--hud-cyan)" }} />
                              <span className="text-ink-3 text-[12px]">{platformLabel(r.platform)}</span>
                            </span>
                          </td>
                          {byNetwork && (
                            <td className="px-3 py-3 text-ink-2 text-[12px] whitespace-nowrap sticky left-[140px] z-10 bg-surface-opaque w-[110px] min-w-[110px] max-w-[110px]">{networkLabel(r.network)}</td>
                          )}
                          <td className={`px-3 py-3 text-ink w-[300px] min-w-[300px] max-w-[300px] [overflow-wrap:anywhere] sticky ${byNetwork ? "left-[250px]" : "left-[140px]"} z-10 bg-surface-opaque shadow-[1px_0_0_var(--separator)]`} title={r.nome}>
                            {r.nome || <span className="text-ink-3">sem nome</span>}
                          </td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{brl(r.cost)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{nf(r.impressions)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{brl(div(r.cost, r.impressions) * 1000)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{nf(r.clicks)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{r.clicks ? brl(div(r.cost, r.clicks)) : dash}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{pct(div(r.clicks, r.impressions) * 100)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{nf(r.engagement)}</td>
                          {tableParts.map((p) => (
                            <td key={p.key} className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{fmtPart(p.key, r[p.key])}</td>
                          ))}
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{r.engagement ? brl(div(r.cost, r.engagement)) : dash}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{pct(div(r.engagement, r.impressions) * 100)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{nf(r.videoViews)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{r.videoViews ? brl(div(r.cost, r.videoViews)) : dash}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{pct(div(r.videoViews, r.impressions) * 100)}</td>
                          {/* Quartis são CONTAGENS, como no Oracle — e um zero aqui quase
                              sempre é "a plataforma não reporta", não "ninguém assistiu". */}
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{r.p25 ? nf(r.p25) : dash}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{r.p50 ? nf(r.p50) : dash}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{r.p75 ? nf(r.p75) : dash}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{r.p95 ? nf(r.p95) : dash}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{r.p100 ? nf(r.p100) : dash}</td>
                          <td className="px-3 py-3 pr-4 md:pr-6 text-right tabular-nums whitespace-nowrap">{r.completions ? nf(r.completions) : dash}</td>
                        </tr>
                      ))}
                      {!tableRows.length && (
                        <tr><td colSpan={20 + tableParts.length + (byNetwork ? 1 : 0)} className="px-6 py-8 text-center text-ink-3">
                          {loading ? "Carregando…" : "Nenhum resultado para os filtros atuais."}
                        </td></tr>
                      )}
                    </tbody>
                    {/* Total das linhas que estão na tela; razões recalculadas dos
                        somatórios, nunca a média das razões de cada linha. */}
                    {tableRows.length > 0 && (
                      <tfoot className="sticky bottom-0 z-20 bg-surface-opaque shadow-[0_-1px_0_var(--separator)]">
                        <tr className="border-t border-separator font-semibold text-ink">
                          <td className="px-4 md:px-6 py-3 font-hud text-[10px] uppercase tracking-[0.16em] sticky left-0 z-10 bg-surface-opaque"
                              colSpan={byNetwork ? 3 : 2}>
                            Total · {nf(tableRows.length)} {tableRows.length === 1 ? "linha" : "linhas"}
                          </td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{brl(tableTotal.cost)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{nf(tableTotal.impressions)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{brl(div(tableTotal.cost, tableTotal.impressions) * 1000)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{nf(tableTotal.clicks)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{tableTotal.clicks ? brl(div(tableTotal.cost, tableTotal.clicks)) : dash}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{pct(div(tableTotal.clicks, tableTotal.impressions) * 100)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{nf(tableTotal.engagement)}</td>
                          {tableParts.map((p) => (
                            <td key={p.key} className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{fmtPart(p.key, tableTotal[p.key])}</td>
                          ))}
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{tableTotal.engagement ? brl(div(tableTotal.cost, tableTotal.engagement)) : dash}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{pct(div(tableTotal.engagement, tableTotal.impressions) * 100)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{nf(tableTotal.videoViews)}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{tableTotal.videoViews ? brl(div(tableTotal.cost, tableTotal.videoViews)) : dash}</td>
                          <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">{pct(div(tableTotal.videoViews, tableTotal.impressions) * 100)}</td>
                          {(["p25", "p50", "p75", "p95", "p100", "completions"] as const).map((k) => (
                            <td key={k} className={`px-3 py-3 text-right tabular-nums whitespace-nowrap${k === "completions" ? " pr-4 md:pr-6" : ""}`}>
                              {tableTotal[k] ? nf(tableTotal[k]) : dash}
                            </td>
                          ))}
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
                <div className="px-4 md:px-6 py-3 text-[11px] text-ink-3 border-t border-separator">
                  {`${rankPendente
                    ? "Carregando ranking…"
                    : rankAtual?.rows
                      ? `${nf(tableRows.length)} primeiras linhas pela coluna ordenada, considerando todos os ${nf(tCount ?? 0)} ${tLabel[1]}${isRateKey(perfSort!.key) ? ` com ao menos ${nf(RANK_MIN_IMPRESSIONS)} impressões` : ""}.`
                      : `${rankAtual ? "Falha ao buscar o ranking: a ordem abaixo vale só para estas linhas. " : ""}${byNetwork
                          ? `${nf(tableRows.length)} linhas (${tLabel[0].toLowerCase()} × rede), as maiores por investimento`
                          : `Os ${Math.min(tableRows.length, data?.limit ?? 50)} maiores por investimento`}, de ${nf(tCount ?? 0)} ${tLabel[1]}.`} Engajamento = reações + comentários + compartilhamentos + salvos + seguidores. Seguidores não reportados aparecem como traço, nunca como zero; em região, idade e gênero só o Kwai preenche seguidores — totais de Meta e TikTok ficam nesta aba de campanhas. Quartis e “completa” são contagens: 25–100% vêm de Meta, TikTok, GloboAds, Pinterest e Amazon, 95% só da Meta, e “completa” só de Kwai e LinkedIn — um traço significa que a plataforma não reporta.`}
                </div>
              </section>
            </>
          )}

          {/* ══ IDADE & GÊNERO ══ */}
          {tab === "demografia" && (
            <>
              <section className="grid grid-cols-1 lg:grid-cols-2 auto-rows-fr gap-4">
                {ageChart && <ChartWidget chart={ageChart} fill />}
                {genderChart && <ChartWidget chart={genderChart} fill />}
              </section>
              {!ageChart && !loading && <Empty />}
              <Observacoes items={analise} onShow={pedirAnalise} loading={aiLoading} ia={!!aiInsights} foco={foco} />
              <p className="text-[11px] text-ink-3">
                As faixas são normalizadas: Kwai reporta 25 a 36 / 37 a 50 / 50+ e o TikTok 55 a 100, então os
                limites 34/44/55 são aproximados nessas plataformas. Só Meta, Google, TikTok e Kwai reportam idade e gênero.
                Seguidores neste recorte só vêm do Kwai; um traço não é zero. Totais de Meta e TikTok ficam na aba Campanhas.
              </p>
            </>
          )}

          {/* ══ REGIÃO ══ */}
          {tab === "regiao" && (
            <>
              {/* Discriminado, o ranking ganha 5 colunas e não cabe em meia tela:
                  mapa e tabela passam a ocupar a largura inteira, um sob o outro. */}
              <section className={`grid grid-cols-1 gap-4 items-start ${regiaoParts.length ? "" : "lg:grid-cols-2"}`}>
                {geoChart && <ChartWidget chart={geoChart} fill />}
                <div className={`${panel} overflow-hidden`}>
                  <div className="px-4 md:px-6 pt-5 pb-2">
                    <div className={panelTitle} style={{ textShadow: "0 0 12px color-mix(in srgb, var(--hud-cyan) 35%, transparent)" }}>
                      <span style={{ color: "var(--hud-cyan)" }}>◇</span> Ranking de estados
                    </div>
                  </div>
                  <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
                    <table className="w-full text-[13px]">
                      <thead className="sticky top-0 bg-surface-opaque">
                        <tr className="text-left text-[10px] font-hud uppercase tracking-[0.16em] text-ink-3 border-b border-separator">
                          {(() => {
                            const th = (label: string, k: string, cls = "px-3 py-2.5 text-right") =>
                              <SortTh key={k} label={label} k={k} sort={regSort} className={cls}
                                onSort={(key) => setRegSort((c) => nextSort(c, key))} />;
                            return (<>
                              {th("UF", "uf", "px-4 md:px-6 py-2.5")}
                              {th("Estado", "estado", "px-3 py-2.5")}
                              {th(METRICS[metric].label, "value")}
                              {regiaoParts.map((p) => th(p.label, p.key))}
                            </>);
                          })()}
                          <th className="px-3 py-2.5 pr-4 md:pr-6 w-[150px]">{METRICS[metric].kind === "count" ? "Participação" : "Relativo"}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {regiaoSorted.map((r) => {
                          const isShare = METRICS[metric].kind === "count";
                          const total = regiaoRows.reduce((s, x) => s + finite(x.value), 0);
                          const max = finite(regiaoRows[0]?.value) || 1;
                          const v = finite(r.value);
                          return (
                            <tr key={r.uf} className="border-b border-separator/60 hover:bg-fill/40">
                              <td className="px-4 md:px-6 py-2.5 font-semibold text-accent-text">{r.uf}</td>
                              <td className="px-3 py-2.5 text-ink">{r.estado}</td>
                              <td className="px-3 py-2.5 text-right tabular-nums">{fmtMetric(r.value, metric)}</td>
                              {regiaoParts.map((p) => (
                                <td key={p.key} className="px-3 py-2.5 text-right tabular-nums">{fmtPart(p.key, r[p.key])}</td>
                              ))}
                              <td className="px-3 py-2.5 pr-4 md:pr-6">
                                <span className="flex items-center gap-2">
                                  <span className="flex-1 h-1.5 rounded-full bg-fill overflow-hidden block">
                                    <span className="block h-full rounded-full"
                                          style={{ width: `${(v / max) * 100}%`, background: "var(--hud-cyan)" }} />
                                  </span>
                                  <span className="text-[11px] text-ink-3 tabular-nums w-10 text-right">
                                    {isShare ? pct(div(v, total) * 100, 1) : dash}
                                  </span>
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                        {!regiaoRows.length && (
                          <tr><td colSpan={4 + regiaoParts.length} className="px-6 py-8 text-center text-ink-3">
                            {loading ? "Carregando…" : "Nenhum resultado para os filtros atuais."}
                          </td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>
              <Observacoes items={analise} onShow={pedirAnalise} loading={aiLoading} ia={!!aiInsights} foco={foco} />
              <p className="text-[11px] text-ink-3">
                Só Meta, Google, TikTok, Kwai e Amazon reportam região. Alcance e visualizações costumam vir zerados
                nesse grão — prefira impressões, cliques ou CTR aqui. Seguidores neste recorte só vêm do Kwai;
                um traço não é zero. Totais de Meta e TikTok ficam na aba Campanhas.
              </p>
            </>
          )}

          {error && (
            <div className="rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-[13px] text-ink">{error}</div>
          )}
        </div>
      </div>
    </div>
  );
}

function Empty() {
  return <div className="hud-panel rounded-[16px] px-6 py-10 text-center text-ink-3 text-[13px]">Nenhum resultado para os filtros atuais.</div>;
}

/** Leitura gerada pela IA sobre a métrica ativa, só quando pedida (`items` null = ainda não); cai nas frases determinísticas se ela falhar. */
function Observacoes({ items, onShow, loading, ia, scroll, foco }: { items: Leitura[] | null; onShow: () => void; loading?: boolean; ia?: boolean; scroll?: boolean; foco?: string }) {
  // Frases do mesmo bloco ficam juntas sob um rótulo; a recomendação fecha em linha cheia.
  const grupos = (Object.keys(BLOCOS) as Bloco[])
    .map((b) => ({ b, frases: (items ?? []).filter((x) => x.bloco === b).map((x) => x.frase) }))
    .filter((g) => g.frases.length);
  return (
    // `scroll`: ao lado de um gráfico, a altura é a dele (h-0 + min-h-full não empurra a linha
    // do grid) e as frases rolam por dentro; empilhado (mobile), um teto fixo faz o mesmo.
    <div className={`relative hud-panel hud-panel-gold rounded-[16px] px-4 py-5 md:px-6 ${
      scroll ? "flex flex-col max-h-[480px] lg:max-h-none lg:h-0 lg:min-h-full" : ""}`}>
      <HudCorners accent="gold" size={16} inset={8} />
      <div className="shrink-0 font-hud text-[11px] uppercase tracking-[0.24em] text-ink flex items-center gap-2"
           style={{ textShadow: "0 0 12px color-mix(in srgb, var(--hud-gold) 35%, transparent)" }}>
        <span style={{ color: "var(--hud-gold)" }}>⚛</span> Leitura dos números
        {ia && !loading && (
          <span className="tracking-[0.18em] text-[9px] text-ink-3" style={{ textShadow: "none" }}>por IA</span>
        )}
        {foco && (
          <span className="ml-auto max-w-[45%] truncate rounded-md border px-2 py-0.5 tracking-[0.14em] text-[9px] normal-case"
                style={{ textShadow: "none", color: "var(--hud-gold)", borderColor: "color-mix(in srgb, var(--hud-gold) 35%, transparent)" }}
                title={`Foco: ${foco}`}>
            Foco: {foco}
          </span>
        )}
      </div>
      {/* Colunas CSS (não grid): cada bloco encaixa sob o anterior, sem a linha alinhar pela
          frase mais alta. A rolagem fica num invólucro — multicol com altura fixa transborda
          em colunas extras para o lado em vez de rolar. */}
      <div className={`mt-4 ${scroll ? "flex-1 min-h-0 overflow-y-auto pr-2" : ""}`}>
      <div className="md:columns-2 md:gap-x-5">
        {!loading && !items && (
          <button type="button" onClick={onShow}
                  className="[column-span:all] rounded-lg border px-4 py-2 font-hud text-[11px] uppercase tracking-[0.18em] transition-opacity hover:opacity-80"
                  style={{ color: "var(--hud-gold)", borderColor: "color-mix(in srgb, var(--hud-gold) 35%, transparent)" }}>
            Fazer análise
          </button>
        )}
        {!loading && items?.length === 0 && (
          <p className="text-[13px] leading-[1.6] text-ink-3 [column-span:all]">
            Sem achados para este recorte — poucos dados ou volume abaixo de 10 mil impressões por plataforma.
          </p>
        )}
        {loading
          ? [0, 1, 2, 3].map((i) => (
              <div key={i} className="flex gap-2.5 mb-4 break-inside-avoid">
                <span className="text-[11px] leading-[1.6] shrink-0 opacity-40" style={{ color: "var(--hud-gold)" }}>▸</span>
                <span className="block h-[13px] flex-1 animate-pulse rounded"
                      style={{ background: "var(--hud-gold-soft)", opacity: 0.35 }} />
              </div>
            ))
          : grupos.map(({ b, frases }) => {
              const rec = b === "recomendacao";
              return (
                <div key={b} className={`min-w-0 break-inside-avoid ${rec ? "[column-span:all] border-t pt-3.5" : "mb-4"}`}
                     style={rec ? { borderColor: "color-mix(in srgb, var(--hud-gold) 30%, transparent)" } : undefined}>
                  <div className="font-hud text-[9px] uppercase tracking-[0.2em] mb-1.5"
                       style={{ color: rec ? "var(--hud-gold)" : undefined }}>
                    <span className={rec ? "" : "text-ink-3"}>{BLOCOS[b]}</span>
                  </div>
                  <div className="space-y-2">
                    {frases.map((t) => (
                      <div key={t} className="flex gap-2.5">
                        <span className="text-[11px] leading-[1.6] shrink-0" style={{ color: "var(--hud-gold)" }}>▸</span>
                        <p className={`min-w-0 text-[13px] leading-[1.6] [overflow-wrap:anywhere] ${rec ? "text-ink" : "text-ink-2"}`}>{t}</p>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
      </div>
      </div>
      <Link href="/chat"
            className="shrink-0 self-start mt-5 inline-flex items-center gap-2 font-hud text-[11px] uppercase tracking-[0.18em] transition-opacity hover:opacity-80"
            style={{ color: "var(--hud-gold)" }}>
        Perguntar ao Jarvis
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
          <path d="M2.5 6h7M6.5 3l3 3-3 3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </Link>
    </div>
  );
}
