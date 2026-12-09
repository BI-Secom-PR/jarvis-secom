"""
Engine de comparação do Sistema de Verificação SECOM.

Fluxo:
  1. Lê o consolidado (template 29 colunas) via openpyxl
  2. Separa os arquivos em 2 grupos (pelo nome do arquivo):
       a) "comprovante" → valores de entrega (impressões, cliques, viewables)
       b) "verification" → categorias indevidas + URL por linha (adserver)
  3. Faz match fuzzy entre veículos do consolidado e resultados dos parsers
  4. Compara métricas:
       - entregue/cliques/viewables → vs comprovante
       - categorias indevidas       → vs verification
  5. Escreve devolutiva na coluna 28 (Devolutiva BI SECOM) do consolidado
  6. Salva como <nome> - Verificado.xlsx (não sobrescreve o original)

Regras de divergência:
  - Entregue: |comp − consol| / consol > 2% → flaggar
  - Cada categoria indevida: verif ≠ consol → flaggar
  - Veículo no consolidado sem comprovante E sem verification → PENDENTE
  - Arquivo sem veículo no consolidado → avisado mas não grava

Colunas do consolidado (1-indexed, template 29 colunas):
  1=Veículo  3=Tipo  4=Contratado  5=Impressões  7=Cliques  9=Views
  11=Viewables  12=Viewability
  14=Conteúdo Sensível  15–22=indevidas individuais
  28=Devolutiva BI SECOM  29=Devolutiva Agência
  "Fora da Praça" (SENSE) é indevida detectada dinamicamente pelo header,
  sem coluna fixa no template geral — ver COL_INDEVIDAS["fora_da_praca"].
"""

import importlib
import sys
import json
import unicodedata
import re
import random
from collections import defaultdict
from datetime import date
from pathlib import Path

import openpyxl
from openpyxl.styles import PatternFill
from rapidfuzz import fuzz, process

sys.path.insert(0, str(Path(__file__).parent / "parsers"))
from category_map import normaliza_categoria  # noqa: E402

# ── Registro de parsers por adserver ───────────────────────────────────────────
PARSER_MAP: dict[str, str] = {
    "00px":     "parser_00px",
    # Layout 2025 (sem colunas Data/Estado, header "Impressões"/"Views" em vez de
    # "Impressões Válidas"/"Views Válidas") já cai nas alternativas de col_index do
    # parser_00px — a entrada separada existe só para clareza operacional no dropdown.
    "00px25":   "parser_00px",
    "adforce":  "parser_adforce",
    "admotion": "parser_admotion",
    "ahead":    "parser_ahead",
    "metrike":  "parser_metrike",
    "sense":    "parser_sense",
    "dgbrasil": "parser_dgbrasil",
    "teratech": "parser_teratech",
}

# ── Constantes ─────────────────────────────────────────────────────────────────
FUZZY_THRESHOLD  = 85     # % mínimo para aceitar match de veículo
HEADER_ROW       = 8      # linha 1-indexed do cabeçalho no template (fallback)
DATA_START_ROW   = 9      # primeira linha de dados (1-indexed) (fallback)
# Seleção de URLs para a IA: uma URL entra se sozinha vale X% das impressões do
# seu grupo (veículo, categoria). Um corte absoluto de impressões cegava as
# categorias pequenas — SEEDTAG/Pornografia tem 150 URLs distintas e nenhuma
# passa de 184 impressões, e são cifras de sertanejo classificadas como
# pornografia: exatamente o falso positivo que a auditoria existe para achar.
URL_SHARE_PCT      = 2.0  # share mínimo da URL dentro do grupo (%)
URL_MAX_POR_GRUPO  = 15   # teto por grupo — seguro contra verif patológico
URL_MAX_SAMPLE     = 20000 # teto de memória/payload, não de tempo (ver lib/urlCheck.ts)

# Cores para a Devolutiva no Excel (Standard Excel Theme: Green/Red/Yellow/Gray)
COLOR_OK       = PatternFill(start_color="C6EFCE", end_color="C6EFCE", fill_type="solid") # Verde claro
COLOR_DIV      = PatternFill(start_color="FFC7CE", end_color="FFC7CE", fill_type="solid") # Vermelho claro
COLOR_ALERTA   = PatternFill(start_color="FFEB9C", end_color="FFEB9C", fill_type="solid") # Amarelo/Âmbar
COLOR_PENDENTE = PatternFill(start_color="D9D9D9", end_color="D9D9D9", fill_type="solid") # Cinza claro

# Mapeamento col_index(1-based) → chave interna  [template 29 colunas]
COL_VEICULO        = 1
COL_PRACA          = 2
COL_TIPO           = 3   # Objetivo de Mídia / Tipo de Compra (CPM, CPV, CPC, CPCV…)
COL_CONTRATADO     = 4
COL_IMPRESSOES     = 5
COL_CLIQUES        = 7
COL_VIEWS          = 9
COL_VIEWABLES      = 11
COL_VIEWABILITY    = 12
COL_ENTREGAS_VAL   = 13
COL_INDEVIDAS = {
    "conteudo_sensivel":  14,
    "acidente":           15,
    "violencia":          16,
    "lingua_estrangeira": 17,
    "pornografia":        18,
    "safeframe":          19,
    "app_movel":          20,
    "teste_tag":          21,
    "nao_classificado":   22,
    "drogas":             23,
    "fora_da_praca":      24,  # categoria SENSE-only, sem coluna fixa no template geral
}
COL_DEVOLUTIVA_BI      = 28
COL_DEVOLUTIVA_AGENCIA = 29
COL_URL_INFO           = 30


# ── Detecção dinâmica de colunas por header ────────────────────────────────────

def _find_header_row(ws) -> int:
    """Localiza a linha do cabeçalho do consolidado ('Veículo' + 'Impressões'/
    'Views') nas 20 primeiras linhas. O template tem 6 linhas de metadados no
    topo (header na 8), mas consolidados exportados sem elas chegam com o
    header na linha 2 — lendo a partir da 9 o engine não achava veículo nenhum
    e todos caíam em "sem entrada no consolidado"."""
    for r in range(1, 21):
        vals = {str(v).strip().lower()
                for v in (_cell_value(ws, r, c) for c in range(1, 36))
                if v is not None}
        if (vals & {"veículo", "veiculo"}) and (vals & {"impressões", "impressoes", "views"}):
            return r
    return HEADER_ROW


