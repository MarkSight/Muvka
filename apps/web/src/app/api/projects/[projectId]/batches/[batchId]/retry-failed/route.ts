import { postPromoBatchAction } from "../actions";

type Params = { params: Promise<{ projectId: string; batchId: string }> };

export function POST(req: Request, ctx: Params) {
  return postPromoBatchAction("retry-failed", req, ctx);
}
