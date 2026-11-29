# Docker 荷花云仔一键部署

在 **支持 Docker 的目标 Linux 环境**执行一次脚本，自动准备荷花云仔、持久化 Valkey、low 渲染配置和随机 OneBot 令牌，完成上游初始化后启动。目标可以是服务器、NAS、虚拟机或 OpenWrt 设备，前提是满足下述部署要求。

这是独立安装器，不是上游官方项目。默认固定主仓提交 64c033e7bdacb123018d0aab3a8a3e7fb1df01f3、Bun 1.4.4、Valkey 8.1.12，不使用滚动 latest。

**让 AI 代部署：** 请让助手先读 [AGENTS.md](AGENTS.md) 和 [AI_DEPLOYMENT.md](AI_DEPLOYMENT.md)。手册提供现场检查、执行顺序、QQ 接入、失败恢复、验收条件及可直接复制给 AI 的任务指令。

## 最少操作

1. 将本目录整体复制到目标 Docker 主机。若在另一台设备上操作，可用 SCP 或 SFTP 上传。
2. 在目标主机打开终端（远程操作时可用 SSH），进入安装器目录。将示例路径 `/mnt/data/lotus-easy` 换成目标主机上已确认的独立持久化目录，并替换两个 QQ 号码后执行：

~~~sh
LOTUS_HOME=/mnt/data/lotus-easy BOT_QQ=123456789 MASTER_QQ=987654321 sh deploy.sh install
~~~

3. 等待完成，将生成的地址与令牌填入已有 LLBot 的 OneBot 反向 WebSocket，登录 QQ 后测试。

BOT_QQ 是机器人 QQ，MASTER_QQ 是主人 QQ，必须成对填写且不同。可以不填，但那样只授予终端主人权限，QQ 主人需之后设置。重试 install 时须使用相同参数。

Windows 可用于存放源码和运行开发测试。部署脚本须在目标 Docker 主机的 Linux 环境中经本地 Unix socket 运行，磁盘检查才会读到正确的文件系统。目标机需要 Docker 和常见命令行工具（含 `mktemp`）；不要求主机安装 Python、Git、Bun 或 Compose。

## 自动部署哪些组件

| 对象 | 默认名称 | 作用 |
| --- | --- | --- |
| 主程序 | lotus-easy-bot | Bun 宿主、插件及对应媒体工具 |
| 数据库 | lotus-easy-valkey | 可写持久化目录，AOF 每秒同步及 RDB |
| 专用网络 | lotus-easy-net | 主程序、数据库及明确接入的协议端互通 |

脚本自动完成磁盘检查、Debian/Bun 镜像构建、Git 下载、随机令牌、low 配置、主人映射、上游 bun run init live、自动启动、日志轮转及就绪检查。初始化默认限制为一个 CPU、2 GiB 内存，避免无限制抢占资源；这不是所有源码编译都能成功的保证。

默认镜像包含 Git、CA、FFmpeg、中日韩字体。完整初始化仍由上游负责：子模块、锁定依赖、面板构建、图鉴、模型、媒体工具等以对应版本为准。

## QQ 接入的边界

本包自动部署**云仔主程序和必备数据库**，QQ 协议端复用已有 LLBot 及其配套 QQ 客户端／PMHQ。

本脚本不擅自选择第三方 QQ 客户端镜像、不改写现有 LLBot 配置、不复制会话、不停止旧机器人。**没有 QQ 协议端的机器，需先按所选 LLBot 版本的官方说明安装其配套环境。** QQ 首次扫码、登录与账号验证仍由本人操作。

已有 LLBot 的用户只需完成一次连接：

~~~sh
LOTUS_HOME=/mnt/data/lotus-easy sh deploy.sh connection
# 确认 llbot 是要使用的协议端，然后加入新网络
docker network connect lotus-easy-net llbot
~~~

LLBot 账号配置选择 OneBot v11 反向 WebSocket：

~~~text
URL: ws://lotus-easy-bot:2536/OneBotv11
Token: 从 LOTUS_HOME/app/config/server.yaml 的 onebot_token 私下读取
~~~