def _detect_consolidado_cols(ws, adserver: str | None = None) -> dict:
    """
    Lê o header (linha localizada por _find_header_row) e retorna posições reais das colunas,
    permitindo que cada adserver use seu próprio layout de consolidado.
    Fallback para os valores hardcoded quando uma coluna não é encontrada.

    CATEGORY_MAP funde sinônimos numa chave só (ex.: "Crime" e "Violência" →
    "violencia") assumindo um template com coluna única por bucket. Quando o
    template separa esse bucket em mais de uma coluna (ex.: DGBRASIL: Crime e
    Violência distintas), fundir pela chave semântica sobrescreveria uma
    coluna com a outra — por isso agrupamos primeiro e só usamos a chave
    semântica quando há exatamente 1 coluna por grupo; havendo mais de uma,
    cada coluna vira sua própria chave (slug literal do header).
    """
    header_row     = _find_header_row(ws)
    groups: dict[str, list[tuple[int, str]]] = defaultdict(list)
    devolutiva_bi  = COL_DEVOLUTIVA_BI
    url_info       = COL_URL_INFO
    col_views_start:  int | None = None
    col_views_50:     int | None = None
    col_views_100:    int | None = None
    col_viewables:    int | None = None
    col_viewability:  int | None = None
    col_cliques:      int | None = None
    col_views:        int | None = None

    for c in range(1, 36):
        raw = _cell_value(ws, header_row, c)
        if raw is None:
            continue
        text = str(raw).strip()
        tl = text.lower()

        key = normaliza_categoria(text, adserver=adserver)
        if key:
            groups[key].append((c, text))

        if "devolutiva bi" in tl or ("devolutiva" in tl and "secom" in tl):
            devolutiva_bi = c
        elif "url info" in tl:
            url_info = c
        elif tl in ("views start", "views 0%"):
            col_views_start = c
        elif tl in ("views 50%", "views50%"):
            col_views_50 = c
        elif tl in ("views 100%", "views100%"):
            col_views_100 = c
        elif tl in ("va", "viewables", "viewable impressions", "impressões viewáveis", "impressoes viewaveis"):
            col_viewables = c
        elif tl in ("va%", "viewability", "viewability%", "taxa de viewability"):
            col_viewability = c
        elif tl in ("cliques", "clicks", "cliques únicos", "cliques unicos"):
            col_cliques = c
        elif tl == "views":
            col_views = c

    indevidas: dict[str, int] = {}
    for key, cols in groups.items():
        if len(cols) == 1:
            indevidas[key] = cols[0][0]
        else:
            for c, text in cols:
                indevidas[_slug_categoria(text)] = c

    return {
        "header_row":      header_row,
        "indevidas":       indevidas if indevidas else dict(COL_INDEVIDAS),
        "devolutiva_bi":   devolutiva_bi,
        "url_info":        url_info,
        "col_views_start": col_views_start,
        "col_views_50":    col_views_50,
        "col_views_100":   col_views_100,
        "col_viewables":   col_viewables,
        "col_viewability": col_viewability,
        "col_cliques":     col_cliques,
        "col_views":       col_views,
    }


# ── Normalização de nomes ───────────────────────────────────────────────────────
_REMOVE_SUFFIXES = re.compile(
    r"\b(s\.?a\.?|ltda\.?|eireli|me|epp|s\/a|sa)\b", re.IGNORECASE
)
_REMOVE_PUNCT = re.compile(r"[^\w\s]")
_EXTRA_SPACES = re.compile(r"\s+")


# chave sem coluna própria no consolidado → coluna combinada que a engloba
_FOLD_SE_SEM_COLUNA = {
    "acidente":   "violencia",
    "crime":      "violencia",
    "pornografia": "conteudo_sensivel",
}


def _slug_categoria(text: str) -> str:
    """Slug determinístico do texto cru da categoria, sem passar pelo CATEGORY_MAP —
    usado só quando o consolidado separa em colunas distintas um bucket que o
    mapa semântico normalmente funde (ver _detect_consolidado_cols)."""
    nfkd = unicodedata.normalize("NFKD", str(text))
    ascii_str = nfkd.encode("ascii", "ignore").decode("ascii").lower().strip()
    return re.sub(r"[^a-z0-9]+", "_", ascii_str).strip("_")


def _normalize(name: str) -> str:
    """Uppercase, sem acentos, sem pontuação, sem sufixos empresariais."""
    if not name:
        return ""
    # Remove acentos
    nfkd = unicodedata.normalize("NFKD", str(name))
    ascii_str = nfkd.encode("ascii", "ignore").decode("ascii")
    # Uppercase
    s = ascii_str.upper()
    # Remove sufixos
    s = _REMOVE_SUFFIXES.sub(" ", s)
    # Remove pontuação (mantém espaços)
    s = _REMOVE_PUNCT.sub(" ", s)
    # Normaliza espaços
    return _EXTRA_SPACES.sub(" ", s).strip()


# ── Leitura do consolidado ──────────────────────────────────────────────────────
def _cell_value(ws, row: int, col: int):
    """Lê valor de célula resolvendo fórmulas pelo último resultado cacheado pelo
    Excel (ws._valores_cache, workbook irmão aberto com data_only=True — ver
    verificar()). Sem cache, fórmula → None."""
    cell = ws.cell(row=row, column=col)
    val = cell.value
    if isinstance(val, str) and val.startswith("="):
        ws_vals = getattr(ws, "_valores_cache", None)
        return ws_vals.cell(row=row, column=col).value if ws_vals is not None else None
    return val


def _to_int_safe(v) -> int:
    if v is None:
        return 0
    try:
        return int(float(str(v).replace(",", ".")))
    except (ValueError, TypeError):
        return 0


def _to_float_safe(v) -> float | None:
    if v is None:
        return None
    try:
        return float(str(v).replace(",", ".").replace("%", "").strip())
    except (ValueError, TypeError):
        return None


