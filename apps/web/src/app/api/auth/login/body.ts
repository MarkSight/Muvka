import { z } from "zod";

/**
 * 登录请求体的 schema：`name` 归一后 1..128，`password` 4..1024。
 *
 * 抽成单独模块主要是让测试能锁定边界。`password` 下限刻意留 4：旧账户的原密码可能只有 4 个字符
 * （min(4) 是 `2d10ec1` 之前的原始约束），收紧到 8 会把历史账户挡在 zod 前面，客户端拿到
 * `invalid_input` 而不是 `invalid_credentials`，看起来像 schema 对接问题。上限 1024 挡超长输入。
 */
export const loginBody = z.object({
  name: z.string().trim().min(1).max(128),
  password: z.string().min(4).max(1024),
});

/** 经 `loginBody` 校验的登录请求体。 */
export type LoginBody = z.infer<typeof loginBody>;
