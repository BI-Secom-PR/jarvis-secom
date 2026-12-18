"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import HudBackground from "./HudBackground";
import HudCorners from "./HudCorners";
import ThemeToggle from "./ThemeToggle";
import ChartWidget from "./ChartWidget";
import SearchableSelect from "./SearchableSelect";
import CampaignRulesModal from "./CampaignRulesModal";
import { postJson } from "@/lib/fetchUtils";
import { SENTIMENTS } from "@/lib/sentimentos";
import type { ChartData } from "@/types/chat";

// Semantic sentiment colors (theme-independent, like the premium palette)
const SENT_COLORS: Record<string, string> = {
  Positivo: "#10b981",
  Negativo: "#ef4444",
  Neutro: "#8b95a5",
  "Sem classificação": "#5b6474",
};
const SENT_ORDER = ["Positivo", "Negativo", "Neutro", "Sem classificação"];
const isoDaysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const TREND_TITLES: Record<"day" | "week" | "month", string> = {
  day: "Evolução diária por sentimento",
  week: "Evolução semanal por sentimento",
  month: "Evolução mensal por sentimento",
};

type FiltersData = {
  campaigns: string[];
  platforms: string[];
  ads: { campaign: string | null; ad: string }[];
};

type CommentRow = {
  id: number;
  image_urls: string[] | null;
  post_message: string | null;
  comment: string | null;
  author: string | null;
  like_count: number | null;
  created_time: string | null;
  sentiment: string | null;
  sentiment_source: "ai" | "human" | null;
  audited_by: string | null;
  campaign_name: string | null;
  ad_name: string | null;
  platform: string;
};

type CountRow = { sentiment: string | null; n: number };
type TrendGranularity = "day" | "week" | "month";
type DataResp = {
  distribution: CountRow[];
  trend: { period: string; sentiment: string | null; n: number }[];
  byPlatform: { platform: string; sentiment: string | null; n: number }[];
  topNegative: { ad_name: string; n: number }[];
  topPositive: { ad_name: string; n: number }[];
  comments: CommentRow[];
  page: number;
  pageSize: number;
};

const sentLabel = (s: string | null) => s ?? "Sem classificação";
const truncate = (s: string | null | undefined, n: number) =>
  !s ? "—" : s.length > n ? s.slice(0, n - 1) + "…" : s;
// DB stores meta/instagram/tiktok; Meta ads = Facebook surface for users.
const PLATFORM_LABELS: Record<string, string> = {
  meta: "Facebook",
  instagram: "Instagram",
  tiktok: "TikTok",
  linkedin: "LinkedIn",
};
const platformLabel = (p: string | null | undefined) =>
  !p ? "—" : PLATFORM_LABELS[p.toLowerCase()] ?? p;

// A carousel ad has one card per image. Single-image ads get the exact same markup they
// had before — no arrows, no counter — so only carousels look different.
function Thumb({
  urls,
  onOpen,
}: {
  urls: string[] | null;
  onOpen: (urls: string[], index: number) => void;
}) {
  const [failed, setFailed] = useState<Record<number, boolean>>({});
  const [i, setI] = useState(0);

  // A card that 404s is dropped rather than blanking the whole thumbnail.
  const live = (urls ?? []).filter((_, n) => !failed[n]);
  if (live.length === 0)
    return (
      <div className="h-12 w-12 shrink-0 rounded-lg border border-separator bg-fill flex items-center justify-center text-ink-3">
        ◇
      </div>
    );

  const idx = Math.min(i, live.length - 1);
  const step = (e: React.MouseEvent, delta: number) => {
    e.stopPropagation(); // never open the lightbox when the intent was "next card"
    setI((prev) => (prev + delta + live.length) % live.length);
  };

  return (
    <div className="group relative h-30 w-30 shrink-0 rounded-lg border border-separator overflow-hidden focus-within:border-accent-border hover:border-accent-border transition-colors">
      <button
        type="button"
        onClick={() => onOpen(live, idx)}
        aria-label={live.length > 1 ? `Ampliar criativo ${idx + 1} de ${live.length}` : "Ampliar criativo"}
        className="block h-full w-full cursor-pointer p-0 focus:outline-none"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={live[idx]}
          alt={live.length > 1 ? `criativo, card ${idx + 1} de ${live.length}` : "criativo"}
          loading="lazy"
          onError={() =>
            setFailed((f) => ({ ...f, [(urls ?? []).indexOf(live[idx])]: true }))
          }
          className="h-full w-full object-cover transition-opacity group-hover:opacity-90"
        />
      </button>
      {live.length > 1 && (
        <>
          <button
            type="button"
            onClick={(e) => step(e, -1)}
            aria-label="Card anterior"
            className="absolute left-0 top-1/2 -translate-y-1/2 h-7 w-5 bg-black/45 text-white text-xs leading-none opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
          >
            ‹
          </button>
          <button
            type="button"
            onClick={(e) => step(e, 1)}
            aria-label="Próximo card"
            className="absolute right-0 top-1/2 -translate-y-1/2 h-7 w-5 bg-black/45 text-white text-xs leading-none opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
          >
            ›
          </button>
          <span className="absolute bottom-1 right-1 rounded bg-black/55 px-1 text-[10px] leading-4 text-white tabular-nums">
            {idx + 1}/{live.length}
          </span>
        </>
      )}
    </div>
  );
}