def _read_consolidado(ws, adserver: str | None = None) -> tuple[list[dict], int]:
    """
    Lê todas as linhas de dados do consolidado.
    Retorna (lista de dicts com métricas por veículo, coluna da devolutiva BI).
    Detecta posições de colunas dinamicamente pelo header — suporta layouts
    adserver-específicos sem branches por adserver.
    """
    detected = _detect_consolidado_cols(ws, adserver=adserver)
    col_indevidas    = detected["indevidas"]
    col_dev_bi       = detected["devolutiva_bi"]
    col_vs           = detected["col_views_start"]
    col_v50          = detected["col_views_50"]
    col_v100         = detected["col_views_100"]
    col_va           = detected["col_viewables"]   or COL_VIEWABLES
    col_va_pct       = detected["col_viewability"] or COL_VIEWABILITY
    col_cliques      = detected["col_cliques"]     or COL_CLIQUES
    col_views        = detected["col_views"]       or COL_VIEWS

    rows = []
    for row_idx in range(detected["header_row"] + 1, ws.max_row + 1):
        veiculo = _cell_value(ws, row_idx, COL_VEICULO)
        if not veiculo or not str(veiculo).strip():
            continue
        # Linhas de rodapé/observação (ex.: "*OBS: ...") preenchem só a col. Veículo
        # com texto livre — sem Contratado nem Impressões, não é um veículo real.
        if (_cell_value(ws, row_idx, COL_CONTRATADO) is None
                and _cell_value(ws, row_idx, COL_IMPRESSOES) is None):
            continue

        entregue = _to_int_safe(_cell_value(ws, row_idx, COL_IMPRESSOES))
        views    = _to_int_safe(_cell_value(ws, row_idx, col_views))

        indevidas = {
            cat: _to_int_safe(_cell_value(ws, row_idx, col))
            for cat, col in col_indevidas.items()
        }

        # Normaliza viewability do consolidado: Excel armazena como decimal (0.7166 = 71.66%)
        va_raw = _to_float_safe(_cell_value(ws, row_idx, col_va_pct))
        if va_raw is not None:
            viewability_val = round(va_raw * 100, 2) if va_raw <= 1.0 else round(va_raw, 2)
        else:
            viewability_val = None

        tipo_raw = _cell_value(ws, row_idx, COL_TIPO)
        tipo_compra = str(tipo_raw).strip().upper() if tipo_raw else ""

        rows.append({
            "row_idx":       row_idx,
            "veiculo":       str(veiculo).strip(),
            "tipo_compra":   tipo_compra,
            "contratado":    _to_int_safe(_cell_value(ws, row_idx, COL_CONTRATADO)),
            "entregue":      entregue,
            "views":         views,
            "views_start":   _to_int_safe(_cell_value(ws, row_idx, col_vs))   if col_vs  else None,
            "views_50":      _to_int_safe(_cell_value(ws, row_idx, col_v50))  if col_v50 else None,
            "views_100":     _to_int_safe(_cell_value(ws, row_idx, col_v100)) if col_v100 else None,
            "cliques":       _to_int_safe(_cell_value(ws, row_idx, col_cliques)),
            "viewables":     _to_int_safe(_cell_value(ws, row_idx, col_va)),
            "viewability":   viewability_val,
            "indevidas":     indevidas,
        })

    return rows, col_dev_bi


def _add_optional(a: int | None, b: int | None) -> int | None:
    """Soma dois valores opcionais; retorna None somente se ambos forem None."""
    if a is None and b is None:
        return None
    return (a or 0) + (b or 0)


def _fuzzy_match(consol_norm: str, name_list: list[str], norm_dict: dict) -> tuple[dict | None, int]:
    """Retorna (result_dict, score) do melhor match fuzzy, ou (None, 0) se abaixo do threshold."""
    if not name_list:
        return None, 0
    # Match exato tem prioridade absoluta — evita que "UOL" e "UOL VAST" se confundam,
    # já que token_set_ratio trata subconjuntos de tokens como 100%.
    if consol_norm in norm_dict:
        return norm_dict[consol_norm], 100
    best = process.extractOne(
        consol_norm, name_list,
        scorer=fuzz.token_set_ratio,
        score_cutoff=FUZZY_THRESHOLD,
    )
    if best:
        return norm_dict[best[0]], best[1]
    return None, 0


def _merge_by_veiculo(results: list[dict]) -> dict[str, dict]:
    """
    Agrupa e soma resultados de múltiplos arquivos do mesmo veículo.
    Retorna dict: {nome_normalizado: dict_merged}
    """
    merged: dict[str, dict] = {}
    for r in results:
        key = _normalize(r["veiculo"])
        if key not in merged:
            merged[key] = dict(r)
            merged[key]["indevidas"]         = dict(r.get("indevidas", {}))
            merged[key]["indevidas_cpv"]     = dict(r.get("indevidas_cpv", {}))
            merged[key]["indevidas_cpm"]     = dict(r.get("indevidas_cpm", {}))
            merged[key]["indevidas_sem_url"] = dict(r.get("indevidas_sem_url", {}))
        else:
            m = merged[key]
            m["entregue"]    = (m.get("entregue") or 0) + (r.get("entregue") or 0)
            # entregue_total/views entram na soma como o resto: o verification de um
            # mesmo veículo vem partido em vários arquivos (00px "Part 1/2/3") e sem
            # isso a DIF comparava o comprovante inteiro contra um pedaço só.
            for k in ("entregue_total", "views", "cliques", "viewables",
                      "views_start", "views_50", "views_100"):
                m[k] = _add_optional(m.get(k), r.get(k))
            for cat, val in r.get("indevidas", {}).items():
                m["indevidas"][cat] = m["indevidas"].get(cat, 0) + val
            for cat, val in r.get("indevidas_cpv", {}).items():
                m["indevidas_cpv"][cat] = m["indevidas_cpv"].get(cat, 0) + val
            for cat, val in r.get("indevidas_cpm", {}).items():
                m["indevidas_cpm"][cat] = m["indevidas_cpm"].get(cat, 0) + val
            for cat, val in r.get("indevidas_sem_url", {}).items():
                m["indevidas_sem_url"][cat] = m["indevidas_sem_url"].get(cat, 0) + val
    return merged


def _build_tipo_override(raw_rows: list[dict]) -> dict[tuple, dict]:
    """
    Agrupa raw_rows por (veiculo_norm, tipo_compra) e devolve, só para veículos
    com 2+ tipos distintos entre suas linhas, o merge de cada subconjunto —
    reconstrói comp_norm/verif_norm por objetivo de mídia quando um veículo tem
    mais de uma linha no consolidado (ex.: uma CPM e outra CPV) que a fusão por
    veículo normal (_merge_by_veiculo) já blendou num total único.
    """
    by_tipo: dict[tuple, list[dict]] = defaultdict(list)
    tipos_by_vk: dict[str, set[str]] = defaultdict(set)
    for r in raw_rows:
        vk = _normalize(r["veiculo"])
        tipo = r.get("tipo_compra") or ""
        if tipo:
            by_tipo[(vk, tipo)].append(r)
            tipos_by_vk[vk].add(tipo)

    override: dict[tuple, dict] = {}
    for vk, tipos in tipos_by_vk.items():
        if len(tipos) < 2:
            continue
        for tipo in tipos:
            override[(vk, tipo)] = _merge_by_veiculo(by_tipo[(vk, tipo)])[vk]
    return override


