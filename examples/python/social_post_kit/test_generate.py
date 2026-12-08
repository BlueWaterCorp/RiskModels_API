from __future__ import annotations

import json

import pandas as pd
from PIL import Image
from riskmodels import APIError

from generate import analyze_frames, build_x_copy, render_chart, top_up_url


def _frames() -> dict[str, pd.DataFrame]:
    dates = pd.bdate_range("2026-01-02", periods=50)
    return {
        "AAA": pd.DataFrame(
            {
                "date": dates,
                "returns_gross": [0.001] * 32 + [-0.02] * 18,
                "l3_combined_factor_return": [0.0005] * 32 + [-0.017] * 18,
            }
        ),
        "BBB": pd.DataFrame(
            {
                "date": dates,
                "returns_gross": [0.0005] * 32 + [-0.015] * 18,
                "l3_combined_factor_return": [0.0003] * 32 + [-0.002] * 18,
            }
        ),
    }


def test_analysis_is_additive_and_ranks_current_window() -> None:
    analysis = analyze_frames(_frames(), label="Test cohort", window_sessions=18)
    assert analysis.rank_worst == 1
    assert analysis.comparison_windows == 33
    for row in analysis.rows:
        assert round(row.factor + row.residual, 10) == round(row.total, 10)


def test_x_copy_fits_one_post() -> None:
    analysis = analyze_frames(_frames(), label="Test cohort", window_sessions=18)
    text = build_x_copy(analysis)
    assert len(text) <= 280
    assert "#1 worst of 33" in text
    assert sum(token.startswith("$") for token in text.split()) <= 3
    assert "#AAA" not in text and "#BBB" not in text


def test_render_is_x_delivery_size(tmp_path) -> None:
    analysis = analyze_frames(_frames(), label="Test cohort", window_sessions=18)
    path = render_chart(analysis, tmp_path / "chart.png")
    with Image.open(path) as image:
        assert image.size == (1200, 675)


def test_402_prefers_api_top_up_url() -> None:
    error = APIError(
        "insufficient balance",
        status_code=402,
        body={"_agent": {"top_up_url": "https://riskmodels.app/get-key?from=test"}},
    )
    assert top_up_url(error) == "https://riskmodels.app/get-key?from=test"


def test_evidence_shape_is_json_serializable() -> None:
    analysis = analyze_frames(_frames(), label="Test cohort", window_sessions=18)
    json.dumps(analysis, default=lambda value: value.__dict__)
