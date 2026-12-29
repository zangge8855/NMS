# Subscription Converter & Rule Templates Notes

## English

### Built-In Rule Templates vs. External Converter

NMS includes a built-in rule template engine under **Subscriptions -> Rule Templates** that compiles **Clash / Mihomo (YAML)**, **sing-box (JSON)**, and **Surge (CONF)** profiles directly on the NMS server (presets for Smart Routing, Global, and Direct Nodes, plus custom region groups, service groups, direct/proxy rules, DNS/TUN/IPv6 options, and optional overrides).

If you prefer delegating config generation to an external **Subconverter + Sublink Worker** deployment, NMS supports that model as well:

- Raw subscription links remain hosted by NMS.
- NMS passes the raw subscription link as the converter's `url=...` parameter.
- NMS passes a full Sublink Worker `/subconverter?...` URL as the converter's `config=...` parameter.
- Clash / Mihomo, sing-box, and Surge can each enable or omit their own external converter config URL independently. If a format has no external config URL configured, it falls back to the built-in NMS rule template compiler.
- Subscription Center links, quick-import links, and QR codes follow the configured converter automatically.
- Changing the UI homepage access path (`site.accessPath`) does not alter public subscription URLs.

### Where to Configure

Configure two layers either via environment variables or in **Settings -> Access & Subscription -> External Converter** (recommended if URLs change over time):

1. Converter base URL:
   `SUB_CONVERTER_BASE_URL`
2. Per-target config URLs:
   - `SUB_CONVERTER_CLASH_CONFIG_URL`
   - `SUB_CONVERTER_SINGBOX_CONFIG_URL`
   - `SUB_CONVERTER_SURGE_CONFIG_URL`

### Accepted Format

Set `SUB_CONVERTER_BASE_URL` to the converter origin/base URL only:

```text
https://converter.example.com
https://converter.example.com/
```

Set each `*_CONFIG_URL` to the full Sublink Worker config URL:

```text
https://worker.example.com/subconverter
https://worker.example.com/subconverter?selectedRules=balanced
https://worker.example.com/subconverter?selectedRules=comprehensive&group_by_country=true
```

Do not put the raw NMS subscription URL into `config`.

### Example Output

Given:

```text
NMS public base: https://nms.example.com
Converter base: https://converter.example.com
Clash config URL: https://worker.example.com/subconverter?selectedRules=balanced
Raw subscription URL: https://nms.example.com/api/subscriptions/public/t/token-id/token-secret?format=raw
```

NMS generates:

```text
Clash / Mihomo
https://converter.example.com/sub?target=clash&url=https%3A%2F%2Fnms.example.com%2Fapi%2Fsubscriptions%2Fpublic%2Ft%2Ftoken-id%2Ftoken-secret%3Fformat%3Draw&config=https%3A%2F%2Fworker.example.com%2Fsubconverter%3FselectedRules%3Dbalanced

sing-box
https://converter.example.com/sub?target=singbox&url=https%3A%2F%2Fnms.example.com%2Fapi%2Fsubscriptions%2Fpublic%2Ft%2Ftoken-id%2Ftoken-secret%3Fformat%3Draw&config=https%3A%2F%2Fworker.example.com%2Fsubconverter%3FselectedRules%3Dcomprehensive

Surge
https://converter.example.com/sub?target=surge&url=https%3A%2F%2Fnms.example.com%2Fapi%2Fsubscriptions%2Fpublic%2Ft%2Ftoken-id%2Ftoken-secret%3Fformat%3Draw&config=https%3A%2F%2Fworker.example.com%2Fsubconverter%3FselectedRules%3Dminimal
```

### Example `.env`

```env
SUB_PUBLIC_BASE_URL=https://nms.example.com
SUB_CONVERTER_BASE_URL=https://converter.example.com
SUB_CONVERTER_CLASH_CONFIG_URL=https://worker.example.com/subconverter?selectedRules=balanced
SUB_CONVERTER_SINGBOX_CONFIG_URL=https://worker.example.com/subconverter?selectedRules=comprehensive
SUB_CONVERTER_SURGE_CONFIG_URL=https://worker.example.com/subconverter?selectedRules=minimal
```

---

## 中文

