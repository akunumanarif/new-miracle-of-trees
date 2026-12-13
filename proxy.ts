import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

const AUTH_TIMEOUT_MS = 5_000;

export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });
  response.headers.set("Cache-Control", "private, no-store");
  // Rendering the login form does not require an existing session. In particular,
  // a stale cookie must not prevent someone from opening it during an Auth outage.
  if (request.nextUrl.pathname === "/admin/login" && ["GET", "HEAD"].includes(request.method)) return response;

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return response;

  const controller = new AbortController();
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Bound the entire operation, including Supabase's refresh retries/backoff,
    // rather than giving each individual fetch a new timeout.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        finished = true;
        reject(new Error("Auth deadline exceeded"));
        controller.abort();
      }, AUTH_TIMEOUT_MS);
    });
    const supabase = createServerClient(url, key, {
      global: {
        fetch: (input, init) => fetch(input, {
          ...init,
          cache: "no-store",
          signal: init?.signal
            ? AbortSignal.any([init.signal, controller.signal])
            : controller.signal,
        }),
      },
      cookieOptions: { sameSite: "lax", secure: process.env.NODE_ENV === "production" },
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll(values) {
          if (finished) return;
          values.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          response.headers.set("Cache-Control", "private, no-store");
          values.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    });
    const { error } = await Promise.race([supabase.auth.getUser(), deadline]);
    if (error && (error.name === "AuthRetryableFetchError" || error.status === 0 || (error.status ?? 0) >= 500)) throw error;
    return response;
  } catch {
    // Do not pass an unverified session to protected routes or clear valid
    // cookies on a transient outage. Server-side admin checks remain required.
    return new NextResponse("Layanan login sementara tidak tersedia. Silakan coba lagi dalam beberapa saat.", {
      status: 503,
      headers: { "Cache-Control": "private, no-store", "Retry-After": "5", "Content-Type": "text/plain; charset=utf-8" },
    });
  } finally {
    finished = true;
    clearTimeout(timer);
  }
}

export const config = { matcher: ["/admin/:path*"] };
