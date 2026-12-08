#!/usr/bin/env python3
"""Build a review-ready social post bundle from live RiskModels data.

The kit is intentionally deterministic. It fetches return decompositions through
``riskmodels-py``, identifies the strongest factual angle, renders a 1200x675
comparison chart, and writes X/LinkedIn copy plus an evidence JSON. It never
publishes to a social account.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict, dataclass
from pathlib import Path

import matplotlib.pyplot as plt
import matplotlib.ticker as mticker
import numpy as np
import pandas as pd
from matplotlib.lines import Line2D
from riskmodels import APIError, RiskModelsClient
from riskmodels.snapshots._palette import BRAND_NAVY, GROSS_TOTAL, LAYER_COLORS

TOP_UP_FALLBACK = "https://riskmodels.app/get-key"
DEFAULT_TICKERS = ("NVDA", "AMD", "AVGO", "INTC", "PLTR", "MSFT", "GOOGL", "AMZN", "META")

INK = "#1a1a2e"
MUTED = "#64748b"
GRID = "#e2e8f0"
FACTOR = LAYER_COLORS["sector"]
RESIDUAL = LAYER_COLORS["residual"]
TOTAL = GROSS_TOTAL


@dataclass(frozen=True)
class StockResult:
    ticker: str
    total: float
    factor: float
    residual: float
    driver: str


@dataclass(frozen=True)
class SocialAnalysis:
    label: str
    window_start: str
    window_end: str
    window_sessions: int
    history_start: str
    history_end: str
    comparison_windows: int
    basket_return: float
    rank_worst: int
    worst_tail_pct: float
    rows: tuple[StockResult, ...]


def signed(value: float) -> str:
    return f"{value:+.1f}%"


def compound_pct(series: pd.Series) -> float:
    values = pd.to_numeric(series, errors="coerce").fillna(0.0)
    return float(((1.0 + values).prod() - 1.0) * 100.0)


def classify_driver(factor: float, residual: float, *, dominance: float = 1.25) -> str:
    factor_abs, residual_abs = abs(factor), abs(residual)
    if factor_abs >= residual_abs * dominance:
        return "factor-led"
    if residual_abs >= factor_abs * dominance:
        return "residual-led"
    return "mixed"


def top_up_url(error: APIError) -> str:
    body = error.body
    if isinstance(body, dict):
        direct = body.get("top_up_url")
        if isinstance(direct, str) and direct.startswith("https://"):
            return direct
        agent = body.get("_agent")
        if isinstance(agent, dict):
            nested = agent.get("top_up_url")
            if isinstance(nested, str) and nested.startswith("https://"):
                return nested
    return TOP_UP_FALLBACK


def _prepare_frame(frame: pd.DataFrame) -> pd.DataFrame:
    required = {"date", "returns_gross", "l3_combined_factor_return"}
    missing = required - set(frame.columns)
    if missing:
        raise ValueError(f"ticker history is missing {sorted(missing)}")
    out = frame.copy()
    out["date"] = pd.to_datetime(out["date"])
    return out.sort_values("date").drop_duplicates("date", keep="last").set_index("date")


def analyze_frames(
    frames: dict[str, pd.DataFrame],
    *,
    label: str,
    window_sessions: int,
) -> SocialAnalysis:
    """Analyze a common trailing window and rank it in the full common history."""
    if len(frames) < 2:
        raise ValueError("use at least two tickers for a comparison post")
    prepared = {ticker.upper(): _prepare_frame(frame) for ticker, frame in frames.items()}
    dates = pd.DatetimeIndex(
        sorted(set.intersection(*(set(frame.index) for frame in prepared.values())))
    )
    if len(dates) < window_sessions * 2:
        raise ValueError(
            f"need at least {window_sessions * 2} common sessions; received {len(dates)}"
        )
    window = dates[-window_sessions:]

    gross = pd.DataFrame(
        {ticker: frame.loc[dates, "returns_gross"].astype(float) for ticker, frame in prepared.items()}
    )
    factor = pd.DataFrame(
        {
            ticker: frame.loc[dates, "l3_combined_factor_return"].astype(float)
            for ticker, frame in prepared.items()
        }
    )

    rows: list[StockResult] = []
    for ticker in prepared:
        total = compound_pct(gross.loc[window, ticker])
        factor_return = compound_pct(factor.loc[window, ticker])
        residual = total - factor_return
        rows.append(
            StockResult(
                ticker=ticker,
                total=total,
                factor=factor_return,
                residual=residual,
                driver=classify_driver(factor_return, residual),
            )
        )
    rows.sort(key=lambda row: row.total)

    basket_returns: list[float] = []
    basket_daily = gross.mean(axis=1)
    for end in range(window_sessions - 1, len(dates)):
        comparison = dates[end - window_sessions + 1 : end + 1]
        basket_returns.append(compound_pct(basket_daily.loc[comparison]))
    current = basket_returns[-1]
    ordered = sorted(basket_returns)
    rank = 1 + sum(value < current - 1e-12 for value in ordered)

    return SocialAnalysis(
        label=label,
        window_start=str(window[0].date()),
        window_end=str(window[-1].date()),
        window_sessions=window_sessions,
        history_start=str(dates[0].date()),
        history_end=str(dates[-1].date()),
        comparison_windows=len(basket_returns),
        basket_return=current,
        rank_worst=rank,
        worst_tail_pct=rank / len(basket_returns) * 100.0,
        rows=tuple(rows),
    )


def _names(analysis: SocialAnalysis, driver: str, *, limit: int = 3) -> str:
    matches = [row.ticker for row in analysis.rows if row.driver == driver]
    if not matches or limit < 1:
        return ""
    shown = "/".join(matches[:limit])
    remaining = len(matches) - limit
    return f"{shown} +{remaining}" if remaining > 0 else shown


def build_x_copy(analysis: SocialAnalysis) -> str:
    """Build one factual X post and keep it below the 280-character limit."""
    start = pd.Timestamp(analysis.window_start)
    end = pd.Timestamp(analysis.window_end)
    date_range = f"{start.strftime('%b')} {start.day}-{end.strftime('%b')} {end.day}"
    worst = analysis.rows[0]
    factor_names = _names(analysis, "factor-led")
    residual_names = _names(analysis, "residual-led")
    ticker_tags = " ".join(f"${row.ticker}" for row in analysis.rows[:3])

    lines = [
        f"{analysis.label}: same tape, different drivers.",
        "",
        f"{date_range}:",
        (
            f"- Basket {signed(analysis.basket_return)}: #{analysis.rank_worst} worst of "
            f"{analysis.comparison_windows:,} {analysis.window_sessions}-session windows"
        ),
        f"- Worst: {worst.ticker} {signed(worst.total)} ({worst.driver})",
    ]
    if factor_names:
        lines.append(f"- Factor-led: {factor_names}")
    if residual_names:
        lines.append(f"- Residual-led: {residual_names}")
    lines.extend(["", f"Historical decomposition. {ticker_tags}"])
    text = "\n".join(lines)

    if len(text) > 280:
        lines[-1] = ticker_tags
        text = "\n".join(lines)
    if len(text) > 280:
        lines = [line for line in lines if not line.startswith("- Factor-led:")]
        text = "\n".join(lines)
    if len(text) > 280:
        lines = [line for line in lines if not line.startswith("- Residual-led:")]
        text = "\n".join(lines)
    if len(text) > 280:
        raise ValueError("could not fit the generated X post within 280 characters")
    return text


def build_linkedin_copy(analysis: SocialAnalysis) -> str:
    start = pd.Timestamp(analysis.window_start).strftime("%b %d, %Y")
    end = pd.Timestamp(analysis.window_end).strftime("%b %d, %Y")
    factor_names = _names(analysis, "factor-led", limit=len(analysis.rows)) or "none"
    residual_names = _names(analysis, "residual-led", limit=len(analysis.rows)) or "none"
    mixed_names = _names(analysis, "mixed", limit=len(analysis.rows)) or "none"
    rows = "\n".join(
        f"- {row.ticker}: total {signed(row.total)}, factor {signed(row.factor)}, "
        f"residual {signed(row.residual)} ({row.driver})"
        for row in analysis.rows
    )
    return (
        f"{analysis.label}: factor pressure and stock-specific performance\n\n"
        f"From {start} through {end}, the equal-weight basket returned {signed(analysis.basket_return)}. "
        f"That ranks #{analysis.rank_worst} worst among {analysis.comparison_windows:,} comparable "
        f"{analysis.window_sessions}-session windows since {analysis.history_start}.\n\n"
        f"Factor-led: {factor_names}\n"
        f"Residual-led: {residual_names}\n"
        f"Mixed: {mixed_names}\n\n"
        f"{rows}\n\n"
        "Method: factor return is the cumulative market + sector + subsector path. "
        "Residual is total return less factor return. Historical analysis; not investment advice."
    )


def render_chart(analysis: SocialAnalysis, out_path: Path) -> Path:
    fig = plt.figure(figsize=(12, 6.75), dpi=100, facecolor="white")
    accent = fig.add_axes([0.0, 0.0, 0.005, 1.0])
    accent.set_facecolor(BRAND_NAVY)
    accent.set_xticks([])
    accent.set_yticks([])
    for spine in accent.spines.values():
        spine.set_visible(False)

    ax = fig.add_axes([0.08, 0.14, 0.69, 0.69])
    notes = fig.add_axes([0.81, 0.16, 0.17, 0.62])
    notes.axis("off")
    rows = analysis.rows
    y = np.arange(len(rows), dtype=float)
    factor = np.array([row.factor for row in rows])
    residual = np.array([row.residual for row in rows])
    total = np.array([row.total for row in rows])
    ax.barh(y - 0.14, factor, height=0.22, color=FACTOR, alpha=0.92)
    ax.barh(y + 0.14, residual, height=0.22, color=RESIDUAL, alpha=0.92)
    ax.scatter(total, y, marker="D", s=42, color=TOTAL, zorder=5)
    ax.axvline(0, color=INK, lw=0.9)

    values = np.concatenate([factor, residual, total, np.array([0.0])])
    span = max(float(values.max() - values.min()), 1.0)
    low, high = float(values.min() - span * 0.11), float(values.max() + span * 0.14)
    ax.set_xlim(low, high)
    ax.xaxis.set_major_locator(mticker.MaxNLocator(nbins=7))
    ax.xaxis.set_major_formatter(mticker.FuncFormatter(lambda value, _pos: f"{value:g}%" if value else "0"))
    ax.set_yticks(y, [row.ticker for row in rows], fontsize=11, fontweight="bold", color=INK)
    ax.tick_params(axis="x", labelsize=10, colors=INK, length=0)
    ax.tick_params(axis="y", length=0, pad=7)
    ax.invert_yaxis()
    ax.grid(axis="x", color=GRID, lw=0.8)
    ax.set_axisbelow(True)
    for spine in ("top", "right", "left"):
        ax.spines[spine].set_visible(False)
    ax.spines["bottom"].set_color(MUTED)

    for yi, row in zip(y, rows, strict=True):
        ax.annotate(
            signed(row.total),
            (row.total, yi),
            xytext=(-5 if row.total < 0 else 5, 0),
            textcoords="offset points",
            ha="right" if row.total < 0 else "left",
            va="center",
            fontsize=9.5,
            fontweight="bold",
            color=TOTAL,
            bbox={"boxstyle": "round,pad=0.12", "facecolor": "white", "edgecolor": "none", "alpha": 0.88},
        )

    legend = ax.legend(
        handles=[
            Line2D([0], [0], color=FACTOR, lw=7, label="Factor = market + sector + subsector"),
            Line2D([0], [0], color=RESIDUAL, lw=7, label="Residual = stock-specific"),
            Line2D([0], [0], marker="D", color="none", markerfacecolor=TOTAL, markeredgecolor=TOTAL, markersize=6, label="Total"),
        ],
        loc="lower left",
        bbox_to_anchor=(0.0, 1.01),
        ncol=3,
        frameon=False,
        borderaxespad=0,
        fontsize=9.5,
    )
    for text in legend.get_texts():
        text.set_color(INK)
        text.set_fontweight("bold")

    fig.text(0.5, 0.965, f"{analysis.label}: Factor vs Stock-Specific Return", ha="center", va="top", fontsize=17, fontweight="bold", color=BRAND_NAVY)
    start, end = pd.Timestamp(analysis.window_start), pd.Timestamp(analysis.window_end)
    fig.text(
        0.5,
        0.922,
        f"{start.strftime('%b')} {start.day}-{end.strftime('%b')} {end.day}, {end.year} | equal-weight basket {signed(analysis.basket_return)}",
        ha="center",
        va="top",
        fontsize=10,
        color=INK,
    )

    notes.text(0.0, 0.98, "DECOMPOSITION READ", fontsize=10, fontweight="bold", color=BRAND_NAVY, va="top")
    driver_y = 0.82
    for driver, color in (("factor-led", FACTOR), ("residual-led", RESIDUAL), ("mixed", TOTAL)):
        names = _names(analysis, driver, limit=3) or "none"
        notes.text(0.0, driver_y, driver.upper(), fontsize=9, fontweight="bold", color=color, va="top")
        notes.text(0.0, driver_y - 0.07, names, fontsize=11, fontweight="bold", color=INK, va="top", wrap=True)
        driver_y -= 0.20
    history_since = pd.Timestamp(analysis.history_start).strftime("%b %Y").upper()
    notes.text(0.0, 0.17, f"HISTORY SINCE {history_since}", fontsize=8.5, fontweight="bold", color=BRAND_NAVY, va="top")
    notes.text(
        0.0,
        0.10,
        f"#{analysis.rank_worst} of {analysis.comparison_windows:,} {analysis.window_sessions}-session windows\nBottom {analysis.worst_tail_pct:.1f}% of history",
        fontsize=8.5,
        fontweight="bold",
        color=INK,
        va="top",
        linespacing=1.35,
    )
    fig.text(0.08, 0.05, f"RiskModels | GET /ticker-returns | through {end.strftime('%b')} {end.day}, {end.year}", fontsize=8.5, color=MUTED)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out_path, dpi=100, facecolor="white", metadata={"Software": None})
    plt.close(fig)
    return out_path


def write_bundle(analysis: SocialAnalysis, output_dir: Path) -> dict[str, Path]:
    output_dir.mkdir(parents=True, exist_ok=True)
    paths = {
        "chart": output_dir / "chart.png",
        "x": output_dir / "x.txt",
        "linkedin": output_dir / "linkedin.txt",
        "evidence": output_dir / "evidence.json",
    }
    render_chart(analysis, paths["chart"])
    paths["x"].write_text(build_x_copy(analysis) + "\n", encoding="utf-8")
    paths["linkedin"].write_text(build_linkedin_copy(analysis) + "\n", encoding="utf-8")
    paths["evidence"].write_text(json.dumps(asdict(analysis), indent=2) + "\n", encoding="utf-8")
    return paths


def fetch_frames(tickers: list[str], *, history_years: int) -> dict[str, pd.DataFrame]:
    frames: dict[str, pd.DataFrame] = {}
    with RiskModelsClient.from_env() as client:
        for ticker in tickers:
            frames[ticker] = client.get_ticker_returns(ticker, years=history_years, validate="warn")
    return frames


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--tickers", default=",".join(DEFAULT_TICKERS), help="comma-separated stock tickers")
    parser.add_argument("--label", default="AI stock selloff", help="short neutral label used in titles")
    parser.add_argument("--window-sessions", type=int, default=18)
    parser.add_argument("--history-years", type=int, default=10)
    parser.add_argument("--output-dir", type=Path, default=Path("social-post-bundle"))
    args = parser.parse_args(argv)
    tickers = list(dict.fromkeys(t.strip().upper() for t in args.tickers.split(",") if t.strip()))
    if not 2 <= len(tickers) <= 12:
        parser.error("--tickers must contain 2 to 12 unique names")
    if not 5 <= args.window_sessions <= 252:
        parser.error("--window-sessions must be between 5 and 252")
    if not 1 <= args.history_years <= 10:
        parser.error("--history-years must be between 1 and 10")

    try:
        frames = fetch_frames(tickers, history_years=args.history_years)
    except APIError as error:
        if error.status_code == 402:
            print("RiskModels API credits are depleted or insufficient.", file=sys.stderr)
            print(f"Top up credits: {top_up_url(error)}", file=sys.stderr)
            return 2
        raise

    analysis = analyze_frames(frames, label=args.label.strip(), window_sessions=args.window_sessions)
    paths = write_bundle(analysis, args.output_dir)
    print(f"Built review bundle in {args.output_dir.resolve()}")
    for name, path in paths.items():
        print(f"  {name:8s} {path}")
    print(f"X characters: {len(build_x_copy(analysis))}/280")
    print(f"Top up API credits anytime: {TOP_UP_FALLBACK}")
    print("Review every claim and image before posting. This command never publishes.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
