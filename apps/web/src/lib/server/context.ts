/**
 * 服务端进程级单例：一个 db 连接 + 一个任务中心，首次访问时初始化并挂在 globalThis 上。
 *
 * 为什么挂 globalThis：Next.js 开发模式会重复加载模块，路由处理器又各自打包；模块级单例会让后台 worker
 * 与路由拿到不同实例。与生成流注册表 `generationStream` 同一口径。
 * 初始化顺序（不可调换）：建库 → 跑迁移 → 启动修复 → 建任务中心 → 注册 worker → 启动投递 → 对账。
 * 隔离：db 连接由 `@muvka/db` 决定 Data Root；本模块只做进程内装配。
 * 历史：2026-09-12 旧库迁移冲突（`table operation_command_receipts already exists`）让启动失败，且失败的连接
 * 句柄没有关闭；现在初始化抛错时立即关闭句柄，见 docs/fixlog/20260912-旧库迁移冲突与数据恢复.md。
 */

import { type MuvkaDb, createDb, dataPath, runMigrations } from "@muvka/db";
import { BUILTIN_PROVIDERS } from "@muvka/providers";
import { projectChange } from "@muvka/shared";
import { TaskCenter } from "@muvka/tasks";
import { sweepStaleDictationDirs } from "./audioUpload";
import { startBackgroundWarmup } from "./backgroundWarmup";
import { restoreEnabledBuiltinStudioWorkflows } from "./comfyStudioWorkflowSeed";
import { repairInvalidDefaultModelBindings } from "./defaultModels";
import { purgeExpiredLoginAttempts } from "./loginRateLimit";
import { publishOutboundNetworkState } from "./outboundNetworkSettings";
import { measured } from "./perf";
import {
  handleProductionTaskChange,
  reconcileProductionRuns,
  startProductionReconcileLoop,
} from "./productionReconciler";
import { publishProjectChanges } from "./projectChangeEvents";
import { observePromoBatchTaskChange } from "./promoBatchOrchestrator";
import { buildPoolPolicy, startHealthLoop } from "./schedulerPolicy";
import { migrateProviderSecrets } from "./secrets";
import { applyTaskCancellationEffects } from "./taskCancellationEffects";
import { applyTaskFailureEffects } from "./taskFailureEffects";
import { taskProjectChanges } from "./taskProjectChanges";
import { repairStaleTextGenerationStates } from "./textGenerationStateRecovery";
import { candidateStripsModelAudio } from "./trackAudioPlan";
import { startVideoRemoteRecoveryLoop } from "./videoRemoteRecovery";
import { registerWorkers } from "./workers";

/** 单例持有的两样东西：库连接与任务中心。 */
interface ServerContext {
  db: MuvkaDb;
  taskCenter: TaskCenter;
}

const globalRef = globalThis as unknown as { __muvka?: ServerContext };

