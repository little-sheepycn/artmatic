<!-- @liyi:note plugins-invariants -->
## `src/plugins/` 模块不变量

1. **无沙箱边界**：插件是以 `blob:` 动态 `import` 在主 realm 运行的第三方 JS，`pl.risk.*` 为唯一风险告知口径（Shadow DOM 只隔离样式并同步 `color-scheme`，不隔离权限）；导入确认前仅允许经 `static-peek.ts` 做零执行 AST 预览。
2. **双层注册表与前缀隔离**：def id 一律注册为 `${pluginId}/${localId}`；卸载 / 停用 / 覆盖热重载 / 工程标签页冲突切换必须按固定顺序执行：`dispose` → `dropPluginPrograms`（先于摘表按前缀清 `Kit` program）→ 摘除各注册表（effects/algos/hooks）→ 校验源码指纹与 `effectRegistryRevision`。
3. **标签契约 `Label`**：插件名字与参数说明是运行期字符串，必须经 `labelOf(label, tr)` 解析，禁止直接传入 `tr()`；`manifest.ts` 禁止 import `ui/icons.ts`，图标检查经注入 `hasIcon` 完成。
4. **异步校验与打开顺序**：挂载不阻塞 `openAt`（着色器校验入后台串行队列 `scheduleVerify`）；需要即刻读状态的调用必须 `await host.verifyNow(id)`。打开工程时先 `hold(..., transient: true)` 供 `open` 钩子运行，待 `adoptProject` 后再以真实工程 id 持有并释放临时句柄；停用态以磁盘 `<name>.js.disabled` 为唯一真相。
5. **API 版本与门控**：宿主支持的最高版本由 `PLUGIN_API_VERSION` 定义；低于某项能力引入版本的声明静默忽略，高于上限整份拒收；`statusOf` 计入全部注册与扩展能力（含 three 代码池、导出器与导入器）；`dropped-uniform` 避免对纯色生成器误报内置 uniform。
6. **双层池与可移植性**：`PluginHost` 并存全局池与工程副本（桌面壳全局目录为受保护根，禁止删除根自身；浏览器走 OPFS）；同 id 冲突时工程副本优先，切标签页按生效视图增量投影。手动保存 / 另存为将工程引用的全局画面插件自动拷入 `<project>/plugins/`；`.artmatic` 打包不打入可执行 JS，仅在报告中列出 `referencedPlugins`。
7. **权限、事务与导入导出**：当前最高 API 版本的写命令受声明式 `permissions` 约束，旧版本沿用原有隐式兼容；`api.transaction` 基于 savepoint 嵌套，监听回调内禁止写命令或开启事务；导出器须在点击手势内预先申请保存目标再占 `export-gate`，导出相对路径须过 `sanitizeExportRelPath`；导入器不劫持内置扩展名且自动包一层事务。
8. **排版钩子、参数与状态**：钩子接收深拷贝冻结输入，输出须通过 `coerceDocument` 校验（异常整条拒绝）；动作 / 导出器 / 导入器共用 `action-args.ts` 纯校验，写入口只走与 Agent 工具表对等的控制平面命令；运行期 issue 按 `repeats` 去重；插件小状态按 `(plugin, project)` 持久化，不标脏 `project.json`。
<!-- @liyi:end-note -->
