# Edge Drop

自托管的跨设备中转站，用法类似 Edge 浏览器的 Drop。基于 Cloudflare Workers + KV，前端无框架、无构建步骤。

## 功能

- 笔记与文件（单个最大 20 MB）：拖拽、粘贴或选择文件上传
- 临时条目：10 分钟 / 1 小时 / 1 天 / 7 天后自动删除
- 临时分享：免登录链接，到期失效，可随时撤销
- 单密码登录，连续输错自动限流
- 多设备自动同步，适配移动端
- 5 套主题，各有浅色 / 深色

## 部署

需要 Cloudflare 账号和 Node.js 22+。

```bash
git clone https://github.com/richjjj/edge-drop.git
cd edge-drop
npm install

npx wrangler login
npx wrangler kv namespace create DROP     # 把输出的 id 填进 wrangler.toml，替换原有的值
npx wrangler secret put DROP_PASSWORD     # 访问密码，必需
npm run deploy
```

## 本地开发

```bash
echo 'DROP_PASSWORD=dev-password' > .dev.vars
npm install
npm run dev
```

数据存在本地 `.wrangler/`，不会碰到线上。API 与 KV 约定见 [`src/worker.js`](src/worker.js) 开头的注释。

## 已知限制

- 没有端到端加密，Cloudflare 账号持有者可以看到全部内容
- KV 最终一致，改动可能约一分钟后才在其他设备生效
- 分享的文件会被浏览器缓存，撤销后已打开过的人一天内仍可能看到
- 不支持 Range 请求，部分浏览器（如 iOS Safari）可能无法播放音视频
- 删除后无法恢复