# ── Comparação de métricas ──────────────────────────────────────────────────────
def _fmt_num(n: int | float) -> str:
    return f"{int(n):,}".replace(",", ".")


def _compare(
    consol_row: dict,
    comp_result: dict | None,
    verif_result: dict | None,
    verif_result_dif: dict | None = None,
    *,
    adserver: str | None = None,
) -> tuple[str, list[str]]:
    """
    Compara métricas de uma linha do consolidado com comprovante e verification.
    Retorna todas as linhas de devolutiva (OK e DIV) para rastreabilidade completa.

    Retorna: (status, linhas_devolutiva)
    status: "OK" | "DIVERGENCIA"
    """
    tem_divergencia = False
    linhas: list[str] = []

    # ── Campos do comprovante ─────────────────────────────────────────────────
    if comp_result is not None:
        # Usar breakdown granular (views_start/50/100) quando o consolidado tiver essas colunas;
        # caso contrário, cair de volta no campo legado "views".
        _VIEW_BREAKDOWN = ("views_start", "views_50", "views_100")
        has_breakdown = any(consol_row.get(k) for k in _VIEW_BREAKDOWN)
        campos_views = (
            [k for k in _VIEW_BREAKDOWN if consol_row.get(k) or comp_result.get(k)]
            if has_breakdown else ["views"]
        )

        for campo in ("entregue", "cliques", *campos_views, "viewables"):
            comp_val   = comp_result.get(campo) or 0
            consol_val = consol_row.get(campo)  or 0
            if comp_val == 0:
                continue  # sem dado no comprovante — não gera falso DIV
            if comp_val != consol_val:
                linhas.append(
                    f"DIV {campo}: comprovante {_fmt_num(comp_val)} / "
                    f"consolidado {_fmt_num(consol_val)}"
                )
                tem_divergencia = True
            else:
                linhas.append(f"OK {campo}: {_fmt_num(comp_val)}")

        comp_va   = comp_result.get("viewability")
        consol_va = consol_row.get("viewability")
        if comp_va is not None:
            # VA% é razão viewables/impressões — quando os dois lados têm viewables,
            # esse par já foi comparado acima e o DIV de VA% só repete o ruído
            # (comprovantes arredondam o "VA (IAB)" e às vezes usam outra base).
            # Fica como checagem própria só quando falta o numerador de um dos lados.
            va_redundante = bool(comp_result.get("viewables") and consol_row.get("viewables"))
            if consol_va is not None and not va_redundante and abs(comp_va - consol_va) > 0.5:
                linhas.append(
                    f"DIV viewability: comprovante {comp_va:.2f}% / "
                    f"consolidado {consol_va:.2f}%"
                )
                tem_divergencia = True
            else:
                ref = f"{consol_va:.2f}%" if consol_va is not None else "—"
                linhas.append(f"OK viewability: {comp_va:.2f}% (consolidado {ref})")
    else:
        linhas.append("? comprovante: veiculo nao localizado")

    # ── Indevidas ──────────────────────────────────────────────────────────────
    consol_indev = consol_row.get("indevidas", {})

    if verif_result is not None:
        # Para campanhas CPV, indevidas = coluna cpv (views); demais usam total combinado.
        tipo_compra = consol_row.get("tipo_compra", "")
        if tipo_compra == "CPV" and verif_result.get("indevidas_cpv"):
            verif_indev_raw = verif_result.get("indevidas_cpv", {})
        elif tipo_compra == "CPM" and verif_result.get("indevidas_cpm"):
            verif_indev_raw = verif_result.get("indevidas_cpm", {})
        else:
            verif_indev_raw = verif_result.get("indevidas", {})
        verif_indev: dict[str, int] = {}
        verif_extras: dict[str, int] = {}
        for raw_cat, count in verif_indev_raw.items():
            # Match literal primeiro: se o consolidado já reserva uma coluna própria
            # pro texto exato dessa categoria (caso de split, ver _detect_consolidado_cols),
            # usa ela em vez de cair na fusão semântica do CATEGORY_MAP.
            lit_key = _slug_categoria(raw_cat)
            cat_key = lit_key if lit_key in consol_indev else normaliza_categoria(raw_cat, adserver=adserver)
            # Consolidado com coluna combinada (ex.: 00PX 2026 "Acidentes, Violência,
            # Crime"): categoria sem coluna própria soma na que a engloba.
            if cat_key and cat_key not in consol_indev and _FOLD_SE_SEM_COLUNA.get(cat_key) in consol_indev:
                cat_key = _FOLD_SE_SEM_COLUNA[cat_key]
            if cat_key:
                verif_indev[cat_key] = verif_indev.get(cat_key, 0) + count
            else:
                verif_extras[raw_cat] = verif_extras.get(raw_cat, 0) + count

        indev_linhas: list[str] = []
        alguma_indevida_com_dado = False

        for cat, consol_val in consol_indev.items():
            comp_val = verif_indev.get(cat, 0)
            if comp_val == 0 and consol_val == 0:
                continue
            alguma_indevida_com_dado = True
            if comp_val != consol_val:
                indev_linhas.append(
                    f"DIV {cat}: verif. {_fmt_num(comp_val)} / "
                    f"consolidado {_fmt_num(consol_val)}"
                )
                tem_divergencia = True
            else:
                indev_linhas.append(f"OK {cat}: {_fmt_num(consol_val)}")

        if not alguma_indevida_com_dado:
            indev_linhas.append("OK indevidas: todas zeradas")

        linhas.extend(indev_linhas)

        # Alerta safeframe: se > 10% do total de impressões do consolidado
        safeframe_verif = verif_indev.get("safeframe", 0)
        entregue_consol = consol_row.get("entregue", 0)
        if safeframe_verif > 0 and entregue_consol > 0:
            pct_sf = safeframe_verif / entregue_consol * 100
            if pct_sf > 10:
                linhas.append(
                    f"ALERTA safeframe: {_fmt_num(safeframe_verif)} imp "
                    f"({pct_sf:.1f}% do total) — alto índice, verificar rastreamento"
                )

        # Alerta Domínio Identificado (DGBRASIL): o domínio da entrega foi identificado,
        # mas não a página exata (brand safety fica sem garantia). Alerta se a categoria tem >= 5% das impressões do veículo.
        dom_verif = verif_indev.get("dominio_identificado", 0)
        if dom_verif > 0 and entregue_consol > 0:
            pct_dom = dom_verif / entregue_consol * 100
            if pct_dom >= 5:
                linhas.append(
                    f"ALERTA dominio_identificado: {_fmt_num(dom_verif)} imp "
                    f"({pct_dom:.1f}% do total) — acima de 5%, página da entrega não identificada"
                )

        # Alerta safeframe sem URL: impressões em safeframe sem URL identificada
        # (não auditáveis por brand safety — não há página para inspecionar).
        sf_sem_url = 0
        for raw_cat, count in verif_result.get("indevidas_sem_url", {}).items():
            if normaliza_categoria(raw_cat, adserver=adserver) == "safeframe":
                sf_sem_url += count
        if sf_sem_url > 0:
            linhas.append(
                f"ALERTA safeframe sem URL: {_fmt_num(sf_sem_url)} imp sem URL identificada"
            )
    else:
        linhas.append("? indevidas: sem arquivo de verification")

    # ── Resumo de performance do consolidado (sempre exibido) ──────────────────
    impressoes_c = consol_row.get("entregue", 0)
    cliques_c    = consol_row.get("cliques", 0)
    views_c      = consol_row.get("views", 0)
    viewables_c  = consol_row.get("viewables", 0)
    va_c         = consol_row.get("viewability")

    # Campos já reportados pela comparação com comprovante (evita duplicação)
    reported = {ln.split(" ")[1].rstrip(":") for ln in linhas if " " in ln}

    if "entregue" not in reported and impressoes_c:
        linhas.append(f"OK impressoes: {_fmt_num(impressoes_c)}")
    if "cliques" not in reported and cliques_c:
        linhas.append(f"OK cliques: {_fmt_num(cliques_c)}")
    if impressoes_c and cliques_c:
        linhas.append(f"OK CTR: {cliques_c / impressoes_c * 100:.2f}%")
    for _vf in ("views_start", "views_50", "views_100"):
        _vv = consol_row.get(_vf) or 0
        if _vf not in reported and _vv:
            linhas.append(f"OK {_vf}: {_fmt_num(_vv)}")
    if "views" not in reported and views_c and not any(consol_row.get(k) for k in ("views_start", "views_50", "views_100")):
        linhas.append(f"OK views: {_fmt_num(views_c)}")
    if impressoes_c and views_c:
        linhas.append(f"OK VTR: {views_c / impressoes_c * 100:.2f}%")
    if "viewables" not in reported and viewables_c:
        linhas.append(f"OK VA: {_fmt_num(viewables_c)}")
    if "viewability" not in reported and va_c is not None:
        linhas.append(f"OK VA%: {va_c:.2f}%")

    if not linhas:
        return "OK", ["OK — sem dados para comparar"]

    # ── Delta (comp/consol) vs verification (sempre ao final) ──────────────────
    # Usa verif_result_dif (sem filtro de praça) quando disponível, pois a DIF
    # deve comparar com o total do verification, não com o subconjunto filtrado.
    verif_for_dif = verif_result_dif or verif_result
    if verif_for_dif is not None:
        base_imp    = (comp_result.get("entregue") if comp_result is not None else consol_row.get("entregue")) or 0
        verif_imp   = verif_for_dif.get("entregue_total") or verif_for_dif.get("entregue") or 0
        base_views  = (comp_result.get("views") if comp_result is not None else consol_row.get("views")) or 0
        # Alguns verifs reportam contagem equivalente em "entregue".
        verif_views = (verif_for_dif.get("views") or verif_imp or 0)
        base_label  = "comp" if comp_result is not None else "consol"

        # Regra: se houver views no consolidado, o DIF principal deve usar views.
        if consol_row.get("views"):
            if base_views and verif_views:
                delta = base_views - verif_views
                pct   = delta / base_views * 100
                linhas.append(
                    f"DIF views: {base_label} {_fmt_num(base_views)} / "
                    f"verif {_fmt_num(verif_views)} = {_fmt_num(delta)} ({pct:+.1f}%)"
                )
        else:
            if base_imp and verif_imp:
                delta = base_imp - verif_imp
                pct   = delta / base_imp * 100
                linhas.append(
                    f"DIF impressoes: {base_label} {_fmt_num(base_imp)} / "
                    f"verif {_fmt_num(verif_imp)} = {_fmt_num(delta)} ({pct:+.1f}%)"
                )
            if base_views and verif_views:
                delta = base_views - verif_views
                pct   = delta / base_views * 100
                linhas.append(
                    f"DIF views: {base_label} {_fmt_num(base_views)} / "
                    f"verif {_fmt_num(verif_views)} = {_fmt_num(delta)} ({pct:+.1f}%)"
                )

    return ("DIVERGENCIA" if tem_divergencia else "OK"), linhas


