# cpa-key-quota

A native [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) plugin that limits, per API key, which CPA accounts and models a key may call and how much it may use — by request count, tokens or cost — with manual reset and adjustment.

It works on CPA's own `access.api-keys`. It issues no keys of its own, so keys you already have are governed by it as they are; a key with no policy behaves exactly as before.

[中文说明](#中文说明)

## Features

- **30-day call history** with per-key, model and billing filters, counters, and a separate historical pricing import.
- **Account allowlists** per key and for the default policy, using CPA credential IDs. Select several accounts across different providers. Requests still have to pass the model and quota checks.
- **Batch model selection** with search, account filter, and selection of matching rows on allowlists, denylists and individual limits.
- **Model allow / deny lists** per key. `*` matches any run of characters (including `/`), `?` matches one; case-sensitive; deny wins.
- **Limits** on requests, tokens or cost (USD), over a window of total / hour / day / week (Monday start) / month. A limit can apply to a subset of models; a key can have several.
- **Default policy** for keys without their own. Each key still gets its own counters.
- **Manual reset and adjustment** of any counter. Raising or lowering a limit keeps the usage so far.
- **Disable** a key without removing it from CPA.
- **Console** inside the CPA management center ("Key 配额" in the sidebar), at `/v0/resource/plugins/key-quota/console`. It reuses the management center's login.

## Behaviour

| Case | Response |
|---|---|
| No permitted account available | `403` when denied by the plugin |
| Model not allowed | `403` `model_not_allowed` |
| Key disabled | `403` `key_disabled` |
| Any limit used up | `429` `quota_exceeded`, message names the reset time |
| Request without a CPA API key | not handled |

- Requests are counted before forwarding. A rejected request is not counted, and host retries of one request (same RequestID) count once.
- Tokens and cost are settled from the real usage after the response, so the last request let through may overshoot a token or cost limit; later ones are refused.
- Tokens = input + cache read + cache write + output (reasoning included). OpenAI-style counts (cache inside input) and Anthropic-style counts (cache separate) are normalized so nothing is counted twice.
- Use the returned USD total first, then the rates supplied on this call, then a matching manual rate. Missing prices are tracked separately and excluded from USD totals and limits. Request and token limits still apply.

## Accounts and billing

`POST /state` returns `channels` from the CPA callbacks `host.auth.models` and `host.auth.list`. Use their opaque `id` values for `allow_channels` on a policy. Omit this field to allow all accounts. An explicit empty array denies all. An independent policy replaces the default. Check account assignments when replacing a credential, especially when reusing the same credential filename. Removed IDs remain visible and cannot authorize a different ID.

The scheduler excludes unauthorized candidates across priority tiers on each selection. The after-auth interceptor checks the selected credential again before forwarding. The policy applies to CPA API-key execution requests that carry a caller scope. It does not hide entries in `/v1/models`. CPA can bypass plugins when unavailable or fused, so this feature depends on the plugin running.

The management response includes `quotes` separately from editable `config.pricing`. It retains up to 2048 latest observations keyed by account, alias, actual upstream model and service tier. A recorded quote never prices a subsequent request automatically if that request has no price. Set the optional `channel` on a manual price rule to a channel ID. Scoped manual rules take precedence over global rules, then exact name beats wildcard and longest wildcard wins. Manual units are USD per million tokens. Zero means free.

| CPA usage data | Interpretation |
| --- | --- |
| `X-LiteLLM-Response-Cost`, `X-Request-Cost-USD`, or a `cost` / `*:cost` measurement with unit USD | Total USD for this call |
| `X-Input-Price-Per-1M-USD`, `X-Output-Price-Per-1M-USD`, `X-Cache-Read-Price-Per-1M-USD`, `X-Cache-Write-Price-Per-1M-USD` | Explicit upstream header contract. Only components with positive usage require a rate. |
| Incomplete quote without a manual match | Unpriced. The per-key `totals.unpriced` counter increases. |

Only headers and measurements actually passed to `usage.handle` are available. CPA v8.1.23 does not expose the core `CostDetails` object here. There is no inference from subscription limits, vendor catalogues, or dividing a total by token count. No automatic historical repricing.

## Call history and migration

The management console lists calls received through CPA usage events, including failed events. Admission denials that emit no event have no row. The plugin stores the time, opaque caller and channel handles, provider, model names, latency, normalized token components, result and price in `data_dir/history.sqlite`. It does not store the request/response bodies, raw API key, upstream account name or headers. A query covers the trailing 720 hours. Startup and hourly cleanup remove expired rows. Aggregates and the separate upstream usage databases are unaffected.

On a first migration from `usage-statistics`, use Python 3.11+ and a read-only source snapshot. Build a **new** database offline using a private JSON price schedule. Example command and synthetic schedule follow.

```sh
python3 tools/import_history.py /private/usage.db /private/history.sqlite /private/rates.json /private/key-quota.json
```

```json
[{"provider":"example","model":"model-a","tier":"auto",
  "from":"2026-01-01T00:00:00","until":"2026-02-01T00:00:00",
  "rates":[1,5,0.1,1.25],"over":200000,"long":[2,8,0.2,2.5]}]
```

Use exact provider, upstream model and service tier. Windows use UTC, inclusive start, exclusive end. Each array gives USD per million uncached input, output, cache read and cache write tokens, respectively. Use null for an unknown rate. Optional `over` and `long` apply above the given prompt token count including cache. Only successful calls with usage and complete applicable rates are priced. Scopes already carrying a nonzero cost in the old JSON are excluded from backfill to avoid duplicate billing.

Verify the output, stop CPA, and place the new database in the plugin data directory with permissions 0600 before the first start. The importer refuses to overwrite an existing file. Never replace a running ledger. Full-history cost and unpriced counts are added when reporting each key's totals. The import never replays requests or changes live quota counters. Keep the raw snapshot, rate schedule and all runtime state out of Git.

## Requirements

- CLIProxyAPI with native plugin support (developed and tested against **v8.1.23**).
- Linux amd64 or arm64. Release builds need glibc 2.34 or newer; the official CPA image (Debian 12, glibc 2.36) qualifies.

## Install

1. Build the shared library from this checkout or verify a matching release binary:

   ```bash
   sha256sum -c key-quota-v0.3.0_linux_amd64.so.sha256
   ```

2. Copy it into CPA's plugin directory under the name CPA expects:

   ```bash
   cp key-quota-v0.3.0_linux_amd64.so <plugins.dir>/linux/amd64/key-quota-v0.3.0.so
   ```

3. Enable it in CPA's `config.yaml`:

   ```yaml
   plugins:
     enabled: true
     configs:
       key-quota:
         enabled: true
         data_dir: /data/plugins/key-quota   # policies, prices and counters live here
         timezone: Asia/Shanghai             # IANA zone for hour/day/week/month windows
   ```

4. Restart CPA. The log should show `plugin registered plugin_id=key-quota`.

If CPA sits behind a reverse proxy that allow-lists management paths, allow the four routes below and `/v0/resource/plugins/key-quota/console`.

## Management API

All routes require CPA's management key (`Authorization: Bearer <management key>`).

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v0/management/plugins/key-quota/history` | JSON object with optional `scope`, `query`, `status` (priced, unpriced, failed), `offset`. Returns up to 50 calls and totals across matching rows. |
| `POST` | `/v0/management/plugins/key-quota/state` | Body `{"scopes":[...]}`. Returns config, revision and live counters. |
| `PUT` | `/v0/management/plugins/key-quota/policy` | Replace policies, default policy and prices. Send `If-Match: "rev-N"` to avoid overwriting a concurrent edit (`412` on mismatch). |
| `POST` | `/v0/management/plugins/key-quota/usage` | Body `{"scope","limit_id","used"}`. `used: 0` resets; an empty `limit_id` targets every limit of the key. |

A key is identified by its CPA caller scope: `sha256("cli-proxy-api:caller-scope:v1\0" + key)` in hex. The console computes it in the browser; the raw key never reaches the plugin's storage.

Policy document:

```json
{
  "default": { "limits": [{ "id": "daily", "metric": "requests", "window": "day", "max": 500 }] },
  "policies": {
    "<caller scope>": {
      "label": "team-a",
      "allow_channels": ["<channels[0].id>", "<channels[1].id>"],
      "allow_models": ["gpt-6*", "claude-*"],
      "deny_models": ["*-preview"],
      "limits": [
        { "id": "tokens", "metric": "tokens", "window": "month", "max": 50000000 },
        { "id": "claude-usd", "metric": "cost", "window": "month", "max": 20, "models": ["claude-*"] }
      ]
    }
  },
  "pricing": [
    { "pattern": "claude-opus-*", "input": 15, "output": 75, "cache_read": 1.5, "cache_write": 18.75 }
  ]
}
```

Prices above are placeholders; enter your provider's current rates.

Do not add a route named `/config`: CPA itself owns `PUT /v0/management/plugins/:id/config`, which writes the body into the plugin's block in `config.yaml` and reloads (unloads) the plugin. `TestRoutesAvoidHostBuiltins` guards against that.

## Failure handling

- If the plugin call fails, CPA lets the request through (fail-open). That is host behaviour, not configurable here.
- A corrupt state file stops the plugin from starting rather than silently wiping limits.
- State is written to `data_dir/key-quota.json` (mode 0600, atomic replace). Counters are flushed every 2 s, so a crash loses at most about 2 s of counting.

## Build

The plugin is a cgo shared library and must be built on the target platform, with a glibc no newer than the host's:

```bash
docker run --rm -v "$PWD":/src -w /src -e CGO_ENABLED=1 -e GOAMD64=v1 golang:1.26-bookworm \
  go build -trimpath -buildmode=c-shared -ldflags "-s -w -X main.pluginVersion=0.3.0" -o key-quota-v0.3.0.so .
```

Add `--platform linux/amd64` when building on another architecture.

Tests: `CGO_ENABLED=1 go test -race ./...`. Benchmarks: `go test -run '^$' -bench .`.

Pushing a `v*` tag builds linux/amd64 and linux/arm64 in GitHub Actions and attaches them to a release.

## License

MIT

---

## 中文说明

在管理中心打开「Key 配额」，选中 Key，点「设置独立策略」。将「渠道账号」改为「仅允许所选账号」，勾选要使用的账号并保存。独立策略完整替代默认策略。选择「全部账号」会允许以后新增的账号，指定账号模式下清空选择会拒绝全部渠道。CPA 会按凭据 ID 识别账号，替换认证文件或轮换凭据后请复核选择。

白名单、黑名单和单条用量限制均支持按账号筛选模型、搜索、多选、全选筛选结果。支持输入通配符，黑名单优先。空白名单表示全部模型，空黑名单表示不额外禁止。权限约束实际调用，模型目录仍可见。插件停用或故障时，CPA 可能放行请求。

「模型价格」显示各账号和模型最近一次的报价、计价方式和本次金额。当次有渠道总价时直接使用，只有完整单价时按实际用量计算。没有完整报价时先查指定账号的手动价，再查全局手动价。都没有则记为未定价，继续计请求和 Token，金额上限不扣费。手动价格单位为美元每百万 Token，零代表免费。可用导入脚本按历史时段补算报价，已有金额的 Key 不重复计入。补算只影响统计，不扣当前配额。

「调用明细」保留最近 30 天的用量事件，可按 Key、模型、渠道和计价状态查询。明细不保存密钥原文、请求正文或响应正文。过期明细在启动时和每小时清理，累计统计与原始用量库继续保留。

## Regression tests

Run `go vet ./...`, `go test -race ./...` and `python3 -m unittest discover -s test`. Run `python3 test/console.py` with Playwright and Chromium installed. Set `CHROME` to override the browser executable.

For the isolated integration test, place `test/config.yaml` and the compiled plugin at `/data/config.yaml` and `/data/plugins/linux/amd64/key-quota-v0.3.0.so` in a disposable CPA v8.1.23 container with `--network none` and `--local-model`. Run `python3 test/smoke.py` in the same network namespace. This test replaces the test policies, serves a mock upstream on loopback, and uses fixed fake credentials. Never run it against a live installation.