/** 取（必要时先初始化）进程级单例。首次调用会跑迁移与启动修复，因此是同步且可能抛错的。 */
export function serverContext(): ServerContext {
  if (globalRef.__muvka) return globalRef.__muvka;

  // 并行测试会改 Data Root 覆盖值来跑存储场景：状态留在内存里，迁移才不会碰到用户数据，
  // 也不会碰到另一个测试已经删掉的临时目录。
  const db = measured("startup:create-db", () =>
    createDb(process.env.VITEST ? ":memory:" : undefined),
  );
  // db 包以 import.meta.url 自定位内置迁移（它作为 server-external 包不参与打包）。
  try {
    measured("startup:migrations", () => runMigrations(db));
  } catch (error) {
    // 初始化失败没有发布单例；关掉这个失败的句柄，重复请求才不会累积 WAL 读锁并反复撞同一个迁移错误
    // （2026-09-12 的旧库迁移冲突就是这么放大的）。
    db.$client.close();
    throw error;
  }
  // 相互独立的启动修复，合成一个 measured 块以减少重复开销（都在同一个 SQLite 连接上同步执行）。
  measured("startup:repairs", () => {
    restoreEnabledBuiltinStudioWorkflows(db);
    migrateProviderSecrets(db, BUILTIN_PROVIDERS);
    repairInvalidDefaultModelBindings(db);
    repairStaleTextGenerationStates(db);
    purgeExpiredLoginAttempts(Date.now(), db);
    // 口述录音的临时目录正常请求内自删；这里收口进程中途退出留下的残留（只删 speech/ 下超过 1 小时的）。
    // 测试进程不碰真实 Data Root。
    if (!process.env.VITEST) {
      sweepStaleDictationDirs(dataPath("storage", "intermediate", "speech"), Date.now());
    }
  });
  // 出站网络设置发布在修复之后、worker 注册之前：任何出站调用都先看到有效配置（系统模式的探测异步进行）。
  measured("startup:outbound-network", () => publishOutboundNetworkState(db));

  // 每个模型连接是一个受管池；调度器通过这份策略实时读取各 provider 的并发/速率/健康状态。
  // maxConcurrency 是所有池合计的安全上限。
  const taskCenter = new TaskCenter(db, {
    pollMs: 3000, // 兜底轮询节奏；实际派发由 requestTick 微任务驱动
    maxConcurrency: 16,
    policy: buildPoolPolicy(db),
    onTaskChange: (event) => {
      // 任务观察者都是旁路：某个观察者坏了不得中止 TaskCenter 的持久状态迁移，也不得挡住其它观察者
      //（包括生产对账）。
      safeObserver("production-task", () => {
        handleProductionTaskChange(db, event);
        if (event.type === "updated" && event.task.state !== "pending") {
          reconcileProductionRuns(db, taskCenter);
        }
      });
      safeObserver("promo-batch", () => observePromoBatchTaskChange(db, taskCenter, event));
      safeObserver("task-cancellation", () => applyTaskCancellationEffects(db, event.task));
      safeObserver("task-failure", () => applyTaskFailureEffects(db, event.task));
      safeObserver("project-changes", () =>
        publishProjectChanges({
          projectId: event.task.projectId,
          changes: taskProjectChanges(event.task.projectId),
        }),
      );
    },
  });
  // 没有注册 worker 的任务中心只会一直轮询、所有任务停在 pending——注册必须发生在启动循环之前。
  registerWorkers(db, taskCenter);
  measured("startup:task-center", () => taskCenter.start());
  // 启动与任务终结都会跑 reconcileProductionRuns：进程若在「库事务已提交、任务还没投递」之间崩掉，
  // 这次启动对账会在低频补偿循环接手前把它修好。
  measured("startup:production-reconcile", () => {
    reconcileProductionRuns(db, taskCenter);
    if (!process.env.VITEST) startProductionReconcileLoop(db, taskCenter);
  });
  measured("startup:health-loop", () => startHealthLoop(db));
  // 常驻循环在测试里不启动：测试进程要能自然退出，且测试用内存库，无需远端恢复。
  if (!process.env.VITEST) {
    measured("startup:video-remote-recovery", () =>
      startVideoRemoteRecoveryLoop(db, {
        // D-307：恢复入库与首次入库按同一份镜头音轨计划决定是否去模型音轨。
        shouldStripAudio: candidateStripsModelAudio(db),
        // 对账判「未受理」后把已失败的视频任务重新入队一次（预算沿用 HOST_RECOVERY_MAX_ATTEMPTS）。
        requeueTask: (taskId) => {
          taskCenter.requeueAfterReconciledAbsent(taskId);
        },
        onCandidateChange: (event) =>
          publishProjectChanges({
            projectId: event.projectId,
            changes: [
              projectChange("video_tracks", {
                projectId: event.projectId,
                objectId: event.trackId,
              }),
            ],
          }),
      }),
    );
  }
  if (!process.env.VITEST) startBackgroundWarmup(db);

  globalRef.__muvka = { db, taskCenter };
  return globalRef.__muvka;
}

/** 跑一个任务观察者并吞掉异常：旁路逻辑失败只记日志，不影响持久状态迁移与其它观察者。 */
function safeObserver(name: string, observer: () => void): void {
  try {
    observer();
  } catch (error) {
    console.error(`[server-context] ${name} observer failed:`, error);
  }
}