# ── Engine principal ────────────────────────────────────────────────────────────
def verificar(
    consolidado_path: str,
    adserver: str,
    comp_paths: list[str],
    verif_paths: list[str],
    data_ini: date | None = None,
    data_fim: date | None = None,
    output_path: str | None = None,
    url_share_pct: float = URL_SHARE_PCT,
    view_rules: list[dict] | None = None,
    praca: str | None = None,
) -> dict:
    """
    Verifica um consolidado contra comprovantes e arquivos de verification.

    consolidado_path — arquivo xlsx no padrão do template (29 colunas)
    adserver         — identificador do adserver (ex.: "adforce", "admotion")
    comp_paths       — arquivos de comprovante de entrega
    verif_paths      — arquivos de verification de URL (opcional)
    data_ini / data_fim — filtro de período (opcional)
    output_path      — caminho de saída; padrão: <nome> - Verificado.xlsx
    praca            — sigla do estado para filtrar verification (ex.: "SP")
    url_share_pct    — share mínimo (%) da URL no seu grupo (veículo, categoria)

    Retorna dict com:
      {
        "output":           str,
        "veiculos":         list[dict],
        "sem_comprovante":  list[str],
        "sem_consolidado":       list[str],
        "sem_consolidado_verif": list[str],
        "sem_consolidado_comp":  list[str],
        "parse_errors":     list[dict],
        "url_sample":       list[dict],
        "url_categorias":   list[str],
      }
    """
    if adserver not in PARSER_MAP:
        raise ValueError(
            f"Adserver '{adserver}' não reconhecido. "
            f"Opções: {', '.join(PARSER_MAP)}"
        )

    mod = importlib.import_module(PARSER_MAP[adserver])
    parse_comp  = mod.parse_comprovante
    parse_verif = mod.parse_verif

    parse_errors: list[dict] = []

    # ── Parsear verification files ─────────────────────────────────────────────
    verif_raw: list[dict] = []
    url_pool: list[dict] = []

    def _periodo_txt() -> str:
        if not (data_ini or data_fim):
            return ""
        ini_s = data_ini.strftime("%d/%m/%Y") if data_ini else "—"
        fim_s = data_fim.strftime("%d/%m/%Y") if data_fim else "—"
        return f" no período {ini_s}–{fim_s}"

    for vp in verif_paths:
        try:
            results = parse_verif(vp, data_ini=data_ini, data_fim=data_fim, praca=praca)
            # Só avisa quando há filtro: sem filtro, comprovante/verification
            # vazio é caso legítimo (veículo que não entregou). Com filtro, o
            # arquivo some em silêncio e cada veículo vira "nao localizado" —
            # sintoma típico do ano errado no seletor de período.
            if not results and (data_ini or data_fim or praca):
                parse_errors.append({
                    "arquivo": Path(vp).name,
                    "erro": f"nenhum veículo encontrado{_periodo_txt()} — confira o filtro de datas/praça",
                })
            veiculos_encontrados = [r["veiculo"] for r in results]
            print(
                f"[verif] {Path(vp).name}: {len(results)} veículos"
                f" → {veiculos_encontrados}"
                f" | filtro: {data_ini}–{data_fim}",
                file=sys.stderr,
            )
            verif_raw.extend(results)
            for r in results:
                url_pool.extend(r.pop("url_sample", []))
        except Exception as e:
            print(f"[verif] ERRO {Path(vp).name}: {e}", file=sys.stderr)
            parse_errors.append({"arquivo": Path(vp).name, "erro": str(e)})

    # ── Parsear comprovante files ──────────────────────────────────────────────
    comp_raw: list[dict] = []

    for cp in comp_paths:
        try:
            comp_results = parse_comp(cp, data_ini=data_ini, data_fim=data_fim)
            if not comp_results and (data_ini or data_fim):
                parse_errors.append({
                    "arquivo": Path(cp).name,
                    "erro": f"nenhum veículo encontrado{_periodo_txt()} — confira o filtro de datas",
                })
            comp_raw.extend(comp_results)
        except Exception as e:
            parse_errors.append({"arquivo": Path(cp).name, "erro": str(e)})

    # app_movel e teste_tag são técnicas e ficam fora do pool de IA.
    # safeframe é mantido: uma URL classificada como safeframe pode estar errada
    # e a IA pode identificar a categoria correta (ex.: conteúdo sensível).
    url_pool = [
        item for item in url_pool
        if normaliza_categoria(item.get("categoria", "")) not in ("app_movel", "teste_tag")
    ]

    # ── Agrupa URLs duplicadas por (url, categoria, veiculo) somando impressões ──
    # O UrlAggregator já faz isso dentro de cada arquivo; aqui a mesma chave é
    # fundida ENTRE arquivos — um veículo espalhado em vários verifs (00PX,
    # TERATECH) só tem o alcance real da URL depois desta passagem, e o share
    # do funil precisa desse total, não do pedaço de um arquivo.
    grouped: dict[tuple[str, str, str], dict] = {}
    for item in url_pool:
        key = (item["url"], item["categoria"], item["veiculo"])
        if key in grouped:
            grouped[key]["impressoes"] = grouped[key].get("impressoes", 0) + item.get("impressoes", 0)
            for m in ("cpm", "cpv"):
                if m in item or m in grouped[key]:
                    grouped[key][m] = (grouped[key].get(m) or 0) + (item.get(m) or 0)
        else:
            grouped[key] = dict(item)
    url_pool = list(grouped.values())

    # ── Verification SEM filtro de praça p/ DIF (não deve filtrar por estado) ──
    # Quando praca is None o 1º pass já é unfiltered — reparsear dobra o tempo
    # (lotes SENSE com dezenas de MB por arquivo estouram o wall 300s na Vercel).
    if praca:
        verif_raw_unfiltered: list[dict] = []
        for vp in verif_paths:
            try:
                results = parse_verif(vp, data_ini=data_ini, data_fim=data_fim, praca=None)
                # url_sample não é usado no DIF; evita inflar memória
                for r in results:
                    r.pop("url_sample", None)
                verif_raw_unfiltered.extend(results)
            except Exception as e:
                print(f"[verif/unfiltered] ERRO {Path(vp).name}: {e}", file=sys.stderr)
    else:
        verif_raw_unfiltered = verif_raw
    verif_norm_unfiltered = _merge_by_veiculo(verif_raw_unfiltered)
    verif_names_unfiltered = list(verif_norm_unfiltered.keys())

    # ── Índices por veículo normalizado (somando múltiplos arquivos) ──────────
    verif_norm  = _merge_by_veiculo(verif_raw)
    comp_norm   = _merge_by_veiculo(comp_raw)
    verif_names = list(verif_norm.keys())
    comp_names  = list(comp_norm.keys())

    # ── Override (veiculo_norm, tipo_compra) → norm reconstruído por subconjunto ──
    # comp_norm/verif_norm blendam todas as linhas por veículo, mesmo quando 2+ linhas
    # do MESMO veículo têm tipo_compra real diferente (ex.: um CPM, outro CPV) — caso
    # real do ADFORCE (consolidado com 2 linhas para o mesmo veículo, uma por objetivo
    # de mídia, cada uma normalmente vinda de um arquivo comprovante/verif separado).
    # Só ativa quando existe colisão genuína (2+ tipos distintos); caso contrário
    # comp_norm/verif_norm já estão corretos e nada muda. Cobre tanto a comparação
    # contra o comprovante (comp_match) quanto o total do verification usado no
    # resumo DIF (verif_match/verif_match_dif) — sem isso, "DIF impressoes"/"DIF
    # views" comparava as duas linhas do consolidado contra o mesmo total blendado.
    comp_override_by_tipo   = _build_tipo_override(comp_raw)
    verif_override_by_tipo  = _build_tipo_override(verif_raw)
    verif_override_by_tipo_dif = _build_tipo_override(verif_raw_unfiltered)

    # ── Mapa de regras de visualização: (veiculo_norm, duracao | None) → criterio
    rule_map: dict[tuple, str] = {}
    for r in (view_rules or []):
        dur = int(r["secundagem"]) if r.get("secundagem") else None
        rule_map[(_normalize(r["veiculo"]), dur)] = r["criterio"]

    # ── Aplica regras de visualização: reconstrói campos de views em comp_norm ──
    # comp_raw tem entradas separadas por (veiculo, duracao); comp_norm as fundiu.
    # Para veículos com regras, zera os campos de views e reconstrói somando apenas
    # o campo correto de cada entrada por duração.
    if rule_map:
        _vf_map = {"start": "views_start", "50": "views_50", "100": "views_100"}
        _view_fields = set(_vf_map.values()) | {"views"}
        vehicles_with_rules = {vk for (vk, _) in rule_map}
        for vk in vehicles_with_rules:
            if vk in comp_norm:
                for f in _view_fields:
                    comp_norm[vk][f] = None
        for r in comp_raw:
            vk = _normalize(r["veiculo"])
            if vk not in vehicles_with_rules or vk not in comp_norm:
                continue
            dur = r.get("duracao_segundos")
            rule = rule_map.get((vk, dur)) or rule_map.get((vk, None))
            if rule is None:
                continue
            field = _vf_map[rule]
            val = r.get(field) or 0
            comp_norm[vk][field] = (comp_norm[vk].get(field) or 0) + val

    # ── Ler consolidado ───────────────────────────────────────────────────────
    wb = openpyxl.load_workbook(consolidado_path)
    ws = wb.active
    # Segundo workbook só com os resultados cacheados: o principal precisa manter as
    # fórmulas (é ele que é salvo), mas colunas como VA% do 00px são fórmula pura.
    try:
        ws._valores_cache = openpyxl.load_workbook(consolidado_path, data_only=True).active
    except Exception as e:
        print(f"[consolidado] sem cache de fórmulas: {e}", file=sys.stderr)
    try:
        consol_rows, col_devolutiva_bi = _read_consolidado(ws, adserver=adserver)

        # ── Match fuzzy veículo-a-veículo ─────────────────────────────────────
        resultado_veiculos: list[dict] = []
        matched_verif_names: set[str] = set()
        matched_comp_names:  set[str] = set()
        tipo_by_verif_norm: dict[str, set[str]] = defaultdict(set)

        for crow in consol_rows:
            consol_norm = _normalize(crow["veiculo"])

            verif_match, verif_score = _fuzzy_match(consol_norm, verif_names, verif_norm)
            comp_match,  comp_score  = _fuzzy_match(consol_norm, comp_names,  comp_norm)
            verif_match_dif, _       = _fuzzy_match(consol_norm, verif_names_unfiltered, verif_norm_unfiltered)

            crow_tipo = crow.get("tipo_compra", "")
            if comp_match is not None:
                comp_match = comp_override_by_tipo.get(
                    (_normalize(comp_match["veiculo"]), crow_tipo), comp_match)
            if verif_match is not None:
                verif_match = verif_override_by_tipo.get(
                    (_normalize(verif_match["veiculo"]), crow_tipo), verif_match)
            if verif_match_dif is not None:
                verif_match_dif = verif_override_by_tipo_dif.get(
                    (_normalize(verif_match_dif["veiculo"]), crow_tipo), verif_match_dif)

            if verif_match:
                matched_verif_names.add(_normalize(verif_match["veiculo"]))
                tipo_by_verif_norm[_normalize(verif_match["veiculo"])].add(crow_tipo)
            if comp_match:
                matched_comp_names.add(_normalize(comp_match["veiculo"]))

            if verif_match is None and comp_match is None:
                devolutiva = "PENDENTE: comprovante/verification nao localizado"
                status = "PENDENTE"
                match_name = None
                score = 0
            else:
                status, linhas = _compare(crow, comp_match, verif_match, verif_match_dif, adserver=adserver)
                devolutiva = "\n".join(linhas)
                match_name = (verif_match or comp_match or {}).get("veiculo")
                score = verif_score or comp_score

            resultado_veiculos.append({
                "veiculo":        crow["veiculo"],
                "status":         status,
                "devolutiva":     devolutiva,
                "match":          match_name,
                "score":          score,
                "formato":        (verif_match or {}).get("formato_detectado"),
                "entregue_consol": crow["entregue"],
            })

            cell = ws.cell(row=crow["row_idx"], column=col_devolutiva_bi)
            cell.value = devolutiva

            # Aplica cor de fundo baseada no status/conteúdo da devolutiva
            if status == "DIVERGENCIA":
                cell.fill = COLOR_DIV
            elif "ALERTA" in devolutiva:
                cell.fill = COLOR_ALERTA
            elif status == "PENDENTE":
                cell.fill = COLOR_PENDENTE
            else:
                cell.fill = COLOR_OK

        # ── Veículos sem entrada no consolidado ──────────────────────────────
        sem_consolidado_verif: list[str] = []
        sem_consolidado_comp: list[str] = []
        seen: set[str] = set()
        for norm, r in verif_norm.items():
            if norm not in matched_verif_names:
                name = r["veiculo"]
                if name not in seen:
                    sem_consolidado_verif.append(name)
                    seen.add(name)
        for norm, r in comp_norm.items():
            if norm not in matched_comp_names:
                name = r["veiculo"]
                if name not in seen:
                    sem_consolidado_comp.append(name)
                    seen.add(name)

        # ── Salvar arquivo verificado ─────────────────────────────────────────
        if output_path is None:
            p = Path(consolidado_path)
            output_path = str(p.parent / (p.stem + " - Verificado" + p.suffix))

        wb.save(output_path)
    finally:
        wb.close()

    # ── Amostra de URLs: apenas veículos presentes no consolidado ─────────────
    # URLs de veículos sem entrada no consolidado não são verificadas pela IA.
    # Amostragem: pct% por categoria (0 = todas). Parsers devolvem o pool
    # completo (reservoir); a amostragem é feita aqui, após o match fuzzy.
    url_pool = [
        item for item in url_pool
        if _normalize(item.get("veiculo", "")) in matched_verif_names
    ]

    # ── Filtro por Objetivo de Mídia do consolidado ───────────────────────────
    # CPM → só URLs com métrica cpm > 0; CPV → só URLs com cpv > 0. Aplica-se
    # apenas quando o verification file traz métricas por URL (ex.: ADFORCE);
    # parsers sem essas colunas não emitem as chaves e passam direto.
    # Quando um veículo tem 2+ tipos distintos no consolidado (ex.: uma linha CPM
    # e outra CPV), não dá para atribuir uma URL do pool flat a uma linha
    # específica — filtrar por um único objetivo derrubaria URLs legítimas do
    # outro. Nesse caso o filtro é desativado para o veículo (passa tudo).
    def _passa_objetivo(item: dict) -> bool:
        tipos = tipo_by_verif_norm.get(_normalize(item.get("veiculo", "")), set())
        if len(tipos) != 1:
            return True
        tipo = next(iter(tipos))
        if tipo == "CPM" and "cpm" in item:
            return (item.get("cpm") or 0) > 0
        if tipo == "CPV" and "cpv" in item:
            return (item.get("cpv") or 0) > 0
        return True

    url_pool = [item for item in url_pool if _passa_objetivo(item)]

    # Para CPM/CPV, o volume relevante da URL é a métrica do objetivo — não o
    # total combinado (que somaria cliques/views de outros objetivos).
    for item in url_pool:
        tipos = tipo_by_verif_norm.get(_normalize(item.get("veiculo", "")), set())
        if len(tipos) != 1:
            continue
        tipo = next(iter(tipos))
        if tipo == "CPM" and "cpm" in item:
            item["impressoes"] = item.get("cpm") or 0
        elif tipo == "CPV" and "cpv" in item:
            item["impressoes"] = item.get("cpv") or 0
    # Seleção por share: uma URL vai para a IA se sozinha representa
    # url_share_pct% das impressões do seu grupo (veículo, categoria). Agrupar
    # por veículo — e não só por categoria, como antes — impede que um veículo
    # dominante ocupe a cota inteira e deixe os pequenos sem nenhuma auditoria.
    if url_pool:
        by_group: dict[tuple[str, str], list] = defaultdict(list)
        for item in url_pool:
            by_group[(item.get("veiculo", ""), item.get("categoria", ""))].append(item)

        url_sample: list[dict] = []
        for items in by_group.values():
            items.sort(key=lambda i: i.get("impressoes") or 0, reverse=True)
            total = sum(i.get("impressoes") or 0 for i in items)
            limite = total * url_share_pct / 100
            sel = [i for i in items if (i.get("impressoes") or 0) >= limite][:URL_MAX_POR_GRUPO]
            # Grupo sem nenhuma URL acima do corte ainda rende a de maior alcance:
            # é o único sinal que sobra num grupo totalmente pulverizado.
            url_sample.extend(sel or items[:1])

        url_sample.sort(key=lambda i: i.get("impressoes") or 0, reverse=True)
        url_sample = url_sample[:URL_MAX_SAMPLE]
    else:
        url_sample = []

    return {
        "output":           output_path,
        "veiculos":         resultado_veiculos,
        "sem_comprovante":  [r["veiculo"] for r in resultado_veiculos if r["status"] == "PENDENTE"],
        "sem_consolidado":       sem_consolidado_verif + sem_consolidado_comp,
        "sem_consolidado_verif": sem_consolidado_verif,
        "sem_consolidado_comp":  sem_consolidado_comp,
        "parse_errors":     parse_errors,
        "url_sample":       url_sample,
        "url_categorias":   sorted({item["categoria"] for item in url_pool}),
    }


