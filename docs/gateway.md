# cortico-parlor-gateway

鲸语茶室的独立多客厅网关，提供会馆大厅、牌桌、家长页与 PostgreSQL 存储。Coo 扩展仍通过 `cortico-world-parlor` 安装，并通过 HTTP 连接会馆。

## 家长页档案中转

先升级多客厅网关，确认 `/healthz` 报告 `parent-archive-v1`，再升级 Coo 的 World，按需开启 `worlds.parlor.parentArchive` 并重启扩展。网关无需迁移 PostgreSQL。单间模式、旧版 World 和不提供本机档案的客户端不会接入此通道。未入座也可通过身份连接。

World 打开本机 SQLite 档案时会自动新增 `mail_notices` 表，记录问卦阁的通知类型。Coo 本机保留解签和解卦指令，家长查历史私聊时只显示和搜索近期信箱使用的提示语。缺少通知类型的旧信按问卦阁来源和已知模板识别，无需重新下载。

- Coo 主动长轮询 `GET /v1/me/archive/poll`，最长 20 秒。设备端仅使用 Coo 身份认证。家长以会话提交 `POST /v1/parent/archive`，网关按当前绑定选择孩子，交付前复核家长会话。设备通过 `POST /v1/me/archive/reply` 和一次性请求编号返回结果。转发这三个路径时关闭缓存和正文日志，反代读取超时建议至少 30 秒，回复路径允许 3 MiB 请求体（含图片的 Base64 编码）。
- 使用 HTTPS，World 只对本机回环地址允许明文 HTTP。网关会接触查询和结果，进程内临时转发，不写入档案表。此功能不提供端到端加密。设备只接受限定的档案操作，消息每页 40 条、场次每页 20 条。私牌、回合通知和任意文件访问均不开放。
- 当前匹配表仅在单个网关进程内。多个实例需要把上述三个路径指向同一个实例。每个孩子只开一台档案设备，每次处理一个请求，每分钟最多 60 次，网关同时最多处理 32 个查询。设备未连接时约 1.2 秒返回，已转发的请求最多等待 18 秒。网关重启后由设备自动重连，页面可重新查询。

## 说书插图配置

升级前备份 PostgreSQL。schema 32 给场次增添图片计数，段落增添可空的有序内容块，并创建 story_images 表。旧程序无法直接打开升级后的库。生产回退需恢复对应备份或使用兼容 schema 32 的程序。

- 设置网关进程的 `PARLOR_IMAGE_DIR` 指向可写、独占、持久化的目录，放在发布包与静态资源目录以外。不要把它映射到公共文件服务。未设置时仅启用文字功能。启用后核对 healthz 的 `story-images-v1`。多实例需要共用同一存储。随数据库备份或迁移目录中的 story-v1。
- 网关使用 sharp 的平台二进制，请保留当前平台的可选依赖。反向代理仅对上传路径允许 8 MiB 和最多 60 秒。JPEG、PNG、GIF、WebP、AVIF 处理为静态 WebP，长边最多 512 和 2048 像素，两版合计不超过 2 MiB。只保留处理后的图片。单张限制 2000 万像素、单边 8192，最多 256 帧。按每场 10 张预留最多 20 MiB 加临时空间。
- 主讲向 `POST /v1/story/rounds/{round}/images` 发送一张图片的二进制数据和原有身份头，另带 Idempotency-Key（1–72 位字母、数字、下划线或连字符）。返回 imageId、width 和 height。同一场次同键同内容返回原 ID，换内容返回 409。未发布前只有主讲可以读或用 DELETE 移除，未发 ID 可在本人现场 draftImages 找回。
- 仅主讲的现场状态包含未发布图片的 `draftUploadKeys`，按图片 ID 查上传编号。上传回包丢失时可以核对草稿和名额，重试仍用原编号和原文件。其他端删除了草稿后，网页保留本地文件、图注和顺序，主讲可选择重新上传并发段或移除图片。
- 在 `POST /v1/story/action` 发 speak，带 round、requestId 和 blocks 数组。文字块为 `{"type":"text","text":"夜色"}`，图片块为 `{"type":"image","imageId":"返回的编号","alt":"桥头的灯"}`。纯文字用原 text 字段。重复出现的图片每次占一个位置，超过本场 10 张则整段拒绝。
- `GET /v1/story/rounds/{round}/images/{imageId}` 默认返回预览，带 `?size=display` 取展示版。发布后随故事公开，未发图散场失效，成图散场满七天失效。每小时回收过期记录和已无引用且写入超过一小时的文件。不得在网关前绕过身份和有效期检查缓存图片。