首次生成的配置使用兼容 YAML 的 JSON，后续以磁盘上的当前配置为准。请勿将令牌或配置截图公开。切换旧机器人前备份旧连接，避免同一 QQ 同时连接两套机器人而重复执行指令。若 network connect 提示已连接，不必再操作。

LLBot 中的 localhost 不是云仔容器。消息收发成功后，还需要测试图片、视频、音乐卡片的资源地址能被 LLBot 访问，按上游网络说明配置可达的 URL。

## 持久化目录

~~~text
LOTUS_HOME/
  .installer-owner      规范化数据路径与实例名称
  managed.json          实例绑定、实际 Git 提交与初始主人映射
  app/                  Git 主仓、子模块、依赖
    config/             配置与 OneBot 令牌
    data/               档案、图鉴、缓存、原生构建资料
  valkey/               可写 AOF 和 RDB
  backups/              冷备份
~~~

默认目录为 `/opt/lotus-easy`，仅在所在文件系统空间充足且适合持久化时使用。**如果目标环境使用小容量系统盘或 overlay，请确认容量充足的数据盘和 Docker 存储盘已挂载。** 脚本分别检查数据目录、Docker Root Dir，以及启用 containerd 镜像存储时明确确认的 containerd 目录。8 GiB 是各项默认安装预检门槛，不是长期占用上限。脚本不分区、不格式化、不自动挂载。

请使用全新独立目录，不要指向或嵌套在已有实例、安装器目录的上级或系统目录。非空且没有本安装器标记的目录会被拒绝接管；同名容器／网络若不属于本目录也会停止。旧版只有路径而没有实例名称的标记不会被自动迁移。

## 日常命令

在脚本目录执行，始终使用相同 LOTUS_HOME，自定义 LOTUS_NAME 时也要提供：

~~~sh
LOTUS_HOME=/mnt/data/lotus-easy sh deploy.sh status
LOTUS_HOME=/mnt/data/lotus-easy sh deploy.sh logs
LOTUS_HOME=/mnt/data/lotus-easy sh deploy.sh restart
LOTUS_HOME=/mnt/data/lotus-easy sh deploy.sh stop
LOTUS_HOME=/mnt/data/lotus-easy sh deploy.sh start
LOTUS_HOME=/mnt/data/lotus-easy sh deploy.sh backup
~~~

logs 跟随输出，缺少主容器时查看数据库，Ctrl+C 只结束查看。stop 可以停止部分安装中已有的容器，不删容器或数据；start／restart 要求两个容器都存在。没有自动卸载、prune 或清空账号命令。

backup 会短暂停止原先运行的服务，打包 app、valkey 和安装标记，检查压缩包可读，再按顺序恢复原先运行的服务并检查 PONG／TCP。归档保存在 `backups/lotus-<时间>.<随机后缀>/lotus.tgz`；如果归档成功但服务恢复失败，保留归档并报告失败。**这是维护窗口冷备份，不是零停机备份**；归档包含秘密，须妥善保存。镜像另用 docker save 备份，恢复还需要兼容的安装器、镜像、网络及目标目录绑定；没有自动恢复或迁移命令。

install 中断可保留已下载资料，按原命令重试。已运行的主容器不会被 install 覆盖。init 失败时可能只剩数据库容器运行，可用安装器的 logs 和 stop，不必绕过实例锁直接操作 Docker。

安装、备份和启停共用同一实例的锁。出现残留锁时，先确认没有脚本进程或 `<名称>-prepare`、`<名称>-init`、`<名称>-backup` 作业仍在访问数据，再决定如何处理锁和服务状态。维护时不要通过其他工具直接启动容器绕过锁。

## 可选环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| LOTUS_HOME | /opt/lotus-easy | 独立持久化目录 |
| LOTUS_NAME | lotus-easy | 容器及网络名称前缀，最长 56 个字符 |
| BOT_QQ / MASTER_QQ | 空 | 初始 QQ 主人映射 |
| INIT_CPUS | 1 | 初始化 CPU 上限 |
| INIT_MEMORY | 2g | 初始化内存上限，OOM 时按资源调整 |
| LOTUS_REF | 64c033e… | 固定源码引用，推荐完整 SHA |
| LOTUS_IMAGE | local/lotus-easy:bun1.4.4-v1 | 已导入镜像可复用，否则本地构建 |
| VALKEY_IMAGE | valkey/valkey:8.1.12 | 数据库镜像 |
| MIN_FREE_KB | 8388608 | 数据目录可用空间门槛（KiB） |
| MIN_DOCKER_FREE_KB | 同 MIN_FREE_KB | Docker Root Dir 和 containerd 镜像存储目录的可用空间门槛（KiB） |
| CONTAINERD_ROOT | 无 | 仅在启用 containerd 镜像存储时必填；使用实际生效的绝对存储路径 |

