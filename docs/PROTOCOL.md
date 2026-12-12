# Warmpixel Remote 协议

## 1. 信令（WebSocket `/ws`，JSON）

客户端 → 服务器
| t | 字段 | 说明 |
|---|---|---|
| `host` | id, secret, name, os, ver, nics | 被控端上线。首次 id/secret 为空，服务器分配 9 位代码 + 设备密钥 |
| `ctl` | name, os, ver | 主控端（匿名会话 id 由服务器分配） |
| `to` | to, body | 转发给对方。主控端只能发给设备代码；被控端只能回复联系过它的主控端 |
| `query` | ids[] | 查询在线状态 → `presence {online}` |
| `wake` | to | 远程开机：服务器让同公网 IP 下在线的设备广播魔术包 → `wake {ok, via, reason}` |
| `ping` | ts | → `pong` |

服务器 → 客户端：`welcome {id, secret?, ice[], relays[], ip}`、`from {from, body, ip?}`、`err {code}`、`gone {id}`、`wol {nics}`（仅被控端）。

`ice[]` 为每个区域签发的 TURN REST 临时凭据（`username = 过期时间戳:会话`，`credential = base64(HMAC-SHA1(secret, username))`，与 coturn 兼容）。

## 2. 会话握手（body 内容，经服务器透传）

```
ctl  → host  knock   {s, name, os, auth:[{kind, y}], caps:{codecs, w, h, fps, touch, kbps, view, motion?, relayId?}}
host → ctl   pake    {s, auth:[{kind, y, tag}]}      # 或 wait（需本机同意）/ deny {reason}
ctl  → host  confirm {s, kind, tag}
host → ctl   offer   {s, sdp, mac}                   # mac = HMAC(ISK, "fp|host|"+DTLS指纹)
ctl  → host  answer  {s, sdp, mac}                   # mac = HMAC(ISK, "fp|ctl|"+DTLS指纹)
双向         ice     {s, c}
双向         bye     {s, reason}
```

`kind`：`temp`（6 位验证码，不区分大小写）、`perm`（安全密码）、`pair:<id>`（记住的设备，密钥 64 位 hex）、`ask`（空密码 + 被控端人工同意）。

PAKE 细节见 `internal/pake/pake.go` 文件头（Go 与 Rust 实现使用共同测试向量）。

## 3. 端口映射（`caps.mode = "tunnel"`）

被控端不采集画面/声音。主控端新建数据通道 `tcp:<host>:<port>`（DCEP，非预协商），被控端在本地拨号该地址并双向转发；失败时回一条文本 `err:<原因>` 后关闭。被控端可在设置里关闭（`disableTunnel`），观看模式和免密请求会话不允许。

## 4. 数据通道（预协商 id）

| id | 名称 | 可靠性 | 内容 |
|---|---|---|---|
| 0 | ctl | 可靠有序 | JSON 控制消息 |
| 1 | in | 无序不重传 | 指针移动 / 滚轮（二进制） |
| 2 | key | 可靠有序 | 按键 / 鼠标按钮 / 文字（二进制） |
| 3 | file | 可靠有序 | `[u32 xid][数据]` |
| 4 | term | 可靠有序 | 终端字节流 |
| 5 | cur | 无序不重传 | 被控端光标位置 `[1][u16 x][u16 y][u8 flags]` |

### 输入（小端）
```
0x01 绝对移动  u16 x, u16 y          (0..65535，相对当前显示器)
0x02 相对移动  i16 dx, i16 dy        (游戏)
0x03 滚轮      i16 dx, i16 dy        (像素，DOM 符号)
0x10 按钮      u8 btn, u8 down, u8 hasPos, u16 x, u16 y   (0 左 1 右 2 中 3 后退 4 前进)
0x11 按键      u16 HID usage, u8 down
0x12 文字      utf8
0x13 全部松开
0x14 组合键    u8 n, n×u16 HID       (依次按下，反序松开)
```

### ctl 消息
被控端 → 主控端：`hello {host, displays, caps, auth}`、`vstate {v}`、`hstats {fps, kbps, target, bwe, rawBwe, encMs, hostMs, sendMs, queueDrops, motionFps?, queueMs?, baseRtt?}`、`cursor {png, w, h, hx, hy, scale}`、`clip {text|png}`、`pong`、`notice`、`chat`、`paired {id, secret}`、`privacy/block {on, ok}`、`fs.*`、`term.*`、`bye`。