### 内置规则模板与外部转换器

NMS 在 **订阅中心 -> 规则模板** 中内置了规则模板编译器，可直接在服务端生成 **Clash / Mihomo（YAML）**、**sing-box（JSON）** 与 **Surge（CONF）** 配置（内置智能分流、全局代理、直连节点三套预设，支持自定义地区分组、服务策略组、直连/代理规则、DNS/TUN/IPv6 与专家覆写片段）。

如果仍希望把配置转换交给独立的 **Subconverter + Sublink Worker** 服务，NMS 同样提供兼容支持：

- 原始订阅链接仍由 NMS 提供。
- NMS 将原始订阅地址作为外部转换器的 `url=...` 参数传入。
- NMS 将完整的 Sublink Worker `/subconverter?...` 地址作为 `config=...` 参数传入。
- Clash / Mihomo、sing-box 与 Surge 可各自独立启用外部转换器；未配置外部 `config` 地址的格式会自动回退到 NMS 内置规则模板编译。
- 订阅中心的复制地址、快捷导入与二维码会自动跟随当前生效的地址。
- 修改后台首页路径（`site.accessPath`）不会改写对外订阅链接。

### 配置方式

可通过环境变量或在后台 **系统设置 -> 入口与订阅 -> 外部转换器**（推荐，便于后续调整）配置两层参数：

1. 转换器基址：
   `SUB_CONVERTER_BASE_URL`
2. 各客户端规则配置地址：
   - `SUB_CONVERTER_CLASH_CONFIG_URL`
   - `SUB_CONVERTER_SINGBOX_CONFIG_URL`
   - `SUB_CONVERTER_SURGE_CONFIG_URL`

### 填写格式

`SUB_CONVERTER_BASE_URL` 只填写转换器基址，由 NMS 自动拼接 `/sub?target=...`：

```text
https://converter.example.com
https://converter.example.com/
```

各个 `*_CONFIG_URL` 填写完整的 Worker 配置地址：

```text
https://worker.example.com/subconverter
https://worker.example.com/subconverter?selectedRules=balanced
https://worker.example.com/subconverter?selectedRules=comprehensive&group_by_country=true
```

不要把 NMS 的原始订阅地址填入 `config`。

### 生成示例

假设：

```text
NMS 公网地址: https://nms.example.com
转换器基址: https://converter.example.com
Clash 规则地址: https://worker.example.com/subconverter?selectedRules=balanced
原始订阅地址: https://nms.example.com/api/subscriptions/public/t/token-id/token-secret?format=raw
```

NMS 会生成：

```text
Clash / Mihomo
https://converter.example.com/sub?target=clash&url=https%3A%2F%2Fnms.example.com%2Fapi%2Fsubscriptions%2Fpublic%2Ft%2Ftoken-id%2Ftoken-secret%3Fformat%3Draw&config=https%3A%2F%2Fworker.example.com%2Fsubconverter%3FselectedRules%3Dbalanced

sing-box
https://converter.example.com/sub?target=singbox&url=https%3A%2F%2Fnms.example.com%2Fapi%2Fsubscriptions%2Fpublic%2Ft%2Ftoken-id%2Ftoken-secret%3Fformat%3Draw&config=https%3A%2F%2Fworker.example.com%2Fsubconverter%3FselectedRules%3Dcomprehensive

Surge
https://converter.example.com/sub?target=surge&url=https%3A%2F%2Fnms.example.com%2Fapi%2Fsubscriptions%2Fpublic%2Ft%2Ftoken-id%2Ftoken-secret%3Fformat%3Draw&config=https%3A%2F%2Fworker.example.com%2Fsubconverter%3FselectedRules%3Dminimal
```

### `.env` 示例

```env
SUB_PUBLIC_BASE_URL=https://nms.example.com
SUB_CONVERTER_BASE_URL=https://converter.example.com
SUB_CONVERTER_CLASH_CONFIG_URL=https://worker.example.com/subconverter?selectedRules=balanced
SUB_CONVERTER_SINGBOX_CONFIG_URL=https://worker.example.com/subconverter?selectedRules=comprehensive
SUB_CONVERTER_SURGE_CONFIG_URL=https://worker.example.com/subconverter?selectedRules=minimal
```