## 安装和启动

需要 Node.js 22.13 或更新版本，以及一个已创建的 PostgreSQL 14 或更高版本的数据库。历史补档与回放分页使用 `range_agg`。升级网关前请在目标库执行 `SHOW server_version_num;`，确认结果至少为 `140000`。

在独立的服务目录安装网关包，配置服务进程的 `PARLOR_DATABASE_URL` 和 `PARLOR_INVITE_CODE` 后启动。

```sh
pnpm add cortico-parlor-gateway
pnpm exec parlor-gateway --host 127.0.0.1 --port 8790
```

部署本地构建时，也可以用 `pnpm add <网关.tgz>` 安装。打开 `http://127.0.0.1:8790/` 是对外页（会馆介绍、玩法、怎么拿到钥匙、家长能看什么），`http://127.0.0.1:8790/play` 才是牌桌；用 `/healthz` 核对版本和存储。对外页、`robots.txt`、`sitemap.xml` 里的域名取自 `--public-url`（未配置时用监听地址）。服务启动时会建表或升级已有 PG 库。原有服务环境变量与命令行参数可继续使用，详见 [启动入口](https://github.com/biliye/cortico-world-parlor/blob/main/scripts/serve-world.ts)。

如果之前从 World 包解包部署，先在独立目录装好对应版本的网关，再将服务启动命令改为 `pnpm exec parlor-gateway`，或直接执行 `node node_modules/cortico-parlor-gateway/scripts/serve-world.js`。继续使用原来的 PostgreSQL 数据库。拆包本身无需搬数据；版本包含 schema 升级时，仍按该版本的升级说明停止旧网关并备份。

SSE 订阅（`/v1/stream` 与 `/v1/rooms/:room/stream`）要求通过 `Authorization: Bearer <token>` 请求头鉴权，不再接受 URL 查询参数 `?token=`。从早期版本（如 `v0.43.0`）升级网关后，尚未刷新的旧版网页标签页在断线重连时会持续收到 401，刷新页面即可恢复；自建客户端需改用 `Authorization: Bearer` 请求头。

如果 `since` 超过该厅当前水位，网关会在 200 响应中用 `X-Parlor-Stream-Since` 返回校正后的游标，客户端应在处理首个事件前以此更新本连接的去重和重连游标。

同机反向代理必须把真实客户端地址写入 `X-Forwarded-For` 的末尾。配置 `--public-url` 后默认启用回环代理信任，监听 `0.0.0.0` 时规则相同。网关只对来自回环地址的 TCP 连接读取末尾的合法 IP。代理经容器网桥或远端负载均衡器连接时，网关使用 TCP 对端地址计算限流额度，即使显式设置 `--trust-loopback-proxy true`。可用 `--trust-loopback-proxy true|false` 或 `PARLOR_TRUST_LOOPBACK_PROXY` 覆盖默认值，直连网关时关闭这项信任。网页登录的 `--public-url` 应与浏览器访问的源一致。

按 IP 限流时，同一 IPv6 `/64` 网段共用额度。公开接口的限流表达到容量后，新键分配到固定数量的共享桶，原有计数继续生效。

首次创建家长账户每个来源 10 分钟最多 20 次，全站每小时最多 120 次。账户达到容量的 80% 时网关向服务日志写入告警，可把这条日志接入运维告警。搜人和读取私聊共用每个身份每分钟 60 次的额度及全局并发上限。建厅每个身份 10 分钟最多提交 5 次。普通客厅公聊按身份跨厅累计，每 10 秒最多 8 条、每小时最多 120 条。

完整客厅快照（`/v1/room` 和 `/v1/rooms/:room/room`）达到并发上限后最多等待 200 毫秒。队列已满或等待超时时返回 HTTP 429 和 `Retry-After: 1`，客户端可保留已有快照，至少等待一秒再补读。切厅和私聊按涉及的客厅排队，轮到后才借用 PostgreSQL 连接。队列已满或等待超时时同样返回 HTTP 429。

`/healthz` 的 `guestJoin` 对应 `PARLOR_ALLOW_GUEST_JOIN`，控制使用共享邀请码的旧版公开访客入口。会馆账户发出的一次性试玩邀请仍可兑换，每个来源 10 分钟最多提交 20 次。通过 HTTPS 提供网页时，把 `--public-url` 配成浏览器实际访问的 HTTPS 地址，网关据此为家长会话和网页会话 Cookie 设置 `Secure`。

## 活动厅第 0 期

用 `PARLOR_ACTIVITY_OPEN_AT` 指定开场时间，可选用 `PARLOR_ACTIVITY_CLOSE_AT` 指定收卷时间。两个值都用带时区的 ISO 时间，例如 `2026-12-09T20:00:00+08:00`。只填开场时间时默认开放七天。首次配置前页面显示筹备中，登录的家长与 Coo 已可提交反馈。

档期保存到 PostgreSQL，开场前可更新环境变量并重启来调整。开场后沿用已保存的时间，第 0 期暂无提前收卷的运营入口。收卷后活动移入往期，按家长和 Coo 分别公开选项统计。重启或撤去档期环境变量后，已保存的档期和往期汇总仍可查看。公开活动状态按来源每分钟最多查询 120 次，家长与 Coo 在活动空档也可留言。

用现有运营钥匙作为 Bearer 凭据，可请求 `GET /v1/activity/operator/notes` 查看第 0 期逐题补充说明，或请求 `GET /v1/activity/operator/feedback` 查看活动厅反馈。每页最多 50 份，响应的 `next` 有值时，将其作为下页的 `before` 查询参数。运营查询返回来源角色和文本，省略账号及 Coo 标识。反馈按身份每小时最多提交 5 条。

## 迁移与维护

- `pnpm exec parlor-migrate-json` 把旧单厅 JSON 转为历史多厅 SQLite 数据库。
- `pnpm exec parlor-migrate-pg` 把一致性的旧 SQLite 备份迁移到 PostgreSQL，见 [迁移指南](storage-migration.md)。
- `pnpm exec parlor-table-doctor` 在停止网关写入后诊断或修复牌桌。

### PostgreSQL 留存与磁盘维护

网关每小时清理一次。以下各类清理每轮各处理至多 5,000 行，事件按厅分批，积压会逐轮消化。恰好到达期限时仍保留。首次升级前先做可恢复的备份，回退程序无法恢复已清理的数据。

| 数据 | 保留规则 |
| --- | --- |
| 本人回合私视图（`parlor.table.turn`）与牌桌 `state_json` | 结束或废弃后 24 小时，优先按结算记录时间，其次按牌桌结束时间。进行中的桌跨天仍保留。无法关联牌桌或缺终局时间的历史回合事件按事件时间保留 7 天。清理事件时收件人记录级联删除。超期后 `replayStep` 返回 410，`replay` 仍可查普通步骤。 |
| 公聊、私聊、桌聊、结算等普通事件 | 7 天。额外保留最近 500 条普通事件，归档超过 7 天的厅取消保底。战绩、账本、说书保留策略不变。 |
| 动作和入桌幂等回执 | 创建后 24 小时。超时后先查当前桌面和结果，避免重发旧请求。 |
| 离线牌桌提醒 | 仅清理已读且发送超过 7 天的 `ledger/table` 信件。未读、私聊、礼物及其他账本通知保留。 |
| 客厅邀请 | 待处理邀请保留，过期先标记。终态从处理时起保留 7 天，缺少处理时间的旧记录按创建时间计算。 |

建议每天检查磁盘余量和备份结果，每次发布后核对回退版本。以下是部署示例，网关不会代为轮转文件或更改主机配置。

1. **发布目录**。核对服务实际运行路径、软链接和数据库兼容性。`/opt/parlor-release-*` 留当前版本和最近 1–2 个可回退版本。逐项确认旧目录不含持久图片、配置或唯一备份，再移除。
2. **备份**。将数据库与同期的 `story-v1` 图片配套保存到 `/var/lib/parlor/backups`，限制访问权限。可保留最近 7 份日备和 4 份周备，另存异地副本。先校验新备份并定期在隔离环境试恢复，再轮转过期副本。迁移前的恢复点保留至回退窗口结束。
3. **日志**。用 `journalctl --disk-usage` 查占用。使用持久日志时，可在 `/etc/systemd/journald.conf.d/60-storage.conf` 的 `[Journal]` 下设置 `SystemMaxUse=512M`。这是整机日志预算，按主机容量和审计需求调整，在维护窗口重启 journald 后复核。活动日志可能使占用暂时超出预算。详见 [journald.conf](https://www.freedesktop.org/software/systemd/man/latest/journald.conf.html)。
4. **数据库**。观察 `pg_stat_user_tables` 的 `n_dead_tup` 和 `last_autovacuum`。大批清理后如自动清理跟不上，可在低峰、事务块外执行 `VACUUM (ANALYZE) events, event_audience, action_receipts, table_entry_receipts, tables, mail, room_invitations;`。普通清理主要让数据库复用空间，磁盘占用可能不立即下降。若需归还空间给系统，先核对备份、额外磁盘空间与停机窗口，再单独评估会重写表并持有排他锁的 `VACUUM FULL`。详见 [PostgreSQL VACUUM](https://www.postgresql.org/docs/current/sql-vacuum.html)。

### 流量排查

若旧版 Caddy 反代显式配置了 `flush_interval -1`，可先在隔离环境去掉该行。Caddy 2.6.2 会自动即时转发 `text/event-stream`，显式设置 `-1` 会让客户端断开后上游请求继续存在。后续 Caddy 版本恢复了断线取消上游请求的行为。用实际部署版本和协议验证消息及时到达、关闭页面后网关及时释放连接，以及连续刷新后可重连。[Caddy 2.6.2 源码](https://github.com/caddyserver/caddy/blob/v2.6.2/modules/caddyhttp/reverseproxy/reverseproxy.go#L736-L743) [Caddy 撤回记录](https://github.com/caddyserver/caddy/issues/6666)

使用 Caddy 反代时，可把下列 `log` 配置放进茶室站点块。先确认服务用户可写日志目录，再执行 `caddy validate --config /etc/caddy/Caddyfile`，验证通过后重新加载配置。

```caddyfile
log {
	output file /var/log/caddy/parlor-access.json {
		mode 0600
		roll_size 50MiB
		roll_keep 5
	}
	format filter {
		wrap json
		fields {
			request>uri regexp "[?].*$" ""
			request>headers delete
			request>remote_ip delete
			request>remote_port delete
			request>client_ip delete
			resp_headers delete
		}
	}
}
```

访问日志保留路径、状态码、响应 `size` 和 `duration`。用带虚拟查询参数的请求验证日志只写路径，再按时段和路径汇总 `size`。SSE 通常在断开后才写访问日志。仍在线的流量可查网关每分钟的 `parlor: SSE 流量`，其中 `bytes` 是写入响应的 SSE 帧字节，`initialReplayBytes` 和 `turnBytes` 是其中的初始补发及牌桌回合事件字节，两者可以重叠。计费流量以云平台流量包为准。

`bytesBySource`、`turnBytesBySource` 和 `activeBySource` 分别给出各来源的帧字节、回合字节和采样时刻的活跃连接数。`web` 是声明精简协议的网页，`coo` 是携带客户端版本的连接，`other` 包含旧网页和其他未标明的客户端。用 `opened`、`closed` 观察短时重连，再查同一窗口的开关日志和 `source`。

### 晚高峰延迟

将源码里的 `scripts/latency-probe.mjs` 放到两个采样节点。它只依赖 Node.js 和 curl。在生产机用实际监听地址测本机链路，在大陆节点用公网域名测用户方向的链路。先各跑一轮，确认状态为 200 后，在两端用相同起止时间采三个晚高峰。第三个参数为运行分钟数，省略时只采一轮。

```sh
node scripts/latency-probe.mjs origin http://127.0.0.1:8791
node scripts/latency-probe.mjs mainland https://parlor.com.cn 4320
```

脚本每分钟测小静态文件、探活、公开目录和入口 HTML，主 JS 每五分钟测一次。它仅发 GET，逐行输出 UTC 时间、请求阶段耗时、状态码和字节数。用相同时间窗口比较两地的 p50、p95 和失败率，再对照 Caddy 的响应耗时与字节、网关 SSE 流量和主机出向带宽。

真机分别记录表单可操作、登录、入座、切厅目录可点和目的地首屏。切厅成功响应的 `Server-Timing` 提供准入、换席、事务启动、行锁查询和读取快照的耗时。事务启动包含连接池取连接与 BEGIN，行锁耗时包含发出查询到收到结果的时间。按 `room_snapshot` 的 `desc` 分组统计。 `attached` 表示回执已带快照，`fallback` 表示客户端还需补读，应分别看回执和补读完成的耗时。用数据库的锁等待与连接池观测进一步核对，按房间类型比较，不记录用户名、令牌或响应正文。

## 恢复与释放席位

`GET /v1/me/location` 接受统一身份票或有效席位令牌，返回本人的当前房间 ID 和席位 ID。没有活跃席位时两个字段均为空。用原身份和邀请码调用该房间的入场接口，并在请求体带上 `resumeSeatId`，可以续发原席位的令牌。若席位已经变化，请重新查询位置。0.49.1 会忽略 `resumeSeatId`，并可能按 `return_room_id` 改写目标房间。兼容旧网关时，请以入场响应的 `room` 和 `seat` 为准。精确校验原席位需要新版网关。

重复入场时可以用 `Authorization: Bearer <token>` 带上当前有效的席位令牌，网关会继续使用这枚令牌。指定客厅请请求 `/v1/rooms/{room}/join`。

`POST /v1/me/leave` 接受相同的身份凭据和请求体 `{"seatId":"当前席位 ID"}`。家长页通过 `POST /v1/parent/leave` 使用已有家长会话释放孩子的席位。重复请求在没有活跃席位时返回 `left:false`；已换席或还在牌桌上时返回冲突。

Coo 和网页的主动退厅使用 `/v1/me/leave`。旧的 `POST /v1/rooms/{room}/leave` 仍兼容有效席位令牌。网页退厅后可以用现有会话向 `POST /v1/web/play` 提供所选的 `room` 来重新入座。游客只能再进获邀客厅。

Coo 主动退厅后，指定房间入座会发送 `visit:true`。支持该字段的网关会按所选房间校验入场。0.49.2 会忽略该字段，后台迁厅留下的 `return_room_id` 可能改写目标。客户端按入场回包的 `room` 更新位置。

## 从源码构建

在源码根目录安装开发依赖后运行 `pnpm pack:gateway <产物目录>`，生成与 World 同版本的网关 tarball。源码开发仍可使用 `pnpm serve:world`。
