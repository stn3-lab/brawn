// Sidecar host-bridge routes (/_sidecar/*).

import {
  HttpError,
  asString,
  conversationIdFrom,
  readJsonBody,
  requireMethod,
  sendJson,
  type RouteContext,
} from "./shared";

export async function handleSidecarRoute(ctx: RouteContext, pathname: string): Promise<boolean> {
  if (!pathname.startsWith("/_sidecar/")) return false;
  requireMethod(ctx, "POST");
  const body = await readJsonBody(ctx.req);
  const { adapter } = ctx.deps;

  if (pathname === "/_sidecar/send-message") {
    const conversationId = conversationIdFrom(body.conversationId ?? body.conversation_id) ?? "";
    const message = String(body.message ?? "");
    const result = await adapter.sendWakeMessage({
      conversationId,
      message,
      title: asString(body.title) || undefined,
      projectId: asString(body.projectId ?? body.project_id) || undefined,
    });
    if (!result.ok) {
      sendJson(ctx.res, 500, { error: result.error ?? "delivery failed" });
      return true;
    }
    sendJson(ctx.res, 200, { ok: true, via: result.via });
    return true;
  }

  if (pathname === "/_sidecar/new-conversation") {
    if (!adapter.startConversation) {
      throw new HttpError(501, "host adapter does not support new conversations");
    }
    const result = await adapter.startConversation({
      message: String(body.message ?? ""),
      model: asString(body.model) || undefined,
      title: asString(body.title) || undefined,
      projectId: asString(body.projectId ?? body.project_id) || undefined,
    });
    sendJson(ctx.res, 200, { ...result, ok: true });
    return true;
  }

  if (pathname === "/_sidecar/get-conversation-metadata") {
    if (!adapter.getConversationMetadata) {
      throw new HttpError(501, "host adapter does not support conversation metadata");
    }
    const metadata = await adapter.getConversationMetadata(
      conversationIdFrom(body.conversationId ?? body.conversation_id) ?? "",
    );
    sendJson(ctx.res, 200, metadata ?? {});
    return true;
  }

  throw new HttpError(404, "not found");
}

