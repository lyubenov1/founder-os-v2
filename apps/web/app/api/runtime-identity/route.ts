import { isLocalRequest, localWebConfig } from "@founderos/security";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  const web = localWebConfig();
  if (!web.runtimeId || !isLocalRequest(request.headers, web)) {
    return new Response(null, { status: 404 });
  }
  return new Response(null, {
    status: 204,
    headers: {
      "Cache-Control": "no-store",
      "X-FounderOS-Runtime": web.runtimeId,
    },
  });
}