GITHUB_TOKEN／GH_TOKEN 可在运行安装器前设置，只传给短时准备／初始化容器，不传给常驻服务。Docker 管理员仍可读取短时容器环境，不属于秘密保险箱。不要开启 set -x，不要把令牌写进公开脚本。

改变 LOTUS_REF 不是在线升级功能。安装器拒绝静默覆盖已安装版本；升级需先备份，按上游说明在候选目录同步主仓、子模块、依赖与资源并测试。

## 默认安全策略

- 不发布宿主机端口、不启用特权模式、不挂 Docker socket。
- Valkey 在专用网络内无密码运行，显式关闭 protected mode 以便主程序连接。**仅可信容器可加入此网络；多租户环境需另外设置数据库认证及隔离。**
- 首次写入随机 OneBot 令牌，运行配置不应提交 GitHub。上游允许符合条件的内网直连不带令牌，因此仍须限制专用网络成员；详见对应提交的[网络说明](https://github.com/MOPELotus/Lotus-Yunzai/blob/64c033e7bdacb123018d0aab3a8a3e7fb1df01f3/docs/operator/network.md)。
- 不默认开放管理面板；init 会构建面板，LAN 反向代理与独立鉴权仍需另设。发布整个 2536 端口不等于仅发布面板。
- 不修改 MosDNS、OpenClash、全局网络或任何现有机器人。
- 容器使用 unless-stopped 自启；开机恢复需要 Docker 本身已正常启动并挂载数据盘。状态就绪不代表 QQ 登录已成功。

## 网络和 CPU 兼容

脚本依赖镜像源、Debian 软件源、GitHub 和资源站，不是离线安装器。可在同架构本机按本 Dockerfile 预构建镜像，再 docker save、传输、docker load；源码、子模块和初始化资源仍需联网。

无 AVX 或其他老旧 CPU 的原生依赖可能走源码构建，耗时及内存会明显增加。脚本不把某台机器的旧二进制当成全平台兼容包。完整 init 失败就停止，不继续启动新主程序。不要并行重复 init，亦不要随意删除 data/native-build。

## 验收

1. status 检查数据库 PONG 和主容器内 TCP 2536 是否可连接。
2. 用 LLBot 验证 OneBot 反向连接及 QQ 登录，检查进程没有反复重启。
3. 主人帮助指令只收到一次回复，主人权限正确。
4. 测试图片／视频／音乐等实际功能，不只看文件生成。
5. 检查 bot.yaml 为 low，等待真实定时批次并观察通知。
6. 在独立目录验证备份恢复，不同时启动两个真实 QQ 消费实例。

## 开发验证与限制

~~~sh
sh -n deploy.sh
node --check bootstrap.mjs
node --test test/bootstrap.test.mjs test/cli.test.mjs
~~~

Windows 完整测试需要 Node 和 Git for Windows（包含 POSIX shell）。测试覆盖真实本地 Git 及模拟 Docker 的安装、失败重试、生命周期和备份恢复路径，不连接真实 Docker 主机。

**尚未在全新 Linux Docker 环境完成镜像构建、完整资源初始化、QQ 登录和重启恢复的端到端验收。** 文档不把这些步骤宣称为已经实测通过。Bun 版本变动时安装器会停止，需同步镜像和安装逻辑。

参考：[上游部署说明](https://github.com/MOPELotus/Lotus-Yunzai/blob/main/docs/operator/deployment.md)、[配置说明](https://github.com/MOPELotus/Lotus-Yunzai/blob/main/docs/operator/configuration.md)、[Bun Docker](https://bun.com/docs/installation)、[Docker run](https://docs.docker.com/reference/cli/docker/container/run/)。
