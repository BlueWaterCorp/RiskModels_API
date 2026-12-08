"""High-level RiskModels API client."""

from __future__ import annotations

import json
import logging
import os
import warnings

log = logging.getLogger(__name__)


def _warn_if_supabase_creds_missing() -> None:
    """Emit a WARN when Supabase enrichment credentials are not wired.

    The SDK's Supabase-backed methods (``get_ticker_metadata``,
    ``peer_group_from_supabase``, etc.) raise ``ValueError`` at call
    time if ``SUPABASE_URL`` + ``SUPABASE_SERVICE_ROLE_KEY`` are not
    set. Surfacing the gap at ``from_env()`` time gives developers a
    pre-production signal — without it, the error only fires deep
    into the first Supabase-touching call, which CI tests with
    mocked HTTP often miss.

    Checks both the server-style (``SUPABASE_*``) and Next.js-style
    (``NEXT_PUBLIC_SUPABASE_*``) conventions — the SDK now accepts
    either (see RiskModels_API #80). Silent only when at least one
    URL + at least one key is present.

    Closes MASTER_BACKLOG P.5.
    """
    has_url = bool(
        os.environ.get("SUPABASE_URL")
        or os.environ.get("NEXT_PUBLIC_SUPABASE_URL")
    )
    has_key = bool(
        os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
        or os.environ.get("NEXT_PUBLIC_SUPABASE_ANON_KEY")
    )
    if not (has_url and has_key):
        log.warning(
            "Supabase credentials not wired (need SUPABASE_URL + "
            "SUPABASE_SERVICE_ROLE_KEY, or the NEXT_PUBLIC_* equivalents). "
            "Supabase-backed SDK methods (get_ticker_metadata, "
            "peer_group_from_supabase) will raise ValueError at call time, "
            "and FundData enrichment will silently skip the Supabase round-trip. "
            "Set the env vars to silence this warning."
        )
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import quote

import httpx
import pandas as pd

from .alpha import AlphaLeg, alpha_legs
from .auth import StaticBearerAuth
from .capabilities import DISCOVER_SPEC, discover_markdown
from .fundamentals import (
    RfTenor,
    attach_fundamentals_metadata,
    estimate_next_earnings,
    fundamentals_json_to_dataframe,
    sensitivity_grid_json_to_dataframe,
)
from .legends import COMBINED_ERM3_MACRO_LEGEND, SHORT_MACRO_SERIES_LEGEND, SHORT_RANKINGS_LEGEND
from .lineage import RiskLineage
from .mapping import TICKER_RETURNS_COLUMN_RENAME, extract_hedge_levels
from .metadata_attach import attach_sdk_metadata
from .parsing import (
    batch_returns_long_normalize,
    build_rankings_small_cohort_warnings,
    csv_bytes_to_dataframe,
    factor_correlation_batch_item_to_row,
    factor_correlation_body_to_row,
    l3_decomposition_json_to_dataframe,
    lstar_json_to_dataframe,
    parquet_bytes_to_dataframe,
    rankings_grid_headline,
    rankings_grid_to_dataframe,
    rankings_leaderboard_headline,
    rankings_top_to_dataframe,
    ticker_returns_json_to_dataframe,
)
from .portfolio_math import (
    PositionsInput,
    analyze_batch_to_portfolio,
    metrics_body_to_row,
    positions_to_weights,
)
from .pair_trade import PairTradeNeutralization
from .ticker_resolve import resolve_ticker
from .transport import Transport
from .validation import ValidateMode, run_validation
from .xarray_convert import long_df_to_dataset

FormatType = Literal["json", "parquet", "csv"]
DiscoverFormat = Literal["markdown", "json"]

RankingMetric = Literal[
    "mkt_cap",
    "gross_return",
    "sector_residual",
    "subsector_residual",
    "er_l1",
    "er_l2",
    "er_l3",
]
RankingCohort = Literal["universe", "sector", "subsector"]
RankingWindow = Literal["1d", "21d", "63d", "252d"]


DEFAULT_BASE_URL = "https://riskmodels.app/api"


def _timeout_seconds_from_env(default: float = 120.0) -> float:
    """HTTP client timeout for Transport (seconds). Override with RISKMODELS_HTTP_TIMEOUT."""
    raw = os.environ.get("RISKMODELS_HTTP_TIMEOUT")
    if raw is None or str(raw).strip() == "":
        return default
    try:
        return float(str(raw).strip())
    except ValueError:
        return default


