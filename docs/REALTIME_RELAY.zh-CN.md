# 使用自己的设备接收实时通知

当前版本支持桌面端自动管理 Google watch、Graph subscription 和有权限的 GitHub 仓库 hooks。
无需 VPS：可在自己的 Mac 上运行 relay，再用免费的 Cloudflare Quick Tunnel 或 Tailscale Funnel 暴露 HTTPS。
完整的配置、恢复语义、平台限制和无需 Docker 的运行步骤见 [Realtime synchronization](REALTIME.md)。
Mac 睡眠或关机时无法接收投递；Quick Tunnel 地址重启会变化，不承诺离线投递。
Gmail Pub/Sub 需要 Google Cloud Billing 账号，即使使用免费额度；此功能默认不启用，不会替你开通计费。

这是一项可选配置。没有服务器时，本地文件仍使用系统监听；Slack 可使用用户自有应用的
Socket Mode；其他来源继续定时检查。有服务器时，可以部署独立通知接收器，让来源事件
立即唤醒本机的授权读取。无需 Unprompted 提供云服务。

## 实际支持范围

| 来源 | 接收器支持的通知 | 仍需用户完成 |
| --- | --- | --- |
| GitHub | 仓库 webhook，HMAC-SHA256 验签及仓库匹配 | 有 Webhooks 读写权限时桌面自动创建和清理；个人 notifications 不完全覆盖 |
| Slack | Events API，签名、时间戳和工作区匹配 | 自有应用、事件类型与用户 scopes；已用 Socket Mode 时通常不需要中继 |
| Notion | integration webhook，签名和 workspace ID 匹配 | 创建、验证订阅；事件可能被供应商合并或延迟 |
| Todoist | webhook，base64 HMAC 和 user ID 匹配 | 自有 Todoist 应用与对应 OAuth 授权；仅有个人 API token 不会自动建立 webhook |
| Drive / Calendar | watch channel，channel token、channel ID 匹配 | 可由桌面自动创建和续期；需要相应读取权限与 relay 管理密钥 |
| Outlook | Graph webhook，clientState、subscription ID 匹配及验证握手 | 可由桌面自动创建和续期 Inbox 订阅；需要 Microsoft 授权 |
| Gmail | Pub/Sub authenticated push，Google JWT、audience、service account、subscription、邮箱匹配 | 可选：用户自己的 Google Cloud Billing 项目、Pub/Sub scope 和服务账号；桌面自动管理订阅和续期 |

Gmail 也可由本机通过 Pub/Sub StreamingPull 接收，不需要自有公网服务器，但仍需要用户的
Google Cloud 项目和订阅。**本项目当前交付的是上述 authenticated push 接收路径，未实现
StreamingPull 或 IMAP IDLE 客户端。** Apple Reminders 的 EventKit 通知桥尚未实现；
Apple Notes 当前脚本接口没有可用的变更订阅接入。

通知通道连通不代表所有事件都已订阅。自托管和 Slack 通道目前标为 `event_assisted`：
收到通知会立即读取，同时保留原有周期检查，覆盖未订阅事件、权限缺口和丢失通知。
只有经过来源范围验证，才能安全地进一步取消这些检查。界面会区分通道已连接、订阅未验证或已到期、最近收到通知和最近读取成功的时间。订阅状态由用户维护，不代表已向平台验证。
接收器本身不持有 OAuth：桌面端使用本地授权创建、续期和清理支持 API 管理的订阅。
导入包含 managementToken 的新 client.json 后，在各来源设置中启用自动管理；普通只读连接仍支持手动配置。
Notion、Todoist 等仅控制台配置的平台显示明确步骤；订阅到期或权限不足时，周期检查继续工作。

## 1. 在本机生成配置

如果通知服务器已经部署并配置好账号，直接在软件中打开 **连接 → 实时通知**：

1. 填写服务器地址和连接密钥，或选择 **导入连接文件** 并导入服务器生成的 `client.json`。
2. 点击 **检测并连接**。软件检测服务、验证密钥，并自动匹配当前账号，无需手填 route 或 binding。
3. 成功后立即启用观察并保存在本机，无需重启。在来源中修改一次内容，确认状态变为“已收到来源通知”。