// Filtros lembrados por usuário (localStorage), como no /dashboard.
const prefsKey = (userId: string) => `jarvis.sentimentos.v1:${userId}`;
const strArr = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : undefined;

export default function SentimentosContainer({
  userEmail,
  userId,
  isAdmin = false,
}: {
  userEmail: string;
  userId: string;
  isAdmin?: boolean;
}) {
  const [filtersData, setFiltersData] = useState<FiltersData | null>(null);
  // Multi-valor como no dashboard: [] = sem filtro, OR dentro do filtro, AND entre filtros.
  const [campaign, setCampaign] = useState<string[]>([]);
  const [ad, setAd] = useState<string[]>([]);
  const [platform, setPlatform] = useState<string[]>([]);
  const [sentiment, setSentiment] = useState<string[]>([]);
  // Editor de regras de grupo (só admin); `rulesVersion` refaz o fetch dos filtros ao salvar.
  const [rulesOpen, setRulesOpen] = useState(false);
  const [rulesVersion, setRulesVersion] = useState(0);
  // Os fetches esperam `ready`: restaura no efeito (não no useState) para não dar
  // mismatch de hidratação e não disparar uma requisição com os padrões antes.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    try {
      const o = JSON.parse(localStorage.getItem(prefsKey(userId)) ?? "{}");
      const c = strArr(o?.campaign), a = strArr(o?.ad), p = strArr(o?.platform), s = strArr(o?.sentiment);
      if (c) setCampaign(c);
      if (a) setAd(a);
      if (p) setPlatform(p);
      if (s) setSentiment(s);
    } catch { /* storage bloqueado ou JSON quebrado: abre nos padrões */ }
    setReady(true);
  }, [userId]);
  useEffect(() => {
    if (!ready) return;
    try {
      localStorage.setItem(prefsKey(userId), JSON.stringify({ campaign, ad, platform, sentiment }));
    } catch { /* idem */ }
  }, [ready, userId, campaign, ad, platform, sentiment]);
  // default window: last 14 days
  const [from, setFrom] = useState(() => isoDaysAgo(14));
  const [to, setTo] = useState(() => isoDaysAgo(0));
  const [aiText, setAiText] = useState("");
  const [aiFilter, setAiFilter] = useState<{ where: string; descricao: string } | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [page, setPage] = useState(0);
  const [data, setData] = useState<DataResp | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [topMode, setTopMode] = useState<"Negativo" | "Positivo">("Negativo");
  const [trendGranularity, setTrendGranularity] = useState<TrendGranularity>("day");
  const trendGranularityRef = useRef(trendGranularity);
  trendGranularityRef.current = trendGranularity;
  const [trendLoading, setTrendLoading] = useState(false);
  // The lightbox holds the whole carousel, so ampliação can walk the cards too.
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [preview, setPreview] = useState<{ urls: string[]; i: number } | null>(null);
  const [previewFrame, setPreviewFrame] = useState<{ w: number; h: number } | null>(null);
  const previewUrl = preview ? preview.urls[preview.i] : null;

  const openPreview = useCallback((urls: string[], index: number) => {
    setPreviewFrame(null);
    setPreview({ urls, i: index });
  }, []);

  const stepPreview = useCallback((delta: number) => {
    setPreviewFrame(null);
    setPreview((p) =>
      p ? { ...p, i: (p.i + delta + p.urls.length) % p.urls.length } : p
    );
  }, []);

  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreview(null);
      else if (e.key === "ArrowRight") stepPreview(1);
      else if (e.key === "ArrowLeft") stepPreview(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview, stepPreview]);

  // Debounced filters fetch + abort so rapid filter changes don't stack DB load.
  useEffect(() => {
    if (!ready) return;
    const ac = new AbortController();
    const t = window.setTimeout(() => {
      const qs = new URLSearchParams();
      if (from) qs.set("from", from);
      if (to) qs.set("to", to);
      // Repetido por valor — a rota lê com getAll.
      for (const [k, vs] of Object.entries({ campaign, ad, platform, sentiment }))
        for (const v of vs) qs.append(k, v);
      fetch(`/api/sentimentos/filters?${qs}`, { signal: ac.signal })
        .then(async (r) => {
          const d = await r.json();
          if (!r.ok || !Array.isArray(d?.campaigns) || !Array.isArray(d?.platforms) || !Array.isArray(d?.ads))
            throw new Error(d?.error ?? `HTTP ${r.status}`);
          return d as FiltersData;
        })
        .then((d) => {
          setFiltersData(d);
          // drop selections that fell out of the new option universe
          // (só reatribui quando algo cai fora, senão o array novo refaria o efeito em loop)
          const keep = (cur: string[], ok: (v: string) => boolean) =>
            cur.every(ok) ? cur : cur.filter(ok);
          setCampaign((c) => keep(c, (v) => d.campaigns.includes(v)));
          setAd((a) => keep(a, (v) => d.ads.some((x) => x.ad === v)));
          setPlatform((p) => keep(p, (v) => d.platforms.includes(v)));
        })
        .catch((e) => {
          if (ac.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
          setFiltersData({ campaigns: [], platforms: [], ads: [] });
        });
    }, 250);
    return () => {
      window.clearTimeout(t);
      ac.abort();
    };
  }, [ready, from, to, campaign, ad, platform, sentiment, rulesVersion]);

  useEffect(() => {
    if (!ready) return;
    const ac = new AbortController();
    const t = window.setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await postJson(
          "/api/sentimentos/data",
          { campaign, ad, platform, sentiment, from, to, aiWhere: aiFilter?.where, page, trendGranularity: trendGranularityRef.current },
          { signal: ac.signal }
        );
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
        // page > 0 responses carry only comments; keep the aggregates on screen
        setData((prev) => (prev && json.distribution === undefined ? { ...prev, ...json } : json));
      } catch (e) {
        if (ac.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
        setError(e instanceof Error ? e.message : "Erro ao carregar dados");
      } finally {
        if (!ac.signal.aborted) setLoading(false);
      }
    }, 250);
    return () => {
      window.clearTimeout(t);
      ac.abort();
    };
  }, [ready, campaign, ad, platform, sentiment, from, to, aiFilter, page, rulesVersion]);

  // Granularity toggle only re-fetches the trend chart's bucket — KPI tiles,
  // comments, byPlatform and topAds stay put (they don't depend on it).
  // Diffs against the previous value (not a run counter) so React Strict
  // Mode's dev-only double-invoke of the mount effect can't fire a spurious fetch.
  const prevTrendGranularity = useRef(trendGranularity);
  useEffect(() => {
    if (trendGranularity === prevTrendGranularity.current) return;
    prevTrendGranularity.current = trendGranularity;
    const ac = new AbortController();
    const t = window.setTimeout(async () => {
      setTrendLoading(true);
      try {
        const res = await postJson(
          "/api/sentimentos/data",
          { campaign, ad, platform, sentiment, from, to, aiWhere: aiFilter?.where, trendGranularity, trendOnly: true },
          { signal: ac.signal }
        );
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
        setData((prev) => (prev ? { ...prev, trend: json.trend } : prev));
      } catch (e) {
        if (ac.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
        setError(e instanceof Error ? e.message : "Erro ao carregar dados");
      } finally {
        if (!ac.signal.aborted) setTrendLoading(false);
      }
    }, 250);
    return () => {
      window.clearTimeout(t);
      ac.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trendGranularity]);

  // server facets the ads by the other filters; here only narrow by the selected campaign groups
  const adOptions = useMemo(
    () => [...new Set((filtersData?.ads ?? [])
      .filter((a) => !campaign.length || (a.campaign !== null && campaign.includes(a.campaign)))
      .map((a) => a.ad))],
    [filtersData, campaign]
  );

  // distribution shares the comments query's WHERE, so its sum = total rows — no extra query
  const totalComments = useMemo(
    () => (data?.distribution ?? []).reduce((s, r) => s + Number(r.n), 0),
    [data]
  );
  const totalPages = Math.max(1, Math.ceil(totalComments / (data?.pageSize ?? 50)));

  async function applyAiFilter() {
    if (!aiText.trim()) return;
    setAiLoading(true);
    setError(null);
    try {
      const res = await postJson("/api/sentimentos/ai-filter", { text: aiText });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setPage(0);
      setAiFilter(json);
      // AI-extracted sentiment/date range become normal filter state, so the
      // user can refine them with the existing dropdowns afterward.
      if (json.sentiment) setSentiment([json.sentiment]);
      if (json.from) setFrom(json.from);
      if (json.to) setTo(json.to);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Falha no filtro IA");
    } finally {
      setAiLoading(false);
    }
  }

  async function correct(row: CommentRow, newSentiment: string) {
    if (!data || newSentiment === row.sentiment) return;
    const prev = data;
    // optimistic
    setData({
      ...data,
      comments: data.comments.map((c) =>
        c.id === row.id
          ? { ...c, sentiment: newSentiment, sentiment_source: "human", audited_by: userEmail }
          : c
      ),
    });
    try {
      const res = await postJson("/api/sentimentos/correct", { id: row.id, sentiment: newSentiment });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    } catch (e) {
      setData(prev); // revert
      setError(e instanceof Error ? e.message : "Erro ao corrigir");
    }
  }

  // Seleção vale só para a página/filtros atuais.
  useEffect(() => {
    setSelected(new Set());
  }, [page, campaign, ad, platform, sentiment, from, to, aiFilter]);

  async function correctBulk(newSentiment: string) {
    if (!data || !selected.size || bulkBusy) return;
    const ids = data.comments.filter((c) => selected.has(c.id)).map((c) => c.id);
    if (!ids.length) return;
    const prev = data;
    const idSet = new Set(ids);
    setBulkBusy(true);
    setData({
      ...data,
      comments: data.comments.map((c) =>
        idSet.has(c.id) ? { ...c, sentiment: newSentiment, sentiment_source: "human", audited_by: userEmail } : c
      ),
    });
    try {
      const res = await postJson("/api/sentimentos/correct", { ids, sentiment: newSentiment });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setSelected(new Set());
    } catch (e) {
      setData(prev);
      setError(e instanceof Error ? e.message : "Erro ao corrigir em lote");
    } finally {
      setBulkBusy(false);
    }
  }

  // ── KPIs & charts ──
  const kpis = useMemo(() => {
    const dist = data?.distribution ?? [];
    const total = dist.reduce((s, r) => s + Number(r.n), 0);
    const get = (s: string) => Number(dist.find((r) => r.sentiment === s)?.n ?? 0);
    const pos = total ? (get("Positivo") / total) * 100 : 0;
    const neg = total ? (get("Negativo") / total) * 100 : 0;
    return { total, pos, neg, net: pos - neg };
  }, [data]);

  const donut: ChartData | null = useMemo(() => {
    if (!data?.distribution?.length) return null;
    const rows = SENT_ORDER.map((s) => ({
      label: s,
      n: Number(data.distribution.find((r) => sentLabel(r.sentiment) === s)?.n ?? 0),
    })).filter((r) => r.n > 0);
    return {
      type: "pie",
      title: "Distribuição de sentimentos",
      labels: rows.map((r) => r.label),
      datasets: [{ label: "Comentários", data: rows.map((r) => r.n) }],
      colors: rows.map((r) => SENT_COLORS[r.label]),
    };
  }, [data]);

  const trend: ChartData | null = useMemo(() => {
    if (!data?.trend?.length) return null;
    const periods = [...new Set(data.trend.map((r) => r.period))].sort();
    const series = SENTIMENTS.filter((s) => data.trend.some((r) => r.sentiment === s));
    // "m/aa" for month ("2024-08" → "8/24"), "dd/mm" for week/day ("2024-08-05" → "05/08")
    const fmtLabel = (p: string) =>
      trendGranularity === "month"
        ? `${Number(p.slice(5))}/${p.slice(2, 4)}`
        : `${p.slice(8, 10)}/${p.slice(5, 7)}`;
    return {
      type: "line",
      title: TREND_TITLES[trendGranularity],
      labels: periods.map(fmtLabel),
      datasets: series.map((s) => ({
        label: s,
        data: periods.map((p) => Number(data.trend.find((r) => r.period === p && r.sentiment === s)?.n ?? 0)),
      })),
      colors: series.map((s) => SENT_COLORS[s]),
    };
  }, [data, trendGranularity]);

  // HudBar renders a single dataset (colored per label) — so one honest series:
  // share of negative comments per platform, with totals in the tooltip meta.
  const byPlatform: ChartData | null = useMemo(() => {
    if (!data?.byPlatform?.length) return null;
    const platforms = [...new Set(data.byPlatform.map((r) => r.platform))].sort();
    const rows = platforms.map((p) => {
      const of = (s: string) => Number(data.byPlatform.find((r) => r.platform === p && r.sentiment === s)?.n ?? 0);
      const total = data.byPlatform.filter((r) => r.platform === p).reduce((s, r) => s + Number(r.n), 0);
      return { p, total, n: of(topMode) };
    });
    return {
      type: "bar",
      title: `% de comentários ${topMode.toLowerCase()}s por plataforma`,
      labels: rows.map((r) => platformLabel(r.p)),
      datasets: [{
        label: `% ${topMode.toLowerCase()}s`,
        data: rows.map((r) => (r.total ? +((r.n / r.total) * 100).toFixed(1) : 0)),
        meta: rows.map((r) => ({
          Total: r.total.toLocaleString("pt-BR"),
          [topMode === "Negativo" ? "Negativos" : "Positivos"]: r.n.toLocaleString("pt-BR"),
        })),
      }],
      colors: [SENT_COLORS[topMode]],
    };
  }, [data, topMode]);

  const topAds: ChartData | null = useMemo(() => {
    const rows = topMode === "Negativo" ? data?.topNegative : data?.topPositive;
    if (!rows?.length) return null;
    return {
      type: "bar",
      title: `Top anúncios — comentários ${topMode === "Negativo" ? "negativos" : "positivos"}`,
      labels: rows.map((r) => truncate(r.ad_name, 38)),
      datasets: [{ label: `Comentários ${topMode.toLowerCase()}s`, data: rows.map((r) => Number(r.n)) }],
      colors: [SENT_COLORS[topMode]],
    };
  }, [data, topMode]);

  const selectClass =
    "bg-fill border border-separator rounded-lg px-3 py-2 text-[13px] text-ink focus:outline-none focus:border-accent-border appearance-none cursor-pointer w-full min-w-0 truncate";
  const dateClass =
    "bg-fill border border-separator rounded-lg px-3 py-2 text-[13px] text-ink focus:outline-none focus:border-accent-border cursor-pointer";
  const pill = (on: boolean) =>
    `px-3 py-1.5 rounded-lg text-[12px] font-semibold border transition-colors ${
      on ? "bg-accent-soft border-accent-border text-accent-text" : "bg-fill border-separator text-ink-3 hover:text-ink"
    }`;
  const topModeToggle = (["Negativo", "Positivo"] as const).map((m) => (
    <button key={m} onClick={() => setTopMode(m)} className={pill(topMode === m)}>
      Mais {m === "Negativo" ? "negativos" : "positivos"}
    </button>
  ));

  return (
    <div className="h-dvh w-full flex flex-col overflow-hidden relative hud-theme hud-void-bg">
      <HudBackground variant="subtle" />

      <header className="relative z-10 shrink-0 flex items-center justify-between gap-3 px-4 md:px-6 pb-3 md:pb-4 pt-[max(0.75rem,env(safe-area-inset-top))] md:pt-4 border-b border-separator">
        <div className="flex items-center gap-2.5 min-w-0">
          <Link
            href="/"
            className="font-hud text-[10px] uppercase tracking-[0.2em] text-ink-3 hover:text-ink transition-colors py-3 -my-3 shrink-0"
          >
            Início
          </Link>
          <span className="text-ink-4 text-xs shrink-0">›</span>
          <h1
            className="font-hud text-[10px] uppercase tracking-[0.16em] text-ink truncate"
            style={{ textShadow: "0 0 10px color-mix(in srgb, var(--hud-cyan) 30%, transparent)" }}
          >
            Sentimentos
          </h1>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <ThemeToggle />
          <span
            className="text-[15px] leading-none animate-hud-flicker motion-reduce:animate-none"
            style={{ color: "var(--hud-violet)", textShadow: "0 0 12px var(--hud-violet)" }}
          >
            ◇
          </span>
        </div>
      </header>

      <div className="relative z-10 flex-1 overflow-y-auto">
        <div className="max-w-6xl mx-auto px-4 py-6 md:px-6 space-y-5">
          {/* ── Filtros ── */}
          <section className="relative z-20 hud-panel hud-panel-violet rounded-[16px] px-4 py-5 md:px-6">
            <HudCorners accent="violet" size={16} inset={8} />
            <div className="space-y-6">
              <div
                className="font-hud text-[11px] uppercase tracking-[0.24em] text-ink flex items-center gap-2"
                style={{ textShadow: "0 0 12px color-mix(in srgb, var(--hud-cyan) 35%, transparent)" }}
              >
                <span style={{ color: "var(--hud-violet)" }}>◇</span> Filtros
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 items-center">
                <div className="flex items-center gap-1.5 min-w-0">
                  <SearchableSelect
                    multiple
                    className={selectClass}
                    value={campaign}
                    options={filtersData?.campaigns ?? []}
                    emptyLabel="Todas as campanhas"
                    onChange={(v) => { setCampaign(v); setAd([]); setPage(0); }}
                  />
                  {/* Campanhas agrupadas pelas mesmas regras do dashboard; só admin edita. */}
                  {isAdmin && (
                    <button
                      onClick={() => setRulesOpen(true)}
                      title="Editar os grupos de campanha"
                      className="shrink-0 px-2 py-2 rounded-lg border border-separator text-ink-3 hover:text-ink transition-colors text-[13px] leading-none"
                    >
                      ⚙
                    </button>
                  )}
                </div>
                <SearchableSelect
                  multiple
                  className={selectClass}
                  value={ad}
                  options={adOptions}
                  emptyLabel="Todos os anúncios"
                  onChange={(v) => { setAd(v); setPage(0); }}
                />
                <SearchableSelect
                  multiple
                  className={selectClass}
                  value={platform}
                  options={filtersData?.platforms ?? []}
                  labelOf={platformLabel}
                  emptyLabel="Todas as plataformas"
                  onChange={(v) => { setPlatform(v); setPage(0); }}
                />
                <SearchableSelect
                  multiple
                  className={selectClass}
                  value={sentiment}
                  options={[...SENTIMENTS]}
                  emptyLabel="Todos os sentimentos"
                  onChange={(v) => { setSentiment(v); setPage(0); }}
                />
                <div className="md:col-span-2 flex flex-wrap gap-2.5 items-center">
                  <label className="flex items-center gap-1.5 text-[12px] text-ink-3">
                    de
                    <input
                      type="date"
                      value={from}
                      max={to || undefined}
                      onChange={(e) => { setFrom(e.target.value); setPage(0); }}
                      className={dateClass}
                    />
                  </label>
                  <label className="flex items-center gap-1.5 text-[12px] text-ink-3">
                    até
                    <input
                      type="date"
                      value={to}
                      min={from || undefined}
                      onChange={(e) => { setTo(e.target.value); setPage(0); }}
                      className={dateClass}
                    />
                  </label>
                  {[7, 14, 30, 90].map((d) => (
                    <button
                      key={d}
                      className={pill(from === isoDaysAgo(d) && to === isoDaysAgo(0))}
                      onClick={() => { setFrom(isoDaysAgo(d)); setTo(isoDaysAgo(0)); setPage(0); }}
                    >
                      {d} dias
                    </button>
                  ))}
                  {(from || to) && (
                    <button
                      onClick={() => { setFrom(""); setTo(""); setPage(0); }}
                      className="text-[12px] text-ink-3 hover:text-ink underline underline-offset-2"
                    >
                      limpar datas
                    </button>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap gap-2.5 items-center">
                <input
                  type="text"
                  value={aiText}
                  onChange={(e) => setAiText(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && applyAiFilter()}
                  placeholder='Filtro em linguagem natural, ex.: "reclamações sobre preço de gasolina"'
                  className="flex-1 min-w-[240px] bg-fill border border-separator rounded-lg px-3 py-2 text-[13px] text-ink placeholder:text-ink-3 focus:outline-none focus:border-accent-border"
                />
                <button
                  onClick={applyAiFilter}
                  disabled={aiLoading || !aiText.trim()}
                  className="px-4 py-2 rounded-lg text-[13px] font-semibold border bg-accent-soft border-accent-border text-accent-text hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed transition"
                >
                  {aiLoading ? "Interpretando…" : "Filtrar com IA"}
                </button>
                {aiFilter && (
                  <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-[12px] bg-accent-soft border border-accent-border text-accent-text max-w-full">
                    <span className="truncate" title={aiFilter.where}>IA: {aiFilter.descricao}</span>
                    <button
                      onClick={() => { setAiFilter(null); setPage(0); }}
                      className="hover:text-ink shrink-0"
                      aria-label="Remover filtro IA"
                    >
                      ✕
                    </button>
                  </span>
                )}
              </div>
            </div>
          </section>

          {/* ── KPIs ── */}
          <section className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[
              { label: "Comentários", value: kpis.total.toLocaleString("pt-BR"), color: "var(--hud-violet)" },
              { label: "Positivos", value: `${kpis.pos.toFixed(1)}%`, color: SENT_COLORS.Positivo },
              { label: "Negativos", value: `${kpis.neg.toFixed(1)}%`, color: SENT_COLORS.Negativo },
              { label: "Net sentiment", value: `${kpis.net >= 0 ? "+" : ""}${kpis.net.toFixed(1)}`, color: kpis.net >= 0 ? SENT_COLORS.Positivo : SENT_COLORS.Negativo },
            ].map((k) => (
              <div key={k.label} className="relative hud-panel hud-panel-violet rounded-[12px] px-4 py-3.5">
                <div className="font-hud text-[9px] uppercase tracking-[0.22em] text-ink-3">{k.label}</div>
                <div
                  className="mt-1 text-[22px] font-bold tabular-nums"
                  style={{ color: k.color, textShadow: `0 0 14px color-mix(in srgb, ${k.color} 50%, transparent)` }}
                >
                  {loading ? "…" : k.value}
                </div>
              </div>
            ))}
          </section>

          {/* ── Gráficos ── */}
          <section className="grid grid-cols-1 lg:grid-cols-2 auto-rows-fr gap-4">
            {donut && <ChartWidget chart={donut} fill />}
            {trend && (
              <div className="flex flex-col gap-2 min-h-0">
                <div className="flex gap-2 shrink-0">
                  {(["day", "week", "month"] as const).map((g) => (
                    <button
                      key={g}
                      onClick={() => setTrendGranularity(g)}
                      className={`px-3 py-1.5 rounded-lg text-[12px] font-semibold border transition-colors ${trendGranularity === g
                        ? "bg-accent-soft border-accent-border text-accent-text"
                        : "bg-fill border-separator text-ink-3 hover:text-ink"
                        }`}
                    >
                      {{ day: "Diário", week: "Semanal", month: "Mensal" }[g]}
                    </button>
                  ))}
                </div>
                <div className={`min-h-0 flex-1 transition-opacity ${trendLoading ? "opacity-50" : ""}`}>
                  <ChartWidget chart={trend} fill />
                </div>
              </div>
            )}
            {(byPlatform || topAds) && (
              <div className="lg:col-span-2 flex flex-col gap-2 min-h-0">
                <div className="flex gap-2 shrink-0">{topModeToggle}</div>
                <div className="grid grid-cols-1 lg:grid-cols-2 auto-rows-fr gap-4">
                  {byPlatform && <ChartWidget chart={byPlatform} fill />}
                  {topAds && <ChartWidget chart={topAds} fill />}
                </div>
              </div>
            )}
          </section>

          {/* ── Tabela de comentários ── */}
          <section className="relative hud-panel hud-panel-violet rounded-[16px] overflow-hidden">
            <HudCorners accent="violet" size={16} inset={8} />
            <div className="px-4 md:px-6 pt-5 pb-3 flex items-center justify-between gap-3">
              <div
                className="font-hud text-[11px] uppercase tracking-[0.24em] text-ink flex items-center gap-2"
                style={{ textShadow: "0 0 12px color-mix(in srgb, var(--hud-cyan) 35%, transparent)" }}
              >
                <span style={{ color: "var(--hud-violet)" }}>◇</span> Comentários
                {totalComments > 0 && (
                  <span className="normal-case tracking-normal tabular-nums text-ink-3" style={{ textShadow: "none" }}>
                    · {totalComments.toLocaleString("pt-BR")}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 text-[12px] text-ink-3">
                <button
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  disabled={page === 0 || loading}
                  className="px-2.5 py-1 rounded border border-separator bg-fill hover:text-ink disabled:opacity-40"
                >
                  ← Anterior
                </button>
                <span className="tabular-nums">página {page + 1} de {totalPages}</span>
                <button
                  onClick={() => setPage((p) => p + 1)}
                  disabled={loading || page + 1 >= totalPages}
                  className="px-2.5 py-1 rounded border border-separator bg-fill hover:text-ink disabled:opacity-40"
                >
                  Próxima →
                </button>
              </div>
            </div>
            {selected.size > 0 && (
              <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 px-4 md:px-6 py-2 border-b border-separator bg-fill text-[12px]">
                <span className="tabular-nums text-ink">{selected.size} selecionado(s)</span>
                <span className="text-ink-3">· marcar como:</span>
                {SENTIMENTS.map((s) => (
                  <button
                    key={s}
                    disabled={bulkBusy}
                    onClick={() => correctBulk(s)}
                    className="px-2.5 py-1 rounded border font-medium disabled:opacity-40"
                    style={{ color: SENT_COLORS[sentLabel(s)], borderColor: SENT_COLORS[sentLabel(s)] + "66" }}
                  >
                    {s}
                  </button>
                ))}
                <button onClick={() => setSelected(new Set())} className="ml-auto text-ink-3 hover:text-ink">
                  Limpar seleção
                </button>
              </div>
            )}
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="text-left text-[10px] font-hud uppercase tracking-[0.16em] text-ink-3 border-b border-separator">
                    <th className="pl-4 md:pl-6 pr-1 py-2.5 w-8">
                      <input
                        type="checkbox"
                        aria-label="Selecionar todos da página"
                        checked={!!data?.comments.length && data.comments.every((c) => selected.has(c.id))}
                        onChange={(e) =>
                          setSelected(e.target.checked ? new Set((data?.comments ?? []).map((c) => c.id)) : new Set())
                        }
                      />
                    </th>
                    <th className="px-3 py-2.5 w-16">Imagem</th>
                    <th className="px-3 py-2.5 min-w-[220px]">Mensagem do anúncio</th>
                    <th className="px-3 py-2.5 min-w-[260px]">Comentário</th>
                    <th className="px-3 py-2.5 pr-4 md:pr-6 w-56 text-center">Classificação</th>
                  </tr>
                </thead>
                <tbody>
                  {(data?.comments ?? []).map((row) => (
                    <tr key={row.id} className={"border-b border-separator/60 align-top hover:bg-fill/40" + (selected.has(row.id) ? " bg-fill/60" : "")}>
                      <td className="pl-4 md:pl-6 pr-1 py-3">
                        <input
                          type="checkbox"
                          aria-label="Selecionar comentário"
                          checked={selected.has(row.id)}
                          onChange={(e) =>
                            setSelected((prev) => {
                              const n = new Set(prev);
                              if (e.target.checked) n.add(row.id); else n.delete(row.id);
                              return n;
                            })
                          }
                        />
                      </td>
                      <td className="px-3 py-3"><Thumb urls={row.image_urls} onOpen={openPreview} /></td>
                      <td className="px-3 py-3">
                        <p className="text-ink-2" title={row.post_message ?? undefined}>
                          {truncate(row.post_message, 140)}
                        </p>
                        <p className="mt-1 text-[11px] text-ink-3 truncate max-w-[280px]" title={`${row.campaign_name ?? ""} · ${row.ad_name ?? ""}`}>
                          {platformLabel(row.platform)} · {truncate(row.campaign_name, 45)}
                        </p>
                      </td>
                      <td className="px-3 py-3">
                        <p className="text-ink" title={row.comment ?? undefined}>{truncate(row.comment, 200)}</p>
                        <p className="mt-1 text-[11px] text-ink-3">
                          {!row.author || row.author.startsWith("urn:li:") ? "anônimo" : row.author} · {row.like_count ?? 0} ♥
                          {row.created_time ? ` · ${new Date(row.created_time).toLocaleDateString("pt-BR")}` : ""}
                        </p>
                      </td>
                      <td className="px-3 py-3 pr-4 md:pr-6 text-center align-middle">
                        <select
                          className={selectClass + " py-1 text-[12px] font-medium"}
                          style={{
                            color: SENT_COLORS[sentLabel(row.sentiment)],
                            borderColor: SENT_COLORS[sentLabel(row.sentiment)] + "66",
                            boxShadow: `0 0 10px ${SENT_COLORS[sentLabel(row.sentiment)]}40`,
                          }}
                          value={row.sentiment ?? ""}
                          onChange={(e) => correct(row, e.target.value)}
                        >
                          {!row.sentiment && <option value="">—</option>}
                          {SENTIMENTS.map((s) => (
                            <option key={s} value={s}>{s}</option>
                          ))}
                        </select>
                        {row.sentiment_source === "human" && (
                          <p className="mt-1.5 text-[10px] text-ink-3" title={row.audited_by ?? undefined}>
                            ✎ corrigido por {truncate(row.audited_by, 28)}
                          </p>
                        )}
                      </td>
                    </tr>
                  ))}
                  {!loading && !data?.comments.length && (
                    <tr>
                      <td colSpan={5} className="px-6 py-10 text-center text-ink-3">
                        Nenhum comentário para os filtros atuais.
                      </td>
                    </tr>
                  )}
                  {loading && (
                    <tr>
                      <td colSpan={5} className="px-6 py-10 text-center text-ink-3 animate-pulse">
                        Carregando…
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>

      {error && (
        <div className="fixed bottom-4 inset-x-0 z-50 flex justify-center px-4">
          <div className="bg-fill border border-separator-strong rounded-lg px-4 py-2.5 shadow-lg flex items-center gap-3 text-[13px] text-danger max-w-xl">
            <span className="min-w-0">{error}</span>
            <button onClick={() => setError(null)} className="text-ink-3 hover:text-ink shrink-0" aria-label="Fechar">
              ✕
            </button>
          </div>
        </div>
      )}

      {rulesOpen && (
        <CampaignRulesModal onClose={() => setRulesOpen(false)} onSaved={() => setRulesVersion((v) => v + 1)} />
      )}
      {previewUrl && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Visualização do criativo"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreview(null);
          }}
        >
          <button
            type="button"
            onClick={() => setPreview(null)}
            className="absolute top-4 right-4 z-10 h-10 w-10 rounded-full border border-separator bg-fill/90 text-ink-2 hover:text-ink flex items-center justify-center"
            aria-label="Fechar"
          >
            ✕
          </button>
          {preview && preview.urls.length > 1 && (
            <>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  stepPreview(-1);
                }}
                aria-label="Card anterior"
                className="absolute left-4 top-1/2 -translate-y-1/2 z-10 h-12 w-12 rounded-full border border-separator bg-fill/90 text-ink-2 hover:text-ink flex items-center justify-center text-xl"
              >
                ‹
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  stepPreview(1);
                }}
                aria-label="Próximo card"
                className="absolute right-4 top-1/2 -translate-y-1/2 z-10 h-12 w-12 rounded-full border border-separator bg-fill/90 text-ink-2 hover:text-ink flex items-center justify-center text-xl"
              >
                ›
              </button>
              <span className="absolute bottom-6 left-1/2 -translate-x-1/2 z-10 rounded-full bg-black/60 px-3 py-1 text-xs text-white tabular-nums">
                {preview.i + 1} / {preview.urls.length}
              </span>
            </>
          )}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={previewUrl}
            alt="criativo ampliado"
            onError={() => setPreview(null)}
            onLoad={(e) => {
              const { naturalWidth: nw, naturalHeight: nh } = e.currentTarget;
              if (!nw || !nh) return;
              // Normalize to common ad ratios so same-shaped creatives share a frame size.
              const r = nw / nh;
              const targetR =
                Math.abs(r - 1) <= 0.12 ? 1 :
                  r >= 1.5 ? 16 / 9 :
                    r <= 0.7 ? 9 / 16 :
                      r;
              const maxW = Math.min(window.innerWidth * 0.9, 1100);
              const maxH = window.innerHeight * 0.85;
              let w = maxW;
              let h = w / targetR;
              if (h > maxH) {
                h = maxH;
                w = h * targetR;
              }
              setPreviewFrame({ w: Math.round(w), h: Math.round(h) });
            }}
            style={previewFrame ? { width: previewFrame.w, height: previewFrame.h } : undefined}
            className="max-h-[85vh] max-w-[90vw] rounded-xl border border-separator object-contain shadow-lg bg-fill/40"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}