class RiskModelsClient:
    """HTTP client for the RiskModels API.

    Prefer namespaces such as ``client.stock.current.plot(...)`` for charts. A future thin
    ``client.plot(...)`` convenience wrapper may be added without changing existing methods.
    """

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        *,
        api_key: str | None = None,
        client_id: str | None = None,
        client_secret: str | None = None,
        timeout: float = 120.0,
        validate: ValidateMode = "warn",
        er_tolerance: float = 0.05,
        http_client: httpx.Client | None = None,
    ) -> None:
        self._validate_default = validate
        self._er_tolerance = er_tolerance
        base_url = base_url.rstrip("/")
        self._base_url = base_url
        if api_key:
            auth: Any = StaticBearerAuth(api_key)
        elif client_id or client_secret:
            raise ValueError(
                "client_id / client_secret are no longer supported: the API has no "
                "client_credentials grant (POST /api/auth/token returns 404 and "
                "/api/oauth/token rejects the grant). Pass api_key=... with an "
                "rm_agent_* or rm_user_* key from https://riskmodels.app/get-key. "
                "MCP clients obtain an rm_user_* key via the authorization-code "
                "flow and pass it here as api_key."
            )
        else:
            raise ValueError(
                "Provide api_key=... (get one at https://riskmodels.app/get-key)"
            )
        self._transport = Transport(base_url, auth, timeout=timeout, http_client=http_client)

    @classmethod
    def from_env(cls) -> RiskModelsClient:
        """Create a client from environment variables.

        Reads credentials from the environment (or ``.env`` / ``.env.local`` files):

        - ``RISKMODELS_API_KEY`` — Bearer token (``rm_agent_*`` or ``rm_user_*``).
        - ``RISKMODELS_BASE_URL`` — optional, defaults to ``https://riskmodels.app/api``.

        ``RISKMODELS_CLIENT_ID`` / ``RISKMODELS_CLIENT_SECRET`` are no longer
        honoured — see :mod:`riskmodels.auth`. If they are set without
        ``RISKMODELS_API_KEY``, this raises with instructions rather than
        building a client that would fail on its first request.

        Returns:
            Configured :class:`RiskModelsClient` instance.

        Raises:
            ValueError: If ``RISKMODELS_API_KEY`` is not set.

        Example:
            >>> import os
            >>> os.environ["RISKMODELS_API_KEY"] = "rm_agent_live_..."
            >>> client = RiskModelsClient.from_env()
        """
        from .env import load_repo_dotenv

        load_repo_dotenv()
        base = os.environ.get("RISKMODELS_BASE_URL", DEFAULT_BASE_URL)
        key = os.environ.get("RISKMODELS_API_KEY")
        if key is not None:
            key = key.strip()
        cid = os.environ.get("RISKMODELS_CLIENT_ID")
        csec = os.environ.get("RISKMODELS_CLIENT_SECRET")
        if cid is not None:
            cid = cid.strip()
        if csec is not None:
            csec = csec.strip()
        timeout = _timeout_seconds_from_env()
        # Surface Supabase-enrichment readiness at init time, not at first
        # get_ticker_metadata() call. WARN-only — Supabase access is optional;
        # callers that never touch enrichment-backed methods can suppress.
        _warn_if_supabase_creds_missing()
        if key:
            return cls(base_url=base, api_key=key, timeout=timeout)
        if cid or csec:
            raise ValueError(
                "RISKMODELS_CLIENT_ID / RISKMODELS_CLIENT_SECRET are no longer "
                "supported: the API has no client_credentials grant. Set "
                "RISKMODELS_API_KEY instead — get a key at "
                "https://riskmodels.app/get-key"
            )
        raise ValueError(
            "Set RISKMODELS_API_KEY (get a key at https://riskmodels.app/get-key)"
        )

    def close(self) -> None:
        """Close the underlying HTTP transport and release connections."""
        self._transport.close()

    def __enter__(self) -> RiskModelsClient:
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    @property
    def stock(self) -> Any:
        """Namespace for single-stock charts and analytics (e.g., ``client.stock.current.plot(...)``)."""
        from .performance.stock import StockNamespace

        if not hasattr(self, "_stock_ns"):
            self._stock_ns = StockNamespace(self)
        return self._stock_ns

    @property
    def portfolio(self) -> Any:
        """Namespace for portfolio-level charts and risk cascades (e.g., ``client.portfolio.current.plot(...)``)."""
        from .performance.portfolio import PortfolioNamespace

        if not hasattr(self, "_portfolio_ns"):
            self._portfolio_ns = PortfolioNamespace(self)
        return self._portfolio_ns

    @property
    def pri(self) -> Any:
        """Namespace for Portfolio Risk Index analytics and time series."""
        from .performance.pri import PRINamespace

        if not hasattr(self, "_pri_ns"):
            self._pri_ns = PRINamespace(self)
        return self._pri_ns

    @property
    def insights(self) -> Any:
        """Namespace for AI-generated risk insights and commentary."""
        from .insights import InsightsNamespace

        if not hasattr(self, "_insights_ns"):
            self._insights_ns = InsightsNamespace(self)
        return self._insights_ns

    @property
    def visuals(self) -> Any:
        """PNG export helpers (:class:`riskmodels.visuals.client_bridge.ClientVisuals`)."""
        from .visuals.client_bridge import ClientVisuals

        if not hasattr(self, "_visuals_bridge"):
            self._visuals_bridge = ClientVisuals(self)
        return self._visuals_bridge

    def discover(
        self,
        *,
        format: DiscoverFormat = "markdown",
        to_stdout: bool = True,
        live: bool = False,
    ) -> str | dict[str, Any]:
        """List all available SDK methods, parameters, and capabilities.

        Outputs a structured digest of every method on the client — names,
        parameter types, defaults, enums, and return types. Designed for both
        human exploration and AI agent tool synthesis (Claude Desktop, MCP).

        Args:
            format: Output format — ``"markdown"`` (default, human-readable) or
                ``"json"`` (machine-readable, includes ``tool_definition_hints``).
            to_stdout: If True (default), print the output. If False, only return it.
            live: If True, ping the API to verify connectivity and append
                lineage from a live ``/tickers`` call.

        Returns:
            Markdown string or JSON dict describing all available methods.

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> client.discover()  # prints markdown to stdout
            >>> spec = client.discover(format="json", to_stdout=False)
        """
        spec = dict(DISCOVER_SPEC)
        if live:
            try:
                _, lin, _ = self._transport.request("GET", "/tickers", params={"search": "AAPL"})
                spec["live_tickers_ping"] = {"ok": True, "lineage": lin.to_dict()}
            except Exception as e:
                spec["live_tickers_ping"] = {"ok": False, "error": str(e)}
        if format == "json":
            out: dict[str, Any] = spec
            if to_stdout:
                print(json.dumps(out, indent=2))
            return out
        text = discover_markdown(spec)
        if to_stdout:
            print(text)
        return text

    def get_metrics(
        self,
        ticker: str,
        *,
        as_dataframe: bool = False,
        validate: ValidateMode | None = None,
    ) -> dict[str, Any] | pd.DataFrame:
        """Fetch the latest risk snapshot for a single ticker.

        Returns hedge ratios (HR), explained risk (ER) fractions, volatility,
        market cap, and close price from the most recent trading day. This is
        the primary method for single-stock risk analysis.

        Args:
            ticker: Stock ticker symbol (e.g., ``"NVDA"``, ``"AAPL"``). Aliases
                like ``"GOOGL"`` are resolved automatically (→ ``"GOOG"``).
            as_dataframe: If True, return a one-row DataFrame with SDK metadata
                in ``df.attrs`` (``legend``, ``riskmodels_semantic_cheatsheet``,
                ``riskmodels_lineage``). If False (default), return a plain dict.
            validate: Override the client's default validation mode (``"warn"``,
                ``"error"``, or ``"off"``). Checks ER sum ≈ 1.0 and HR signs.

        Returns:
            Dict or one-row DataFrame with ~33 fields including:

            - **Hedge ratios**: ``l1_market_hr``, ``l3_market_hr``, ``l3_sector_hr``,
              ``l3_subsector_hr`` — dollars of ETF to trade per $1 of stock.
            - **Explained risk**: ``l3_market_er``, ``l3_sector_er``,
              ``l3_subsector_er``, ``l3_residual_er`` — variance fractions summing to ~1.0.
            - **Betas**: ``l1_mkt_beta``, ``l2_sec_beta``, ``l3_sub_beta``.
            - **Price/vol**: ``price_close``, ``market_cap``, ``vol_23d``, ``vol_252d_ann``.
            - **Levels block**: ``hedge_levels`` — canonical L1/L2/L3 HR/ER + ETF hints (see
              :meth:`get_hedge_levels`).

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> df = client.get_metrics("NVDA", as_dataframe=True)
            >>> print(f"Market hedge: {df['l3_market_hr'].iloc[0]:.2f}")
            >>> print(f"Residual risk: {df['l3_residual_er'].iloc[0]:.1%}")
        """
        t, _ = resolve_ticker(ticker, self)
        # Endpoint is /metrics/{ticker} per app/api/metrics/[ticker]/route.ts;
        # an earlier refactor dropped the path construction and left an
        # undefined `path` reference. Restored here so client_mock test
        # (test_get_metrics_resolves_googl) passes.
        path = f"/metrics/{t}"
        body, lineage, _r = self._transport.request("GET", path)
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(lineage, RiskLineage.from_metadata(meta))
        row = metrics_body_to_row(body)
        mode = validate if validate is not None else self._validate_default
        run_validation(row, mode=mode, er_tolerance=self._er_tolerance)
        if not as_dataframe:
            return row
        df = pd.DataFrame([row])
        attach_sdk_metadata(df, lineage, kind="metrics_snapshot")
        return df

    def get_hedge_basket(self, ticker: str, *, user_segment: str | None = None) -> dict[str, Any]:
        """``GET /hedge-basket/{ticker}``: the stock plus its L* ETF hedge legs as signed ratios per $1 of stock.

        Args:
            ticker: Stock ticker.
            user_segment: Optional segment (``stat_arb``, ``ls_equity``, ...) that sets the gross-hedge leverage cap.
        """
        t, _ = resolve_ticker(ticker, self)
        params = {"user_segment": user_segment} if user_segment else None
        body, _lineage, _r = self._transport.request("GET", f"/hedge-basket/{t}", params=params)
        return body

    def get_alpha(
        self,
        ticker: str,
        direction: str,
        dollars: float,
        *,
        prices: dict[str, float] | None = None,
        depth: str = "recommended",
        user_segment: str | None = None,
        whole_shares: bool = True,
    ) -> list[AlphaLeg]:
        """Turn a buy or sell signal into an alpha trade: the stock against its L* ETF hedge basket.

        Calls :meth:`get_hedge_basket` and scales the ratios by ``dollars`` (see :func:`riskmodels.alpha.alpha_legs`).
        A sell multiplies every leg by -1. Pass ``prices`` to get share counts.

        ``depth`` picks the hedge level: ``"recommended"`` (default; the stored L* with the ``user_segment`` leverage cap and
        explained-risk floor), ``"lstar"`` (the stored L*, no cap), or ``"L1"``, ``"L2"``, ``"L3"`` (a depth chosen directly).
        """
        basket = self.get_hedge_basket(ticker, user_segment=user_segment)
        return alpha_legs(basket, direction, dollars, prices, depth=depth, whole_shares=whole_shares)

    def get_hedge_levels(self, ticker: str) -> dict[str, Any] | None:
        """Return the canonical ``hedge_levels`` object (L1/L2/L3) for one ticker.

        Thin ``GET /metrics/{ticker}`` — avoids hand-parsing flat ``l*_mkt_*`` keys when
        comparing model levels.

        Args:
            ticker: Equity symbol (e.g. ``"NVDA"``).

        Returns:
            Parsed ``hedge_levels`` subtree or ``None`` if absent.

        Note:
            :meth:`decompose` still returns the L3 four-bet exposure table; use this method for
            the unified L1/L2/L3 hedge snapshot alongside flat metrics.
        """
        t, _ = resolve_ticker(ticker, self)
        body, _lineage, _r = self._transport.request("GET", f"/metrics/{t}")
        return extract_hedge_levels(body if isinstance(body, dict) else None)

    def decompose(
        self,
        ticker: str,
        *,
        as_dataframe: bool = False,
    ) -> dict[str, Any] | pd.DataFrame:
        """Decompose a single position into four additive ERM3 layers.

        Args:
            ticker: Stock ticker symbol (e.g., ``"NVDA"``).
            as_dataframe: If True, return a DataFrame (one row per layer) with
                SDK metadata in ``df.attrs``. If False (default), return raw JSON.

        Returns:
            Dict or DataFrame with columns: ``ticker``, ``layer``, ``er``
            (explained-variance fraction), ``hr`` (hedge ratio), ``hedge_etf``
            (which ETF to trade), ``hedgeable``, ``data_as_of``.

            The DataFrame carries the industry layers (``market``, ``sector``,
            ``subsector``, ``residual``) plus the v4 named blocks ``style`` and
            ``stock_specific`` when the API returns them (``hedgeable=False``; their
            ``er`` is the explained-variance share, ``hr``/``hedge_etf`` null).
            ``stock_specific`` is the doubly-cleaned skill residual (the headline
            idiosyncratic-alpha number); ``style`` is the size+value diagnostic.

            Raw JSON dict also includes ``hedge_levels`` (L1/L2/L3) when the route adds it —
            compare levels with :meth:`get_hedge_levels` which reads from ``GET /metrics``.

            Sign convention: ``hedge[etf] == exposure[layer].hr``, the ETF dollar
            position per $1 long stock. Negative = short the ETF (the usual case
            for a positive-beta stock), positive = long the ETF.

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> df = client.decompose("NVDA", as_dataframe=True)
            >>> print(df[["layer", "er", "hr", "hedge_etf"]])
        """

        t, _ = resolve_ticker(ticker, self)
        body, lineage, _r = self._transport.request(
            "POST", "/decompose", json={"ticker": t}
        )
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(lineage, RiskLineage.from_metadata(meta))

        if not as_dataframe:
            return body

        exposure = body.get("exposure", {}) if isinstance(body, dict) else {}
        rows: list[dict[str, Any]] = []
        for layer_name in ("market", "sector", "subsector", "residual"):
            layer = exposure.get(layer_name, {}) or {}
            rows.append(
                {
                    "ticker": body.get("ticker"),
                    "layer": layer_name,
                    "er": layer.get("er"),
                    "hr": layer.get("hr"),
                    "hedge_etf": layer.get("hedge_etf"),
                    "hedgeable": layer_name != "residual",
                    "data_as_of": body.get("data_as_of"),
                }
            )
        # v4 named blocks (top-level, additive — present once the API ships them).
        # `er` is their explained-variance share; they carry no tradable hedge.
        for block_name in ("style", "stock_specific"):
            block = body.get(block_name) if isinstance(body, dict) else None
            if isinstance(block, dict):
                rows.append(
                    {
                        "ticker": body.get("ticker"),
                        "layer": block_name,
                        "er": block.get("explained_variance"),
                        "hr": None,
                        "hedge_etf": None,
                        "hedgeable": bool(block.get("hedgeable", False)),
                        "data_as_of": body.get("data_as_of"),
                    }
                )
        df = pd.DataFrame(rows)
        attach_sdk_metadata(df, lineage, kind="decompose_position")
        return df

    def get_metrics_with_macro_correlation(
        self,
        ticker: str,
        *,
        factors: list[str] | None = None,
        return_type: str = "l3_residual",
        window_days: int = 252,
        method: str = "pearson",
        validate: ValidateMode | None = None,
    ) -> pd.DataFrame:
        """Fetch risk metrics and macro factor correlations in one call.

        Combines :meth:`get_metrics` and :meth:`get_factor_correlation_single`
        into a single one-row DataFrame.

        Args:
            ticker: Stock ticker symbol (e.g., ``"NVDA"``).
            factors: List of macro factor keys (e.g., ``["vix", "bitcoin"]``).
                Defaults to all factors if not specified.
            return_type: Which return series to correlate — ``"gross"`` or
                ``"l3_residual"`` (default) for idiosyncratic vs macro.
            window_days: Trailing window in trading days (default 252).
            method: ``"pearson"`` (default) or ``"spearman"``.
            validate: Override the client's default ER/HR validation mode.

        Returns:
            One-row DataFrame with ERM3 metrics + ``macro_corr_*`` columns.

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> df = client.get_metrics_with_macro_correlation("NVDA", factors=["vix", "bitcoin"])
        """
        df_m = self.get_metrics(ticker, as_dataframe=True, validate=validate)
        df_c = self.get_factor_correlation_single(
            ticker,
            factors=factors,
            return_type=return_type,
            window_days=window_days,
            method=method,
            as_dataframe=True,
        )
        macro_cols = [c for c in df_c.columns if c != "ticker"]
        out = pd.concat(
            [df_m.reset_index(drop=True), df_c[macro_cols].reset_index(drop=True)],
            axis=1,
        )

        def _lineage_from_frame(df: pd.DataFrame) -> RiskLineage:
            raw = df.attrs.get("riskmodels_lineage")
            if raw:
                try:
                    return RiskLineage(**json.loads(raw))
                except Exception:
                    pass
            return RiskLineage()

        merged = RiskLineage.merge(_lineage_from_frame(df_m), _lineage_from_frame(df_c))
        attach_sdk_metadata(
            out,
            merged,
            kind="metrics_macro_snapshot",
            legend=COMBINED_ERM3_MACRO_LEGEND,
        )
        return out

    def get_ticker_returns(
        self,
        ticker: str,
        *,
        years: int = 1,
        limit: int | None = None,
        format: FormatType = "json",
        nocache: bool | None = None,
        validate: ValidateMode | None = None,
    ) -> pd.DataFrame:
        """Daily returns time series for a stock or ETF.

        Calls ``GET /ticker-returns``. The endpoint accepts **both stocks and ETFs**:
        stocks return gross returns plus rolling hedge ratios / explained-risk
        columns; ETFs (e.g. ``SPY``, ``XLK``) return date / returns_gross /
        price_close with the L1/L2/L3 columns set to ``None`` because ETFs are
        not factor-decomposed. The response's ``asset_type`` field distinguishes
        the two.
        """
        t, _ = resolve_ticker(ticker, self)
        params: dict[str, Any] = {"ticker": t, "years": years, "format": format}
        if limit is not None:
            params["limit"] = limit
        if nocache is not None:
            params["nocache"] = nocache
        mode = validate if validate is not None else self._validate_default
        asset_type: str | None = None
        if format == "json":
            body, hdr_lineage, _r = self._transport.request("GET", "/ticker-returns", params=params)
            meta = body.get("_metadata") if isinstance(body, dict) else None
            lineage = RiskLineage.merge(hdr_lineage, RiskLineage.from_metadata(meta))
            asset_type = body.get("asset_type") if isinstance(body, dict) else None
            df = ticker_returns_json_to_dataframe(body)
        else:
            content, lineage, _r = self._transport.request(
                "GET",
                "/ticker-returns",
                params=params,
                expect_json=False,
            )
            if format == "parquet":
                df = parquet_bytes_to_dataframe(content)
            else:
                df = csv_bytes_to_dataframe(content)
        # Apply V3 short-name → semantic rename for ALL formats. Previously this
        # was only applied to CSV/parquet, which meant the JSON path (the default)
        # left columns as short names (l1_cfr, l3_cfr, ...) while downstream
        # consumers — notably build_p1_data_from_stock_context's CFR detection —
        # expected the full semantic names (l1_combined_factor_return, etc.).
        # That mismatch made the snapshot chart silently fall back to gross ETF
        # lines instead of using the CFR data. The rename must run for every
        # format for the column-name contract to hold.
        df = df.rename(columns={k: v for k, v in TICKER_RETURNS_COLUMN_RENAME.items() if k in df.columns})
        # Downcast every numeric column to float32 at the API boundary so the
        # downstream snapshot pipeline (cumulative_returns, trailing_returns,
        # P1Data construction) runs in float32 — matching what the zarr path
        # already does. JS / PostgREST serializes Postgres REAL columns at
        # float64 precision (JS has no float32 type), and json.loads parses to
        # Python float (also float64). Without this cast, identical underlying
        # data produces ~1e-6 relative drift between API-path and zarr-path
        # cumulative series after 252 multiplications. The cast is the cheapest
        # place to enforce parity.
        if not df.empty:
            import numpy as _np
            for c in df.select_dtypes(include=["float64", "float32"]).columns:
                df[c] = df[c].astype(_np.float32)
        if not df.empty and mode != "off":
            last = df.iloc[-1].to_dict()
            run_validation(last, mode=mode, er_tolerance=self._er_tolerance)
        attach_sdk_metadata(df, lineage, kind="ticker_returns")
        if asset_type is not None:
            df.attrs["asset_type"] = asset_type
        return df

    def get_returns(
        self,
        ticker: str,
        *,
        years: int = 1,
        format: FormatType = "json",
    ) -> pd.DataFrame | dict[str, Any]:
        """DEPRECATED: alias for :meth:`get_ticker_returns`.

        The underlying ``/returns`` route was removed; this wrapper now calls
        ``/ticker-returns``, which returns a superset of the old payload
        (gross returns + rolling hedge ratios) and also accepts ETFs.
        """
        warnings.warn(
            "client.get_returns() is deprecated; call client.get_ticker_returns() "
            "instead. /ticker-returns now accepts both stocks and ETFs.",
            DeprecationWarning,
            stacklevel=2,
        )
        return self.get_ticker_returns(ticker, years=years, format=format)

    def get_etf_returns(
        self,
        symbol: str,
        *,
        years: int = 1,
        format: FormatType = "json",
    ) -> pd.DataFrame | dict[str, Any]:
        """DEPRECATED: alias for :meth:`get_ticker_returns`.

        The underlying ``/etf-returns`` route was removed. ETF returns now flow
        through ``/ticker-returns`` (served from ``ds_etf.zarr``); L1/L2/L3
        columns will be ``None`` since ETFs are not factor-decomposed.
        """
        warnings.warn(
            "client.get_etf_returns() is deprecated; call client.get_ticker_returns() "
            "instead. /ticker-returns now serves ETFs from ds_etf.zarr.",
            DeprecationWarning,
            stacklevel=2,
        )
        return self.get_ticker_returns(symbol, years=years, format=format)

    def get_plaid_holdings(self) -> dict[str, Any]:
        """Fetch investment holdings synced via Plaid for the authenticated user.

        Returns brokerage holdings linked through the Plaid flow in the web app.

        Returns:
            Dict with keys: ``holdings``, ``accounts``, ``securities``,
            ``summary``, ``_metadata``, ``_agent``.

        Example:
            >>> data = client.get_plaid_holdings()
            >>> print(f"Holdings count: {len(data.get('holdings', []))}")
        """
        body, _lineage, _ = self._transport.request("GET", "/plaid/holdings")
        return body

    def post_portfolio_risk_index(
        self,
        positions: list[dict[str, Any]] | list[tuple[str, float]],
        *,
        time_series: bool = False,
        years: int = 1,
    ) -> dict[str, Any]:
        """Compute holdings-weighted L3 explained risk decomposition for a portfolio.

        Args:
            positions: List of dicts or tuples with ticker and weight.
            time_series: If True, include historical time series (default False).
            years: Years of history for the time series (default 1).

        Returns:
            Dict with ``portfolio_risk_index`` containing weighted ER
            decomposition.

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> result = client.post_portfolio_risk_index([("NVDA", 0.5), ("AAPL", 0.5)])
        """
        rows: list[dict[str, Any]] = []
        for p in positions:
            if isinstance(p, dict):
                t = str(p.get("ticker", "")).strip()
                w = float(p["weight"])
                rows.append({"ticker": t, "weight": w})
            else:
                rows.append({"ticker": str(p[0]).strip(), "weight": float(p[1])})
        for r in rows:
            if r["ticker"]:
                canon, _ = resolve_ticker(r["ticker"], self)
                r["ticker"] = canon
        payload: dict[str, Any] = {
            "positions": rows,
            "timeSeries": time_series,
            "years": years,
        }
        body, _lineage, _ = self._transport.request("POST", "/portfolio/risk-index", json=payload)
        return body

    def get_rankings(
        self,
        ticker: str,
        *,
        metric: RankingMetric | None = None,
        cohort: RankingCohort | None = None,
        window: RankingWindow | None = None,
        as_dataframe: bool = True,
    ) -> dict[str, Any] | pd.DataFrame:
        """Retrieve cross-sectional rank grid for a single ticker.

        Shows where a stock sits relative to peers across multiple dimensions
        and time windows. Percentile 100 = best.

        Args:
            ticker: Stock ticker symbol.
            metric: Filter to a specific metric (e.g., ``"gross_return"``).
            cohort: Filter to ``"universe"``, ``"sector"``, or ``"subsector"``.
            window: Filter to ``"1d"``, ``"21d"``, ``"63d"``, or ``"252d"``.
            as_dataframe: If True (default), return DataFrame with SDK attrs.

        Returns:
            DataFrame with columns: ``metric``, ``cohort``, ``window``,
            ``rank_ordinal``, ``cohort_size``, ``rank_percentile``.

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> df = client.get_rankings("NVDA")
        """
        t, _ = resolve_ticker(ticker, self)
        params: dict[str, str] = {}
        if metric is not None:
            params["metric"] = cast(str, metric)
        if cohort is not None:
            params["cohort"] = cast(str, cohort)
        if window is not None:
            params["window"] = cast(str, window)
        body, hdr_lineage, _ = self._transport.request(
            "GET",
            f"/rankings/{quote(t, safe='')}",
            params=params or None,
        )
        if not as_dataframe:
            return body
        df = rankings_grid_to_dataframe(body)
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(hdr_lineage, RiskLineage.from_metadata(meta))
        attach_sdk_metadata(
            df,
            lineage,
            kind="rankings_snapshot",
            legend=SHORT_RANKINGS_LEGEND,
            include_cheatsheet=False,
        )
        warn = build_rankings_small_cohort_warnings(df)
        if warn:
            df.attrs["riskmodels_warnings"] = warn
        hl = rankings_grid_headline(df)
        if hl:
            df.attrs["riskmodels_rankings_headline"] = hl
        return df

    def get_top_rankings(
        self,
        *,
        metric: RankingMetric,
        cohort: RankingCohort,
        window: RankingWindow,
        limit: int = 10,
        as_dataframe: bool = True,
    ) -> dict[str, Any] | pd.DataFrame:
        """Retrieve the leaderboard — top-ranked tickers for a given metric/cohort/window.

        Args:
            metric: Ranking metric (e.g., ``"sector_residual"``, ``"gross_return"``).
            cohort: Peer group (``"universe"``, ``"sector"``, ``"subsector"``).
            window: Time window (``"1d"``, ``"21d"``, ``"63d"``, ``"252d"``).
            limit: Max results (1–100, default 10).
            as_dataframe: If True (default), return DataFrame.

        Returns:
            DataFrame with ``ticker``, ``rank_ordinal``, ``rank_percentile``.

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> top = client.get_top_rankings(metric="sector_residual", cohort="universe", window="252d")
        """
        cap = max(1, min(100, int(limit)))
        params = {
            "metric": metric,
            "cohort": cohort,
            "window": window,
            "limit": str(cap),
        }
        body, hdr_lineage, _ = self._transport.request("GET", "/rankings/top", params=params)
        if not as_dataframe:
            return body
        df = rankings_top_to_dataframe(body)
        if not df.empty:
            df = df.copy()
            df["metric"] = metric
            df["cohort"] = cohort
            df["window"] = window
            df["ranking_key"] = f"{window}_{cohort}_{metric}"
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(hdr_lineage, RiskLineage.from_metadata(meta))
        attach_sdk_metadata(
            df,
            lineage,
            kind="rankings_leaderboard",
            legend=SHORT_RANKINGS_LEGEND,
            include_cheatsheet=False,
        )
        df.attrs["riskmodels_rankings_query"] = json.dumps(
            {
                "teo": body.get("teo"),
                "metric": metric,
                "cohort": cohort,
                "window": window,
                "limit": cap,
            },
        )
        df.attrs["riskmodels_rankings_headline"] = rankings_leaderboard_headline(
            teo=body.get("teo"),
            metric=metric,
            cohort=cohort,
            window=window,
            limit=cap,
            row_count=len(df),
        )
        warn = build_rankings_small_cohort_warnings(df)
        if warn:
            df.attrs["riskmodels_warnings"] = warn
        return df

    def screen_rankings(
        self,
        *,
        metric: RankingMetric,
        cohort: RankingCohort,
        window: RankingWindow,
        min_percentile: float | None = None,
        decile: int | None = None,
        sector_filter: str | None = None,
        as_of: str | None = None,
        limit: int = 100,
        as_dataframe: bool = True,
    ) -> dict[str, Any] | pd.DataFrame:
        """Full cross-section rank screen with server-side filters (POST /rankings/screen).

        Reads the entire ranked universe at one ``teo``, applies percentile/decile/sector
        filters, and returns up to 500 names (default 100). Prefer this over
        :meth:`filter_universe_by_ranking` when you need more than the top-100 cap of
        GET ``/rankings/top``.
        """
        payload: dict[str, Any] = {
            "metric": metric,
            "cohort": cohort,
            "window": window,
            "limit": max(1, min(500, int(limit))),
        }
        if min_percentile is not None:
            payload["min_percentile"] = float(min_percentile)
        if decile is not None:
            payload["decile"] = int(decile)
        if sector_filter:
            payload["sector_filter"] = str(sector_filter).strip().upper()
        if as_of:
            payload["as_of"] = as_of

        body, hdr_lineage, _ = self._transport.request(
            "POST",
            "/rankings/screen",
            json=payload,
        )
        if not as_dataframe:
            return body
        df = rankings_top_to_dataframe(body)
        if not df.empty:
            df = df.copy()
            df["metric"] = metric
            df["cohort"] = cohort
            df["window"] = window
            df["ranking_key"] = f"{window}_{cohort}_{metric}"
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(hdr_lineage, RiskLineage.from_metadata(meta))
        cap = max(1, min(500, int(limit)))
        attach_sdk_metadata(
            df,
            lineage,
            kind="rankings_screen",
            legend=SHORT_RANKINGS_LEGEND,
            include_cheatsheet=False,
        )
        df.attrs["riskmodels_rankings_query"] = json.dumps(
            {
                "teo": body.get("teo"),
                "metric": metric,
                "cohort": cohort,
                "window": window,
                "min_percentile": min_percentile,
                "decile": decile,
                "sector_filter": sector_filter,
                "as_of": as_of,
                "limit": cap,
                "matched_count": body.get("matched_count"),
            },
        )
        df.attrs["riskmodels_rankings_headline"] = rankings_leaderboard_headline(
            teo=body.get("teo"),
            metric=metric,
            cohort=cohort,
            window=window,
            limit=cap,
            row_count=len(df),
        )
        warn = build_rankings_small_cohort_warnings(df)
        if warn:
            df.attrs["riskmodels_warnings"] = warn
        return df

    def filter_universe_by_ranking(
        self,
        *,
        metric: RankingMetric,
        cohort: RankingCohort,
        window: RankingWindow,
        min_percentile: float = 90.0,
        limit: int = 500,
        decile: int | None = None,
        sector_filter: str | None = None,
        as_of: str | None = None,
    ) -> pd.DataFrame:
        """Filter the universe to stocks above a percentile threshold.

        Uses POST ``/rankings/screen`` for a full cross-section read (up to 500 rows).
        """
        df = self.screen_rankings(
            metric=metric,
            cohort=cohort,
            window=window,
            min_percentile=min_percentile,
            decile=decile,
            sector_filter=sector_filter,
            as_of=as_of,
            limit=limit,
            as_dataframe=True,
        )
        assert isinstance(df, pd.DataFrame)
        note = (
            f"Screen rank_percentile>={min_percentile} via POST /rankings/screen "
            f"({metric}/{cohort}/{window}, limit={min(limit, 500)})."
        )
        df.attrs["riskmodels_filter_note"] = note
        df.attrs["riskmodels_kind"] = "rankings_filtered"
        return df

    def filter_universe(
        self,
        *,
        metric: RankingMetric,
        cohort: RankingCohort,
        window: RankingWindow,
        min_percentile: float = 90.0,
        limit: int = 500,
    ) -> pd.DataFrame:
        """Alias for :meth:`filter_universe_by_ranking` (same parameters)."""
        return self.filter_universe_by_ranking(
            metric=metric,
            cohort=cohort,
            window=window,
            min_percentile=min_percentile,
            limit=limit,
        )

    def get_l3_decomposition(
        self,
        ticker: str,
        *,
        market_factor_etf: str | None = None,
        years: int | None = None,
        as_of: str | None = None,
        validate: ValidateMode | None = None,
    ) -> pd.DataFrame:
        """Retrieve daily historical L3 hedge ratios and explained risk decomposition.

        Returns a time series showing how a stock's risk decomposition evolves
        over time — useful for tracking regime changes, sector rotation, or
        shifts in idiosyncratic risk.

        When ``as_of`` (YYYY-MM-DD) is set, the returned DataFrame is sliced to
        rows with date <= as_of. The request is auto-bumped to ``years=2`` if
        needed so there is enough history to slice. Validation (if enabled)
        runs against the post-slice last row so tolerance checks reflect the
        pinned as-of state.

        Args:
            ticker: Stock ticker symbol (e.g., ``"NVDA"``).
            market_factor_etf: Override the market factor ETF (default SPY).
            years: Years of history (default determined by server, typically 1).
            as_of: Optional YYYY-MM-DD date to pin the decomposition to a
                specific historical point. Slices results to date <= as_of.
            validate: Override the client's default ER/HR validation mode.

        Returns:
            DataFrame with columns: ``date``, ``l3_market_hr``, ``l3_sector_hr``,
            ``l3_subsector_hr``, ``l3_market_er``, ``l3_sector_er``,
            ``l3_subsector_er``, ``l3_residual_er``.

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> df = client.get_l3_decomposition("NVDA")
            >>> print(df[["date", "l3_residual_er"]].tail())
        """
        t, _ = resolve_ticker(ticker, self)
        effective_years = years
        if as_of is not None and (effective_years is None or effective_years < 2):
            effective_years = 2
        params: dict[str, Any] = {"ticker": t}
        if market_factor_etf:
            params["market_factor_etf"] = market_factor_etf
        if effective_years is not None:
            params["years"] = effective_years
        body, lineage, _ = self._transport.request("GET", "/l3-decomposition", params=params)
        df = l3_decomposition_json_to_dataframe(body)
        if as_of is not None and not df.empty and "date" in df.columns:
            dates = df["date"].astype(str).str[:10]
            df = df[dates <= as_of].reset_index(drop=True)
        mode = validate if validate is not None else self._validate_default
        if not df.empty and mode != "off":
            last = df.iloc[-1].to_dict()
            run_validation(last, mode=mode, er_tolerance=self._er_tolerance)
        attach_sdk_metadata(df, lineage, kind="l3_decomposition")
        return df

    def get_lstar(
        self,
        ticker: str,
        *,
        market_factor_etf: str | None = None,
        years: int = 1,
        threshold: float | None = None,
    ) -> pd.DataFrame:
        """Historical Lstar selection with dispatched hedge ratios and residual returns.

        Calls ``GET /lstar``. For each trading date, returns the recommended hedge level
        (L1/L2/L3) with that level's market/sector/subsector hedge ratios, total ER, and
        daily residual return.

        Leave ``threshold`` unset for the canonical recommendation: the level ERM3
        publishes (``lstar_level``). Passing any threshold, including 0.01, switches the
        server to the legacy rule (simplest level whose marginal explained-return clears
        the threshold), which can pick a different level.

        Args:
            ticker: Stock ticker symbol (e.g. ``"NVDA"``).
            market_factor_etf: Market factor ETF override (default SPY on server).
            years: Calendar years of daily history (1–15).
            threshold: Optional marginal-ER threshold; omit for the canonical level.

        Returns:
            DataFrame with columns: ``date``, ``lstar``, ``market_hr``, ``sector_hr``,
            ``subsector_hr``, ``total_er``, ``residual_return``, ``l2_sector_er``,
            ``l3_subsector_er``.
        """
        t, _ = resolve_ticker(ticker, self)
        params: dict[str, Any] = {"ticker": t, "years": years}
        if market_factor_etf:
            params["market_factor_etf"] = market_factor_etf
        if threshold is not None:
            params["threshold"] = threshold
        body, lineage, _ = self._transport.request("GET", "/lstar", params=params)
        df = lstar_json_to_dataframe(body)
        attach_sdk_metadata(df, lineage, kind="lstar")
        if threshold is not None and not df.empty:
            df.attrs["threshold_used"] = threshold
        elif isinstance(body, dict) and body.get("threshold_used") is not None:
            df.attrs["threshold_used"] = body["threshold_used"]
        return df

    def get_returns_decomposition(
        self,
        ticker: str,
        *,
        market_factor_etf: str | None = None,
        years: int | None = None,
        include_lstar: bool = False,
        threshold: float | None = None,
    ) -> pd.DataFrame:
        """Daily gross + L1/L2/L3 factor, combined-factor, and residual returns.

        Calls ``GET /returns-decomposition``. Set ``include_lstar=True`` to append
        per-date Lstar level and Lstar-dispatched residual return.

        Args:
            ticker: Stock ticker symbol (e.g. ``"AAPL"``).
            market_factor_etf: Market factor ETF override (default SPY on server).
            years: Calendar years of daily history (1–10; server default 1).
            include_lstar: Include ``lstar`` and ``lstar_residual_return`` columns.
            threshold: Marginal-ER threshold when deriving Lstar (default 0.01).

        Returns:
            DataFrame with ``date``, gross/L1/L2/L3 factor/combined/residual return
            columns (semantic names). Optional ``lstar`` columns when requested.
        """
        from .parsing import returns_decomposition_json_to_dataframe

        t, _ = resolve_ticker(ticker, self)
        params: dict[str, Any] = {"ticker": t}
        if market_factor_etf:
            params["market_factor_etf"] = market_factor_etf
        if years is not None:
            params["years"] = years
        if include_lstar:
            params["include_lstar"] = "true"
        if threshold is not None:
            params["threshold"] = threshold
        body, lineage, _ = self._transport.request(
            "GET", "/returns-decomposition", params=params
        )
        df = returns_decomposition_json_to_dataframe(body)
        attach_sdk_metadata(df, lineage, kind="returns_decomposition")
        if isinstance(body, dict) and body.get("threshold_used") is not None:
            df.attrs["threshold_used"] = body["threshold_used"]
        return df

    def batch_lstar(
        self,
        tickers: list[str],
        *,
        market_factor_etf: str | None = None,
        years: int = 1,
        threshold: float | None = None,
        format: FormatType = "json",
        return_lineage: bool = False,
    ) -> dict[str, Any] | tuple[dict[str, Any], RiskLineage] | tuple[pd.DataFrame, RiskLineage]:
        """Batch Lstar series for up to 100 tickers via POST /batch/lstar.

        Returns per-ticker Lstar level and Lstar-dispatched residual return per date.
        Cheaper per ticker than repeated ``get_lstar`` calls ($0.015/ticker, min $0.03).

        Args:
            tickers: List of ticker symbols (up to 100).
            market_factor_etf: Market factor ETF (default SPY on server).
            years: Calendar years of daily history (default 1).
            threshold: Optional marginal-ER threshold; omit for the canonical level
                ERM3 publishes (an explicit value applies the legacy rule).
            format: ``"json"`` (default), ``"parquet"``, or ``"csv"``.
            return_lineage: If True and ``format="json"``, return ``(body, lineage)``.

        Returns:
            JSON dict with ``results`` map, or ``(DataFrame, lineage)`` for parquet/csv.
        """
        payload: dict[str, Any] = {
            "tickers": [str(x).strip().upper() for x in tickers],
            "years": years,
            "format": format,
        }
        if market_factor_etf:
            payload["market_factor_etf"] = market_factor_etf
        if threshold is not None:
            payload["threshold"] = threshold

        if format == "json":
            body, lineage, _ = self._transport.request(
                "POST", "/batch/lstar", json=payload
            )
            meta = body.get("_metadata") if isinstance(body, dict) else None
            lineage = RiskLineage.merge(lineage, RiskLineage.from_metadata(meta))
            if return_lineage:
                return body, lineage
            return body

        content, lineage, _ = self._transport.request(
            "POST", "/batch/lstar", json=payload, expect_json=False
        )
        df = parquet_bytes_to_dataframe(content) if format == "parquet" else csv_bytes_to_dataframe(content)
        attach_sdk_metadata(
            df,
            lineage,
            kind="batch_lstar_long",
            legend=(
                "Long-format Lstar batch: ticker, date, lstar (L1/L2/L3), "
                "residual_return at chosen level, and dispatched hedge ratios."
            ),
        )
        return df, lineage

    def get_universe_members(
        self,
        name: str,
        *,
        teo: str | None = None,
        return_lineage: bool = False,
    ) -> dict[str, Any] | tuple[dict[str, Any], RiskLineage]:
        """Active membership of a named universe at a teo (latest by default).

        Calls ``GET /universe/{name}/members``. Active = monthly universe_mask
        AND daily validity at the requested teo. ``mask_as_of`` on the response
        is the month-end the universe mask was stamped — use it to disambiguate
        membership changes driven by a new month's mask vs daily validity.

        Foundational endpoint for any cross-sectional workflow that needs to
        align on the canonical universe without depending on a local SDK cache.

        Args:
            name: Universe label from the KNOWN_UNIVERSES registry — one of
                ``uni_mc_50`` / ``uni_mc_500`` / ``uni_mc_1000`` / ``uni_mc_3000``
                / ``uni_dv_50`` / ``uni_dv_500`` / ``uni_dv_1000`` / ``uni_dv_3000``.
            teo: Optional YYYY-MM-DD. Defaults to the latest teo in ds_masks.
            return_lineage: If True, return ``(body, lineage)``.

        Returns:
            JSON dict with ``universe``, ``teo``, ``mask_as_of``, ``members``,
            ``counts {active, in_universe_mask, inactive_from_validity}``.

        Billing: $0.005/call.
        """
        if not name or not isinstance(name, str):
            raise ValueError("name (universe label) is required")
        params: dict[str, str] = {}
        if teo:
            params["teo"] = teo
        body, lineage, _ = self._transport.request(
            "GET", f"/universe/{name}/members", params=params
        )
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(lineage, RiskLineage.from_metadata(meta))
        if return_lineage:
            return body, lineage
        return body

    def get_residual_signal_basket(
        self,
        tickers: list[str],
        *,
        weights: list[float] | None = None,
        signal_quality_min_quintile: int | None = None,
        return_lineage: bool = False,
    ) -> dict[str, Any] | tuple[dict[str, Any], RiskLineage]:
        """Aggregate the Phase D residual mean-reversion signal across a basket.

        Calls ``POST /signals/residual-reversion/basket``. Equal-weight default;
        supply ``weights`` aligned 1:1 with ``tickers`` for custom weighting.
        ``signal_quality_min_quintile`` (1–5) optionally gates low-quality members
        out of the aggregate (Phase B: gross Sharpe lifts from ~0.79 to ~1.28 at
        quintile 5). Tickers absent from ds_erm3_residual_signal are silently
        dropped — see ``coverage.missing_tickers`` on the response.

        Companion to ``get_residual_signal``-style per-ticker calls. The basket
        endpoint trusts the upstream mask: it does not coerce off-universe or
        pre-IPO names into a fake signal.

        Args:
            tickers: 1–500 ticker symbols.
            weights: Optional non-negative weights aligned 1:1 with ``tickers``.
            signal_quality_min_quintile: Optional 1–5 gate on signal_quality_quintile.
            return_lineage: If True, return ``(body, lineage)``.

        Returns:
            JSON dict with ``aggregate``, ``coverage``, ``members``, ``capacity_note``.

        Billing: $0.02/call.
        """
        if not tickers:
            raise ValueError("tickers must be a non-empty list")
        payload: dict[str, Any] = {
            "tickers": [str(t).strip().upper() for t in tickers],
        }
        if weights is not None:
            if len(weights) != len(tickers):
                raise ValueError(
                    "weights must align 1:1 with tickers (same length)"
                )
            payload["weights"] = [float(w) for w in weights]
        if signal_quality_min_quintile is not None:
            payload["signal_quality_min_quintile"] = int(signal_quality_min_quintile)

        body, lineage, _ = self._transport.request(
            "POST", "/signals/residual-reversion/basket", json=payload
        )
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(lineage, RiskLineage.from_metadata(meta))
        if return_lineage:
            return body, lineage
        return body

    def get_etf_factor_returns(
        self,
        *,
        sleeve: str | None = None,
        tickers: list[str] | None = None,
        teo: str | None = None,
        return_lineage: bool = False,
    ) -> dict[str, Any] | tuple[dict[str, Any], RiskLineage]:
        """One-teo snapshot of close + trailing-window returns for factor ETFs.

        Calls ``GET /etf/factor-returns``. Public-scope only: SPY + the 11 GICS
        sector SPDR ETFs (XLE / XLB / XLI / XLY / XLP / XLV / XLF / XLK / XLC
        / XLU / XLRE). The broader BWMACRO factor roster (subsectors, style,
        macro, broad-market) is NOT exposed through this endpoint by design;
        tickers outside the public scope return 400.

        Pairs with :meth:`get_industry_panel` for the daily "what's happening
        at the market and sector index level" read.

        Args:
            sleeve: One of ``"market"`` (SPY only), ``"sector"`` (11 GICS
                sectors), or ``"all"`` (default).
            tickers: Optional list of in-scope tickers to narrow further;
                intersected with the sleeve filter.
            teo: Optional YYYY-MM-DD. Defaults to the latest teo in ds_etf.
            return_lineage: If True, return ``(body, lineage)``.

        Returns:
            JSON dict with ``teo``, ``filter``, ``windows`` (``["1d","21d",
            "63d","252d"]``), and ``rows`` (one per in-scope ETF with
            ``ticker``, ``sleeve``, ``name``, ``close``, ``returns``).

        Billing: $0.005/call.
        """
        params: dict[str, str] = {}
        if sleeve is not None:
            params["sleeve"] = str(sleeve).strip().lower()
        if tickers:
            params["tickers"] = ",".join(
                str(t).strip().upper() for t in tickers if str(t).strip()
            )
        if teo:
            params["teo"] = teo
        body, lineage, _ = self._transport.request(
            "GET", "/etf/factor-returns", params=params
        )
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(lineage, RiskLineage.from_metadata(meta))
        if return_lineage:
            return body, lineage
        return body

    def batch_lstar_to_dataframes(
        self,
        body: dict[str, Any],
    ) -> dict[str, pd.DataFrame]:
        """Convert ``batch_lstar`` JSON ``results`` map to per-ticker DataFrames."""
        out: dict[str, pd.DataFrame] = {}
        results = body.get("results") or {}
        if not isinstance(results, dict):
            return out
        for ticker, entry in results.items():
            if not isinstance(entry, dict) or entry.get("status") != "success":
                continue
            df = lstar_json_to_dataframe(entry)
            if not df.empty:
                df.attrs["ticker"] = ticker
            out[str(ticker)] = df
        return out

    def get_industry_panel(
        self,
        *,
        market_factor_etf: str | None = None,
        teo: str | None = None,
        level: str | None = None,
        min_peers: int | None = None,
        by: str | None = None,
    ) -> pd.DataFrame:
        """Cross-section of industry peer beta statistics from ds_erm3_industry.

        Args:
            market_factor_etf: Market factor ETF (default SPY on server).
            teo: Observation date YYYY-MM-DD (default latest in zarr).
            level: Optional cascade leg filter: ``market``, ``sector``, or
                ``subsector``. Omit for all three levels.
            min_peers: Minimum ``n_companies`` filter (default from zarr attr).
                Applied per fact before any ``by=level`` collapse.
            by: ``level`` (default) keeps one row per (industry, level).
                ``fact`` emits one row per (industry, fact). Multi-fact cells
                are historical (last L3 day 2021-06-22); latest teo is
                ``n_facts=1``. 409 only on a leftover level-keyed vintage.

        Returns:
            DataFrame with ``industry_code``, ``level``, ``beta_mean``,
            ``beta_variance``, ``n_companies``, ``total_log_mcap_weight``.
            ``by=level`` rows may include ``n_facts``; ``by=fact`` rows include
            ``fact``. Envelope ``by`` and ``panel_key`` are on ``df.attrs``.
        """
        from .parsing import industry_panel_json_to_dataframe

        params: dict[str, Any] = {}
        if market_factor_etf:
            params["market_factor_etf"] = market_factor_etf
        if teo:
            params["teo"] = teo
        if level:
            params["level"] = level
        if min_peers is not None:
            params["min_peers"] = min_peers
        if by:
            params["by"] = by
        body, lineage, _ = self._transport.request(
            "GET", "/industry-panel", params=params or None
        )
        df = industry_panel_json_to_dataframe(body)
        attach_sdk_metadata(df, lineage, kind="industry_panel")
        if isinstance(body, dict):
            if body.get("teo") is not None:
                df.attrs["teo"] = body["teo"]
            if body.get("by") is not None:
                df.attrs["by"] = body["by"]
            if body.get("panel_key") is not None:
                df.attrs["panel_key"] = body["panel_key"]
        return df

    def residual_signal(
        self,
        ticker: str,
        *,
        days: int = 90,
        as_dataframe: bool = False,
    ) -> dict[str, Any] | pd.DataFrame:
        """Fetch the residual mean-reversion factor for a single ticker.

        The signal is the L3 orthogonal residual's 5-day mean-reversion factor
        (Phase D). It is a **combo-input building block** for multi-signal
        alpha stacks — informative pre-cost (gross Sharpe ~0.79) but not a
        standalone strategy; net-of-impact capacity caps near ~$1M book. Every
        response carries ``capacity_note`` with the full disclosure.

        Args:
            ticker: Stock ticker symbol (e.g. ``"AAPL"``).
            days: Calendar-day lookback for the returned history window
                (default 90).
            as_dataframe: If True, return the history as a DataFrame (one row
                per trading day) with the latest snapshot + capacity_note in
                ``df.attrs``. If False (default), return the full dict.

        Returns:
            Dict with ``ticker``, ``as_of_date``, ``signal`` (residual_z_5d,
            signal_strength, decile_rank, industry_percentile,
            residual_autocorr_5d, l3_subsector_er, signal_quality_quintile),
            ``history``, ``capacity_note``, ``methodology_link``. With
            ``as_dataframe=True``, the history DataFrame.

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> sig = client.residual_signal("AAPL")
            >>> print(sig["signal"]["residual_z_5d"], sig["signal"]["decile_rank"])
        """
        t, _ = resolve_ticker(ticker, self)
        body, lineage, _r = self._transport.request(
            "GET", f"/residual-signal/{t}", params={"days": days}
        )
        if not as_dataframe:
            return body
        df = pd.DataFrame(body.get("history", []))
        attach_sdk_metadata(df, lineage, kind="residual_signal")
        df.attrs["residual_signal_snapshot"] = body.get("signal")
        df.attrs["capacity_note"] = body.get("capacity_note")
        return df

    def residual_signal_latest(
        self,
        *,
        limit: int = 500,
        offset: int = 0,
        as_dataframe: bool = False,
    ) -> dict[str, Any] | pd.DataFrame:
        """Fetch the residual mean-reversion factor across the active universe.

        Returns the latest-teo cross-section, sorted by ``residual_z_5d``
        ascending (most "oversold" first), paginated. See :meth:`residual_signal`
        for the combo-input framing and capacity disclosure.

        Args:
            limit: Page size (default 500, max 2000).
            offset: Pagination offset (default 0).
            as_dataframe: If True, return the rows as a DataFrame.

        Returns:
            Dict with ``as_of_date``, ``count``, ``total``, ``rows``,
            ``capacity_note``. With ``as_dataframe=True``, the rows DataFrame.

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> df = client.residual_signal_latest(limit=10, as_dataframe=True)
            >>> print(df[["ticker", "residual_z_5d", "decile_rank"]])
        """
        body, lineage, _r = self._transport.request(
            "GET", "/residual-signal/latest", params={"limit": limit, "offset": offset}
        )
        if not as_dataframe:
            return body
        df = pd.DataFrame(body.get("rows", []))
        attach_sdk_metadata(df, lineage, kind="residual_signal_latest")
        df.attrs["capacity_note"] = body.get("capacity_note")
        return df

    def get_factor_correlation(
        self,
        ticker: str | list[str],
        *,
        factors: list[str] | None = None,
        return_type: str = "l3_residual",
        window_days: int = 252,
        method: str = "pearson",
        as_dataframe: bool = False,
    ) -> dict[str, Any] | pd.DataFrame:
        """POST /correlation — stock vs macro factor correlations (batch-capable).

        Use this for batch requests (list of tickers) or when you need full
        control over the request body. For single-ticker GET requests, see
        `get_factor_correlation_single()`.

        Args:
            ticker: Single ticker or list of tickers to analyze.
            factors: Optional list of macro factor keys (e.g., ["vix", "bitcoin"]).
                     Defaults to all six factors if not specified.
            return_type: Which return series to use ("gross", "l1", "l2", "l3_residual").
            window_days: Trailing window for correlation (20-2000).
            method: "pearson" or "spearman".
            as_dataframe: If True, return a DataFrame with SDK attrs (one row per ticker;
                batch error rows use ``macro_batch_error`` / ``macro_batch_status``).

        Returns:
            Raw API dict unless ``as_dataframe=True`` (then ``pandas.DataFrame``).
        """
        payload: dict[str, Any] = {
            "return_type": return_type,
            "window_days": window_days,
            "method": method,
        }
        if isinstance(ticker, list):
            payload["ticker"] = [resolve_ticker(str(x), self)[0] for x in ticker]
        else:
            t, _ = resolve_ticker(ticker, self)
            payload["ticker"] = t
        if factors is not None:
            payload["factors"] = factors
        body, hdr_lineage, _ = self._transport.request("POST", "/correlation", json=payload)
        if not as_dataframe:
            return body
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(hdr_lineage, RiskLineage.from_metadata(meta))
        if isinstance(ticker, list):
            results = body.get("results")
            if not isinstance(results, list):
                raise ValueError("Batch correlation response missing results array")
            rows = [factor_correlation_batch_item_to_row(x) for x in results]
            df = pd.DataFrame(rows)
            attach_sdk_metadata(
                df,
                lineage,
                kind="macro_correlation_batch",
                legend=COMBINED_ERM3_MACRO_LEGEND,
            )
            return df
        row = factor_correlation_body_to_row(body)
        df = pd.DataFrame([row])
        attach_sdk_metadata(
            df,
            lineage,
            kind="macro_correlation",
            legend=COMBINED_ERM3_MACRO_LEGEND,
        )
        return df

    def get_factor_correlation_single(
        self,
        ticker: str,
        *,
        factors: list[str] | None = None,
        return_type: str = "l3_residual",
        window_days: int = 252,
        method: str = "pearson",
        as_dataframe: bool = False,
    ) -> dict[str, Any] | pd.DataFrame:
        """GET /metrics/{ticker}/correlation — single ticker factor correlations.

        Lightweight GET endpoint for single-ticker correlation queries.
        Preferred over `get_factor_correlation()` when analyzing one ticker
        at a time, as it uses URL parameters and is more cache-friendly.

        Args:
            ticker: Stock ticker symbol (e.g., "AAPL", "NVDA").
            factors: Optional comma-separated list via query param.
                     Provide as Python list (e.g., ["vix", "bitcoin"]).
            return_type: Which return series ("gross", "l1", "l2", "l3_residual").
            window_days: Trailing window for correlation (20-2000, default 252).
            method: "pearson" or "spearman" (default "pearson").
            as_dataframe: If True, return a one-row DataFrame with ``macro_corr_*`` columns
                and SDK attrs (legend includes macro correlation semantics).

        Returns:
            API dict or one-row ``pandas.DataFrame`` when ``as_dataframe=True``.

        Example:
            >>> client = RiskModelsClient.from_env()
            >>> result = client.get_factor_correlation_single(
            ...     "NVDA",
            ...     factors=["vix", "bitcoin"],
            ...     window_days=126
            ... )
            >>> print(result["correlations"]["vix"])
            0.42
        """
        t, _ = resolve_ticker(ticker, self)
        params: dict[str, Any] = {
            "return_type": return_type,
            "window_days": str(window_days),
            "method": method,
        }
        if factors is not None:
            params["factors"] = ",".join(factors)
        body, hdr_lineage, _ = self._transport.request("GET", f"/metrics/{t}/correlation", params=params)
        if not as_dataframe:
            return body
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(hdr_lineage, RiskLineage.from_metadata(meta))
        row = factor_correlation_body_to_row(body)
        df = pd.DataFrame([row])
        attach_sdk_metadata(
            df,
            lineage,
            kind="macro_correlation",
            legend=COMBINED_ERM3_MACRO_LEGEND,
        )
        return df

    def get_macro_factor_series(
        self,
        *,
        factors: list[str] | None = None,
        start: str | None = None,
        end: str | None = None,
        as_dataframe: bool = False,
    ) -> dict[str, Any] | pd.DataFrame:
        """GET /macro-factors — daily macro factor returns (no ticker).

        Long-format rows from Supabase ``macro_factors``: ``factor_key``, ``teo``, ``return_gross``.
        Omit ``factors`` to use all six canonical keys. Default range: five calendar years through today (UTC);
        server enforces a 20-year maximum span.

        Args:
            factors: Optional list of factor keys (e.g. ``[\"bitcoin\", \"vix\"]``).
            start: Inclusive start date ``YYYY-MM-DD``.
            end: Inclusive end date ``YYYY-MM-DD``.
            as_dataframe: If True, return only the ``series`` rows as a DataFrame with SDK attrs.

        Returns:
            Full API JSON (``factors_requested``, ``series``, ``warnings``, …) or a long DataFrame.
        """
        params: dict[str, Any] = {}
        if factors is not None:
            params["factors"] = ",".join(factors)
        if start is not None:
            params["start"] = start
        if end is not None:
            params["end"] = end
        body, hdr_lineage, _ = self._transport.request("GET", "/macro-factors", params=params)
        if not as_dataframe:
            return body
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(hdr_lineage, RiskLineage.from_metadata(meta))
        series = body.get("series") if isinstance(body, dict) else None
        rows = series if isinstance(series, list) else []
        df = pd.DataFrame(rows)
        attach_sdk_metadata(
            df,
            lineage,
            kind="macro_factor_series",
            legend=SHORT_MACRO_SERIES_LEGEND,
        )
        return df

    def batch_analyze(
        self,
        tickers: list[str],
        metrics: list[str],
        *,
        years: int = 1,
        format: FormatType = "json",
        return_lineage: bool = False,
    ) -> dict[str, Any] | tuple[dict[str, Any], RiskLineage] | tuple[pd.DataFrame, RiskLineage]:
        """Batch-analyze multiple tickers via POST /batch/analyze.

        Sends up to 100 tickers in a single request. 25% cheaper per position
        than individual calls.

        Args:
            tickers: List of ticker symbols (up to 100).
            metrics: Which metric sets to include.
            years: Years of history (default 1).
            format: ``"json"`` (default), ``"parquet"``, or ``"csv"``.
            return_lineage: If True and ``format="json"``, return ``(body, lineage)``.

        Returns:
            JSON dict or ``(DataFrame, lineage)`` for parquet/CSV.

        Example:
            >>> body = client.batch_analyze(["NVDA", "AAPL"], ["full_metrics"])
        """
        payload = {
            "tickers": [str(x).strip().upper() for x in tickers],
            "metrics": metrics,
            "years": years,
            "format": format,
        }
        if format == "json":
            body, lineage, _ = self._transport.request("POST", "/batch/analyze", json=payload)
            meta = body.get("_metadata") if isinstance(body, dict) else None
            lineage = RiskLineage.merge(lineage, RiskLineage.from_metadata(meta))
            if return_lineage:
                return body, lineage
            return body
        content, lineage, _ = self._transport.request("POST", "/batch/analyze", json=payload, expect_json=False)
        df = parquet_bytes_to_dataframe(content) if format == "parquet" else csv_bytes_to_dataframe(content)
        df = batch_returns_long_normalize(df)
        attach_sdk_metadata(df, lineage, kind="batch_returns_long")
        return df, lineage

    def analyze_portfolio(
        self,
        positions: PositionsInput,
        *,
        metrics: tuple[str, ...] | list[str] | None = None,
        years: int = 1,
        validate: ValidateMode | None = None,
        include_returns_panel: bool = False,
        er_tolerance: float | None = None,
    ) -> Any:
        """Analyze a weighted portfolio: per-ticker metrics and portfolio-level aggregates.

        Args:
            positions: Portfolio weights — dict, list of tuples, or list of dicts.
            metrics: Metric sets to request (default ``["full_metrics", "hedge_ratios"]``).
            years: Years of history for return-based metrics (default 1).
            validate: Override ER/HR validation mode.
            include_returns_panel: If True, attach xarray panel.
            er_tolerance: Override ER sum tolerance.

        Returns:
            :class:`PortfolioAnalysis` with ``per_ticker``, ``portfolio_hedge_ratios``,
            and ``portfolio_l3_er_weighted_mean``.

        Example:
            >>> pa = client.analyze({"NVDA": 0.5, "AAPL": 0.5})
            >>> print(pa.portfolio_hedge_ratios)
        """
        weights = positions_to_weights(positions)
        mlist = list(metrics) if metrics is not None else ["full_metrics", "hedge_ratios"]
        if include_returns_panel and "returns" not in mlist:
            mlist.append("returns")
        body, lineage = self._batch_json_for_portfolio(list(weights.keys()), mlist, years)
        tol = er_tolerance if er_tolerance is not None else self._er_tolerance
        mode = validate if validate is not None else self._validate_default
        pa = analyze_batch_to_portfolio(
            body,
            weights,
            validate=mode,
            er_tolerance=tol,
            include_returns_long=include_returns_panel,
            response_lineage=lineage,
        )
        if include_returns_panel and pa.returns_long is not None and not pa.returns_long.empty:
            try:
                pa.panel = long_df_to_dataset(pa.returns_long, pa.lineage)
            except ImportError:
                pa.panel = None
        return pa

    analyze = analyze_portfolio

    def exposure_history(
        self,
        tickers: list[str] | tuple[str, ...],
        *,
        start: str | None = None,
        end: str | None = None,
        frequency: Literal["month_end", "daily"] = "month_end",
    ) -> Any:
        """Download the model history for ``tickers`` (POST /portfolio/exposure/history[/daily]).

        ``frequency="daily"`` returns every trading day (one file per year, downloaded and
        combined here); the ETF covariance is month-end either way.

        Only tickers are sent — never position values — so holdings stay on this machine.
        Join the result with your dated holdings locally::

            pack = client.exposure_history(["NVDA", "AMD", "SPY"])
            series = pack.exposure({"2024-06-28": {"NVDA": 100_000, "AMD": -50_000}})

        History starts where the full estimation window is covered: hedge ratios from
        2010-12-08, explained-risk / residual shares and ``stock_var`` from 2011-12-07,
        ``lstar_level`` from 2013-01-01 (null before; nothing earlier is served). ``start``
        defaults to 2010-12-08 and an earlier ``start`` is moved up to it; the API then
        returns ``before_served_history`` warnings, re-raised here as Python warnings.
        ``pack.history_available_from`` lists each column's first date. The default L*
        basis excludes every name before 2013-01-01; use ``basis="l3"`` for earlier dates.

        Priced per call by names delivered: month-end $1.25 up to 25, $5.00 above 25;
        ``frequency="daily"`` $2.50 up to 25, $10.00 above 25.

        Returns:
            :class:`riskmodels.exposure_history.ExposureHistoryPack`.
        """
        import httpx

        from .exposure_history import load_pack

        body: dict[str, Any] = {"tickers": [str(t).upper() for t in tickers]}
        if start:
            body["start"] = start
        if end:
            body["end"] = end
        path = "/portfolio/exposure/history/daily" if frequency == "daily" else "/portfolio/exposure/history"
        meta, _lineage, _r = self._transport.request("POST", path, json=body)
        files = meta.get("files", {}) if isinstance(meta, dict) else {}
        name_urls = [p["url"] for p in files["names"].get("parts", [])] or [files["names"]["url"]]
        # Signed storage URLs: fetched without the API key (storage rejects non-JWT bearers).
        with httpx.Client(timeout=300.0, follow_redirects=True) as dl:
            names = []
            for u in name_urls:
                r = dl.get(u)
                r.raise_for_status()
                names.append(r.content)
            cov = dl.get(files["cov"]["url"])
            cov.raise_for_status()
        return load_pack(names, cov.content, meta)

    def pair_trade_neutralization(
        self,
        long_ticker: str,
        short_ticker: str,
        dollars: float,
        *,
        leverage_cap: float | None = None,
        cap_basis: Literal["overlay", "total"] = "overlay",
    ) -> PairTradeNeutralization:
        """Neutralize a long/short pair's factor risk via a netted ETF overlay.

        Builds a DOLLAR-NEUTRAL pair (equal ``dollars`` per leg, opposite
        signs) and hedges each leg to its OWN ``statistical_lstar``, netting
        the ETF legs into the headline ``recommended`` trade (may be a mixed
        level, e.g. long L3 / short L1). The naive/L1/L2/L3 ``levels`` table is
        returned as a comparison artifact. Fetch-then-compute, no rendering —
        mirrors :meth:`analyze_portfolio`.

        Args:
            long_ticker: Symbol held long (e.g. ``"INTC"``).
            short_ticker: Symbol sold short (e.g. ``"AMD"``).
            dollars: Per-leg notional in dollars (> 0); both legs sized equally
                (asymmetric long $X / short $Y is out of scope for v1).
            leverage_cap: Override the leverage cap. Defaults to the ticker's
                ``leverage_cap_applied`` (else 2.0x). A long/short pair is
                ~2.0x gross before any hedge.
            cap_basis: Which gross the cap FLAG binds on — ``"overlay"``
                (default, hedge legs only) or ``"total"`` (pair + hedge legs).
                It sets ``capped_by_leverage``; it does not change which trade
                is recommended (that is Lstar-driven).

        Returns:
            :class:`PairTradeNeutralization` — ``recommended`` (the netted
            per-leg-Lstar trade), ``recommended_level`` (label like ``"L3"`` or
            ``"L3/L1"``), the ``levels`` comparison table, and
            ``summary_dict()`` / ``recommended_trade_dataframe()`` serializers.

        Example:
            >>> pn = client.pair_trade_neutralization("INTC", "AMD", 10_000)
            >>> pn.recommended_level
            'L3'
        """
        return PairTradeNeutralization.from_tickers(
            self, long_ticker, short_ticker, dollars,
            leverage_cap=leverage_cap, cap_basis=cap_basis,
        )

    def get_metrics_snapshot_pdf(self, ticker: str) -> tuple[bytes, RiskLineage]:
        """Download a single-name risk snapshot as a PDF report.

        Args:
            ticker: Stock ticker symbol (e.g., ``"NVDA"``).

        Returns:
            Tuple of ``(pdf_bytes, lineage)``.

        Example:
            >>> pdf_bytes, lineage = client.get_metrics_snapshot_pdf("NVDA")
            >>> Path("nvda_snapshot.pdf").write_bytes(pdf_bytes)
        """
        t, _ = resolve_ticker(ticker, self)
        path = f"/metrics/{quote(t, safe='')}/snapshot.pdf"
        data, lineage, _r = self._transport.request("GET", path, expect_json=False)
        return data, lineage

    def post_portfolio_risk_snapshot_pdf(
        self,
        positions: PositionsInput,
        *,
        title: str | None = None,
        as_of_date: str | None = None,
    ) -> tuple[bytes, RiskLineage]:
        """Generate a portfolio risk snapshot as a PDF report.

        Args:
            positions: Portfolio weights — dict, list of tuples, or list of dicts.
            title: Optional title for the PDF header.
            as_of_date: Optional date override (``YYYY-MM-DD``).

        Returns:
            Tuple of ``(pdf_bytes, lineage)``.

        Example:
            >>> pdf, _ = client.post_portfolio_risk_snapshot_pdf(
            ...     [("NVDA", 0.3), ("AAPL", 0.7)], title="My Portfolio"
            ... )
        """
        weights = positions_to_weights(positions)
        body: dict[str, Any] = {
            "format": "pdf",
            "positions": [{"ticker": k, "weight": float(v)} for k, v in weights.items()],
        }
        if title is not None:
            body["title"] = title
        if as_of_date is not None:
            body["as_of_date"] = as_of_date
        data, lineage, _r = self._transport.request(
            "POST",
            "/portfolio/risk-snapshot",
            json=body,
            expect_json=False,
        )
        return data, lineage

    def post_portfolio_risk_snapshot(
        self,
        positions: PositionsInput,
        *,
        title: str | None = None,
        as_of_date: str | None = None,
        include_diversification: bool = False,
        window_days: int = 252,
    ) -> tuple[dict, RiskLineage]:
        """Generate a portfolio risk snapshot as structured JSON.

        Args:
            positions: Portfolio weights — dict, list of tuples, or list of dicts.
            title: Optional title for the snapshot.
            as_of_date: Optional date override (``YYYY-MM-DD``).
            include_diversification: If True, include diversification metrics.
            window_days: Trailing window for diversification (default 252).

        Returns:
            Tuple of ``(data_dict, lineage)``.

        Example:
            >>> data, lineage = client.post_portfolio_risk_snapshot(
            ...     {"NVDA": 0.5, "AAPL": 0.5}, include_diversification=True
            ... )
        """
        weights = positions_to_weights(positions)
        body: dict[str, Any] = {
            "format": "json",
            "positions": [{"ticker": k, "weight": float(v)} for k, v in weights.items()],
        }
        if title is not None:
            body["title"] = title
        if as_of_date is not None:
            body["as_of_date"] = as_of_date
        if include_diversification:
            body["include_diversification"] = True
            body["window_days"] = window_days
        data, lineage, _r = self._transport.request(
            "POST",
            "/portfolio/risk-snapshot",
            json=body,
        )
        return data, lineage

    def snapshot(
        self,
        positions: PositionsInput,
        *,
        lookback_days: int = 252,
        mode: Literal["frozen"] = "frozen",
        benchmark: str | None = None,
    ) -> tuple[dict, RiskLineage]:
        """Canonical v3 portfolio snapshot via ``POST /api/snapshot``.

        Returns the full snapshot bundle: variance decomposition, per-position hedge ratios,
        attribution time series, dominant drivers, and concentration flags.

        Args:
            positions: Portfolio weights — dict, list of tuples, or list of dicts.
            lookback_days: Trading-day window for attribution + cumulative return (default 252).
            mode: Weight handling mode (``"frozen"``).
            benchmark: Optional benchmark ticker for relative attribution.

        Returns:
            Tuple of ``(data_dict, lineage)`` matching the ``CanonicalSnapshotResponse`` shape.

        Example:
            >>> data, lineage = client.snapshot(
            ...     {"NVDA": 0.5, "AAPL": 0.5}, lookback_days=120
            ... )
            >>> data["snapshot"]["variance_decomposition"]
        """
        weights = positions_to_weights(positions)
        body: dict[str, Any] = {
            "type": "portfolio",
            "portfolio": [{"ticker": k, "weight": float(v)} for k, v in weights.items()],
            "lookback_days": lookback_days,
            "mode": mode,
        }
        if benchmark is not None:
            body["benchmark"] = benchmark
        data, lineage, _r = self._transport.request(
            "POST",
            "/snapshot",
            json=body,
        )
        return data, lineage

    def snapshot_panel(
        self,
        entity_kind: str,
        subject_id: str,
        slug: str,
        *,
        format: Literal["png", "json", "svg"] = "png",
        version: str = "v1",
        as_of: str = "latest",
        tickers: list[str] | None = None,
    ) -> tuple[bytes | dict, RiskLineage]:
        """Fetch one snapshot panel via ``GET /api/snapshot/{kind}/{id}/panels/{slug}``.

        Stock panels (O.6): ``l3_explained_risk_hbar``, ``hedge_notionals_hbar``,
        ``hedge_depth_retained``, ``watchlist_er_stacked``, ``_full`` (DD page).
        Institutional DD figure units (``dd_peer_dna``, …) are batch
        pre-rendered for a hot ticker cohort; outside it the route returns
        501 with a request path (service@riskmodels.app).

        Args:
            entity_kind: ``stock`` | ``fund`` | ``filer_13f`` | …
            subject_id: Ticker (``CRM``) or ``BW-STOCK-CRM``; use ``WATCHLIST``
                with ``tickers=`` for ``watchlist_er_stacked``.
            slug: Panel artifact slug (or ``_full`` for the composed DD page).
            format: ``png`` (default), ``json``, or ``svg``.
            version: Artifact version (default ``v1``).
            as_of: ``latest`` or ISO date.
            tickers: Optional watchlist tickers for ``watchlist_er_stacked``.

        Returns:
            ``(png_bytes, lineage)`` for binary formats, or ``(dict, lineage)``
            when ``format="json"``.
        """
        from urllib.parse import quote, urlencode

        kind = entity_kind.strip().lower()
        sid = subject_id.strip()
        path = (
            f"/snapshot/{quote(kind, safe='')}/"
            f"{quote(sid, safe='')}/panels/{quote(slug, safe='')}"
        )
        q: dict[str, str] = {
            "format": format,
            "version": version,
            "as_of": as_of,
        }
        if tickers:
            q["tickers"] = ",".join(t.strip().upper() for t in tickers)
        qs = urlencode(q)
        data, lineage, _r = self._transport.request(
            "GET",
            f"{path}?{qs}",
            expect_json=(format == "json"),
        )
        return data, lineage

    def snapshot_ticker(
        self,
        ticker: str,
        *,
        lookback_days: int = 252,
        mode: Literal["frozen"] = "frozen",
        benchmark: str | None = None,
    ) -> tuple[dict, RiskLineage]:
        """Canonical v3 single-ticker snapshot via ``POST /api/snapshot`` with ``type="ticker"``.

        Returns the same ``CanonicalSnapshotResponse`` shape as :meth:`snapshot`, with
        ``snapshot.ticker_meta`` populated (sector_etf, subsector_etf, asset_type, factors).

        Per Snapshot Architecture v3 this is the canonical surface for stock-level analysis;
        :meth:`get_metrics` and :meth:`decompose` remain available as internal building blocks.

        Args:
            ticker: US equity ticker (case-insensitive).
            lookback_days: Trading-day window for attribution + cumulative return (default 252).
            mode: Weight handling mode (``"frozen"``).
            benchmark: Optional benchmark ticker for relative attribution.

        Returns:
            Tuple of ``(data_dict, lineage)`` matching the ``CanonicalSnapshotResponse`` shape.

        Example:
            >>> data, lineage = client.snapshot_ticker("NVDA", lookback_days=120)
            >>> data["snapshot"]["ticker_meta"]["factors"]
            ['SPY', 'XLK', 'SMH']
        """
        body: dict[str, Any] = {
            "type": "ticker",
            "ticker": ticker,
            "lookback_days": lookback_days,
            "mode": mode,
        }
        if benchmark is not None:
            body["benchmark"] = benchmark
        data, lineage, _r = self._transport.request(
            "POST",
            "/snapshot",
            json=body,
        )
        return data, lineage

    # -------------------------------------------------------------------
    # Funds API (Stages A–D.1, per docs/FUNDS_API_BUILD_STATUS.md)
    # -------------------------------------------------------------------
    # All endpoints are GET except /api/data/funds/batch. Per-fund methods
    # take a ``bw_fund_id`` (BlueWater fund identifier); per-cohort methods
    # take a 9-box style ``slug`` (e.g. ``"large-cap-growth"``). The
    # composed snapshots (``get_fund_snapshot`` / ``get_style_snapshot``)
    # are the canonical Funds analytical surface — they pre-bundle
    # holdings, hedge, portfolio time series, and cohort context.

    def get_fund(self, bw_fund_id: str) -> dict[str, Any]:
        """Latest fund metrics row (Stage B.1, ``$0.005``)."""
        data, _lineage, _r = self._transport.request(
            "GET", f"/funds/{quote(bw_fund_id, safe='')}"
        )
        return data

    def get_fund_portfolio(
        self,
        bw_fund_id: str,
        *,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> dict[str, Any]:
        """Per-fund portfolio time series from ``ds_portfolio.zarr`` (B.2.a, ``$0.005``)."""
        params: dict[str, str] = {}
        if start_date is not None:
            params["start_date"] = start_date
        if end_date is not None:
            params["end_date"] = end_date
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/funds/{quote(bw_fund_id, safe='')}/portfolio",
            params=params or None,
        )
        return data

    def get_fund_attribution_history(
        self,
        bw_fund_id: str,
        *,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> dict[str, Any]:
        """Daily attribution of the fund's reported books (``$0.02``).

        Market, sector, subsector and residual legs with weights changing at
        each report date (``history_kind="actual"``,
        ``time_basis="period_of_report"``). The series starts at
        ``first_reliable_date`` (rule in ``first_reliable_rule``); sessions
        outside the coverage rule after it carry null legs. ``series`` holds
        parallel arrays keyed ``teo``, ``gross``, ``market``, ``sector``,
        ``subsector``, ``residual``, ``coverage``.
        """
        params: dict[str, str] = {}
        if start_date is not None:
            params["start_date"] = start_date
        if end_date is not None:
            params["end_date"] = end_date
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/funds/{quote(bw_fund_id, safe='')}/attribution-history",
            params=params or None,
        )
        return data

    def get_fund_holdings(
        self,
        bw_fund_id: str,
        *,
        limit: int | None = None,
        as_of: str | None = None,
        time_basis: str | None = None,
    ) -> dict[str, Any]:
        """Top-N holdings, optionally selected point in time (B.2.b, ``$0.005``).

        ``as_of`` requires ``time_basis``: ``"report_date"`` (book for the period
        ending on or before ``as_of``, may be filed later) or ``"available_date"``
        (book filed on or before ``as_of``, no look-ahead). ``time_basis`` only
        selects a dated book and therefore also requires ``as_of``.
        """
        if time_basis is not None and as_of is None:
            raise ValueError(
                "as_of is required with time_basis; for example, "
                "as_of='2020-06-30', time_basis='available_date'"
            )
        if as_of is not None and time_basis is None:
            raise ValueError(
                "time_basis is required with as_of: 'report_date' or 'available_date'"
            )
        params: dict[str, str] = {}
        if limit is not None:
            params["limit"] = str(limit)
        if as_of is not None:
            params["as_of"] = as_of
        if time_basis is not None:
            params["time_basis"] = time_basis
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/funds/{quote(bw_fund_id, safe='')}/holdings",
            params=params or None,
        )
        return data

    def get_fund_hedge(self, bw_fund_id: str) -> dict[str, Any]:
        """L1/L2/L3 hedge ratios from ``ds_hr.zarr`` (B.2.c, ``$0.005``)."""
        data, _lineage, _r = self._transport.request(
            "GET", f"/funds/{quote(bw_fund_id, safe='')}/hedge"
        )
        return data

    def get_fund_nav(
        self,
        bw_fund_id: str,
        *,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> dict[str, Any]:
        """Per-fund yfinance NAV time series from ``ds_nav.zarr`` (B.2.d, ``$0.005``)."""
        params: dict[str, str] = {}
        if start_date is not None:
            params["start_date"] = start_date
        if end_date is not None:
            params["end_date"] = end_date
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/funds/{quote(bw_fund_id, safe='')}/nav",
            params=params or None,
        )
        return data

    def get_fund_snapshot(self, bw_fund_id: str) -> dict[str, Any]:
        """Composed JSON fund tearsheet (D.1, ``$0.01``).

        Bundles registry + holdings + L1/L2/L3 hedge + 12-month portfolio
        time series + cohort rank context in one call.
        """
        data, _lineage, _r = self._transport.request(
            "GET", f"/funds/snapshot/{quote(bw_fund_id, safe='')}"
        )
        return data

    def get_style(self, slug: str) -> dict[str, Any]:
        """Latest 9-box cohort metrics (EW + MV) (Stage C.0, ``$0.005``)."""
        data, _lineage, _r = self._transport.request(
            "GET", f"/funds/style/{quote(slug, safe='')}"
        )
        return data

    def get_style_rankings(
        self,
        slug: str,
        cohort_type: str,
        *,
        metric: str,
        period_window: str = "1m",
        weighting: str = "mv",
        limit: int | None = None,
    ) -> dict[str, Any]:
        """Top-N rankings within a 9-box cell (C.1, ``$0.005``).

        Args:
            cohort_type: ``"symbol"``, ``"sector"``, or ``"fund"``.
            metric: Required ranking metric (e.g. ``"return"``, ``"er"``).
            period_window: ``"1m"`` | ``"3m"`` | ``"12m"`` | ``"36m"``.
            weighting: ``"mv"`` (market-value, default) or ``"ew"`` (equal-weight).
            limit: Top-N (server default applies if omitted).
        """
        params: dict[str, str] = {
            "metric": metric,
            "period_window": period_window,
            "weighting": weighting,
        }
        if limit is not None:
            params["limit"] = str(limit)
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/funds/style/{quote(slug, safe='')}/rankings/{quote(cohort_type, safe='')}",
            params=params,
        )
        return data

    def get_style_portfolio(
        self,
        slug: str,
        *,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> dict[str, Any]:
        """Per-cell time series from Slice 6 zarr (C.2, ``$0.005``)."""
        params: dict[str, str] = {}
        if start_date is not None:
            params["start_date"] = start_date
        if end_date is not None:
            params["end_date"] = end_date
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/funds/style/{quote(slug, safe='')}/portfolio",
            params=params or None,
        )
        return data

    def get_style_holdings(
        self, slug: str, *, limit: int | None = None
    ) -> dict[str, Any]:
        """Top-N cohort holdings from Slice 5b zarr (C.3, ``$0.005``)."""
        params = {"limit": str(limit)} if limit is not None else None
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/funds/style/{quote(slug, safe='')}/holdings",
            params=params,
        )
        return data

    def get_style_snapshot(self, slug: str) -> dict[str, Any]:
        """Composed JSON 9-box cohort tearsheet (D.1, ``$0.005``).

        The differentiated wedge — pre-bundles cohort returns, top funds,
        top holdings, and concentration metrics for one call.
        """
        data, _lineage, _r = self._transport.request(
            "GET", f"/funds/style/{quote(slug, safe='')}/snapshot"
        )
        return data

    # -------------------------------------------------------------------
    # Bench-active signals (bench_active_signals.md)
    #
    # One route — /api/data/benchmark-fit — two planes:
    #   * static benches (SPY, 70/30, bw_bench_id) — free gateway plane.
    #   * custom benches (ff_own, cell_<slug>, all) — billed $0.005/call
    #     (capability ``bench-active-custom``), parity with per-entity reads.
    # -------------------------------------------------------------------

    #: The 9-box style cells, as accepted by ``benchmark="cell_<slug>"``.
    STYLE_CELL_SLUGS: tuple[str, ...] = (
        "large-value",
        "large-blend",
        "large-growth",
        "mid-value",
        "mid-blend",
        "mid-growth",
        "small-value",
        "small-blend",
        "small-growth",
    )

    #: Static benchmark aliases mirrored from the server-side benchmark
    #: catalog (``mcp/data/benchmark_master.json``; alias → bw_bench_id).
    STATIC_BENCHMARK_ALIASES: dict[str, str] = {
        "SPY": "BW-BENCH-SPY",
        "S&P 500": "BW-BENCH-SPY",
        "SP500": "BW-BENCH-SPY",
        "SPX": "BW-BENCH-SPY",
        "IVV": "BW-BENCH-SPY",
        "70/30": "BW-BENCH-EQ70-30",
        "EQ70-30": "BW-BENCH-EQ70-30",
        "70-30-large-small": "BW-BENCH-EQ70-30",
        "US-LARGE-SMALL-70-30": "BW-BENCH-EQ70-30",
    }

    #: Client-side mirror of the server readiness registry
    #: (``lib/benchmark-registry.ts``). Benches marked ``"development"`` are
    #: blocked server-side with HTTP 409 (never billed) until promoted.
    BENCHMARK_READINESS: dict[str, dict[str, str]] = {
        "BW-BENCH-SPY": {
            "status": "development",
            "notes": "trailing teos hollow — writer staleness, Funds_DAG follow-up",
        },
        "BW-BENCH-EQ70-30": {
            "status": "development",
            "notes": "trailing teos hollow — writer staleness, Funds_DAG follow-up",
        },
        "BW-BENCH-EQ-LARGE-VALUE-60-40": {
            "status": "development",
            "notes": "single-teo surface — no history depth; not in the API alias catalog",
        },
        "ff_own": {"status": "live", "notes": "verified: cap_coverage 0.996"},
        "cell_large-value": {"status": "live", "notes": "249 teos, no hollow trailing"},
        "cell_large-blend": {"status": "live", "notes": "249 teos, no hollow trailing"},
        "cell_large-growth": {"status": "live", "notes": "249 teos, no hollow trailing"},
        "cell_mid-value": {
            "status": "development",
            "notes": "GCS store named Mid-Cap_Value vs slug mapping Mid_Value (404)",
        },
        "cell_mid-blend": {
            "status": "development",
            "notes": "GCS store named Mid-Cap_Blend vs slug mapping Mid_Blend (404)",
        },
        "cell_mid-growth": {
            "status": "development",
            "notes": "GCS store named Mid-Cap_Growth vs slug mapping Mid_Growth (404)",
        },
        "cell_small-value": {"status": "live", "notes": "249 teos, no hollow trailing"},
        "cell_small-blend": {"status": "live", "notes": "249 teos, no hollow trailing"},
        "cell_small-growth": {"status": "live", "notes": "249 teos, no hollow trailing"},
    }

    def list_benchmarks(self) -> dict[str, Any]:
        """The bench registry accepted by :meth:`get_benchmark_fit`.

        Client-side constant mirroring the server-side registry (static
        aliases from the benchmark catalog + the 9 style-cell slugs +
        ``ff_own`` + ``all``). ``ff_own``/``cell_*``/``all`` are billed
        ($0.005, ``bench-active-custom``); static benches are free.

        ``readiness`` mirrors the server-side readiness gate
        (``lib/benchmark-registry.ts``): benches marked ``"development"``
        (hollow trailing teos, shallow history, unverifiable stores) are
        blocked with HTTP 409 — never billed — until promoted. Shown here
        for transparency; the server is authoritative.
        """
        return {
            "static_aliases": dict(self.STATIC_BENCHMARK_ALIASES),
            "custom": {
                "ff_own": "Free-float-cap weight of the subject's own holdings (billed)",
                "all": "Fan-out: SPY + ff_own + declared style cell (billed, one call)",
            },
            "style_cells": [f"cell_{slug}" for slug in self.STYLE_CELL_SLUGS],
            "pricing": {
                "static": "free (gateway plane)",
                "custom": "$0.005/call (capability bench-active-custom)",
            },
            "readiness": {k: dict(v) for k, v in self.BENCHMARK_READINESS.items()},
        }

    def get_benchmark_fit(
        self,
        subject: str,
        benchmark: str = "SPY",
        as_of: str | None = None,
        top: int = 10,
        as_dataframe: bool = False,
    ) -> dict[str, Any] | pd.DataFrame:
        """Fit a portfolio surface against a benchmark (active weights).

        ``GET /api/data/benchmark-fit`` — active share, active-weight RMS
        (coarse tracking-error proxy), overlap, and the top over/underweights
        at a common teo (the subject's latest teo ≤ ``as_of``; the benchmark
        at its latest teo ≤ the subject's).

        Args:
            subject: A ``BW-*`` portfolio id (``BW-FUND-…``, ``BW-FILER-…``,
                ``BW-ETF-…``) or an ETF ticker (→ ``BW-ETF-{TICKER}``).
            benchmark: Static alias/bw_bench_id (``"SPY"``, ``"70/30"``, … —
                free) or a custom bench — ``"ff_own"`` (free-float-cap
                benchmark of the subject's own holdings), ``"cell_<slug>"``
                (9-box style-cell MV surface, e.g. ``"cell_large-growth"``),
                or ``"all"`` (SPY + ff_own + declared cell in one call).
                Custom benches are billed $0.005/call
                (``bench-active-custom``).
            as_of: Optional ``YYYY-MM-DD`` upper bound on the subject teo.
            top: Top-N over/underweights (server default 10, max 100).
            as_dataframe: If True, return the top over/underweights as a
                DataFrame (columns: benchmark_context_id, direction,
                bw_sym_id, subject_weight, benchmark_weight, active_weight);
                for ``benchmark="all"`` the rows of every fit are stacked.

        Returns:
            The fit payload (single fit dict, or ``{"fits": [...], "omitted":
            [...]}`` for ``benchmark="all"``), or a DataFrame when
            ``as_dataframe=True``.

        Raises:
            riskmodels.exceptions.APIError: ``status_code == 409`` when the
                requested benchmark is under development (readiness gate —
                see :meth:`list_benchmarks` ``readiness``; never billed).
        """
        params: dict[str, str] = {"subject": subject, "benchmark": benchmark}
        if as_of is not None:
            params["as_of"] = as_of
        if top is not None:
            params["top"] = str(top)
        data, _lineage, _r = self._transport.request(
            "GET", "/data/benchmark-fit", params=params
        )
        if not as_dataframe:
            return data

        fits = data.get("fits") if isinstance(data, dict) else None
        if not fits and isinstance(data, dict) and "active_share" in data:
            fits = [data]
        rows: list[dict[str, Any]] = []
        for fit in fits or []:
            bench_id = fit.get("benchmark_context_id")
            for direction, key in (
                ("over", "top_overweights"),
                ("under", "top_underweights"),
            ):
                for r in fit.get(key) or []:
                    rows.append(
                        {
                            "benchmark_context_id": bench_id,
                            "direction": direction,
                            "bw_sym_id": r.get("bw_sym_id"),
                            "subject_weight": r.get("subject_weight"),
                            "benchmark_weight": r.get("benchmark_weight"),
                            "active_weight": r.get("active_weight"),
                        }
                    )
        return pd.DataFrame(
            rows,
            columns=[
                "benchmark_context_id",
                "direction",
                "bw_sym_id",
                "subject_weight",
                "benchmark_weight",
                "active_weight",
            ],
        )

    # -------------------------------------------------------------------
    # End funds API
    # -------------------------------------------------------------------
    # Note: /api/data/funds/* routes (Stage A — registry / search /
    # batch / style members / funds-latest) are intentionally not exposed
    # in this SDK. They are service-to-service only (gateway auth keyed
    # to RISKMODELS_API_SERVICE_KEY, not user-Bearer), used by .net and
    # internal sync code paths. End users should compose with
    # ``get_fund`` / ``get_style`` / the snapshot methods above.

    # -------------------------------------------------------------------
    # 13F Filers API (D.8 Phase 1; D.8.39 bi-temporal params)
    #
    # Surface mirror of the funds API but partitioned by filer_type ×
    # aum_tier rather than equity_style_9box. NAV is permanently absent
    # by design (filers have no NAV time series). Hedge ratios are
    # Phase 3 (D.8.10).
    #
    # Bi-temporal convention (house rule — never collapse the two axes):
    #   * ``report_date`` = VALID time: the quarter-end the holdings
    #     describe (the 13F ``teo``).
    #   * ``filing_date`` = KNOWLEDGE time: when the surviving submission
    #     for that quarter hit EDGAR (typically report_date + ~45 days).
    #   * ``as_of`` selects on knowledge time and never silently falls
    #     back: the response's ``as_of_basis`` states which axis actually
    #     resolved the selection — ``"filing_date"`` (true knowledge
    #     mode) or ``"report_date"`` (labeled fallback on pre-1.4-schema
    #     zarrs without per-quarter filing dates, which overstates what
    #     was knowable by up to the filing lag).
    #
    # Plan: BWMACRO/docs/13f_pipeline_plan.md
    # -------------------------------------------------------------------

    def search_filers(
        self,
        q: str | None = None,
        *,
        filer_type: str | None = None,
        aum_tier: str | None = None,
        modelable_only: bool = False,
        limit: int = 50,
    ) -> dict[str, Any]:
        """Search the 13F filer universe (free, no per-request cost).

        Args:
            q: Full-text search on name, CIK, or LEI.
            filer_type: Exact match (e.g. 'hedge_fund', 'investment_adviser').
            aum_tier: Exact match.
            modelable_only: If True, restrict to filers passing the
                modelability gate (BWMACRO/docs/13f_pipeline_plan.md §6).
            limit: Max rows (default 50, capped 500).

        Returns:
            ``{"results": [FilerRow, ...]}``

        Example:
            >>> hits = client.search_filers("Berkshire", limit=10)
            >>> hits["results"][0]["bw_filer_id"]
            'BW-FILER-CIK0001067983'
        """
        params: dict[str, str] = {"limit": str(min(max(int(limit), 1), 500))}
        if q is not None:
            params["q"] = q
        if filer_type is not None:
            params["filer_type"] = filer_type
        if aum_tier is not None:
            params["aum_tier"] = aum_tier
        if modelable_only:
            params["modelable_only"] = "true"
        data, _lineage, _r = self._transport.request(
            "GET", "/13f/filers/search", params=params
        )
        return data

    def get_filer(self, bw_filer_id: str) -> dict[str, Any]:
        """Latest 13F filer metrics (Stage 1, ``$0.005``).

        Returns diagnostics, AUM (total + in-ERM3), portfolio-derived
        9-box style attribution, and modelability flag. Return components
        are NULL until D.8 Phase 2.

        Bi-temporal lineage rides in the body: the latest metrics row
        carries ``report_date`` (valid time — the quarter-end the
        holdings describe), ``filing_date`` (knowledge time — when the
        13F hit EDGAR), and ``extracted_at`` (when we ingested it).
        The same stamps are mirrored on the ``X-Data-As-Of`` /
        ``X-Data-Filing-Date`` response headers.

        Args:
            bw_filer_id: Canonical filer id (e.g.
                ``"BW-FILER-CIK0001067983"``).

        Raises:
            APIError: ``status_code=404`` when the filer id is unknown.
        """
        data, _lineage, _r = self._transport.request(
            "GET", f"/13f/filers/{quote(bw_filer_id, safe='')}"
        )
        return data

    def get_filer_holdings(
        self,
        bw_filer_id: str,
        *,
        limit: int | None = None,
        as_of: str | None = None,
        offset: int | None = None,
    ) -> dict[str, Any]:
        """Top-N filer holdings at the latest teo (``$0.005``).

        Each holding carries ``security_id`` (post-D.8.1 = bw_sym_id;
        pre-migration = a raw 9-char security identifier), ``adj_mv``,
        and ``weight``.

        Bi-temporal stamps are body fields (D.8.39): ``report_date``
        (valid time — the quarter-end the holdings describe),
        ``filing_date`` (knowledge time — when that quarter's surviving
        13F submission hit EDGAR; null on pre-1.4-schema zarrs), and
        ``as_of_basis`` — which axis resolved the quarter selection.

        Knowledge mode: with ``as_of``, the server returns the latest
        quarter *FILED* by that date (``filing_date <= as_of``), i.e.
        what an investor could actually have known — not the latest
        quarter-end on or before it. ``as_of`` never silently falls
        back: on zarrs without per-quarter filing dates the server
        selects on ``report_date <= as_of`` and labels the response
        ``as_of_basis="report_date"`` (which overstates what was
        knowable by up to the ~45-day filing lag);
        ``as_of_basis="filing_date"`` marks true knowledge mode.

        The selected quarter's surviving submission also reports its
        filing identity at the response root — one accession state per
        quarter, not per holding row:

        * ``accession_number`` — EDGAR accession of that submission.
        * ``filing_type`` — the SEC **form type**, not the report
          quarter: ``"13F-HR"`` (original holdings report),
          ``"13F-HR/A"`` (amendment), ``"13F-NT"`` (notice), ...
        * ``amendment_type`` — cover-page semantics: ``"ORIGINAL"``,
          ``"RESTATEMENT"`` (replaces the prior holdings in full),
          ``"NEW_HOLDINGS"`` (adds to them), or ``"UNKNOWN"`` (an
          amendment that didn't declare which).

        All three are ``None`` on panels published before the
        accession-vintage stores. ``amendment_type`` is never inferred
        from a ``/A`` suffix, so ``None`` means "not classified
        upstream" — distinct from the ``"UNKNOWN"`` value. To branch on
        "is this an amendment at all", test ``filing_type``; use
        ``amendment_type`` only for restatement-vs-new-holdings.

        Args:
            bw_filer_id: Canonical filer id (e.g.
                ``"BW-FILER-CIK0001067983"``).
            limit: Rows per page (server default 25, capped 1000).
            as_of: Optional knowledge-mode date, ``YYYY-MM-DD``.
            offset: Page past the first ``limit`` rows of the ``adj_mv``
                ranking. The response carries ``offset`` and
                ``next_offset`` (``None`` on the last page); loop until it
                is ``None`` to read a book of more than 1,000 rows. Books
                deeper than 50,000 rows stop there and carry
                ``truncated_at_max_depth=True``.

        Bare or unpadded CIKs (``"1067983"``, ``"0001067983"``) resolve to
        the same filer as ``"BW-FILER-CIK0001067983"``.

        Raises:
            APIError: ``status_code=404`` when the filer is unknown, has
                no holdings panel, or — with ``as_of`` — no holdings
                were known by the requested date (the server's
                as_of-specific message is preserved).
        """
        params: dict[str, str] = {}
        if limit is not None:
            params["limit"] = str(limit)
        if as_of is not None:
            params["as_of"] = as_of
        if offset is not None:
            params["offset"] = str(int(offset))
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/13f/filers/{quote(bw_filer_id, safe='')}/holdings",
            params=params or None,
        )
        return data

    def get_filer_portfolio(
        self,
        bw_filer_id: str,
        *,
        start_date: str | None = None,
        end_date: str | None = None,
        as_of: str | None = None,
    ) -> dict[str, Any]:
        """Per-filer portfolio time series (``$0.005``).

        Diagnostics + AUM + ERM3 coverage + portfolio style attribution
        per quarter-end teo. Return components NULL until Phase 2.

        Each row carries its own per-quarter ``filing_date`` (knowledge
        time — when that quarter's surviving 13F submission hit EDGAR;
        null on pre-1.4-schema zarrs) alongside ``teo`` (valid time,
        the report_date quarter-end), so an API-only consumer can build
        an availability-date-correct point-in-time panel (D.8.39).

        Knowledge mode: with ``as_of``, rows are filtered to quarters
        *FILED* by that date (``filing_date <= as_of``). ``as_of`` never
        silently falls back: the response echoes ``as_of`` and
        ``as_of_basis`` — ``"filing_date"`` for true knowledge mode, or
        ``"report_date"`` when the zarr has no per-quarter filing dates
        and the server selected on ``teo <= as_of`` instead (labeled
        fallback; overstates what was knowable by up to the ~45-day
        filing lag).

        Args:
            bw_filer_id: Canonical filer id (e.g.
                ``"BW-FILER-CIK0001067983"``).
            start_date: Inclusive valid-time window start, ``YYYY-MM-DD``.
            end_date: Inclusive valid-time window end, ``YYYY-MM-DD``.
            as_of: Optional knowledge-mode date, ``YYYY-MM-DD``.

        Raises:
            APIError: ``status_code=404`` when the filer is unknown, has
                no portfolio history, or — with ``as_of`` — no history
                was known by the requested date (the server's
                as_of-specific message is preserved).
        """
        params: dict[str, str] = {}
        if start_date is not None:
            params["start_date"] = start_date
        if end_date is not None:
            params["end_date"] = end_date
        if as_of is not None:
            params["as_of"] = as_of
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/13f/filers/{quote(bw_filer_id, safe='')}/portfolio",
            params=params or None,
        )
        return data

    def get_filer_attribution_history(
        self,
        bw_filer_id: str,
        *,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> dict[str, Any]:
        """Daily attribution of the 13F filer's reported books (``$0.02``).

        Market, sector, subsector and residual legs with weights changing at
        each report date (``history_kind="actual"``,
        ``time_basis="period_of_report"``). The series starts at
        ``first_reliable_date`` (rule in ``first_reliable_rule``); sessions
        outside the coverage rule after it carry null legs. ``series`` holds
        parallel arrays keyed ``teo``, ``gross``, ``market``, ``sector``,
        ``subsector``, ``residual``, ``coverage``.
        """
        params: dict[str, str] = {}
        if start_date is not None:
            params["start_date"] = start_date
        if end_date is not None:
            params["end_date"] = end_date
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/13f/filers/{quote(bw_filer_id, safe='')}/attribution-history",
            params=params or None,
        )
        return data

    def get_filer_concentration(
        self,
        bw_filer_id: str,
        *,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> dict[str, Any]:
        """Quarter-end concentration summary for a 13F filer (``$0.005``).

        Median and latest effective N, top-5 / top-10 weight share, and
        weight HHI over the optional valid-time window — the same
        underlying series as :meth:`get_filer_portfolio`, summarized for
        diligence. The window bounds (``start_teo`` / ``end_teo``) are
        report_date quarter-ends (valid time); the latest filing_date is
        mirrored on the ``X-Data-Filing-Date`` response header.

        Args:
            bw_filer_id: Canonical filer id (e.g.
                ``"BW-FILER-CIK0001067983"``).
            start_date: Inclusive valid-time window start, ``YYYY-MM-DD``.
            end_date: Inclusive valid-time window end, ``YYYY-MM-DD``.

        Raises:
            APIError: ``status_code=404`` when the filer is unknown or
                has no concentration panel.
        """
        params: dict[str, str] = {}
        if start_date is not None:
            params["start_date"] = start_date
        if end_date is not None:
            params["end_date"] = end_date
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/13f/filers/{quote(bw_filer_id, safe='')}/concentration",
            params=params or None,
        )
        return data

    def get_filer_snapshot(self, bw_filer_id: str) -> dict[str, Any]:
        """Composed JSON 13F filer tearsheet (``$0.01``).

        Bundles registry + latest metrics + top-25 holdings + 12mo
        portfolio history + cohort ranks (filer_type and aum_tier
        partitions) + portfolio-derived 9-box style attribution + ERM3
        coverage diagnostics + modelability flag.

        NAV is intentionally absent (``_metadata.nav_applicable: false``).
        Hedge ratios are Phase 3 (D.8.10) and not present today.
        """
        data, _lineage, _r = self._transport.request(
            "GET", f"/13f/filers/{quote(bw_filer_id, safe='')}/snapshot"
        )
        return data

    def get_filer_snapshot_pdf(
        self, bw_filer_id: str, *, path: str | Path | None = None
    ) -> bytes:
        """Rendered F1 13F filer tearsheet PDF bytes (``$0.05``).

        Same content as :meth:`get_filer_snapshot` rendered through the
        F1 print template (Letter landscape). Server requires
        ``PLAYWRIGHT_PDF_ENABLED=true`` on the API runtime.

        Args:
            bw_filer_id: Canonical filer id (e.g.
                ``"BW-FILER-CIK0001067983"``).
            path: Optional file path; when given, the PDF bytes are also
                written there.

        Returns:
            The raw PDF bytes (always, whether or not ``path`` is given).

        Example:
            >>> pdf = client.get_filer_snapshot_pdf(
            ...     "BW-FILER-CIK0001067983", path="berkshire_f1.pdf"
            ... )
        """
        data, _lineage, _r = self._transport.request(
            "GET",
            f"/13f/filers/{quote(bw_filer_id, safe='')}/snapshot.pdf",
            headers={"Accept": "application/pdf"},
            expect_json=False,
        )
        if not isinstance(data, (bytes, bytearray)):
            raise TypeError(
                f"Expected PDF bytes from /13f/filers/{bw_filer_id}/snapshot.pdf; "
                f"got {type(data).__name__}"
            )
        pdf = bytes(data)
        if path is not None:
            Path(path).write_bytes(pdf)
        return pdf

    def get_fundamentals(
        self,
        ticker: str,
        *,
        as_of: str | None = None,
        periods: int = 8,
        erp: float = 0.05,
        tax_rate: float = 0.21,
        rf_tenor: RfTenor = "10y",
        as_dataframe: bool = False,
    ) -> dict[str, Any] | pd.DataFrame:
        """PIT quarterly fundamentals (H.89.5, ``$0.02``).

        Calls ``GET /fundamentals/{ticker}``. Rows carry TTM profitability
        ratios (``roe_ttm``, ``roa_ttm``, ``fcf_margin``), capital-return
        ratios (payout, retention, buyback, total payout, sustainable growth),
        ``leverage_ratio``, long-window ERM3 valuation betas with provenance, the
        cost-of-capital layer (``cost_of_equity``, strict ``cost_of_debt`` /
        ``wacc``, parallel ``cost_of_debt_imputed`` / ``wacc_imputed``, and
        ``economic_profit``), and an equity-bridge decomposition. The imputed
        debt cost is a separate PIT-lagged high-quality-market proxy: the
        period-end 10-year Treasury plus a monthly HQMCB10YR-minus-GS10 spread.
        ``cost_of_debt_imputation`` carries inspectable provenance and a lagged
        reference-month stamp; it never overwrites the strict fields and is not
        issuer-specific. ``sec_facts`` carries raw line items per cell
        where the serving value is SEC XBRL (revenue, net income, equity, cash
        flows, dividends, buybacks); vendor-sourced cells are not exposed as
        raw — see the API's ``lib/api/fundamentals-contract.ts`` allowlist.

        PIT: a row is visible iff its ``filed_date`` is on or before
        ``as_of``. Never "latest".

        Args:
            ticker: Stock ticker symbol.
            as_of: Point-in-time date, ``YYYY-MM-DD`` (default: today).
            periods: Number of quarterly rows returned, most recent last
                (server caps at 40).
            erp: Equity-risk-premium request assumption for the cost-of-capital
                layer. The client sends 0.05 by default; no ERP opinion is stored
                in the data.
            tax_rate: Tax rate applied to the WACC debt shield.
            rf_tenor: Treasury CMT tenor backing ``rf_rate``. Default
                ``"10y"`` (the valuation convention — pair a shorter tenor
                with a bill-basis ERP or cost of capital is understated).
            as_dataframe: If True, return a one-row-per-quarter DataFrame
                with SDK lineage/legend/cheatsheet attrs (rides
                :func:`riskmodels.llm.to_llm_context`). If False (default),
                return the raw response dict.

        Returns:
            Raw JSON dict, or a DataFrame when ``as_dataframe=True``.

        Example:
            >>> df = client.get_fundamentals("AAPL", as_dataframe=True)
            >>> df[["period_end_date", "roe_ttm", "wacc", "wacc_imputed"]].tail(1)
        """
        t, _ = resolve_ticker(ticker, self)
        params: dict[str, Any] = {
            "periods": periods,
            "erp": erp,
            "tax_rate": tax_rate,
            "rf_tenor": rf_tenor,
        }
        if as_of is not None:
            params["as_of"] = as_of
        body, _lineage, _r = self._transport.request(
            "GET", f"/fundamentals/{quote(t, safe='')}", params=params
        )
        if not as_dataframe:
            return body
        df = fundamentals_json_to_dataframe(body)
        attach_fundamentals_metadata(df, body)
        return df

    def get_fundamentals_sensitivity_grid(
        self,
        ticker: str,
        *,
        as_of: str | None = None,
        erp_grid: list[float] | None = None,
        rf_tenor_grid: list[RfTenor] | None = None,
        tax_rate: float = 0.21,
        as_dataframe: bool = False,
    ) -> dict[str, Any] | pd.DataFrame:
        """Cost-of-capital sensitivity grid — ``erp_grid`` x ``rf_tenor_grid`` (H.89.6, ``$0.02``).

        Calls ``GET /fundamentals/{ticker}?grid=true``. Recomputes
        ``cost_of_equity`` / strict ``wacc`` / parallel ``wacc_imputed`` /
        ``economic_profit`` across every combination of ERP and risk-free
        tenor for the latest PIT-visible period only — a "what if my
        assumptions were different today" table, not a time series. The
        fixed PIT-lagged debt proxy (period-end 10-year Treasury plus the
        monthly HQMCB10YR-minus-GS10 spread) and its provenance are repeated in
        long-form DataFrame output. The HQM date is a lagged reference-month
        stamp, not a publication timestamp. Same billing as
        :meth:`get_fundamentals`.

        Args:
            ticker: Stock ticker symbol.
            as_of: Point-in-time date, ``YYYY-MM-DD`` (default: today).
            erp_grid: ERP values to grid over (server default:
                ``[0.03, 0.04, 0.05, 0.06, 0.07]``; 1-10 values in [0, 0.5]).
            rf_tenor_grid: Tenor subset to grid over (server default: all
                six tenors).
            tax_rate: Tax rate applied to the WACC debt shield.
            as_dataframe: If True, return a long-form DataFrame — one row
                per ``(erp, rf_tenor)`` combination — with SDK attrs. If
                False (default), return the raw response dict.

        Returns:
            Raw JSON dict (``sensitivity_grid`` key), or a long-form
            DataFrame when ``as_dataframe=True``. ``None``-shaped
            (``sensitivity_grid`` is ``null``) when no PIT-visible period
            exists at ``as_of``.

        Example:
            >>> grid = client.get_fundamentals_sensitivity_grid(
            ...     "AAPL", erp_grid=[0.04, 0.05, 0.06], as_dataframe=True
            ... )
            >>> grid.pivot(index="erp", columns="rf_tenor", values="wacc_imputed")
        """
        t, _ = resolve_ticker(ticker, self)
        params: dict[str, Any] = {"grid": "true", "tax_rate": tax_rate}
        if as_of is not None:
            params["as_of"] = as_of
        if erp_grid is not None:
            params["erp_grid"] = ",".join(str(v) for v in erp_grid)
        if rf_tenor_grid is not None:
            params["rf_tenor_grid"] = ",".join(rf_tenor_grid)
        body, _lineage, _r = self._transport.request(
            "GET", f"/fundamentals/{quote(t, safe='')}", params=params
        )
        if not as_dataframe:
            return body
        df = sensitivity_grid_json_to_dataframe(body)
        attach_fundamentals_metadata(df, body)
        return df

    def next_earnings(self, ticker: str, *, as_of: str | None = None) -> dict[str, Any]:
        """Estimate the next earnings filing date from historical filing cadence.

        NOT a real earnings calendar — the store carries no analyst
        estimates or vendor earnings-calendar feed (``eps_forecast`` /
        ``analyst_rating`` / ``target_price`` are permanently held back per
        the no-investment-advice house rule). This is the median gap
        between this ticker's own historical ``filed_date`` values,
        projected forward from the most recent one. Always echoes
        ``basis="filed_date_cadence"`` so callers don't mistake it for a
        confirmed date.

        Calls :meth:`get_fundamentals` under the hood (``periods=8``, enough
        history for a stable cadence estimate without over-fetching).

        Args:
            ticker: Stock ticker symbol.
            as_of: Point-in-time date, ``YYYY-MM-DD`` (default: today) — the
                cadence is computed only from filings visible by this date.

        Returns:
            Dict with ``ticker``, ``last_filed_date``,
            ``estimated_next_filed_date``, ``median_cadence_days``,
            ``n_periods_observed``, ``basis``, ``note``. Date fields are
            ``None`` when fewer than 2 filed quarters are visible.

        Example:
            >>> client.next_earnings("AAPL")
            {'ticker': 'AAPL', 'estimated_next_filed_date': '2026-05-01', ...}
        """
        body = self.get_fundamentals(ticker, as_of=as_of, periods=8)
        rows = body.get("rows") or [] if isinstance(body, dict) else []
        t, _ = resolve_ticker(ticker, self)
        return estimate_next_earnings(t, rows).to_dict()

    def _batch_json_for_portfolio(
        self, tickers: list[str], metrics: list[str], years: int
    ) -> tuple[dict[str, Any], RiskLineage]:
        payload = {"tickers": tickers, "metrics": metrics, "years": years, "format": "json"}
        body, lineage, _ = self._transport.request("POST", "/batch/analyze", json=payload)
        meta = body.get("_metadata") if isinstance(body, dict) else None
        lineage = RiskLineage.merge(lineage, RiskLineage.from_metadata(meta))
        return body, lineage

    def get_dataset(
        self,
        tickers: list[str],
        *,
        years: int = 1,
        format: FormatType = "parquet",
    ) -> Any:
        """Build a multi-dimensional xarray Dataset from batch returns.

        Args:
            tickers: List of ticker symbols.
            years: Years of history (default 1).
            format: Must be ``"parquet"`` (default) or ``"csv"``.

        Returns:
            ``xarray.Dataset`` with dimensions ``(ticker, date, metric)``.

        Example:
            >>> ds = client.get_dataset(["NVDA", "AAPL", "MSFT"], years=2)
        """
        if format == "json":
            raise ValueError("get_dataset requires format='parquet' or 'csv' (use batch_analyze for JSON).")
        out = self.batch_analyze(tickers, ["returns"], years=years, format=format)
        if isinstance(out, dict):
            raise TypeError("Expected tabular batch response")
        df, lineage = out
        return long_df_to_dataset(df, lineage)

    def search_tickers(
        self,
        *,
        search: str | None = None,
        mag7: bool | None = None,
        include_metadata: bool | None = None,
        as_dataframe: bool = True,
    ) -> pd.DataFrame | list[Any]:
        """Search the RiskModels ticker universe.

        Args:
            search: Ticker or company name to search for.
            mag7: If True, return only the Magnificent 7 stocks.
            include_metadata: If True, include sector/subsector ETF mappings.
            as_dataframe: If True (default), return a DataFrame.

        Returns:
            DataFrame with a ``ticker`` column, or a list if ``as_dataframe=False``.

        Example:
            >>> client.search_tickers(search="nvidia")
            >>> client.search_tickers(mag7=True)
        """
        params: dict[str, Any] = {}
        if search is not None:
            params["search"] = search
        if mag7 is not None:
            params["mag7"] = mag7
        if include_metadata is not None:
            params["include_metadata"] = include_metadata
        body, lin, _ = self._transport.request("GET", "/tickers", params=params or None)
        if isinstance(body, list):
            if as_dataframe:
                if body and isinstance(body[0], str):
                    df = pd.DataFrame({"ticker": body})
                else:
                    df = pd.DataFrame(body)
                attach_sdk_metadata(df, lin, kind="tickers_universe")
                return df
            return body
        if isinstance(body, dict):
            rows = body.get("tickers") or body.get("data")
            if rows is None:
                rows = []
            # GET /tickers?search=… returns { ticker } or { ticker, suggestions } — not tickers[]
            if not rows and isinstance(body.get("suggestions"), list) and body["suggestions"]:
                rows = body["suggestions"]
            if not rows and body.get("ticker") is not None:
                rows = [{"ticker": str(body["ticker"]).strip().upper()}]
            if as_dataframe:
                if isinstance(rows, list) and rows and isinstance(rows[0], str):
                    df = pd.DataFrame({"ticker": rows})
                elif isinstance(rows, list):
                    df = pd.DataFrame(rows)
                else:
                    df = pd.DataFrame([rows])
                attach_sdk_metadata(df, lin, kind="tickers_universe")
                return df
            return rows if isinstance(rows, list) else [body]
        df = pd.DataFrame()
        attach_sdk_metadata(df, lin, kind="tickers_universe")
        return df

    # --- Supabase symbols registry (sector/peer discovery) ---

    #: Columns :meth:`get_ticker_metadata` can return.
    TICKER_METADATA_COLUMNS = ("ticker", "symbol", "company_name", "market_cap", "sector_etf", "subsector_etf")

    def get_ticker_metadata(
        self,
        *,
        ticker: str | None = None,
        sector_etf: str | None = None,
        subsector_etf: str | None = None,
        columns: str = "ticker,company_name,market_cap,sector_etf,subsector_etf",
        order: str = "market_cap.desc.nullslast",
        limit: int = 500,
        as_dataframe: bool = True,
    ) -> pd.DataFrame | list[dict[str, Any]]:
        """Sector / subsector labels, names and latest market caps, read from Supabase directly.

        Labels and names come from the ``symbols`` registry: ``sector_etf`` is the hedge ETF of the
        security's BW sector and ``subsector_etf`` the primary hedge ETF of its BW industry, the
        ETFs the model's L2 / L3 hedges use (ERM3-41). ``market_cap`` is the latest daily value in
        ``security_history_latest``. This is the same source as ``GET /peers``; the legacy
        ``ticker_metadata`` table (not refreshed since 2026-01) is no longer read.

        Used by :class:`PeerGroupProxy` to discover peers without batch-analyze calls.

        Parameters
        ----------
        ticker        : Exact ticker filter (e.g. ``"NVDA"``).
        sector_etf    : Filter rows where ``sector_etf`` matches (e.g. ``"XLK"``).
        subsector_etf : Filter rows where ``subsector_etf`` matches (e.g. ``"SMH"``). Sector and
                        subsector queries leave out registry placeholder tickers (containing ``#``).
        columns      : Comma-separated subset of :attr:`TICKER_METADATA_COLUMNS` (``"*"`` = all).
        order         : ``"market_cap.desc.nullslast"`` (default) or ``"market_cap.asc.nullslast"``;
                        anything else leaves registry order.
        limit         : Max rows (applied after ordering).
        as_dataframe  : Return a DataFrame (default) or list of dicts.

        Raises
        ------
        ValueError
            If ``SUPABASE_URL`` or ``SUPABASE_SERVICE_ROLE_KEY`` are not set, or ``columns``
            names a column this method does not return.
        """
        from .env import load_repo_dotenv
        load_repo_dotenv()

        sb_url = os.environ.get("SUPABASE_URL", "").strip().strip('"').strip("'").rstrip("/")
        sb_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip().strip('"').strip("'")
        if not sb_url or not sb_key:
            raise ValueError(
                "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to use get_ticker_metadata(). "
                "These are typically in .env.local alongside RISKMODELS_API_KEY."
            )

        wanted = [c.strip() for c in columns.split(",") if c.strip()]
        if wanted == ["*"]:
            wanted = list(self.TICKER_METADATA_COLUMNS)
        unknown = [c for c in wanted if c not in self.TICKER_METADATA_COLUMNS]
        if unknown:
            raise ValueError(
                f"get_ticker_metadata: unsupported column(s) {unknown}; "
                f"available: {list(self.TICKER_METADATA_COLUMNS)}"
            )

        headers = {"apikey": sb_key, "Authorization": f"Bearer {sb_key}"}

        def _get(table: str, params: dict[str, str]) -> list[dict[str, Any]]:
            rows: list[dict[str, Any]] = []
            offset = 0
            while True:
                r = httpx.get(
                    f"{sb_url}/rest/v1/{table}",
                    params={**params, "limit": "1000", "offset": str(offset)},
                    headers=headers,
                    timeout=15,
                )
                r.raise_for_status()
                page = r.json()
                rows.extend(page)
                if len(page) < 1000:
                    return rows
                offset += 1000

        sym_params: dict[str, str] = {
            "select": "symbol,ticker,name,sector_etf,subsector_etf",
            "order": "symbol.asc",
        }
        if ticker:
            sym_params["ticker"] = f"eq.{ticker}"
        if sector_etf:
            sym_params["sector_etf"] = f"eq.{sector_etf}"
        if subsector_etf:
            sym_params["subsector_etf"] = f"eq.{subsector_etf}"
        if not ticker and (sector_etf or subsector_etf):
            # Peer sets leave out registry placeholder rows (tickers with "#", e.g. SPCX#1 under PPA):
            # they carry a sector label and a market cap but are not tradable peers.
            sym_params["ticker"] = "not.like.*#*"
        registry = _get("symbols", sym_params)

        caps: dict[str, Any] = {}
        if "market_cap" in wanted or (order.startswith("market_cap") and len(registry) > 1):
            ids = [str(r["symbol"]) for r in registry if r.get("symbol")]
            for i in range(0, len(ids), 150):
                for row in _get(
                    "security_history_latest",
                    {
                        "select": "symbol,market_cap",
                        "periodicity": "eq.daily",
                        "symbol": "in.(" + ",".join(f'"{x}"' for x in ids[i : i + 150]) + ")",
                    },
                ):
                    caps[str(row["symbol"])] = row.get("market_cap")

        rows = [
            {
                "ticker": r.get("ticker"),
                "symbol": r.get("symbol"),
                "company_name": r.get("name"),
                "market_cap": caps.get(str(r.get("symbol"))),
                "sector_etf": r.get("sector_etf"),
                "subsector_etf": r.get("subsector_etf"),
            }
            for r in registry
        ]
        if order.startswith("market_cap"):
            desc = ".desc" in order
            with_cap = [r for r in rows if r["market_cap"] is not None]
            no_cap = [r for r in rows if r["market_cap"] is None]
            with_cap.sort(key=lambda r: float(r["market_cap"]), reverse=desc)
            rows = with_cap + no_cap
        rows = [{c: r[c] for c in wanted} for r in rows[: max(int(limit), 0)]]

        if as_dataframe:
            return pd.DataFrame(rows, columns=wanted) if rows else pd.DataFrame()
        return rows

    # --- Visual Refinement (MatPlotAgent Pattern) ---
    def generate_refined_plot(
        self,
        plot_description: str,
        output_path: str | None = None,
        *,
        llm_client: Any | None = None,
        max_iterations: int = 10,
        llm_provider: Literal["openai", "anthropic"] = "openai",
        model: str | None = None,
    ) -> Any:
        """Generate a refined plot through recursive Vision-LLM feedback.

        Automates the loop between Python execution and Vision-LLM evaluation to
        produce professional financial visualizations following RiskModels standards.

        Args:
            plot_description: Description of the desired plot (e.g., "L3 risk
                decomposition stacked area chart for NVDA over 2 years")
            output_path: Path to save the PNG (defaults to temp file)
            llm_client: LLM client instance (OpenAI or Anthropic). Must be
                provided either here or pre-configured via the agent.
            max_iterations: Maximum refinement iterations (default 10)
            llm_provider: Which LLM provider to use ("openai" or "anthropic")
            model: Vision model name (provider-specific defaults used if None)

        Returns:
            RefinementResult with success status, output path, iteration count,
            final code, and evaluation history.

        Raises:
            ImportError: If visual_refinement module dependencies are missing
            ValueError: If llm_client is not provided

        Example:
            >>> from openai import OpenAI
            >>> from riskmodels import RiskModelsClient
            >>> client = RiskModelsClient.from_env()
            >>> llm = OpenAI(api_key="sk-...")
            >>> result = client.generate_refined_plot(
            ...     "L3 hedge ratio time series for AAPL with proper financial styling",
            ...     output_path="aapl_hedge.png",
            ...     llm_client=llm,
            ...     max_iterations=5
            ... )
            >>> print(f"Iterations: {result.iterations}")
            >>> print(f"Output: {result.output_path}")
        """
        if llm_client is None:
            raise ValueError(
                "llm_client is required. Provide an OpenAI or Anthropic client instance. "
                "Example: client.generate_refined_plot(..., llm_client=openai_client)"
            )

        # Import here to avoid hard dependency on LLM libraries
        from .visual_refinement import MatPlotAgent

        agent = MatPlotAgent(
            client=self,
            llm_client=llm_client,
            llm_provider=llm_provider,
            model=model,
        )
        return agent.generate_refined_plot(
            plot_description=plot_description,
            output_path=output_path,
            max_iterations=max_iterations,
        )

    # --- Semantic aliases (agent-native) ---
    get_risk = get_metrics
    get_history = get_ticker_returns
    get_returns_series = get_ticker_returns
    batch = batch_analyze
    analyze = analyze_portfolio
    get_cube = get_dataset
    get_panel = get_dataset