# ── CLI ─────────────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    import argparse

    ap = argparse.ArgumentParser(description="Engine de verificação de consolidados SECOM")
    ap.add_argument("consolidado",  help="Consolidado .xlsx (template 29 colunas)")
    ap.add_argument("--adserver", required=True,
                    choices=list(PARSER_MAP.keys()),
                    help="Adserver dos arquivos (ex.: adforce, admotion)")
    ap.add_argument("--comp", nargs="+", default=[],
                    metavar="ARQUIVO", help="Arquivo(s) de comprovante de entrega")
    ap.add_argument("--verif", nargs="*", default=[],
                    metavar="ARQUIVO", help="Arquivo(s) de verification de URL (opcional)")
    ap.add_argument("--ini", default=None, metavar="DD/MM/YYYY")
    ap.add_argument("--fim", default=None, metavar="DD/MM/YYYY")
    ap.add_argument("--output", default=None, metavar="PATH",
                    help="Caminho de saída (padrão: <consolidado> - Verificado.xlsx)")
    ap.add_argument("--url-share-pct", type=float, default=URL_SHARE_PCT, metavar="PCT",
                    help="Share mínimo (%%) da URL nas impressões do seu grupo (veículo, categoria)")
    ap.add_argument("--view-rules", default=None,
                    help="JSON array de regras de visualização por veículo")
    ap.add_argument("--praca", default=None, metavar="UF",
                    help="Sigla do estado para filtrar verification (ex.: SP)")
    args = ap.parse_args()

    from parser_utils import cli_date  # noqa: E402

    try:
        resultado = verificar(
            args.consolidado,
            args.adserver,
            args.comp,
            args.verif or [],
            data_ini=cli_date(args.ini),
            data_fim=cli_date(args.fim),
            output_path=args.output,
            url_share_pct=args.url_share_pct,
            view_rules=json.loads(args.view_rules) if args.view_rules else None,
            praca=args.praca,
        )
        # Resumo legível → stderr (não polui o JSON que o Node.js consome)
        print(f"\nArquivo gerado: {resultado['output']}", file=sys.stderr)
        print(f"\n{'VEÍCULO':<35} {'STATUS':<12} {'MATCH':<35} {'SCORE':>5}", file=sys.stderr)
        print("-" * 90, file=sys.stderr)
        for v in resultado["veiculos"]:
            print(f"{v['veiculo']:<35} {v['status']:<12} {str(v.get('match') or ''):<35} {v.get('score',0):>5.0f}", file=sys.stderr)
        if resultado["sem_consolidado_verif"]:
            print(f"\nVerification sem consolidado ({len(resultado['sem_consolidado_verif'])}):", file=sys.stderr)
            for n in resultado["sem_consolidado_verif"]:
                print(f"  • {n}", file=sys.stderr)
        if resultado["sem_consolidado_comp"]:
            print(f"\nComprovante sem consolidado ({len(resultado['sem_consolidado_comp'])}):", file=sys.stderr)
            for n in resultado["sem_consolidado_comp"]:
                print(f"  - {n}", file=sys.stderr)
        if resultado["parse_errors"]:
            print(f"\nErros de parse ({len(resultado['parse_errors'])}):", file=sys.stderr)
            for e in resultado["parse_errors"]:
                print(f"  - {e['arquivo']}: {e['erro']}", file=sys.stderr)
        # JSON puro → stdout (consumido pelo Node.js)
        print(json.dumps(resultado, ensure_ascii=False, default=str))
    except Exception as e:
        print(json.dumps({"erro": str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