主控端 → 被控端：`video {v:{display, w, h, fps, maxKbps, kbps, cursor, motion?}}`、`kf`、`audio {on}`、`clip`、`privacy {on}`、`block {on}`、`power {action}`、`chat {text}`、`pair {name}`、`ping {t0}`、`fs.list/get/put/cancel/mkdir/delete`、`term.open/size/close`、`bye`。

## 5. 账号与端到端加密同步

客户端（`web/src/net/account.ts`）只在本机使用密码：

```
master = PBKDF2-SHA256(password, "wpr-account-v1|" + lower(user), 310000)
auth   = HMAC(master, "auth")         → 发给服务器；服务器只存 argon2id(auth, salt)
enc    = HMAC(master, "enc")          → AES-256-GCM 加密设备列表（vault），不上传
access = HMAC(master, "host-access")  → 登录同账号的被控端接受它作为 PAKE 口令（kind "acct"），不上传
```

| 接口 | 说明 |
|---|---|
| `POST /api/account/register` `{user, auth}` → `{token}` | 注册（IP 限速） |
| `POST /api/account/login` `{user, auth}` → `{token}` | 登录，token 180 天 |
| `GET/PUT /api/account/vault` `{ver, blob}` | 加密设备列表；PUT 带版本号，冲突 409 → 客户端重新拉取合并再写 |
| `GET /api/account/devices` | 登录此账号的被控端（含在线状态），`DELETE ?id=` 移除 |
| `POST /api/account/logout`、`POST /api/account/delete` | 退出 / 删除账号 |

被控端在信令 `host` 消息里带 `acct`（token），服务器据此把设备挂到账号下；连接时主控端额外附带 `{kind:"acct", y}`，口令为 `access`，所以只有知道账号密码的客户端能免码进入。删除采用墓碑（`deleted: {id: 时间}`）同步，按 `last` 新者为准合并。

## 私有中继凭据

独立 `-mode turn` 服务可以用 `WPR_RELAY_JOIN_TOKEN` 启用 `POST /api/relay/credentials`。客户端通过 HTTPS 在 Authorization Bearer 请求头携带加入码。服务返回 `ice[]` 与 Unix 秒数 `expires`，授权失败返回 401。此请求不含设备代码、配对密钥或账号令牌。无加入码的 Warmpixel 站点继续通过现有匿名 `ctl → welcome` 提供中继列表。

选中的私有服务器只改变本设备创建 WebRTC 连接时的 ICE 配置。在认证的数据通道内，被控端可通过 `hstats.relayName` 报告已选中的本地中继；只有实际选中备用中继时才报告 `relayFallback`。

## 观看权限与画面恢复（0.5.0）

主控请求只观看时设置 `caps.view` 和 `caps.viewAuth`，并在既有 PAKE 的通道标识后追加 `|view`。主控在加密通道内检查 `hello.caps.enforcedView` 和 `viewOnly`。常规控制继续使用原有通道标识。被控端也可以在本机策略或同意提示中收紧最终权限。

观看时允许的控制消息为 `ping`、`video`、`audio`、`kf`、`recover-video`、`delivery` 和 `bye`。这些会话不接收输入、文件或终端数据。可选的 `delivery` 报告 RTT 和中继标志，仅用于本次视频传输节奏。`hstats.sourceUpdates` 是源端实际变化数，`encodedFrames` 包括缓存画面的重新编码。`colorMode` 报告采集端实际使用的色彩转换路径。

## 0.5.14 兼容字段

- `caps.motion` 和 `video.v.motion` 选择动态清晰。桌面端按每秒编码统计调节编码器并用 `hstats.motionFps` 报告当前上限，`vstate.fps` 保留请求经屏幕和硬件限制后的上限。未返回 `motionFps` 时，主控使用相同的 Wasm 策略按需发送帧率请求。两侧不重复执行该策略。
- `hstats.queueMs` 是当前路径相对基准 `baseRtt` 的往返延迟增量，单位均为毫秒。切换 ICE 候选对时重置基准。`rawBwe` 是原始带宽估计，`target` 是编码目标，`kbps` 是上一秒实际发送量。
- `caps.relayId` 仅标识系统注册表中的节点。双方独立使用本机信令服务签发的临时凭据。主控手动选线时启用 relay-only，桌面被控端仅筛选已知系统 TURN，保留 STUN，忽略未知 ID。私有节点和传输策略优先。
