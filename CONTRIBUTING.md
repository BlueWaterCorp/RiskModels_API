# Contributing to RiskModels API

We welcome contributions that improve the API specification, documentation, and examples.

The plain-language terms are at [riskmodels.app/contribute](https://riskmodels.app/contribute). In short: contributing is voluntary and unpaid, you keep your copyright, and your contribution is licensed under the [Apache License 2.0](LICENSE). The Python SDK (`sdk/`) is not open for contributions yet.

**Sign off each commit** with `git commit -s`. The added line confirms you have the right to share the work, as set out in the [Developer Certificate of Origin](https://developercertificate.org/).

## OpenAPI Spec Improvements

**We especially encourage pull requests to improve the OpenAPI specification.**

The canonical spec lives at [`OPENAPI_SPEC.yaml`](OPENAPI_SPEC.yaml). Contributions we value:

- **Clarify descriptions** — Better summaries for endpoints, parameters, and response schemas
- **Fix schema definitions** — Correct types, required fields, enums, examples
- **Add examples** — Request/response samples that match real API behavior
- **Improve error documentation** — Document error codes and recovery patterns
- **Suggest new endpoints** — Propose additions (we’ll evaluate and may implement)

### How to Submit a Spec PR

1. Fork the repo and create a branch
2. Edit `OPENAPI_SPEC.yaml` (or `mcp/data/schemas/*.json` for schema-only changes)
3. Run `npm run build:openapi` to regenerate `public/openapi.json`
4. Open a PR with a clear description of the change
5. We’ll review it. We may decline a change or take time to review it; once merged, it shows on the portal with the next deploy

### Spec Validation

- The spec follows OpenAPI 3.0.3
- Use [Swagger Editor](https://editor.swagger.io/) or `npx @redocly/cli lint OPENAPI_SPEC.yaml` to validate before submitting

---

## Other Contributions

- **Examples** — New Python or TypeScript examples in `examples/`
- **Documentation** — Improvements to `content/docs/*.mdx` or markdown docs
- **Bug reports** — [Open an issue](https://github.com/BlueWaterCorp/RiskModels_API/issues)
- **CI / GitHub Actions** — If a workflow fails with no logs, see [DEPLOYMENT.md](DEPLOYMENT.md) → *GitHub Actions (smoke test)* → **Debugging Actions with the GitHub CLI** (`gh run list`, `gh run view`, `gh api …/jobs`).

---

## Questions?

- **Email:** [service@riskmodels.app](mailto:service@riskmodels.app)
- **Issues:** [GitHub Issues](https://github.com/BlueWaterCorp/RiskModels_API/issues)
