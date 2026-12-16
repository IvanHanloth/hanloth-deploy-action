# Hanloth Deploy

把静态网站的构建产物发布到[翰络托管平台](https://github.com/IvanHanloth)（自建的静态站托管服务）。

- **增量上传**：按 SHA-256 比对，只上传平台上还没有的文件，大文件先用 brotli 压缩再传
- **原子切换**：所有文件传完后一次性切换到新版本，访客不会看到新旧混杂的页面
- **零依赖**：单个 Node 脚本，不需要安装任何包
- **出错早报**：发布前检查平台是否在线、协议版本是否兼容、是否被 WAF 拦截

## 用法

```yaml
name: 发布
on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      # …… 安装依赖、构建 ……
      - uses: IvanHanloth/hanloth-deploy-action@v1
        with:
          server: https://platform.example.cn
          site: my-site
          token: ${{ secrets.PLATFORM_TOKEN }}
          dir: dist
```

发布令牌在平台的站点页 →「发布令牌」里生成，存到仓库的 Settings → Secrets and variables → Actions。

## 参数

| 参数 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `server` | 是 | | 平台管理服务地址 |
| `site` | 是 | | 站点名 |
| `token` | 是 | | 站点的发布令牌 |
| `dir` | | `dist` | 构建产物目录（Nuxt 是 `.output/public`，Vite 是 `dist`） |
| `exclude` | | | 不发布的路径，每行一条；`**` 任意层级，`*` 一层内任意字符 |
| `message` | | 提交信息 | 版本说明 |
| `concurrency` | | `6` | 同时上传的文件数 |

输出：`release`（新版本号）、`changed`（内容有变化的文件数）。

## 在本机运行

```bash
node push.mjs --server https://platform.example.cn --site my-site --token hpd_xxx --dir dist
```

## 版本

`v1` 对应平台的发布协议 1。平台协议升级时会发布新的大版本，Action 会在发布前检查并给出明确提示。

## 许可证

MIT
