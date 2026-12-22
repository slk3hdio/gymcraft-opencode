# GymCraft OpenCode

适配 `@opencode/plugin@2.6.6` 的 OpenCode 2 服务端插件。按插件实例与 `sessionID` 隔离游戏，提供 `/gymcraft` 命令、四个管理工具和运行期动作工具，无需 Python 或额外常驻进程。

## 安装

将制品安装到项目插件目录，或在 `opencode.json(c)` 中加载：

```json
{
  "plugins": ["/absolute/path/gymcraft-opencode"]
}
```

已发布到 npm，可写 `"gymcraft-opencode@0.1.1"`。包内已编入 `gymcraft-llm` 和 GymCraft TS SDK，OpenCode 插件 SDK 由宿主提供。

## 配置与命令

插件读取 `ctx.location.directory` 下的 `.gymcraft/environment.toml` 与 `.gymcraft/llm.toml`。

```text
/gymcraft list
/gymcraft status
/gymcraft start [--entity <UUID>] [任务]
/gymcraft stop
```

OpenCode 2 服务端命令返回 `Promise<void>`，因此 list、status 和 stop 使用会话表单展示回执，不为显示结果唤醒模型。手动 start 检查主会话和空闲状态，确认后通过 `ctx.session.prompt` 提交一次任务，并保留原附件与 delivery。

## 模型工具与授权

管理工具为 `gymcraft_list_environments`、`gymcraft_status`、`gymcraft_start`、`gymcraft_stop`；动作工具为 `gymcraft_execute_action({ actions })`。所有工具声明 `options.codemode: false`。

启停分别创建会话表单，只有用户选择「允许本次」才执行。表单等待 60 秒，取消、拒绝、超时、删除会话均失败关闭，插件不会代答，也不把权限自动允许当作用户确认。

子会话、后台任务及非所属 Agent 不能控制已有游戏。`context` 钩子按当前动作空间更新工具说明，未运行或已终局时移除动作工具，同时保留四个管理工具。观测只修改本次请求消息，成功步骤确认首帧，执行成功、失败、中断或空闲后清理终局注入。删除或归档会话及插件卸载会释放连接。

## 开发

需要相邻的 `gymcraft-llm` 仓库（TS 包位于 `gymcraft-llm/packages/typescript`）和 `withme/src/main/typescript`。先构建 SDK 与公共包，再执行：

```sh
npm ci
npm test
npm pack
```

测试使用 OpenCode 2.6.6 类型、可控会话表单与事件流，以及真实本地模拟 gRPC 服务，覆盖双会话、子代理拒绝、命令回执、授权、观测和释放。`npm run test:host` 另外启动 OpenCode 2.6.6 私有服务和本地 OpenAI 兼容脚本端点，通过 v2 表单 API 完成两次授权、一次 Reset、一次 Step 和一次 CloseSession。

## 发布

- 推送到 `master` 或提交 PR 时，[CI 工作流](.github/workflows/ci.yml) 会把相邻的 `slk3hdio/gymcraft` 与 `slk3hdio/gymcraft-llm` 检出到 `deps/` 并链接成锁文件期望的同级目录，在 Node.js 22 下构建两个本地依赖后执行 `npm ci` 与 `npm test`。
- 发布时先更新 `package.json` 的 `version` 并提交，再推送同名标签：`git tag v0.1.1 && git push origin v0.1.1`。[Release 工作流](.github/workflows/release.yml) 校验 tag 与 `package.json` 版本一致后重新测试、打包，发布到 npm，并创建附带 `.tgz` 与 `SHA256SUMS.txt` 的 GitHub Release。
- npm 发布默认使用 OIDC Trusted Publishing，仓库无需长期 token（npmjs.com 已登记仓库 `slk3hdio/gymcraft-opencode`、workflow `release.yml`）；若仓库设置了 `NPM_TOKEN` secret 则优先使用它，仅用于首次引导发布。注意：npmjs.com 上的 Trusted Publisher 必须勾选 **Allow npm publish**（默认只有 `npm stage publish` 权限，直接发布会报 403）；全新包首次发布会先显示 `0.0.0-stage` 占位版本，待 npm 自动校验完成后正式版本才可见。

