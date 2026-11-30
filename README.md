# Edge Drop

自托管的跨设备中转站，用法类似 Edge 浏览器的 Drop：在一台设备上放进笔记、截图或文件，在另一台设备上取走。

基于 Cloudflare Workers + KV。前端是原生 HTML / CSS / JS，没有框架，也没有构建步骤；唯一的开发依赖是 `wrangler`。

## 功能

- **笔记**：最长 20000 字，列表只显示前 120 字，可展开全文、一键复制
- **文件**：拖拽到页面或粘贴截图即可上传，单文件最大 20 MB，图片显示缩略图
- **临时条目**：笔记和文件都可设为 10 分钟 / 1 小时 / 1 天 / 7 天后自动删除，默认永久
- **临时分享**：为单个条目生成免登录链接 `/s/<token>`，有效期同上四档，可随时撤销；分享不会比临时条目本身活得更久
- **单密码登录**：会话 30 天，连续输错自动限流
- **5 套主题**：纸面、午夜、新粗野、极光、瑞士，各有浅色 / 深色，可跟随系统
- **移动端适配**

## 部署

需要 Cloudflare 账号、Node.js 22 或更高版本。

```bash
git clone https://github.com/richjjj/edge-drop.git
cd edge-drop
npm install

# 1. 登录 Cloudflare
npx wrangler login

# 2. 创建 KV 命名空间
npx wrangler kv namespace create DROP
```

把上一步输出的 `id` 填进 `wrangler.toml`，**替换掉仓库里原有的值**（那是作者自己的命名空间）：

```toml
[[kv_namespaces]]
binding = "DROP"
id = "你的命名空间 id"
```

```bash
# 3. 设置访问密码（务必在部署之前）
npx wrangler secret put DROP_PASSWORD

# 4. 部署
npm run deploy
```

> [!WARNING]
> 没有设置 `DROP_PASSWORD` 时登录会被整个跳过，任何人都能读写和删除全部内容。这只是为了方便本地开发，线上一定要设置。

## 本地开发

```bash
npm install
npm run dev
```

`wrangler dev` 默认使用本地模拟的 KV（数据在 `.wrangler/`），不会碰到线上数据。需要测试登录流程时，在项目根目录新建 `.dev.vars`（已被 git 忽略）：

```ini
DROP_PASSWORD=dev-password
```

## 项目结构

```
├── src/worker.js       后端：API、认证、限流、分享，以及静态资源入口
├── public/
│   ├── index.html      主界面（登录页、列表、分享对话框）
│   ├── app.js          主界面逻辑
│   ├── share.html      分享页
│   ├── share.js        分享页逻辑
│   ├── fmt.js          两个页面共用的格式化工具
│   ├── theme.js        首屏前应用主题，避免闪烁
│   └── style.css       主题令牌 → 组件 → 皮肤覆盖
└── wrangler.toml       Workers 配置
```

## API

除标注「公开」的接口外，都需要登录后的会话 Cookie。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/login` | 公开。`{ password }`，成功后设置会话 Cookie |
| `POST` | `/api/logout` | 公开。清除会话 Cookie |
| `GET` | `/api/me` | 公开。是否需要密码、是否已登录 |
| `GET` | `/api/items` | 全部条目，按时间倒序 |
| `POST` | `/api/notes` | `{ text, ttl? }` 新建笔记 |
| `GET` | `/api/note/:id` | 笔记全文 |
| `POST` | `/api/files` | 请求体为文件字节；`X-File-Name` 为 URL 编码的文件名，`X-Expires-In` 为有效期 |
| `GET` | `/api/file/:id` | 读取文件，`?dl=1` 强制下载 |
| `DELETE` | `/api/item/:key` | 删除条目，`key` 形如 `note:xx` / `file:xx` |
| `POST` | `/api/share` | `{ key, ttl }` 生成分享链接 |
| `DELETE` | `/api/share/:token` | 撤销分享 |
| `GET` | `/s/:token` | 公开。分享页 |
| `GET` | `/api/share/:token` | 公开。分享内容；笔记含全文 |
| `GET` | `/api/share/:token/file` | 公开。分享的文件，`?dl=1` 强制下载 |

路径里的 `:id` 不带 `note:` / `file:` 前缀。有效期单位为秒，只接受 `600`、`3600`、`86400`、`604800`；条目还可以传 `0` 或不传，表示永久。

命令行示例：

```bash
BASE=https://你的域名

# 登录，保存 Cookie
curl -c cookie.txt "$BASE/api/login" \
  -H 'Content-Type: application/json' -d '{"password":"你的密码"}'

# 发一条 1 小时后自动删除的笔记
curl -b cookie.txt "$BASE/api/notes" \
  -H 'Content-Type: application/json' -d '{"text":"hello","ttl":3600}'

# 上传文件
curl -b cookie.txt "$BASE/api/files" \
  -H 'Content-Type: image/png' -H 'X-File-Name: shot.png' --data-binary @shot.png
```

## 存储

所有数据都在同一个 KV 命名空间里：

| Key | 内容 |
| --- | --- |
| `note:<id>` | 笔记全文，预览和时间等放在 metadata |
| `file:<id>` | 文件字节，文件名、类型、大小等放在 metadata |
| `share:<token>` | 分享记录，指向一个条目，到期由 KV 自动清理 |
| `rl:login:<ip>` | 登录失败计数，保留 1 小时 |

## 安全设计

- **会话**：HMAC-SHA256 签名的 Cookie，`HttpOnly`、`SameSite=Lax`，HTTPS 下加 `Secure`。签名密钥由密码派生，改密码后所有旧会话失效
- **登录限流**：同一 IP 累计失败 5 次起锁定，时长从 1 分钟开始翻倍，封顶 60 分钟
- **分享 token**：128 位密码学随机数
- **上传文件隔离**：只有常见位图、PDF、纯文本和音视频可以在浏览器里直接打开，其余（尤其是 HTML、SVG）一律作为附件下载；响应带 `nosniff`，除 PDF 外再加 `CSP: sandbox`，防止上传的文件在本站域名下运行脚本

## 已知限制

- 只有一个共享密码，没有多用户
- 内容没有端到端加密，Cloudflare 账号的持有者可以看到全部数据
- KV 是最终一致的：在一台设备上的新增、删除或撤销分享，可能要约一分钟后才在别处生效
- 列表不会自动同步，其他设备需要刷新页面才能看到新内容
- 没有文件选择按钮，文件只能拖拽或粘贴上传，手机上不方便
- 文件接口不支持 Range 请求，部分浏览器（如 iOS Safari）可能无法直接播放音视频
- 文件响应允许浏览器缓存一天，撤销或过期后，已经打开过的人仍可能从本地缓存看到
- 受 [Workers KV 配额](https://developers.cloudflare.com/kv/platform/limits/) 限制，免费版适合个人轻量使用
