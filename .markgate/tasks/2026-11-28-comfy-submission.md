记录标识：2026-11-28-comfy-submission

任务形态：修复 bug

## 入口闸门

核对分镜图片任务的实际送达、重试和产物，保留原提示词、参考图、已完成产物及其他任务。按任务中心记录 → 提交与上传 → 远端队列和回执 → 分镜候选图核对。只有确认目标唯一、未被取代且确实未送达时才重试。

## 分工与验收

项目 `D:\3.开发\Muvka`。组长持有本记录和现场验收，负责主机网络、原任务及恢复。DSH 任务 `MUVKA-COMFY-1128-TRACE` 只读梳理源代码中未送达分类、重试和界面展示，交回代码位置，无可写文件。Claude 任务 `MUVKA-COMFY-1128-RECOVERY` 只读核对项目现有手动恢复的正式入口、幂等与授权条件，无可写文件。

## 现场证据

从运行 Muvka 的 Windows 宿主访问配置地址的 `/system_stats` 返回 HTTP 200。Tailscale 本机和目标同时在线。运行中的任务库有一条匹配记录，类型为 `storyboard_image_generation`，状态 `failed`，`retry_count=2`，`max_retries=2`，分类 `comfy_submission_not_delivered`。继续核对分镜候选、重试条件与上传阶段。

分镜为第 1 集第 3 场第 1 镜。三次审计轨迹都在提示词成功后约 91 秒结束。提交标记是 `not_accepted`，没有远端回执，三个失败候选，没有成功图片。Tailscale 经 DERP 中转。真实临时上传 96 字节用时 1.3 秒，1,292,573 字节在 160 秒仍未收到回执。过去的错误只保存送达分类，无法逐次区分连接和上传。测试使用随机像素和服务的 temp 目录。

DSH 在新会话 `6319a594-7790-4c40-a9bc-6644afe8e75d` 两次返回 `new_session_model_route_changed`，查询无原生回复。Claude 原生入口返回 `claude_native_create_unavailable`。两项只读复核受阻。组长继续本机复现、修改和验证。

## 开发说明

正常生成经过上传参考素材、提交工作流、获取任务编号和取回输出。上传与提交目前共享 30 秒窗口；一个待上传文件若需要更久，会在入队前反复从头上传。使用上传专属时限，保留明确的旧配置；传完整个时限时向任务中心报告上传超时。控制请求、提交送达不明的保护、任务取消和已接收回执沿用原契约。详情保留服务地址与原始原因，去掉前缀包装及已翻译的重试计数。

改动范围（本次文件）：apps/web/src/lib/server/comfyClient.ts,apps/web/src/lib/server/comfyClient.test.ts,apps/web/src/lib/client/diagnosticCodeText.ts,apps/web/src/lib/client/diagnosticCodeText.test.ts,.env.example,CHANGELOG.md,docs/fixlog/2026-11-28-ComfyUI参考素材上传超时.md

## 测试层级

预测旧代码在模拟 45 秒上传时会中断，双层诊断码会留下 `[]`。修复后第一次上传可结束且只提交一次，上传超出独立时限时明确记录未送达并停止本轮上传；已有控制请求超时、拒绝、取消与单次提交的回归继续通过。核验线上时单独区分原任务状态、远端上传回执和生成产物。

## 决策记录

原任务可按未送达状态安全辨识。生产服务仍有其他分镜在途，已询问切换时机。其他项目及队列由既有执行器继续处理。
