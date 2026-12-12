<p align="center"><img src="web/public/icon-192.png" width="112" height="112" alt="Warmpixel Remote"></p>

# Warmpixel Remote

用电脑、手机或浏览器控制自己的桌面。主控使用 Rust 会话核心，通过 WebRTC 直连被控设备，直连不可达时使用美东或成都的加密中继。移动端支持自定义触控键位、相对鼠标与虚拟摇杆。

**[打开网页版](https://remote.warmpix.com/) · [下载安装包](https://remote.warmpix.com/download/) · [GitHub Releases](https://github.com/CatfishW/warmpixel-remote/releases)**

![Warmpixel Remote 网页主控首页](docs/images/controller.png)

## 开始连接

1. 在需要被控的电脑安装桌面客户端。macOS 按系统提示授予屏幕录制权限，需要键鼠控制时再授予辅助功能权限。
2. 在另一台设备打开主控，输入被控端显示的九位设备代码和临时验证码。仅在自己的设备上勾选“记住这台设备”。
3. 在 **画面与画质** 中选择帧率上限。0.5.14 默认开启「动态清晰」，运动时保持画面尺寸，带宽吃紧先降帧率。也可切换到「流畅优先」。在「会话工具」打开性能浮层，点「详情」查看编解码、接收缓冲和额外网络延迟。
4. 跨境连接时若自动线路不理想，可以在画质面板底部选择「中国 · 成都」等系统中继，再点「重新选线连接」。手动选择只影响这次重连。[画质与线路说明](docs/DISPLAY.md)

| 平台 | 主控 | 被控 | 获取与更新 |
| --- | --- | --- | --- |
| macOS 13+，Apple Silicon | 支持 | ScreenCaptureKit / VideoToolbox | Apple 已公证的 Developer ID 签名 App，支持桌面自动更新 |
| Windows 10 2004+ / 11，x64、ARM64 | 支持 | DXGI / Media Foundation | 对应架构的 EXE，支持桌面自动更新 |
| Linux x86_64，Ubuntu 22.04 / 24.04 | 支持 | X11 / FFmpeg | 按发行版选择 tar.gz，支持桌面自动更新 |
| Android 7+ | 支持 | — | 同一发布证书的 APK，更新安装由系统确认 |
| iPhone / iPad，iOS 16+ | 支持 | — | Safari 网页版可直接使用。原生版本通过 TestFlight 分发 |
| 桌面浏览器 | 支持 | — | HTTPS 网页，打开即加载已发布版本 |

## Android 手机与平板

有常用设备时，打开应用即可在「我的设备」中点击设备连接，也可以直接选择「只观看」。连接新电脑时切到「输入代码」。长账号会在标题栏缩略，点击账号可查看完整地址。横屏会收起顶部场景，为设备列表和输入框留出空间。

<p align="center">
  <img src="docs/images/android-devices.png" width="280" alt="Android 浅色设备列表，使用示例账号和设备" />
  <img src="docs/images/android-dark.png" width="280" alt="Android 深色设备列表，使用示例账号和设备" />
</p>

从 0.5.2 起，Android 会在启动时以及停留在前台且没有远控会话时定期检查更新。也可在「设置 → App 更新」手动检查。下载并验证完成后，点「安装」并在系统界面确认。旧版可直接覆盖安装同签名 APK，保留本地设置和已保存的设备。[下载 Android 安装包](https://remote.warmpix.com/download/files/WarmpixelRemote.apk)

## 只观看与画面修复

首页可选择「远程控制」或「只观看」。被控端可以对新连接强制只观看，也可以在批准请求时单独授予观看权限。桌面小字可以在画质面板选择「文字优先」和「原始像素」。同一面板提供观看亮度、刷新画面和重新选线。Windows HDR 源在支持的显卡上先完成高光映射，再发送 SDR 视频。[使用说明](docs/DISPLAY.md)

0.5.1 加入等比铺满，画面面板分别显示实收帧率与编码目标。桌面端自动检查更新的间隔缩短至约 12–15 分钟，正在控制或被控制的设备会等到会话结束后再自动重启。

## 我的中继

在 **设置 → 网络连接 → 我的中继** 添加自己的 Warmpixel 节点或标准 TURN 服务器。私有节点支持加入码，标准 TURN 支持 UDP、TCP 和 TLS。可以测试真实 TURN 分配、切换节点、选择直连或强制中继，并控制是否回退。原有设备代码和配对继续可用。[加入与部署指南](docs/PERSONAL-RELAYS.md)

## 帧从哪里经过

主控在 Rust 中完成口令握手、DTLS 身份绑定、WebRTC 协商、指针发送与自动画质控制。帧直接进入浏览器或系统 WebView 的媒体解码器。桌面安装包还静态链接 Rust 原生库，Android 用它验证升级签名，iOS 用它从只读应用包向 WebKit 流式提供资源。桌面被控服务使用 Go，屏幕采集和硬件编码调用平台 API。桌面被控端在原生 Rust 中估算动态帧率，老版本被控端由主控的同一份 Rust / Wasm 逻辑兼容。界面使用 Preact。

| 环节 | 如何控制延迟与内存 |
| --- | --- |
| 采集与发送 | 原生编码前检查发送队列，短时抖动最多暂存三帧，溢出时通过关键帧恢复。静止桌面按变化发送 |
| 带宽与恢复 | 按码率分配 RTP 重传历史。默认连接让直连检查与 TURN 测速并行。短时网络波动先让 ICE 恢复，已验证的桌面会话可发起一次重新认证 |
| 输入 | 指针使用无序、无重传数据通道。遇到背压时合并位移，键盘与点击继续走可靠有序通道 |
| 显示 | 默认跟随可测得的刷新率，手动范围 1–240 FPS。接收端尽量缩短抖动缓冲；统计使用相邻采样的差值 |

### 性能测量

使用同一台 Linux x86_64 主机、相同的持续运动画面、软件 H.264 编解码和 Chromium 主控测量。高刷测试使用 3440×1440、120 Hz 的虚拟显示器，允许客户端自动选择实际传输分辨率。下面的帧率是接收端实际解码帧率的中位数。

| 测试 | 0.2.1 | 0.3.0 |
| --- | ---: | ---: |
| 120 Hz · 解码帧率（FPS） | 102.3 | 117.5 |
| 120 Hz · 被控进程内存（MiB RSS） | 180.6 | 153.3 |
| 固定 1664×936 · 解码帧率（FPS） | 60.1 | 60.1 |
| 固定 1664×936 · 被控进程内存（MiB RSS） | 134.8 | 111.5 |

高刷场景中，旧版传输 3166×1324，新版从 2966×1242 调整到 2854×1194。固定分辨率场景中，两版均接近 60 FPS。

完整条件与采样结果见[性能记录](docs/PERFORMANCE.md)。浏览器进程、宿主服务和操作系统的内存分别计量。不同显卡、画质、显示器和中继距离会改变结果。

## 加密、授权和更新

- 使用验证码、安全密码或已配对设备连接时，双方派生会话密钥并验证 DTLS 证书指纹。视频使用 DTLS-SRTP，输入和其他数据通道使用 DTLS。无密码请求须由被控设备的使用者确认。
- 桌面客户端验证 Ed25519 签名的更新清单，再核对安装包大小与 SHA-256。启用自动更新后，会在空闲时安装同平台、同架构的包，沿用原有设备配置。Android 0.3.0 开始同样先验证清单签名。
- Android 独立更新由签名清单的 `android.versionCode` 和 `android.versionName` 描述。`tools/release android-manifest` 可在验证现有清单签名后，生成只替换 Android 安装包条目的新版清单。旧版 Android 也能按更高的版本号下载 APK，安装由 Android 系统确认。
- 公网中继设置了分配配额、控制请求限流和资源上限，拒绝访问内网、环回与链路本地地址。安全报告入口、认证边界和服务配置见[安全说明](SECURITY.md)。

## 从源码构建

构建共享客户端需要 Rust、`wasm32-unknown-unknown`、与锁文件匹配的 wasm-bindgen CLI 和 Node.js 24。桌面与信令服务使用 go.mod 指定的 Go 版本。

```sh
rustup target add wasm32-unknown-unknown
rustup component add llvm-tools
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm ci --prefix web
scripts/prepare-web.sh
cargo test --locked --workspace
npm test --prefix web
mkdir -p bin
go build -o bin/wpr-server ./cmd/wpr-server
./bin/wpr-server -listen 127.0.0.1:8470 -turn-listen= -db ./bin/dev.db -web web/dist
```

| 构建目标 | 入口与额外依赖 |
| --- | --- |
| macOS | `scripts/build-macos-app.sh`，Xcode 命令行工具。默认本地签名，正式分发设置 `IDENTITY`，再运行 `scripts/notarize-macos.sh` |
| Windows | `scripts/build-windows.sh`，Zig、LLVM 的 llvm-cvtres，安装对应的 Rust gnullvm targets |
| Linux | `DISTRO=24.04 scripts/build-linux.sh` 或选择 22.04，需要 Docker 和 Rust 的 x86_64-unknown-linux-gnu target |
| Android | `ANDROID_VARIANT=Debug scripts/build-android.sh`，JDK 17+、Android SDK 35、NDK 与四种 Android Rust targets。发布包须使用原发布密钥 |
| iOS | `scripts/build-ios.sh` 构建模拟器版本，`IOS_DEVICE=1 scripts/build-ios.sh` 构建真机架构的待签名归档。需要 Xcode、XcodeGen 与对应 iOS Rust target |

`scripts/build-runtime.sh` 会为桌面静态链接生成原生机器码归档。可以通过 `LLVM_OBJCOPY` 指定 llvm-objcopy。自建客户端需要自行维护发布签名信任根和更新服务。

[架构](docs/ARCHITECTURE.md) · [协议](docs/PROTOCOL.md) · [自建服务器](docs/SELF-HOST.md) · [触控布局](docs/TOUCH.md) · [Windows 采集](docs/WINDOWS-HOST.md) · [Linux 采集](docs/LINUX-HOST.md)

## 版权

项目源码公开可读。项目作者保留原创代码与美术资源的版权，暂未另行授权再分发或商用。第三方依赖遵循各自条款。[版权声明](COPYRIGHT.md) · [第三方声明](THIRD_PARTY.md)
