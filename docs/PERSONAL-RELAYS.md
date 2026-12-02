# 使用自己的中继

在 **设置 → 网络连接 → 我的中继** 中选择 **添加中继**。每台设备最多保存八个节点，同一时间选择一个。保存后从下次连接开始使用。桌面应用对主控和被控两端都生效，网页、iOS 和 Android 对本机发起的连接生效。连接对端仍使用自己的网络设置。

![本机中继选择与连接策略](images/personal-relay.png)

| 已有的服务 | 节点类型 | 需要填写 |
| --- | --- | --- |
| 私有 Warmpixel 中继 | Warmpixel 站点 | 名称、HTTPS 站点地址、管理员提供的加入码 |
| 提供 TURN 的公开 Warmpixel 信令站点 | Warmpixel 站点 | 名称、HTTPS 站点地址，留空加入码 |
| coturn 或其他标准 TURN | 标准 TURN 服务器 | 名称、主机和端口、传输方式、TURN 用户名和密码 |

标准 TURN 可以直接粘贴完整 URI，例如 `turns:relay.example.net:5349?transport=tcp`。UDP 和 TCP 默认端口为 3478，TLS 默认端口为 5349。TLS 的域名需要与受信任证书匹配。部分旧版 WebKit 只接受 UDP 和 TLS 地址，在这些版本上请选择 UDP，或选用已配置证书的 TLS 端口。

**测试连接** 会申请一个真实的 TURN 中继地址并立即释放。显示的是分配耗时。实际会话选择了中继时，性能面板会显示对应的节点名称。在 **优先 P2P 直连** 模式中，直连可用时仍然优先；选择 **始终通过中继** 可要求本设备经过中继。**允许系统中继备用** 会在所选节点无法签发凭据或无法分配地址时使用当前信令服务器的中继。需要固定使用自己的节点时，选择“始终通过中继”并关闭备用。

## 部署私有 Warmpixel 节点

准备一台有公网 IPv4 的 Linux 主机、一个指向它的域名和 HTTPS 反向代理。从 [GitHub Releases](https://github.com/CatfishW/warmpixel-remote/releases) 下载相应架构的 `wpr-server-linux-amd64` 或 `wpr-server-linux-arm64`，也可以运行 `scripts/build-relay.sh` 自行构建。以下为 x86_64 主机示例。

```sh
chmod +x ./wpr-server-linux-amd64
./wpr-server-linux-amd64 -version
umask 077
# 首次部署时生成两项独立随机值。后续启动沿用此文件。
( set -C
  { printf 'WPR_TURN_SECRET=%s\n' "$(openssl rand -hex 32)"
    printf 'WPR_RELAY_JOIN_TOKEN=%s\n' "$(openssl rand -hex 32)"
  } > private-relay.env
)
set -a
. ./private-relay.env
set +a
./wpr-server-linux-amd64 -mode turn -listen 127.0.0.1:8470 \
  -turn-listen 0.0.0.0:3478 -public-ip YOUR_PUBLIC_IPV4
```

将 HTTPS 站点的 `/api/relay/credentials` 反代到 `http://127.0.0.1:8470`。允许 UDP/TCP 3478 和 UDP 49160–49359 到达该主机。使用自定义端口时相应调整防火墙。若网页主控来自自建域名，设置 `WPR_WEB_ORIGINS=https://your-controller.example`。后台运行可使用已有的 [systemd 部署方式](SELF-HOST.md)。

向获准使用节点的人提供 HTTPS 站点地址和 `WPR_RELAY_JOIN_TOKEN` 的值。节点在 HTTPS 上验证加入码后签发有效期 12 小时的 TURN 用户凭据。`WPR_TURN_SECRET` 始终保留在服务器上。撤销共享加入码时替换它并重启服务，已签发的临时凭据到期失效。独立私有节点沿用中继端口隔离、内网目标拦截以及分配和连接配额。

## 配置与隐私

私有节点可以与官方设备代码、现有配对和账号同时使用。中继认证资料不进入账号同步、信令转发消息或公共中继列表。带加入码的请求只访问填写的站点，并拒绝重定向。浏览器和移动端使用本机 IndexedDB 和不可导出的 Web Crypto 密钥保护保存的配置；桌面后端将配置保存在用户应用目录，Unix 文件权限为 0600。性能面板可以通过已认证的会话显示对端实际使用的中继名称。
