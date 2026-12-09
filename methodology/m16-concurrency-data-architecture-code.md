# M16 并发与数据架构 — 代码走读

> 理念章：[`m16-concurrency-data-architecture.md`](./m16-concurrency-data-architecture.md)
> 最近核对：2026-12-09

---

## 一、工具并发按有效 metadata 决定

ToolRegistry 保持 LLM 返回顺序：连续 `isConcurrencySafe=true` 的工具组成批次并行；遇到不可并发工具先 flush，再串行执行。单批最多 10 个。

参数化工具通过 `resolveEffectiveMetadata()` 合并静态/动态 metadata。权限、Debug 预检、并发和实际执行共享该入口；解析失败按可写、破坏性、不可并发 fail-closed。

## 二、并发安全不等于只读

`isReadOnly`、`isDestructive`、`isConcurrencySafe` 是三个独立维度。读网络、读缓存等操作也可能不适合无限并发；可写工具默认不可并发。调度器不按工具名硬编码特例。

## 三、TaskQueue 串行

对话后置任务共用一个串行队列，避免画像、标题、向量和反思同时写相邻状态。失败重试通过 timer 重新入队，不阻塞当前循环。

## 四、原生 `node:sqlite` WAL 写盘与事务模型

主进程已从早期 `sql.js` 内存库迁移至 Electron 42 内置 `node:sqlite`（`electron/main/storage/native-sqlite-adapter.ts` + `database.ts`）：

```text
DatabaseSync (WAL + synchronous=FULL + foreign_keys=ON + busy_timeout=5000)
+ withDatabaseTransaction / withCompanionUnitOfWork (嵌套安全 SAVEPOINT)
+ 升级前自动热备 + quick_check 损坏现场保护
+ backupDatabaseToFile (原生 online backup / VACUUM INTO)
+ closeDatabase 执行 wal_checkpoint(TRUNCATE)
```

所有事务提交直接增量写入 WAL 并持久落盘，不再存在全库 `export()` 写盘风暴；旧 `my-agent` 数据目录在首次以 `openmigo` 启动时自动无损拷贝继承。

## 五、Schema 迁移

`meta.schema_version` 单调递增；`runMigrations()` 按版本执行幂等 migration。新安装的 CREATE TABLE 包含最新列，旧库通过 `addColumnIfMissing` 或明确数据迁移前进。迁移失败应阻止启动，不能空 catch 后继续使用半结构数据库。

## 六、AsyncLocalStorage

Trace identity 用 AsyncLocalStorage 绑定到异步调用链，避免并发会话通过全局变量串 sessionId/spanId。后台任务在入队时捕获 linkSpanId，执行时重新进入 TraceContext。

## 七、结果和资源上限

- 并发工具批次上限 10；
- 单工具默认 30 秒超时，longRunning 显式例外；
- 大工具结果落盘并返回路径；
- Eval 单进程互斥；
- URL、Prompt、RAG、命令和报告均有长度/数量边界。

## 八、测试证据

- `tool-registry.test.ts`：顺序、并发批次、动态 metadata 和 fail-closed；
- `database-crash-and-backup.test.ts`：生产 PRAGMA 基线、子进程写入中途 `SIGKILL` 强杀重启恢复与 `integrity_check`、损坏文件保留现场、WAL 活跃在线热备、升级前自动快照；
- `sqlite-roundtrip-invariants.test.ts`：`fast-check` 真实 SQLite 备份往返不变量模糊测试；
- `architecture-boundaries.test.ts`：强制禁止业务层裸写 `BEGIN`/`COMMIT`/`ROLLBACK` 及散落 DDL；
- `task-queue.test.ts` / `trace-context.test.ts` / `middleware.test.ts`：串行、异步身份隔离与超时。

## 九、当前缺口

- 没有跨进程写锁，多实例由 single-instance lock 从产品层避免；
- longRunning 工具依赖自身 maxIterations/AbortSignal，不能无限放任；
- 没有通用全局请求调度器，只有各子系统的局部上限。
