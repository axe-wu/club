# 产品遥测与诊断数据

Club 3.0 **默认关闭产品使用遥测**，且不内置任何 T3 上游默认上报端点、PostHog API Key 或 Axiom 默认地址：

- **默认无上报、不读凭证**：在未显式启用遥测时，服务端不会上报任何产品使用事件，也不会读取 `~/.codex/auth.json`、`~/.claude.json` 或写入匿名安装 ID 文件。
- **仅在显式配置时启用**：只有同时配置 `T3CODE_TELEMETRY_ENABLED=true`、`T3CODE_POSTHOG_KEY` 和 `T3CODE_POSTHOG_HOST`（且未被托管策略禁止）时，服务端才会启用产品事件上报。
- **移动端诊断**：默认不内置 Axiom 追踪地址；只有构建时显式配置 `EXPO_PUBLIC_OTLP_TRACES_URL`、`EXPO_PUBLIC_OTLP_TRACES_DATASET` 和 `EXPO_PUBLIC_OTLP_TRACES_TOKEN` 才会启用移动端追踪上报。

## 导出诊断数据到自建 OpenTelemetry 接收端

如需将服务端 traces、metrics 或 logs 导出到自有 OpenTelemetry 接收端，可在 **Settings > Maintenance > Diagnostics** 中选择对应环境，在 **OpenTelemetry export** 下配置 OTLP HTTP 端点（例如 `http://localhost:4318/v1/traces`），保存后重启该环境服务端生效。

环境变量 `T3CODE_OTLP_*_URL` 与标准 `OTEL_EXPORTER_OTLP_*` 会覆盖页面保存的配置；需要鉴权头或 Protobuf 协议时，分别设置 `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf`（或对应的 `OTEL_EXPORTER_OTLP_HEADERS` / `OTEL_EXPORTER_OTLP_PROTOCOL`）。设置 `T3CODE_OTEL_SDK_DISABLED=true` 或 `OTEL_SDK_DISABLED=true` 可直接关闭 OpenTelemetry 导出。