通知服务器必须使用公网 HTTPS 地址；所有 DNS 答案均检查并固定到连接，拒绝内网、链路本地和 IPv4 映射地址。仅本机开发允许 `localhost`、`127.0.0.1`、`[::1]`（HTTP 或 HTTPS），不允许重定向。

软件内网络检测设有 8 秒超时；保存后若有正在进行的读取，会先等待它结束再切换监听。
已有服务器与平台订阅时，这个流程以两分钟内完成为目标；并不保证首次部署服务器、DNS
生效、创建第三方应用、授权审批和订阅配置也能在两到五分钟内完成。
没有匹配的账号时，使用同页的 **导出当前账号绑定** 提供给服务器所有者。
错误检测不会替换原有连接；更换服务器地址必须重新提供密钥。断开通知服务器会保留来源账号和工作记录。

Slack 也可在同页展开 **Slack：无需服务器的本地连接**，粘贴已有应用的 `xapp-` App Token，
检测后立即启用。仍需先连接 Slack 账号，并由应用所有者开启 Socket Mode 和所需事件订阅。

下面的 CLI 步骤用于服务器首次部署。普通使用者连接已有服务器时不需要执行这些命令。

需要 Node 22+。在仓库目录运行，先把域名替换成你拥有并将指向服务器的域名：

```sh
node scripts/realtime-relay.mjs init data/my-relay https://events.example.com
node scripts/realtime-relay.mjs bindings
```

`bindings` 从当前本机的 setup 配置读取已连接账号，仅输出来源 ID 和账号绑定摘要，不输出
OAuth token。使用自定义配置目录时，为该命令设置与桌面端相同的 `UNPROMPTED_CONFIG_DIR`。
仅通过环境变量连接 Google 时，还需提供同一 `GOOGLE_ACCOUNT_EMAIL`。

复制对应来源的 binding，用它添加 route，例如：

```sh
node scripts/realtime-relay.mjs add data/my-relay github HASH_FROM_BINDINGS
```

`HASH_FROM_BINDINGS` 要替换为上一条命令输出的 64 位摘要。可选 provider 为
`github`、`slack`、`notion`、`todoist`、`google`、`microsoft`、`gmail`。
Drive、Calendar、Gmail 都使用 `google` 账号的 binding；`gmail` 是接收器的协议名称。
多仓库、多日历或多 channel 可重复添加 route，同一来源的通知会合并触发读取。

生成的文件均为 0600 权限：

- `server.json`：中继访问 token、每个 route 的验签 secret、来源匹配字段。只部署到自己的服务器。
- `client.json`：中继地址、访问 token、route 和账号绑定摘要。只由本机运行时读取。

账号绑定摘要不是授权凭证；客户端仍须持有中继 token，读取来源仍使用本机 OAuth。
不要提交这些文件。仓库的 `data/` 已被 Git 忽略。`init` 拒绝覆盖已有配置。

## 2. 配置供应商

`add` 输出每条 route 的 `https://域名/hooks/ROUTE_ID`。在 `server.json` 对应条目中填写：

| provider | `secret` | `match` |
| --- | --- | --- |
| github | 生成的随机值，同时填入 GitHub webhook Secret | `repository`: `owner/repository`，大小写与事件一致 |
| slack | Slack 应用的 Signing Secret，替换生成值 | `teamId`: 授权工作区 ID |
| notion | 通过下方验证流程取得的 verification token | `workspaceId`: 连接的 workspace ID |
| todoist | Todoist 应用的 client secret，替换生成值 | `userId`: 该应用授权用户的 ID |
| google | 生成值，同时作为 watch 请求的 `token` | `channelId`: 生成值，同时作为 watch 的 `id`；`resourceId`: watch 响应中的 resourceId |
| microsoft | 生成值，同时作为创建订阅时的 `clientState` | `subscriptionId`: 创建订阅响应中的 ID；`tenantId`: 租户 ID；`resource`: 通知中的规范资源路径前缀（按 `/` 边界匹配） |
| gmail | 不使用此字段，依靠 Google OIDC 验证 | `subscription`: 完整 subscription 资源名；`email`: 邮箱地址 |

