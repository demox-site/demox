# REQ-17 可执行文件：只读存量与新上传拒收

后缀（大小写不敏感）：`.exe` `.msi` `.dmg` `.apk` `.bat` `.ps1`。

这次没有云凭证，**没有线上计数**。下面的夹具只验证脚本会计数，不是生产存量。脚本不删除、不改写已有对象。

## 怎么跑

不访问网络：

```bash
node scripts/inventory-executable-sites.cjs
node scripts/inventory-executable-sites.cjs --fixture scripts/fixtures/executable-site-keys.json
```

只读列出默认桶（密钥放环境变量，不要写进仓库、聊天或日志）：

```bash
npm ci --prefix scf-code/website-api --no-audit --no-fund
COS_SECRET_ID=... COS_SECRET_KEY=... node scripts/inventory-executable-sites.cjs --live
```

也认 `TENCENTCLOUD_SECRETID` / `TENCENTCLOUD_SECRETKEY`，或 `TENCENT_SECRET_ID` / `TENCENT_SECRET_KEY`。临时密钥再用 `COS_SESSION_TOKEN`。默认桶 `resource-game-1307257815`，地域 `ap-chengdu`，前缀 `sites/`。其它注册桶换 `COS_BUCKET` 和 `COS_REGION` 再跑一遍。本脚本不连数据库。

`--live` 只调用 COS `getBucket`（ListObjects）。写和删除方法会被换成直接抛错。

## 输出

JSON。`mutate` 恒为 `false`。`siteCount` 是 `sites/{userId}/{websiteId}/` 下至少有一个命中对象的站点数。`objectCount` 是命中对象数。站点前缀以外的命中算进 `ignoredNonSite`，不计入站点数。`mode` 为 `dry-run` 时 `siteCount` 是 `null`。

夹具自检（不是线上）：`siteCount` 4，`objectCount` 7，`ignoredNonSite` 2。四个站是 `SITE0001`、`SITE0003`、`SITE0005`、`SITE0006`。

## 新上传拒收

`init_deploy_upload` 按外层文件名拒收。`upload_and_deploy` 和分块 `complete_deploy_upload` 都进入 `deployZipBuffer`：先查部署 ZIP 的条目名，再递归拆开里面的 `.zip`，并且发生在读库、加锁、上传之前。`deployZipToBucket` 在 `put` 和 prune 之前再拦一次，所以拒收不会 `put` 或 `delete` 已有 `sites/` 对象。分块完成若因此失败，只清理这次会话的 `_deploy_uploads/.../*.part`。

错误码 `EXECUTABLE_FILE_REJECTED`。文案说明是可执行文件，并建议放到 GitHub Releases，站点里只放外部下载链接。路径写的是压缩包内的相对路径（例如 `vendor/libs.ZIP/bin/Setup.EXE`），不包含服务器上的绝对路径。仅仅因为存在 `.zip` 或 `.7z` 不会拒收整个站点。

## 内嵌 .zip

大小写不敏感，`libs.ZIP`、`libs.zip.`、`libs.zip ` 都会打开。一层和多层都可以：默认最多打开 3 层内嵌 ZIP，第 4 层不再打开，直接拒绝。内层条目名命中上面的后缀时，错误码仍是 `EXECUTABLE_FILE_REJECTED`。

只解压名字以 `.zip` 结尾的条目，不解 html、js、json、图片。解压用 Node 自带的 `zlib.inflateRawSync`，并带 `maxOutputLength`。条目头里的解压大小如果被改小，也不会把声明值之外的数据扩进内存。声明的解压大小已经超过上限时，不会调用解压。

打不开或放不下的内嵌 `.zip` 整包拒绝，错误码 `NESTED_ZIP_REJECTED`，`reason` 如下。同样不改已有站点对象，也不会把解析异常原样抛出。

| reason | 含义 |
| --- | --- |
| `encrypted` | 加密，无法确认里面没有可执行文件 |
| `corrupt` | 损坏，或不是 ZIP |
| `unsupported` | 不是 Store（0）或 Deflate（8） |
| `depth` | 内嵌 ZIP 超过 3 层 |
| `entries` | 所有内嵌 ZIP 的条目合计超过 8000。部署 ZIP 自己的条目不计入这个上限 |
| `bytes` | 单个内嵌 ZIP 解压超过 64MiB，或这次合计超过 96MiB |

macOS 附带的 `__MACOSX/._*.zip` 如果本身不是 ZIP，跳过。那段如果真是 ZIP，仍会检查。

## .7z 未覆盖

`.7z` 的文件名在 LZMA / LZMA2 流里。Node 没有内置 LZMA 解码器。纯 JS 的 LZMA 实现体积和解压成本都不适合放进 website-api 的部署请求；带原生二进制的 7z 绑定这次也不引入。`adm-zip` 只读 ZIP。

因此这次只打开内嵌 `.zip`。名为 `.7z`（以及 `.rar` 等其它非 ZIP）的条目不会被打开，也不会仅仅因为扩展名被拒。把 `.exe` 放进 `.7z` 再放进部署 ZIP，这次仍然检测不到。

## 发布冒烟

`scripts/ci/release-smoke.cjs` 在重新发布测试站之前做三段拒收检查。`init_deploy_upload` 仍只带外层文件名，检查 `x.exe` / `Setup.MSI`。内嵌 ZIP 可执行文件走 `upload_and_deploy`：提交 `dist.zip`，里面有 `index.html` 和 `vendor/libs.ZIP`，内层是 `bin/Setup.EXE`。请求不带 `websiteId`。期望 HTTP 200、`success=false`、`code=EXECUTABLE_FILE_REJECTED`。被接受或错误码不对时，冒烟在发布前失败。

损坏的内嵌 ZIP 走同一条 `upload_and_deploy`：提交 `dist.zip`，里面有 `index.html` 和 `vendor/bad.zip`，内层内容是 `not-a-zip`。请求同样不带 `websiteId`。期望 HTTP 200、`success=false`、`code=NESTED_ZIP_REJECTED`。响应里如果带了 `reason`，再核对 `reason=corrupt`；没有这个字段时只看公开的 `code`。被接受、HTTP 状态不对、或错误码不对时，冒烟在发布前失败。

分块 `complete_deploy_upload` 也会走到同一段递归检查，但必须先 `init_deploy_upload`，会留下上传会话，所以冒烟不用这条路径。拒收发生在读 `websites`、加锁和上传之前；`upload_and_deploy` 结束后仍会记一条 `product_events` 的 `deploy_fail`，不改 `websites` 行，也不改 `sites/` 对象。不带 `websiteId` 时，即使拒收失效也不会改写已有冒烟站点。
