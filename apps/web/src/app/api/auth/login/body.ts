import { z } from "zod";

// 抽出来主要是给测试锁定边界：旧账户的原密码可能短到 4 字符（min(4) 是
// 2d10ec1 之前的原始约束），改长会把历史账户挡在 zod 前面，看起来像
// invalid_credentials 但实际是 invalid_input。max(1024) 保留以挡超长输入。
export const loginBody = z.object({
  name: z.string().trim().min(1).max(128),
  password: z.string().min(4).max(1024),
});

export type LoginBody = z.infer<typeof loginBody>;