Gmail route 另需设置 `audience` 为 push 订阅配置的 audience（默认生成值是该 route URL），
`serviceAccount` 为该 authenticated push 使用的服务账号邮箱。启用 Pub/Sub authenticated
push，并授予 Pub/Sub 代该服务账号签发 token 所需的权限。创建 topic，允许 Gmail 服务账号
发布，调用 Gmail `users.watch`。watch 响应中的 expiration 决定续期时间；官方建议每日续期。
不要把 watch 返回的 historyId 直接覆盖本机已经提交的增量读取 checkpoint。

Drive 使用 `changes.watch`，Calendar 使用对应日历的 `events.watch`；将 route URL 填入
`address`，`type` 设为 `web_hook`，并使用上表的 channel ID 和 token。Drive 的 watch 还需
有效 pageToken。取得 watch 响应后填写 `match.resourceId`；初始 `sync` 握手不计作实际变化通知。新配置的 `check` 会检查这些匹配字段。重新创建 channel 时添加新的 route，保持续期交叠期间旧 channel 的匹配关系。

Outlook 创建 Graph subscription 时，`notificationUrl` 和 `lifecycleNotificationUrl` 均可指向
该 route，资源选择 `me/mailFolders('inbox')/messages`，changeType 根据权限选择
`created,updated,deleted`。使用基础通知，不启用 `includeResourceData`。接收器支持验证握手；
取得 subscription ID 后填写配置并重启，再进行通知测试。按 Graph 返回的 expirationDateTime
续期。手动配置的生命周期通知会触发补读；桌面自动管理模式还会 reauthorize、续期或重建订阅。

可在 route 中添加 `"subscription": { "expiresAt": "2026-12-01T00:00:00.000Z" }`，记录平台返回的到期时间。
`check` 会提示过期或无效时间，界面也会显示已到期。未填写到期时间或尚未到期均显示订阅未验证，
不会因 relay 连通而声称平台注册成功。修改后重启中继；创建、续期和删除订阅仍由服务器所有者完成。

GitHub 按实际需要选择 issues、pull_request、pull_request_review、push、workflow_run 等事件。
Slack 按用户 scopes 配置消息事件。Todoist 配置任务添加、更新、完成、取消完成、删除等事件，
并确认该用户确实授权了这个开发者应用。不要将“个人 token 能读取”当成“应用已收到推送”。

### Notion 首次验证

初始 route 的 `secret` 留空，部署中继后在 Notion connection 设置创建 webhook。
接收器暂存 verification token 十分钟，但不会自动信任它，也不会因此接受普通事件。

```sh
node scripts/realtime-relay.mjs verification data/my-relay ROUTE_ID
```

命令通过鉴权接口取得待确认 token，保存到私有 `notion-verification.json`。把该 token 填入
Notion 的验证界面；确认验证成功后，将同一个值写到该 route 的 `secret`，重启中继。
只有签名通过且 workspace 匹配的事件才能唤醒本机。不要反复发送验证请求覆盖首次候选值；
候选错误时等待十分钟或重启后从 Notion 重新发送。

## 3. 部署到用户服务器

服务器需有 Docker Compose、域名 DNS 指向它，并开放 80/443 供 HTTPS 使用。
将仓库代码和自己的 `server.json` 放到服务器。不要上传本机的工作区数据库、OAuth token
或整个本机配置目录。

下面命令在服务器的仓库目录执行，先替换域名和路径。容器以 UID 1000 的非 root 用户运行，
因此配置文件需要允许 UID 1000 读取：

```sh
sudo chown 1000:1000 /srv/unprompted-relay/server.json
sudo chmod 600 /srv/unprompted-relay/server.json
export RELAY_DIRECTORY=/srv/unprompted-relay
export RELAY_DOMAIN=events.example.com
docker compose -f deploy/realtime-relay/compose.yaml up -d --build
```

Caddy 自动申请 HTTPS 证书；Node 接收器只暴露给容器网络，不发布 8787 端口。
镜像构建上下文仅包含中继代码，不带入工作区、`.env` 或账号配置。中继启动与健康检查成功
仅证明服务可访问，不证明供应商已开始投递。

已有反向代理也可直接运行：

```sh
node scripts/realtime-relay.mjs serve /srv/unprompted-relay
```

默认监听 `127.0.0.1:8787`；由你的代理提供 HTTPS，并允许至少 35 秒的长轮询响应时间。
`RELAY_HOST` 和 `RELAY_PORT` 可改监听地址，但不要把本地 Unprompted 工作区服务公开。

## 4. 连接本机并验收

把更新后的 `client.json` 留在本机私有路径，在启动 Unprompted 前设置：

推荐直接在 **连接 → 实时通知** 导入文件，无需环境变量。也可继续使用下面的启动配置方式：

```sh
export UNPROMPTED_REALTIME_CONFIG=/absolute/private/path/client.json
node scripts/realtime-relay.mjs check data/my-relay
npm start
```

`check` 只验证本地配置是否完整，不验证 OAuth grants、DNS、TLS、平台订阅或续期。
手动 server.json 配置变更后重启 relay；桌面自动管理的路由保存在 state 中并立即生效。换账号后，旧 binding 不会匹配新账号；重新生成并添加新 route。
撤销来源后，旧通知不会匹配替换账号。还应在平台删除订阅，并执行
`node scripts/realtime-relay.mjs remove DIRECTORY ROUTE_ID` 后重启中继，拒绝旧 route 的投递。
需要撤销中继读取权限时，同时更换 server/client 的访问 token。
在真实来源制造一次变化，确认供应商投递返回 200、面板显示收到通知，并且本地内容更新。
再测试本机离线后重连、重复投递、断开账号、订阅到期等情况。

## 数据边界和恢复

Webhook 正文会到达用户服务器，并在内存中完成验证；应用不写入正文，也不把正文发送给
本机客户端。服务端仅保存 route、binding、递增通知版本。代理或主机额外配置的访问日志
需要由服务器所有者管理。reader token 只授权读取通知元数据和提交本地 ACK；managementToken 单独授权路由管理与验证码读取。两者都不具备来源 OAuth 权限。

事件通知是“需要重新读取”的信号，不是完整事件日志。多次变化可合并。已确认的通知标记和重放摘要会持久化并在重启后恢复；重启仍生成新的 epoch，强制补读。
原始正文不保存；同一路由的变化合并。客户端读取不会删除标记，没有逐条消费 ACK。
验签后的重放摘要保留最多七天、最多 10,000 条，重启后仍有效；超出窗口或容量的旧投递可能再次唤醒读取，
最终内容仍经过任务引擎的幂等检查。Google message number 按 channel 单调检查，乱序旧编号不重复唤醒。
密钥、账号或匹配字段变化后，不再恢复旧路由状态；服务拒绝启动时应检查并恢复损坏的状态文件，避免静默清空。
本机首次连接或中继 epoch 变化时从来源 checkpoint 补读；进程故障、供应商重试耗尽、来源历史保留期等
情况仍可能限制恢复范围，因此保留周期检查。不承诺零延迟、永不漏事件或每个平台语义完全一致。

官方参考：[Gmail push](https://developers.google.com/workspace/gmail/api/guides/push)、
[Pub/Sub StreamingPull](https://docs.cloud.google.com/pubsub/docs/pull)、
[Drive](https://developers.google.com/workspace/drive/api/guides/push)、
[Calendar](https://developers.google.com/workspace/calendar/api/guides/push)、
[Graph](https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks)、
[GitHub](https://docs.github.com/en/webhooks/types-of-webhooks)、
[Notion](https://developers.notion.com/reference/webhooks)、
[Todoist](https://developer.todoist.com/api/v1/)、
[Slack](https://docs.slack.dev/authentication/verifying-requests-from-slack/)。
