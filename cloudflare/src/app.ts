import { bookNotificationKey, queueBookNotifications, bookNotificationEligibility } from "./book-notifications";
import { expireSquareCheckouts } from "./square-checkout";
import { publicCheckoutConfiguration } from "./store-tax";
import { deriveCustomerPassword, verifyCustomerPassword, needsPasswordUpgrade } from "./passwords";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import RESOURCE_CATALOG from "../../assets/resource-catalog.json";
import { ADMIN_ROLE_ORDER, FORM_ROUTES, NEWSLETTER_DEFAULTS, SPONSOR_PACKAGES, STORE_BOOK_PRICES, STORE_SHIPPING_PER_BOOK_CENTS } from "./config";
import { MailDeliveryUncertainError, sendNamecheapEmail, syncNamecheapInbox } from "./namecheap-mail";
import { cleanLegacyEmailText } from "./email-html";
import { listSquareCatalog, setSquareVariationCount, upsertSquareBookCatalog, syncSquareInventory } from "./square-inventory";
import type {
  AdminRole,
  AdminUser,
  AppHandler,
  AuthenticatedAdmin,
  AuthenticatedCustomer,
  CustomerAccount,
  AuthorRecord,
  BookRecord,
  CartLineItem,
  CheckoutSessionRecord,
  Env,
  FormType,
  JsonValue,
  NewsletterCampaignRecord,
  SponsorPackageKey,
  SponsorRecord,
} from "./types";
import {
  base64UrlEncode,
  base64UrlFromBytes,
  buildIdentityKey,
  buildPublicBookImageUrl,
  bytesToHex,
  clampInt,
  cleanInput,
  constantTimeEqual,
  createBookId,
  createOrderNumber,
  decodeBase64Url,
  escapeHtml,
  firstUrlValue,
  getErrorMessage,
  getFirstName,
  HttpError,
  isValidEmail,
  json,
  linkValue,
  matchOriginUrl,
  money,
  parseBody,
  safeUrl,
  signValue,
  splitEmails,
  splitUrlList,
  text,
  toBoolean,
  verifySquareSignature,
  withCors,
  withSecurityHeaders,
} from "./utils";


const ADMIN_SESSION_COOKIE = "__Host-jrpp_admin_session";
const ADMIN_SESSION_TTL_SECONDS = 60 * 60;
const CUSTOMER_SESSION_COOKIE = "__Host-jrpp_customer_session";
const CUSTOMER_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
const SITE_PREVIEW_COOKIE = "__Host-jrpp_site_preview";
const GOOGLE_ID_TOKEN_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const PREFERRED_SPEAKERS = new Set(["Barbara J. Ratliff", "Charles Ratliff", "Either", "Not Sure"]);
const SPONSOR_CERTIFICATE_ASSET_PATH = "/assets/documents/JPP_Certificate_of_Appreciation_v1.pdf";
const SPONSOR_CERTIFICATE_TIME_ZONE = "America/New_York"; // Atlanta, GA
const SPONSOR_CERTIFICATE_PACKAGES = new Set<SponsorPackageKey>([
  "literacyTrailblazer",
]);
const SPEAKING_BUDGETS = new Set(["Budget Available", "Community or Nonprofit Request", "Not Yet Determined"]);

type VerifiedGoogleIdentity = {
  email: string;
  role: AdminRole;
  displayName: string;
  name: string;
  avatarUrl: string;
  token: Record<string, unknown>;
  sub: string;
};

type VerifiedAccessIdentity = {
  email: string;
  sub: string;
  token: Record<string, unknown>;
};

const app: AppHandler = {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      if (!/^\/(api|square)(\/|$)/.test(url.pathname) && ["GET", "HEAD"].includes(request.method)) {
        const canonical = new URL(firstUrlValue(env.SITE_URL) || request.url);
        if (url.hostname === "www." + canonical.hostname && canonical.protocol === "https:") {
          canonical.pathname = url.pathname; canonical.search = url.search;
          return withSecurityHeaders(Response.redirect(canonical.toString(), 308));
        }
      }
      if (
        env.SQUARE_ENVIRONMENT === "production" &&
        ["/coming-soon", "/coming-soon/", "/coming-soon.html"].includes(url.pathname) &&
        isSiteLaunchOpen(env)
      ) {
        return withSecurityHeaders(Response.redirect(new URL("/", url).toString(), 308));
      }

      if (url.pathname === "/index.html" || url.pathname === "/index") {
        url.pathname = "/";
        return withSecurityHeaders(Response.redirect(url.toString(), 307));
      }

      if (request.method === "OPTIONS") {
        return withCors(request, env, new Response(null, { status: 204 }));
      }

      if (url.pathname === "/healthz") {
        return json(request, env, { ok: true, service: "bratliff-platform", environment: env.SQUARE_ENVIRONMENT || "unset" });
      }

      if (/^\/assets\/documents\/[^/]+\.pdf$/.test(url.pathname)) {
        const response = await env.ASSETS.fetch(request);
        return withSecurityHeaders(response, response.ok && (response.headers.get("Content-Type") || "").includes("application/pdf"));
      }

      if (url.pathname === "/api/unsubscribe") {
        return withSecurityHeaders(await handleUnsubscribe(request, env, url.searchParams));
      }

      if (url.pathname === "/api/auth/config") {
        return json(request, env, {
          ok: true,
          mode: adminAuthMode(env),
          adminUrl: new URL(matchOriginUrl(env.PUBLIC_ADMIN_URL, request, "/admin/"), request.url).toString(),
          googleClientId: getGoogleClientId(env),
        });
      }

      if (url.pathname.startsWith("/media/books/")) {
        if (!env.BOOK_ASSETS) {
          return new Response("Not found", { status: 404 });
        }
        return withSecurityHeaders(await serveBookImage(url, env));
      }

      if (url.pathname.startsWith("/media/sponsors/")) {
        if (!env.BOOK_ASSETS) {
          return new Response("Not found", { status: 404 });
        }
        return withSecurityHeaders(await serveSponsorLogo(url, env));
      }

      if (url.pathname.startsWith("/media/authors/")) {
        if (!env.BOOK_ASSETS) {
          return new Response("Not found", { status: 404 });
        }
        return withSecurityHeaders(await serveAuthorPortrait(url, env));
      }

      if (url.pathname.startsWith("/media/admin-avatars/")) {
        return withSecurityHeaders(await serveAdminAvatar(request, url, env));
      }

      if (url.pathname === "/square/sandbox") {
        const target = env.SQUARE_ENVIRONMENT === "production"
          ? "https://sandbox.jackrabbitpunkinpublishing.com/"
          : new URL("/", url).toString();
        return withSecurityHeaders(Response.redirect(target, 302));
      }

      if (url.pathname === "/square/webhook") {
        if (!env.DB) {
          return new Response("Not configured", { status: 404 });
        }
        return withSecurityHeaders(await handleSquareWebhook(request, env));
      }

      if (
        (url.pathname.startsWith("/api/admin/") ||
          url.pathname.startsWith("/api/customer/") ||
          url.pathname === "/api/auth/google" ||
          url.pathname === "/api/auth/logout") &&
        !["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase())
      ) {
        requireTrustedMutationOrigin(request, env);
      }

      if (url.pathname === "/api/auth/google") {
        return await handleGoogleAuthRequest(request, env);
      }

      if (url.pathname === "/api/auth/session" || url.pathname === "/api/admin/session") {
        return await handleAdminSessionRequest(request, env);
      }

      if (url.pathname === "/api/auth/logout" || url.pathname === "/api/admin/logout") {
        return await handleAdminLogoutRequest(request, env);
      }

      if (url.pathname.startsWith("/api/customer/")) {
        return await handleCustomerApi(request, env, url);
      }

      if (url.pathname === "/api/admin/invitations/accept") {
        if (request.method !== "POST") return json(request, env, { ok: false, error: "Method not allowed." }, 405);
        return await acceptAdminInvitation(request, env, await parseBody(request));
      }

      if (url.pathname.startsWith("/api/admin/")) {
        return await handleAdminApi(request, env, ctx, url);
      }

      if (url.pathname === "/api/forms/submit") {
        return await handleFormRequest(request, env, ctx);
      }

      if (url.pathname === "/api/store/books") {
        return json(request, env, { ok: true, books: await listPublishedStoreBooks(env), checkout: publicCheckoutConfiguration(env) });
      }

      if (url.pathname === "/api/store/book") {
        const book = await getStoreBookById(env, url.searchParams.get("id") || "");
        if (!book || !isPublicBookStatus(book.status)) {
          return json(request, env, { ok: false, error: "Book not found." }, 404);
        }
        return json(request, env, { ok: true, book });
      }

      if (url.pathname === "/api/store/checkout") {
        if (request.method !== "POST") {
          return json(request, env, { ok: false, error: "Method not allowed." }, 405);
        }
        return await handleStoreCheckout(request, env, await parseBody(request));
      }

      if (url.pathname === "/api/store/confirm-checkout") {
        if (request.method !== "POST") {
          return json(request, env, { ok: false, error: "Method not allowed." }, 405);
        }
        return await handleConfirmCheckout(request, env);
      }

      if (url.pathname === "/api/sponsors") {
        if (request.method !== "GET") {
          return json(request, env, { ok: false, error: "Method not allowed." }, 405);
        }
        return json(request, env, { ok: true, ...(await listPublicSponsors(env, url.searchParams)) });
      }

      if (url.pathname === "/api/sponsors/checkout") {
        if (request.method !== "POST") {
          return json(request, env, { ok: false, error: "Method not allowed." }, 405);
        }
        return await handleSponsorCheckout(request, env);
      }

      if (url.pathname === "/api/sponsors/confirm-checkout") {
        if (request.method !== "POST") return json(request, env, { ok: false, error: "Method not allowed." }, 405);
        requireTrustedMutationOrigin(request, env);
        await enforcePublicRateLimit(request, env, "sponsor-confirm", 30, 600);
        const payload = await parseBody(request);
        const sponsorId = text(payload.sponsorId, 100);
        if (!/^SP-[A-F0-9]{8}-[A-F0-9]$/i.test(sponsorId)) throw new HttpError(400, "A valid sponsorship reference is required.");
        const payment = await env.DB.prepare("SELECT status FROM sponsor_payments WHERE sponsor_id = ?1 ORDER BY created_at DESC LIMIT 1")
          .bind(sponsorId).first<{status: string}>();
        return json(request, env, {ok: true, paid: payment?.status === "paid", pending: !payment || payment.status === "pending"});
      }

      if (url.pathname === "/api/authors/featured") {
        if (request.method !== "GET") {
          return json(request, env, { ok: false, error: "Method not allowed." }, 405);
        }
        return json(request, env, { ok: true, author: await getPublicFeaturedAuthor(env) });
      }

      if (url.pathname === "/api/analytics/event") {
        if (request.method !== "POST") {
          return json(request, env, { ok: false, error: "Method not allowed." }, 405);
        }
        return await handleAnalyticsEvent(request, env);
      }

      if (url.pathname === "/" || url.pathname === "/index" || url.pathname === "") {
        return await handleCompatibilityRoot(request, env, url);
      }

      return withSecurityHeaders(await env.ASSETS.fetch(request));
    } catch (error) {
      if (error instanceof HttpError) {
        return json(request, env, { ok: false, error: error.message }, error.status);
      }
      console.error(JSON.stringify({ type: "unhandled_request_error", path: new URL(request.url).pathname, error: getErrorMessage(error) }));
      return json(request, env, { ok: false, error: "Something went wrong on our side. Please try again." }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    if (!env.DB) return;
    ctx.waitUntil(runScheduledTasks(env, controller.scheduledTime));
    if (Math.floor(controller.scheduledTime / 60000) % 15 === 0 && env.NAMECHEAP_EMAIL_ADDRESS && env.NAMECHEAP_EMAIL_PASSWORD) {
      ctx.waitUntil(syncNamecheapInbox(env));
    }
  },
};

const handler: AppHandler = {
  ...app,
  async fetch(request, env, ctx) {
    const response = await app.fetch(request, env, ctx);
    if (env.DEPLOYMENT_ENVIRONMENT !== 'preview') return response;
    const privatePreview = new Response(response.body, response);
    privatePreview.headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    privatePreview.headers.set('Cache-Control', 'no-store');
    return privatePreview;
  },
};
export default handler;

async function enforcePublicRateLimit(request: Request, env: Env, scope: string, maximum: number, windowSeconds: number, identity = "") {
  const source = identity || request.headers.get("CF-Connecting-IP") || "anonymous";
  const identityKey = await signValue(scope + ":" + source, text(env.CUSTOMER_SESSION_SECRET || env.ADMIN_SESSION_SECRET || env.UNSUBSCRIBE_SECRET, 300));
  const windowStart = Math.floor(Date.now() / 1000 / windowSeconds) * windowSeconds;
  const row = await env.DB.prepare(
    `INSERT INTO public_rate_limits (identity_key, window_start, requests) VALUES (?1, ?2, 1)
     ON CONFLICT(identity_key, window_start) DO UPDATE SET requests = requests + 1 WHERE requests < ?3 RETURNING requests`,
  ).bind(identityKey, windowStart, maximum).first();
  if (!row) throw new HttpError(429, "Too many attempts. Please wait before trying again.");
}

function requireTrustedMutationOrigin(request: Request, env: Env): void {
  const origin = request.headers.get("Origin");
  if (!origin) {
    throw new HttpError(403, "A trusted request origin is required for this action.");
  }

  const allowedOrigins = new Set(
    [...splitUrlList(env.CORS_ORIGIN), ...splitUrlList(env.SITE_URL), ...splitUrlList(env.PUBLIC_ADMIN_URL)]
      .map((value) => {
        try {
          return new URL(value).origin;
        } catch {
          return value;
        }
      }),
  );
  allowedOrigins.add(new URL(request.url).origin);

  if (!allowedOrigins.has(origin)) {
    throw new HttpError(403, "This action must be submitted from an approved site.");
  }
}

function isSiteLaunchOpen(env: Env): boolean {
  const launchAt = String(env.SITE_LAUNCH_AT || "").trim();
  // Require an explicit UTC offset so the launch instant cannot depend on a runtime timezone.
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(launchAt)) return false;
  const launchTime = Date.parse(launchAt);
  return Number.isFinite(launchTime) && Date.now() >= launchTime;
}

async function handleCompatibilityRoot(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  if (["GET", "HEAD"].includes(request.method)) {
    const action = String(url.searchParams.get("action") || "").trim();
    if (action === "store-books") {
      return json(request, env, { ok: true, books: await listPublishedStoreBooks(env), checkout: publicCheckoutConfiguration(env) });
    }
    if (action === "store-book") {
      const book = await getStoreBookById(env, url.searchParams.get("id") || "");
      if (!book || !isPublicBookStatus(book.status)) {
        return json(request, env, { ok: false, error: "Book not found." }, 404);
      }
      return json(request, env, { ok: true, book });
    }
    if (action === "store-health") {
      return json(request, env, { ok: true, service: "Publisher Store Manager" });
    }
    if (action === "unsubscribe") {
      return handleUnsubscribe(request, env, url.searchParams);
    }
    if (url.searchParams.get("site-preview") === "1") {
      const headers = new Headers({
        Location: new URL("/", url).toString(),
        "Cache-Control": "no-store",
        "Set-Cookie": `${SITE_PREVIEW_COOKIE}=1; Path=/; HttpOnly; Secure; SameSite=Lax`,
      });
      return withSecurityHeaders(new Response(null, { status: 302, headers }));
    }
    const launchIsOpen = isSiteLaunchOpen(env);
    const hasSitePreview = readCookie(request, SITE_PREVIEW_COOKIE) === "1";
    if (!launchIsOpen && !hasSitePreview) {
      const response = Response.redirect(new URL("/coming-soon", url).toString(), 302);
      const headers = new Headers(response.headers); headers.set("Cache-Control", "no-store");
      return withSecurityHeaders(new Response(null, { status: 302, headers }));
    }
    const response = await env.ASSETS.fetch(request);
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    if (!launchIsOpen) headers.set("X-Robots-Tag", "noindex, nofollow");
    return withSecurityHeaders(new Response(response.body, { status: response.status, statusText: response.statusText, headers }));
  }

  if (request.method === "POST") {
    const payload = await parseBody(request);
    if (text(payload.action, 80) === "store-checkout") {
      return handleStoreCheckout(request, env, payload);
    }
    if (payload.formType) {
      return handleFormSubmission(request, env, payload);
    }
  }

  return json(request, env, { ok: false, error: "Unsupported route." }, 404);
}

function hasGoogleClientId(env: Env) {
  const clientId = text(env.GOOGLE_CLIENT_ID, 320);
  return Boolean(clientId && !/^replace-with-/i.test(clientId) && /\.apps\.googleusercontent\.com$/i.test(clientId));
}

function hasCloudflareAccessConfig(env: Env) {
  return Boolean(text(env.CF_ACCESS_TEAM_DOMAIN, 200) && text(env.CF_ACCESS_AUD, 200));
}

function adminAuthMode(env: Env): "access" | "google" {
  const mode = text(env.ADMIN_AUTH_MODE, 40).toLowerCase();
  if (mode && !["access", "google"].includes(mode)) throw new HttpError(503, "Admin authentication mode is invalid.");
  if (!mode && (text(env.CF_ACCESS_TEAM_DOMAIN, 200) || text(env.CF_ACCESS_AUD, 200))) throw new HttpError(503, "Select an explicit admin authentication mode.");
  // Access is opt-in. Stale audience/team values must never silently change
  // the configured Google login or lock operators into a different flow.
  return mode === "access" ? "access" : "google";
}

const accessJwksByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

async function verifyCloudflareAccessJwt(token: string, env: Env): Promise<VerifiedAccessIdentity> {
  const teamDomain = text(env.CF_ACCESS_TEAM_DOMAIN, 200).replace(/^https?:\/\//i, "").replace(/\/$/, "");
  const issuer = `https://${teamDomain}`;
  let jwks = accessJwksByIssuer.get(issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    accessJwksByIssuer.set(issuer, jwks);
  }
  let payload: JWTPayload;
  try {
    payload = (
      await jwtVerify(token, jwks, { audience: text(env.CF_ACCESS_AUD, 200), issuer, algorithms: ["RS256"], requiredClaims: ["exp", "sub", "email"] })
    ).payload;
  } catch (error) {
    throw new HttpError(403, "Invalid Cloudflare Access token: " + getErrorMessage(error));
  }
  const email = text(payload.email, 320).toLowerCase();
  if (!isValidEmail(email)) {
    throw new HttpError(403, "The Cloudflare Access identity did not include a verified email.");
  }
  return { email, sub: text(payload.sub, 200), token: payload as Record<string, unknown> };
}

function hasAdminSessionConfig(env: Env) {
  return hasGoogleClientId(env) && Boolean(text(env.ADMIN_SESSION_SECRET, 500));
}

function getGoogleClientId(env: Env) {
  return hasGoogleClientId(env) ? text(env.GOOGLE_CLIENT_ID, 320) : "";
}

async function handleGoogleAuthRequest(request: Request, env: Env) {
  if (request.method !== "POST") {
    return json(request, env, { ok: false, error: "Method not allowed." }, 405);
  }
  if (adminAuthMode(env) === "access") {
    throw new HttpError(409, "Use Cloudflare Access to sign in to this admin.");
  }
  if (!hasAdminSessionConfig(env)) {
    throw new HttpError(503, "Google sign-in is not configured yet.");
  }
  const payload = await parseBody(request);
  const credential = text(payload.credential, 6000);
  if (!credential) throw new HttpError(400, "A Google credential is required.");
  const identity = await verifyGoogleIdentityToken(credential, env);
  const viewer = await authorizeAdminIdentity(env, identity);
  await writeAuditLog(env, viewer, "admin_login", "admin", viewer.email, "Admin signed in with Google.");
  const response = json(request, env, {
    ok: true,
    viewer,
    redirectUrl: buildPostLoginRedirect(request, env, payload.returnTo),
  });
  return issueAdminSessionCookie(response, env, viewer, identity.sub);
}

async function handleAdminSessionRequest(request: Request, env: Env) {
  if (request.method !== "GET") {
    return json(request, env, { ok: false, error: "Method not allowed." }, 405);
  }
  if (new URL(request.url).searchParams.get("probe") === "1") {
    // Public pages probe for an admin session; answer 200 so visitors do not see 401 errors in the console.
    try {
      return json(request, env, { ok: true, viewer: await authorizeAdmin(request, env) });
    } catch (error) {
      if (error instanceof HttpError && (error.status === 401 || error.status === 403)) return json(request, env, { ok: false, viewer: null });
      throw error;
    }
  }
  const viewer = await authorizeAdmin(request, env);
  return json(request, env, { ok: true, viewer });
}

async function handleAdminLogoutRequest(request: Request, env: Env) {
  if (request.method !== "POST") {
    return json(request, env, { ok: false, error: "Method not allowed." }, 405);
  }
  try {
    const viewer = await authorizeAdmin(request, env);
    await writeAuditLog(env, viewer, "admin_logout", "admin", viewer.email, "Admin signed out.");
  } catch (error) {
    console.warn(JSON.stringify({ type: "admin_logout_activity_failed", error: getErrorMessage(error) }));
  }
  return clearAdminSessionCookie(json(request, env, {
    ok: true,
    logoutUrl: adminAuthMode(env) === "access" ? "/cdn-cgi/access/logout" : "/login/?signedOut=1",
  }));
}

async function verifyGoogleIdentityToken(token: string, env: Env): Promise<VerifiedGoogleIdentity> {
  if (!hasGoogleClientId(env)) throw new HttpError(503, "GOOGLE_CLIENT_ID is not configured yet.");
  const jwks = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
  let payload: JWTPayload;
  try {
    payload = (await jwtVerify(token, jwks, { audience: getGoogleClientId(env) })).payload;
  } catch (error) {
    throw new HttpError(403, "Invalid Google sign-in token: " + getErrorMessage(error));
  }
  if (!GOOGLE_ID_TOKEN_ISSUERS.has(text(payload.iss, 200))) {
    throw new HttpError(403, "The Google sign-in issuer was not recognized.");
  }
  const email = text(payload.email, 320).toLowerCase();
  if (!isValidEmail(email) || !toBoolean(payload.email_verified)) {
    throw new HttpError(403, "The selected Google account is not verified.");
  }
  return {
    email,
    displayName: text(payload.name || payload.nickname || payload.email, 200) || email,
    name: text(payload.name || payload.nickname || payload.email, 200) || email,
    avatarUrl: "",
    role: "manager",
    token: payload as Record<string, unknown>,
    sub: text(payload.sub, 200),
  };
}

async function authorizeAdminIdentity(env: Env, identity: VerifiedGoogleIdentity): Promise<AuthenticatedAdmin> {
  return resolveDatabaseAdminIdentity(env, identity);
}

async function resolveDatabaseAdminIdentity(env: Env, identity: AuthenticatedAdmin): Promise<AuthenticatedAdmin> {
  if (!env.DB) throw new HttpError(503, "The admin database is not configured for this environment.");
  await ensureBootstrapAdmins(env);
  const admin = await env.DB.prepare(
    "SELECT email, role, display_name AS displayName, full_name AS name, avatar_key AS avatarKey, avatar_url AS avatarUrl, created_at AS createdAt, updated_at AS updatedAt FROM admins WHERE lower(email) = ?1",
  )
    .bind(identity.email)
    .first<AdminUser>();
  if (!admin) throw new HttpError(403, "This Google account is not authorized for admin access.");
  return { email: admin.email, role: admin.role, displayName: admin.displayName, name: admin.name || admin.displayName, avatarKey: admin.avatarKey || "", avatarUrl: admin.avatarUrl || "", token: identity.token };
}

function buildPostLoginRedirect(request: Request, env: Env, returnTo: unknown) {
  const fallback = (() => {
    try {
      const url = new URL(matchOriginUrl(env.PUBLIC_ADMIN_URL, request, "/admin/"), request.url);
      return url.pathname + url.search + url.hash;
    } catch {
      return "/admin/";
    }
  })();
  const value = text(returnTo, 500);
  if (!value) return fallback;
  try {
    const requestedUrl = new URL(value, request.url);
    const currentOrigin = new URL(request.url).origin;
    if (requestedUrl.origin !== currentOrigin) return fallback;
    return requestedUrl.pathname + requestedUrl.search + requestedUrl.hash;
  } catch {
    return fallback;
  }
}

async function issueAdminSessionCookie(response: Response, env: Env, viewer: AuthenticatedAdmin, subject: string) {
  const payload = base64UrlEncode(JSON.stringify({
    sub: text(subject, 200),
    email: viewer.email,
    role: viewer.role,
    displayName: viewer.displayName,
    name: viewer.name,
    avatarUrl: viewer.avatarUrl,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + ADMIN_SESSION_TTL_SECONDS,
  }));
  const signature = await signValue(payload, env.ADMIN_SESSION_SECRET);
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", `${ADMIN_SESSION_COOKIE}=${payload}.${signature}; Max-Age=${ADMIN_SESSION_TTL_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`);
  return new Response(response.body, { status: response.status, headers });
}

function clearAdminSessionCookie(response: Response) {
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", `${ADMIN_SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`);
  return new Response(response.body, { status: response.status, headers });
}

function readCookie(request: Request, name: string) {
  const raw = request.headers.get("Cookie") || "";
  for (const entry of raw.split(/;\s*/)) {
    const index = entry.indexOf("=");
    if (index <= 0) continue;
    const key = entry.slice(0, index).trim();
    if (key !== name) continue;
    return entry.slice(index + 1).trim();
  }
  return "";
}

async function requireAdminSession(request: Request, env: Env): Promise<AuthenticatedAdmin> {
  if (!hasAdminSessionConfig(env)) {
    throw new HttpError(503, "Google sign-in is not configured yet.");
  }
  const cookie = readCookie(request, ADMIN_SESSION_COOKIE);
  if (!cookie) throw new HttpError(401, "Please sign in with Google to continue.");
  const [payload, signature] = cookie.split(".");
  if (!payload || !signature) throw new HttpError(401, "The admin session is invalid. Please sign in again.");
  const expected = await signValue(payload, env.ADMIN_SESSION_SECRET);
  if (!constantTimeEqual(signature, expected)) {
    throw new HttpError(401, "The admin session is invalid. Please sign in again.");
  }
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(decodeBase64Url(payload)) as Record<string, unknown>;
  } catch {
    throw new HttpError(401, "The admin session could not be read. Please sign in again.");
  }
  const exp = Number(claims.exp || 0);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) {
    throw new HttpError(401, "Your admin session has expired. Please sign in again.");
  }
  const email = text(claims.email, 320).toLowerCase();
  const role = text(claims.role, 40) as AdminRole;
  if (!isValidEmail(email) || !ADMIN_ROLE_ORDER.includes(role)) {
    throw new HttpError(401, "The admin session is invalid. Please sign in again.");
  }
  return {
    email,
    role,
    displayName: text(claims.displayName, 200) || email,
    name: text(claims.name, 200) || text(claims.displayName, 200) || email,
    avatarUrl: text(claims.avatarUrl, 1000),
    token: {
      provider: "google",
      sub: text(claims.sub, 200),
      exp,
    },
  };
}

async function handleFormRequest(request: Request, env: Env, ctx?: Parameters<AppHandler["fetch"]>[2]): Promise<Response> {
  if (request.method !== "POST") {
    return json(request, env, { ok: false, error: "Method not allowed." }, 405);
  }
  return handleFormSubmission(request, env, await parseBody(request), ctx);
}

function validateFormPayload(payload: Record<string, string>): FormType {
  const formType = text(payload.formType, 80) as FormType;
  const route = FORM_ROUTES[formType];
  if (!route) throw new HttpError(400, "Unknown form type.");
  for (const field of route.required) {
    if (!cleanInput(payload[field], 5000)) {
      throw new HttpError(400, "Missing required field: " + field);
    }
  }
  if (!isValidEmail(cleanInput(payload.email, 320))) throw new HttpError(400, "Enter a valid email address.");
  if (formType === "speaking") {
    if (!PREFERRED_SPEAKERS.has(cleanInput(payload.preferredSpeaker, 120))) {
      throw new HttpError(400, "Select a valid preferred speaker.");
    }
    if (!SPEAKING_BUDGETS.has(cleanInput(payload.speakingBudget, 120))) {
      throw new HttpError(400, "Select a valid speaking budget.");
    }
  }
  return formType;
}

async function verifyTurnstile(
  env: Env,
  token: string,
  remoteIp: string | null,
  expected?: { action: string; hostname: string },
): Promise<boolean> {
  if (!env.TURNSTILE_SECRET_KEY || !token) return false;
  const params = new URLSearchParams();
  params.set("secret", env.TURNSTILE_SECRET_KEY);
  params.set("response", token);
  if (remoteIp) params.set("remoteip", remoteIp);
  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: params.toString(),
  });
  const data = (await response.json().catch(() => ({}))) as { success?: boolean; action?: string; hostname?: string };
  if (data.success !== true) return false;
  if (!expected) return true;
  return data.action === expected.action && String(data.hostname || "").toLowerCase() === expected.hostname.toLowerCase();
}

async function handleFormSubmission(
  request: Request, env: Env, payload: Record<string, string>, ctx?: Parameters<AppHandler["fetch"]>[2],
): Promise<Response> {
  if (payload.website) return json(request, env, { ok: true, emailSent: false });
  const formType = validateFormPayload(payload), route = FORM_ROUTES[formType];
  const record = normalizeFormRecord(payload);
  const suppliedKey = text(payload.requestId, 100);
  if (suppliedKey && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(suppliedKey)) throw new HttpError(400, "Invalid submission request ID.");
  const requestKey = suppliedKey || crypto.randomUUID();
  const { userAgent: _userAgent, pageUrl: _pageUrl, ...content } = record;
  const requestHash = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify({formType, ...content})))));
  const receipt = async () => {
    const saved = await env.DB.prepare("SELECT id, request_hash AS hash FROM form_submissions WHERE request_key = ?1 AND request_key != ''").bind(requestKey).first<{id: string; hash: string}>();
    if (!saved) return null;
    if (saved.hash !== requestHash) throw new HttpError(409, "This request ID belongs to a different submission. Please submit the edited form again.");
    return submissionReceipt(request, env, saved.id, true);
  };
  // A saved receipt remains retryable even when Turnstile's single-use token
  // was consumed before the browser lost the original response.
  if (suppliedKey) { const existing = await receipt(); if (existing) return existing; }
  if (!(await verifyTurnstile(env, text(payload["cf-turnstile-response"], 2000), request.headers.get("CF-Connecting-IP"), {action: "turnstile-spin-v1", hostname: new URL(request.url).hostname}))) throw new HttpError(400, "Verification failed. Please try again.");
  await enforcePublicRateLimit(request, env, "form-submit-ip", 10, 600);
  const submissionId = crypto.randomUUID();
  const messages = await buildSubmissionEmails(env, formType, record);
  // INSERT SELECT evaluates deduplication under the database's write lock;
  // the record, subscriber change and frozen outbox are one transaction.
  const submission = env.DB.prepare(
    `INSERT INTO form_submissions (
      id, form_type, created_at, identity_key, status,
      name, email, phone, subject, message, organization, event_type,
      event_date, location, audience, details, group_name, group_size,
      preferred_format, request_text, notes, title, page_url, user_agent, consent,
      preferred_speaker, speaking_budget, request_key, request_hash
    ) SELECT ?1, ?2, datetime('now'), ?3, 'New', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27
      WHERE NOT EXISTS (SELECT 1 FROM form_submissions WHERE request_key = ?26 AND request_key != '')
        AND NOT EXISTS (SELECT 1 FROM form_submissions WHERE form_type = ?2 AND identity_key = ?3
          AND created_at > datetime('now', ?28))`,
  )
    .bind(
      submissionId,
      formType,
      buildIdentityKey(request, payload),
      record.name,
      record.email,
      record.phone,
      record.subject,
      record.message,
      record.organization,
      record.eventType,
      record.eventDate,
      record.location,
      record.audience,
      record.details,
      record.groupName,
      record.groupSize,
      record.preferredFormat,
      record.requestText,
      record.notes,
      record.title,
      record.pageUrl,
      record.userAgent,
      record.consent ? 1 : 0,
      record.preferredSpeaker,
      record.speakingBudget,
      requestKey, requestHash, "-" + route.rateLimitWindowSeconds + " seconds",
    );
  const statements = [submission];
  if (formType === 'bookNotification') {
    statements.push(env.DB.prepare("UPDATE form_submissions SET book_notification_key = ?2 WHERE id = ?1").bind(submissionId, bookNotificationKey(record.title)));
    // A fresh explicit book signup can restore that title's consent without
    // subscribing the reader to the general newsletter or older book lists.
    if (record.consent) statements.push(env.DB.prepare(`UPDATE newsletter_subscribers SET status = 'pending', consent = 0,
      last_seen_at = datetime('now') WHERE email = ?1 AND status = 'unsubscribed'
      AND EXISTS (SELECT 1 FROM form_submissions WHERE id = ?2)`).bind(record.email.toLowerCase(), submissionId));
  }
  if (formType === "newsletter") {
    statements.push(env.DB.prepare(
      `INSERT INTO newsletter_subscribers (
        email, first_seen_at, last_seen_at, consent, status, source, notes
      ) SELECT ?1, datetime('now'), datetime('now'), ?2, ?3, ?4, '' WHERE EXISTS (SELECT 1 FROM form_submissions WHERE id = ?5)
      ON CONFLICT(email) DO UPDATE SET
        last_seen_at = excluded.last_seen_at,
        consent = excluded.consent,
        status = CASE WHEN excluded.consent = 1 THEN 'active' ELSE newsletter_subscribers.status END,
        source = excluded.source`,
    )
      .bind(record.email.toLowerCase(), record.consent ? 1 : 0, record.consent ? "active" : "pending", record.pageUrl || firstUrlValue(env.SITE_URL), submissionId));
  }

  messages.forEach((message, index) => statements.push(env.DB.prepare(`INSERT INTO submission_email_deliveries (id, submission_id, message_json)
    SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM form_submissions WHERE id = ?2)`)
    .bind("submission:" + submissionId + ":" + index, submissionId, JSON.stringify({...message, fromEmail: env.MAIL_FROM_EMAIL, idempotencyKey: "submission:" + submissionId + ":" + index}))));
  const result = await env.DB.batch(statements);
  if (Number(result[0].meta?.changes || 0) !== 1) {
    const existing = await receipt(); if (existing) return existing;
    throw new HttpError(429, "Please wait before submitting again.");
  }
  // Provider failure cannot discard a saved form. Cron resumes only unfinished
  // deliveries, with the original payload and provider idempotency key.
  try { await processSubmissionEmails(env, submissionId); }
  catch (error) { console.error(JSON.stringify({type: "submission_queue_failed", submissionId, error: getErrorMessage(error)})); }
  if (formType === "bookNotification") scheduleBookNotifications(env, ctx);
  return submissionReceipt(request, env, submissionId, false);
}

async function processSubmissionEmails(env: Env, submissionId = "", bookNotifications: boolean | "orders" = false) {
  const table = bookNotifications === "orders" ? "order_email_deliveries" : bookNotifications ? "book_notification_email_deliveries" : "submission_email_deliveries";
  const started = Date.now();
  for (let processed = 0; processed < 10 && Date.now() - started < 45000; processed++) {
    const lock = crypto.randomUUID();
    const row = await env.DB.prepare(`UPDATE ${table} SET status = 'Sending', lock_id = ?1,
      lock_until = datetime('now', '+3 minutes') WHERE id = (
        SELECT id FROM ${table} WHERE message_json != '' AND (?2 = '' OR submission_id = ?2)
          AND ((status = 'Pending' AND datetime(next_attempt_at) <= datetime('now'))
            OR (status = 'Sending' AND datetime(lock_until) <= datetime('now')))
        ORDER BY next_attempt_at, id LIMIT 1)
      RETURNING id, message_json AS messageJson, attempts, first_attempt_at AS firstAttemptAt`)
      .bind(lock, submissionId).first<{id: string; messageJson: string; attempts: number; firstAttemptAt: string}>();
    if (!row) return;
    if (bookNotifications === true) {
      const eligibility = await bookNotificationEligibility(env, row.id);
      if (eligibility !== 'ready') {
        await env.DB.prepare(`UPDATE ${table} SET status = ?3, lock_until = '', next_attempt_at = datetime('now', '+5 minutes'),
          last_error = ?4, updated_at = datetime('now') WHERE id = ?1 AND lock_id = ?2`)
          .bind(row.id, lock, eligibility === 'skip' ? 'Skipped' : 'Pending', eligibility === 'skip' ? 'Reader opted out.' : 'Book is not currently available.').run();
        continue;
      }
    }
    if (row.attempts >= 6 || (row.firstAttemptAt && Date.now() - Date.parse(row.firstAttemptAt + 'Z') >= 23 * 3600000)) {
      await env.DB.prepare(`UPDATE ${table} SET status = 'Failed', last_error = 'Retry window exhausted; verify provider delivery before resending.', lock_until = '', updated_at = datetime('now') WHERE id = ?1 AND lock_id = ?2`).bind(row.id, lock).run();
      continue;
    }
    await env.DB.prepare(`UPDATE ${table} SET attempts = attempts + 1, first_attempt_at = CASE WHEN first_attempt_at = '' THEN datetime('now') ELSE first_attempt_at END, updated_at = datetime('now') WHERE id = ?1 AND lock_id = ?2`).bind(row.id, lock).run();
    try {
      await sendEmail(env, JSON.parse(row.messageJson) as Parameters<typeof sendEmail>[1]);
      await env.DB.prepare(`UPDATE ${table} SET status = 'Sent', last_error = '', lock_until = '', updated_at = datetime('now') WHERE id = ?1 AND lock_id = ?2`).bind(row.id, lock).run();
    } catch (error) {
      const transient = !(error instanceof EmailDeliveryError) || error.status === 429 || error.status >= 500 || error.concurrent;
      const delay = Math.min(3600, Math.max(60 * 2 ** row.attempts, error instanceof EmailDeliveryError ? error.retryAfter : 0));
      await env.DB.prepare(`UPDATE ${table} SET status = ?3, next_attempt_at = datetime('now', ?4), last_error = ?5, lock_until = '', updated_at = datetime('now') WHERE id = ?1 AND lock_id = ?2`)
        .bind(row.id, lock, transient && row.attempts + 1 < 6 ? "Pending" : "Failed", '+' + delay + ' seconds', getErrorMessage(error).slice(0, 1000)).run();
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

function scheduleBookNotifications(env: Env, ctx?: Parameters<AppHandler['fetch']>[2]) {
  if (ctx?.waitUntil) ctx.waitUntil(runBookNotifications(env));
}

async function runBookNotifications(env: Env) {
  try {
    if (!env.RESEND_API_KEY || !env.UNSUBSCRIBE_SECRET || !env.MAIL_FROM_EMAIL) return;
    await queueBookNotifications(env, async match => {
      const siteUrl = firstUrlValue(env.SITE_URL);
      const bookUrl = new URL('/books#store-book-' + encodeURIComponent(match.bookId), siteUrl).toString();
      const unsubscribeUrl = await getUnsubscribeUrl(env, match.email);
      const intro = 'Hi ' + getFirstName(match.name) + ', ' + match.title + ' is now available from Jackrabbit Punkin Publishing.';
      return { to: match.email, subject: match.title + ' is now available',
        text: intro + '\n\nYou asked us to let you know when this title became available. Browse the book: ' + bookUrl + '\n\nUnsubscribe: ' + unsubscribeUrl,
        html: buildEmailHtml({ eyebrow: 'YOUR BOOK UPDATE', heading: match.title + ' is now available', intro,
          paragraphs: ['You asked us to let you know when this title became available.'], buttonLabel: 'Browse the book', buttonUrl: bookUrl, siteUrl,
          footer: 'You received this email because you requested an update about this title.', unsubscribeUrl }),
        replyTo: env.ADMIN_NOTIFICATION_EMAIL || env.MAIL_FROM_EMAIL, fromName: 'Jackrabbit Punkin Publishing LLC' };
    });
    await processSubmissionEmails(env, '', true);
  } catch (error) { console.error(JSON.stringify({ type: 'book_notifications_failed', error: getErrorMessage(error) })); }
}

async function submissionReceipt(request: Request, env: Env, submissionId: string, duplicate: boolean) {
  const outstanding = await env.DB.prepare("SELECT COUNT(*) AS count FROM submission_email_deliveries WHERE submission_id = ?1 AND status != 'Sent'").bind(submissionId).first<{count: number}>();
  return json(request, env, {ok: true, submissionId, duplicate, emailSent: Number(outstanding?.count || 0) === 0});
}

function normalizeFormRecord(payload: Record<string, string>) {
  return {
    name: cleanInput(payload.name, 250) || [cleanInput(payload.firstName, 100), cleanInput(payload.lastName, 100)].filter(Boolean).join(" "),
    email: cleanInput(payload.email, 320),
    phone: cleanInput(payload.phone, 80),
    subject: cleanInput(payload.subject, 200),
    message: cleanInput(payload.message, 5000),
    organization: cleanInput(payload.organization, 250),
    eventType: cleanInput(payload.type, 120),
    eventDate: cleanInput(payload.date, 120),
    location: cleanInput(payload.location, 250),
    audience: cleanInput(payload.audience, 250),
    details: cleanInput(payload.details, 5000),
    preferredSpeaker: cleanInput(payload.preferredSpeaker, 120),
    speakingBudget: cleanInput(payload.speakingBudget, 120),
    groupName: cleanInput(payload.group, 250),
    groupSize: cleanInput(payload.size, 120),
    preferredFormat: cleanInput(payload.format, 120),
    requestText: cleanInput(payload.request, 5000),
    notes: cleanInput(payload.notes, 2000),
    title: cleanInput(payload.title, 200),
    pageUrl: cleanInput(payload.pageUrl, 1000),
    userAgent: cleanInput(payload.userAgent, 1000),
    consent: toBoolean(payload.consent || "true"),
  };
}

function squareApiBase(env: Env) {
  return env.SQUARE_ENVIRONMENT === "production"
    ? "https://connect.squareup.com"
    : "https://connect.squareupsandbox.com";
}

async function createSquarePaymentLink(
  env: Env,
  body: Record<string, unknown>,
): Promise<{ url: string; orderId: string; checkoutId: string }> {
  const response = await fetch(`${squareApiBase(env)}/v2/online-checkout/payment-links`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + env.SQUARE_ACCESS_TOKEN,
      "Content-Type": "application/json",
      "Square-Version": env.SQUARE_API_VERSION || "2024-10-17",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const data = (await response.json()) as Record<string, JsonValue>;
  if (!response.ok) {
    const errors = Array.isArray(data.errors) ? (data.errors as Record<string, JsonValue>[]) : [];
    const message = errors.length ? text(errors[0].detail, 300) : "Checkout could not be started.";
    throw new HttpError(502, message);
  }
  const link = (data.payment_link as Record<string, JsonValue>) || {};
  if (!text(link.url, 1000).startsWith("https://") || !text(link.order_id, 200) || !text(link.id, 200)) throw new HttpError(502, "Square did not return a valid checkout link.");
  return {
    url: text(link.url, 1000),
    orderId: text(link.order_id, 200),
    checkoutId: text(link.id, 200),
  };
}

async function handleStoreCheckout(
  request: Request,
  env: Env,
  payload: Record<string, string>,
): Promise<Response> {
  requireTrustedMutationOrigin(request, env);
  await enforcePublicRateLimit(request, env, "store-checkout", 10, 600);
  let cart: unknown[] = [];
  try {
    cart = JSON.parse(String(payload.cart || "[]"));
  } catch {
    throw new HttpError(400, "Invalid cart data.");
  }
  const items = await validateOrderItems(env, cart);
  if (!items.length) throw new HttpError(400, "Your cart is empty.");
  if (!env.SQUARE_ACCESS_TOKEN || env.SQUARE_ACCESS_TOKEN.startsWith("replace-") || !env.SQUARE_LOCATION_ID || env.SQUARE_LOCATION_ID.startsWith("replace-")) {
    throw new HttpError(503, "Square is not configured yet.");
  }

  const customer = await getOptionalCustomerSession(request, env);
  const orderNumber = createOrderNumber();
  const subtotal = money(items.reduce((sum, item) => sum + item.lineTotal, 0));
  const bookCount = items.reduce((sum, item) => sum + item.quantity, 0);
  const shipping = money((bookCount * STORE_SHIPPING_PER_BOOK_CENTS) / 100);
  // Tax compliance is handled separately by the merchant. Charge only the
  // validated catalog prices and existing shipping; no customer surcharge.
  const total = money(subtotal + shipping);

  const statements = [env.DB.prepare(
    `INSERT INTO orders (order_number, customer_id, provider, created_at, customer_name, customer_email,
      subtotal, shipping, tax, total, payment_status, fulfillment_status, tracking_number, shipping_address, notes)
     VALUES (?1, ?2, 'square', datetime('now'), ?3, ?4, ?5, ?6, 0, ?7, 'Pending', 'Unfulfilled', '', ?8, '')`,
  ).bind(orderNumber, customer?.id || "", customer?.displayName || "", customer?.email || "", subtotal, shipping, total, customer?.shippingAddress || ""),
    env.DB.prepare("INSERT INTO checkout_sessions (session_id, cart_json, created_at) VALUES (?1, ?2, datetime('now'))").bind(orderNumber, JSON.stringify(items)),
    ...items.filter((item) => !item.preorder).map((item) => env.DB.prepare(
      "INSERT INTO checkout_reservations (order_number, book_id, quantity, expires_at) VALUES (?1, ?2, ?3, datetime('now', '+30 minutes'))",
    ).bind(orderNumber, item.bookId, item.quantity)),
  ];
  try { await env.DB.batch(statements); }
  catch (error) {
    if (/Insufficient available inventory/i.test(getErrorMessage(error))) throw new HttpError(409, "Some copies are reserved by another checkout. Please refresh your cart.");
    throw error;
  }

  const successUrl = firstUrlValue(env.ORDER_SUCCESS_URL) || new URL("/books?checkout=success", firstUrlValue(env.SITE_URL)).toString();
  const redirectSeparator = successUrl.includes("?") ? "&" : "?";
  let result: Awaited<ReturnType<typeof createSquarePaymentLink>>;
  try {
    result = await createSquarePaymentLink(env, {
    idempotency_key: orderNumber,
    order: {
      location_id: env.SQUARE_LOCATION_ID,
      reference_id: orderNumber,
      pricing_options: { auto_apply_taxes: false, auto_apply_discounts: false },
      line_items: [
        ...items.map((item) => ({
          name: (item.title + (item.format ? " — " + item.format : "")).slice(0, 500),
          quantity: String(item.quantity),
          base_price_money: { amount: Math.round(item.unitPrice * 100), currency: "USD" },
          metadata: { sku: item.sku, bookId: item.bookId, format: item.format || "" },
        })),
        {
          name: "U.S. Shipping & Handling",
          quantity: "1",
          base_price_money: { amount: Math.round(shipping * 100), currency: "USD" },
          metadata: { type: "shipping", perBookCents: String(STORE_SHIPPING_PER_BOOK_CENTS) },
        },
      ],
    },
    checkout_options: {
      ask_for_shipping_address: true,
      redirect_url: `${successUrl}${redirectSeparator}orderNumber=${encodeURIComponent(orderNumber)}`,
    },
  });

  } catch (error) {
    await env.DB.batch([
      env.DB.prepare("UPDATE orders SET payment_status = 'Checkout Failed', notes = ?2 WHERE order_number = ?1").bind(orderNumber, "Checkout link could not be created."),
      env.DB.prepare("DELETE FROM checkout_reservations WHERE order_number = ?1").bind(orderNumber),
    ]);
    throw error;
  }

  // Retain provider IDs even if the subsequent verification/read times out.
  await env.DB.prepare("UPDATE orders SET square_order_id = ?2, square_checkout_id = ?3 WHERE order_number = ?1")
    .bind(orderNumber, result.orderId, result.checkoutId)
    .run();

  return json(request, env, { ok: true, id: orderNumber, url: result.url });
}

async function handleSponsorCheckout(
  request: Request,
  env: Env,
): Promise<Response> {
  requireTrustedMutationOrigin(request, env);
  await enforcePublicRateLimit(request, env, "sponsor-checkout", 10, 600);
  const contentType = request.headers.get("content-type") || "";
  const isMultipart = contentType.includes("multipart/form-data");
  const payload = await parseBody(isMultipart ? request.clone() : request);
  const formData = isMultipart ? await request.formData() : null;
  const submittedLogo = formData?.get("logo");
  const logoFile = submittedLogo instanceof File && submittedLogo.size > 0 ? submittedLogo : null;

  if (!env.SQUARE_ACCESS_TOKEN || env.SQUARE_ACCESS_TOKEN.startsWith("replace-")) {
    throw new HttpError(503, "Square is not configured yet.");
  }
  const packageKey = text(payload.package, 60) as SponsorPackageKey;
  const definition = SPONSOR_PACKAGES[packageKey];
  if (!definition) throw new HttpError(400, "Select a valid sponsorship package.");

  const payerName = text(payload.payerName, 200);
  if (!payerName) throw new HttpError(400, "Enter your name.");
  const payerEmail = text(payload.payerEmail, 320).toLowerCase();
  if (!isValidEmail(payerEmail)) throw new HttpError(400, "Enter a valid email address.");
  if (logoFile && packageKey !== "literacyTrailblazer") {
    throw new HttpError(400, "Logo uploads are available for Literacy Trailblazer sponsorships.");
  }
  if (logoFile) {
    const mimeType = logoFile.type.toLowerCase();
    if (!["image/png", "image/jpeg", "image/webp", "image/svg+xml"].includes(mimeType)) {
      throw new HttpError(400, "Use a PNG, JPG, JPEG, SVG, or WebP image.");
    }
    if (logoFile.size > 3 * 1024 * 1024) throw new HttpError(400, "Logo must be 3 MB or smaller.");
  }
  const rawSponsorMessage = String(payload.sponsorMessage || "").trim();
  const sponsorMessage = rawSponsorMessage;
  const messageLength = [...sponsorMessage].length;
  const messageAcknowledged = toBoolean(payload.messageAcknowledged);
  const messageEligible = ["chapterChampion", "bookshelfBuilder", "literacyTrailblazer"].includes(packageKey);
  if (sponsorMessage && !messageEligible) throw new HttpError(400, "Sponsor messages are available for Chapter Champion, Bookshelf Builder, and Literacy Trailblazer sponsorships.");
  if (messageLength > 150) throw new HttpError(400, "Sponsor messages must be 150 characters or fewer.");
  if (sponsorMessage && !messageAcknowledged) throw new HttpError(400, "Acknowledge the sponsor message review policy before submitting a message.");
  const displayName = text(payload.displayName, 200) || payerName;
  const anonymous = toBoolean(payload.anonymous);
  const publishPermission = toBoolean(payload.publishPermission);
  const websiteUrl = safeUrl(payload.websiteUrl);
  const entityType = text(payload.entityType, 40) || "individual";
  const mailingAddress = text(payload.mailingAddress, 1200);
  if (packageKey === "literacyTrailblazer" && !mailingAddress) {
    throw new HttpError(400, "Enter a private mailing address for the Literacy Trailblazer certificate.");
  }

  const books = definition.books;
  const amountCents = definition.priceCents;
  if (amountCents <= 0) throw new HttpError(400, "Could not determine a sponsorship amount.");

  const sponsorId = "SP-" + crypto.randomUUID().slice(0, 10).toUpperCase();
  await env.DB.prepare(
    `INSERT INTO sponsors (
      id, package, books_sponsored, amount_paid_cents, payer_name, payer_email, display_name,
      entity_type, anonymous, publish_permission, website_url, mailing_address, sponsor_message,
      sponsor_message_status, sponsor_message_acknowledged, recognition_status, created_at, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, 'Awaiting Payment', datetime('now'), datetime('now'))`,
  )
    .bind(sponsorId, packageKey, books, amountCents, payerName, payerEmail, displayName, entityType, anonymous ? 1 : 0, publishPermission ? 1 : 0, websiteUrl, mailingAddress, sponsorMessage, sponsorMessage ? "Pending Review" : "", sponsorMessage && messageAcknowledged ? 1 : 0)
    .run();

  if (logoFile) {
    const mimeType = logoFile.type.toLowerCase();
    const extension = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : mimeType === "image/svg+xml" ? "svg" : "jpg";
    const logoKey = `sponsors/${sponsorId}/${crypto.randomUUID()}.${extension}`;
    await env.BOOK_ASSETS.put(logoKey, await logoFile.arrayBuffer(), { httpMetadata: { contentType: mimeType } });
    const logoUrl = buildPublicSponsorLogoUrl(env, logoKey);
    await env.DB.prepare("UPDATE sponsors SET logo_key = ?2, logo_url = ?3, logo_alt = ?4, updated_at = datetime('now') WHERE id = ?1")
      .bind(sponsorId, logoKey, logoUrl, text(displayName || "Literacy Trailblazer sponsor logo", 300))
      .run();
  }

  const sponsorSuccessUrl = firstUrlValue(env.SPONSOR_SUCCESS_URL) || firstUrlValue(env.ORDER_SUCCESS_URL);
  const redirectSeparator = sponsorSuccessUrl.includes("?") ? "&" : "?";
  const sponsorPaymentId = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO sponsor_payments (id, sponsor_id, amount_cents, status, created_at, updated_at) VALUES (?1, ?2, ?3, 'pending', datetime('now'), datetime('now'))")
    .bind(sponsorPaymentId, sponsorId, amountCents).run();
  const result = await createSquarePaymentLink(env, {
    idempotency_key: sponsorId,
    order: {
      location_id: env.SQUARE_LOCATION_ID,
      reference_id: sponsorId,
      line_items: [
        {
          name: `Read It Forward sponsorship - ${definition.label} (${books} books)`,
          quantity: "1",
          base_price_money: { amount: amountCents, currency: "USD" },
        },
      ],
    },
    checkout_options: {
      redirect_url: `${sponsorSuccessUrl}${redirectSeparator}sponsor=success&sponsorId=${encodeURIComponent(sponsorId)}`,
    },
  });

  await env.DB.prepare("UPDATE sponsor_payments SET square_order_id = ?2, square_checkout_id = ?3, updated_at = datetime('now') WHERE id = ?1")
    .bind(sponsorPaymentId, result.orderId, result.checkoutId).run();

  return json(request, env, { ok: true, sponsorId, url: result.url });
}

async function validateOrderItems(env: Env, cart: unknown[]): Promise<CartLineItem[]> {
  if (!Array.isArray(cart) || cart.length > 20) throw new HttpError(400, "Use a cart with at most 20 different items.");
  const quantities = new Map<string, number>();
  for (const entry of cart) {
    const data = (entry || {}) as Record<string, unknown>;
    const sku = text(data.sku, 100).toUpperCase();
    const quantity = Number(data.quantity);
    if (!sku || typeof data.quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) throw new HttpError(400, "Use whole quantities from 1 to 99.");
    const combined = (quantities.get(sku) || 0) + quantity;
    if (combined > 99) throw new HttpError(400, "A title is limited to 99 copies per checkout.");
    quantities.set(sku, combined);
  }
  const items = [...quantities].map(([sku, quantity]) => ({ sku, quantity }));
  const result: CartLineItem[] = [];
  for (const entry of items) {
    const data = (entry || {}) as Record<string, unknown>;
    const sku = text(data.sku, 100).toUpperCase();
    const quantity = Math.max(1, Math.floor(Number(data.quantity || 1)));
    const row = await env.DB.prepare(
      "SELECT id AS bookId, sku, title, format, price, stock, preorder, status FROM books WHERE upper(sku) = ?1",
    )
      .bind(sku)
      .first<Record<string, unknown>>();
    if (!row) throw new HttpError(400, "Book not found for SKU " + sku + ".");
    const status = text(row.status, 40);
    const preorder = Boolean(Number(row.preorder || 0));
    const stock = Number(row.stock || 0);
    if (status !== "Published" && !(preorder && status !== "Archived")) {
      throw new HttpError(400, text(row.title, 300) + " is not currently available for purchase.");
    }
    if (!preorder && quantity > stock) {
      throw new HttpError(400, "Only " + stock + " copies of " + text(row.title, 300) + " are available.");
    }
    const unitPrice = storeBookPrice(text(row.format, 100), Number(row.price || 0));
    result.push({
      bookId: text(row.bookId, 120),
      sku,
      format: text(row.format, 100),
      title: text(row.title, 300),
      quantity,
      unitPrice,
      lineTotal: money(unitPrice * quantity),
      preorder,
    });
  }
  return result;
}

async function handleUnsubscribe(
  _request: Request,
  env: Env,
  params: URLSearchParams,
): Promise<Response> {
  const encodedEmail = text(params.get("e"), 1000);
  const suppliedSignature = text(params.get("sig"), 1000);
  const expectedSignature = await signValue(encodedEmail, env.UNSUBSCRIBE_SECRET);
  if (!encodedEmail || !suppliedSignature || !constantTimeEqual(suppliedSignature, expectedSignature)) {
    return renderUnsubscribePage(false, "This unsubscribe link is invalid. Please contact us if you still need help.");
  }
  const email = decodeBase64Url(encodedEmail).trim().toLowerCase();
  if (!isValidEmail(email)) {
    return renderUnsubscribePage(false, "This unsubscribe link is invalid. Please contact us if you still need help.");
  }
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO newsletter_subscribers(email, consent, status, source, notes)
      VALUES (?1, 0, 'unsubscribed', 'unsubscribe', ?2)
      ON CONFLICT(email) DO UPDATE SET consent = 0, status = 'unsubscribed',
        notes = trim(coalesce(newsletter_subscribers.notes, '') || CASE WHEN coalesce(newsletter_subscribers.notes, '') = '' THEN '' ELSE '\n' END || ?2),
        last_seen_at = datetime('now')`)
      .bind(email, "Unsubscribed through email link on " + new Date().toISOString() + "."),
    env.DB.prepare("UPDATE form_submissions SET status = 'Unsubscribed', consent = 0 WHERE form_type IN ('newsletter', 'bookNotification') AND lower(trim(email)) = ?1").bind(email),
  ]);
  return renderUnsubscribePage(true, "You have been removed from the Jackrabbit Punkin Publishing subscriber list.");
}

async function handleSquareWebhook(request: Request, env: Env): Promise<Response> {
  const signatureHeader = request.headers.get("x-square-hmacsha256-signature") || "";
  const rawBody = await request.text();
  const notificationUrl = new URL("/square/webhook", firstUrlValue(env.SITE_URL)).toString();
  if (!(await verifySquareSignature(rawBody, signatureHeader, env.SQUARE_WEBHOOK_SIGNATURE_KEY, notificationUrl))) {
    return new Response("Invalid signature", { status: 400 });
  }

  let event: { event_id: string; type: string; data?: { object?: Record<string, JsonValue> } };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return new Response("Invalid payload", { status: 400 });
  }
  const eventId = text(event.event_id, 200);
  if (!eventId) return new Response("Missing event id", { status: 400 });

  const existingWebhook = await env.DB.prepare(
    "SELECT event_id AS eventId, status FROM webhook_events WHERE event_id = ?1 AND provider = 'square'",
  )
    .bind(eventId)
    .first<{ eventId: string; status: string }>();
  if (existingWebhook?.status === "processed") {
    return new Response("Already processed", { status: 200 });
  }

  if (existingWebhook) {
    await env.DB.prepare(
      "UPDATE webhook_events SET event_type = ?2, processed_at = datetime('now'), status = 'processing', attempt_count = attempt_count + 1, last_error = '' WHERE event_id = ?1 AND provider = 'square'",
    )
      .bind(eventId, event.type)
      .run();
  } else {
    await env.DB.prepare(
      "INSERT INTO webhook_events (event_id, event_type, processed_at, status, provider, attempt_count, last_error) VALUES (?1, ?2, datetime('now'), 'processing', 'square', 1, '')",
    )
      .bind(eventId, event.type)
      .run();
  }

  try {
    const dataObject = event.data?.object || {};
    if (event.type === "payment.created" || event.type === "payment.updated") {
      const payment = (dataObject.payment as Record<string, JsonValue>) || {};
      if (text(payment.status, 40) === "COMPLETED") {
        await recordPaidOrderFromSquarePayment(env, eventId, payment);
        await recordPaidSponsorFromSquarePayment(env, eventId, payment);
      }
    } else if (event.type === "refund.created" || event.type === "refund.updated") {
      const refund = (dataObject.refund as Record<string, JsonValue>) || {};
      await recordRefundFromSquareEvent(env, refund);
    } else if (event.type === "inventory.count.updated") {
      const counts = Array.isArray(dataObject.inventory_counts) ? dataObject.inventory_counts : [];
      await recordSquareInventoryUpdates(env, counts, eventId);
    }
    await env.DB.prepare("UPDATE webhook_events SET status = 'processed' WHERE event_id = ?1")
      .bind(eventId)
      .run();
    return new Response("OK", { status: 200 });
  } catch (error) {
    await env.DB.prepare("UPDATE webhook_events SET status = 'error', last_error = ?2 WHERE event_id = ?1")
      .bind(eventId, getErrorMessage(error).slice(0, 500))
      .run();
    return new Response(getErrorMessage(error), { status: 500 });
  }
}

async function recordSquareInventoryUpdates(env: Env, counts: JsonValue[], eventId: string): Promise<void> {
  const locationId = text(env.SQUARE_LOCATION_ID, 200);
  if (!locationId) return;
  for (const value of counts) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const count = value as Record<string, JsonValue>;
    const variationId = text(count.catalog_object_id, 200);
    const countLocationId = text(count.location_id, 200);
    const quantity = Number(count.quantity);
    if (!variationId || countLocationId !== locationId || text(count.state, 40) !== "IN_STOCK" ||
        !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 1000000) continue;

    const matches = await env.DB.prepare(
      "SELECT id AS bookId FROM books WHERE square_catalog_variation_id = ?1 ORDER BY id LIMIT 2",
    ).bind(variationId).all<{ bookId: string }>();
    if ((matches.results || []).length !== 1) continue;
    const book = await getStoreBookById(env, matches.results![0].bookId);
    if (!book || book.stock === quantity) continue;

    const nextStatus = !book.preorder && book.status !== "Draft" && book.status !== "Archived"
      ? (quantity > 0 ? "Published" : "Out of Stock")
      : book.status;
    await env.DB.prepare(
      "UPDATE books SET stock = ?2, status = ?3, updated_at = datetime('now') WHERE id = ?1 AND stock != ?2",
    ).bind(book.bookId, quantity, nextStatus).run();
    await env.DB.prepare(
      "INSERT INTO inventory_events (id, created_at, book_id, sku, title, change_qty, previous_qty, new_qty, reason, order_number, admin_email, notes) VALUES (?1, datetime('now'), ?2, ?3, ?4, ?5, ?6, ?7, 'Square inventory update', '', 'square-webhook', ?8)",
    ).bind(
      crypto.randomUUID(),
      book.bookId,
      book.sku,
      book.title,
      quantity - book.stock,
      book.stock,
      quantity,
      "Square inventory event " + eventId,
    ).run();
  }
}

async function retrieveSquareObject(env: Env, path: string, field: string): Promise<Record<string, JsonValue>> {
  const response = await fetch(`${squareApiBase(env)}/v2/${path}`, {
    headers: { Authorization: "Bearer " + env.SQUARE_ACCESS_TOKEN, "Square-Version": env.SQUARE_API_VERSION || "2024-10-17" },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Square reconciliation lookup failed (" + response.status + ").");
  const data = await response.json() as Record<string, JsonValue>;
  return (data[field] || {}) as Record<string, JsonValue>;
}

function squareShippingDetails(squareOrder: Record<string, JsonValue>, payment: Record<string, JsonValue>) {
  const fulfillments = Array.isArray(squareOrder.fulfillments) ? squareOrder.fulfillments : [];
  let recipient: Record<string, JsonValue> = {};
  for (const fulfillment of fulfillments) {
    const detail = fulfillment as Record<string, JsonValue>;
    const shipment = (detail.shipment_details || {}) as Record<string, JsonValue>;
    if (shipment.recipient) { recipient = shipment.recipient as Record<string, JsonValue>; break; }
  }
  const address = (recipient.address || payment.shipping_address || {}) as Record<string, JsonValue>;
  return {
    name: text(recipient.display_name, 200),
    email: text(recipient.email_address || payment.buyer_email_address, 320).toLowerCase(),
    address: [address.address_line_1, address.address_line_2, address.address_line_3, address.locality, address.administrative_district_level_1, address.postal_code, address.country].map((part) => text(part, 200)).filter(Boolean).join(", "),
  };
}

async function recordPaidOrderFromSquarePayment(env: Env, squareEventId: string, payment: Record<string, JsonValue>): Promise<void> {
  const squareOrderId = text(payment.order_id, 200);
  const paymentId = text(payment.id, 200);
  if (!squareOrderId || !paymentId) return;
  let squareOrder: Record<string, JsonValue> | null = null;
  let order = await env.DB.prepare(
    "SELECT order_number AS orderNumber, payment_status AS paymentStatus, total, shipping_address AS shippingAddress FROM orders WHERE square_order_id = ?1",
  ).bind(squareOrderId).first<{ orderNumber: string; paymentStatus: string; total: number; shippingAddress: string }>();
  if (!order) {
    squareOrder = await retrieveSquareObject(env, "orders/" + encodeURIComponent(squareOrderId), "order");
    const reference = text(squareOrder.reference_id, 200);
    if (!/^JRPP-\d{14}-[A-F0-9]{8}$/.test(reference)) return;
    order = await env.DB.prepare("UPDATE orders SET square_order_id = ?2 WHERE order_number = ?1 AND square_order_id = '' AND provider = 'square' RETURNING order_number AS orderNumber, payment_status AS paymentStatus, total, shipping_address AS shippingAddress")
      .bind(reference, squareOrderId).first<{ orderNumber: string; paymentStatus: string; total: number; shippingAddress: string }>();
    if (!order) return;
  }
  if (await env.DB.prepare("SELECT order_number FROM order_settlements WHERE order_number = ?1").bind(order.orderNumber).first()) return;
  // Existing paid records predate the ledger; do not guess whether inventory was already decremented.
  if (["Paid", "Refunded", "Partially Refunded"].includes(order.paymentStatus)) return;
  const amount = (payment.amount_money || {}) as Record<string, JsonValue>;
  const amountCents = Number(amount.amount || 0);
  if (amount.currency !== "USD" || !Number.isSafeInteger(amountCents) || amountCents !== Math.round(order.total * 100)) {
    throw new Error("Square payment amount does not match checkout " + order.orderNumber + ".");
  }
  const details = squareShippingDetails(squareOrder || await retrieveSquareObject(env, "orders/" + encodeURIComponent(squareOrderId), "order"), payment);
  if (!details.address && !order.shippingAddress) throw new Error("Square shipping details are not available yet for " + order.orderNumber + ".");
  try {
    await env.DB.prepare(
      "INSERT INTO order_settlements (order_number, payment_id, event_id, amount_cents, customer_name, customer_email, shipping_address) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(order_number) DO NOTHING",
    ).bind(order.orderNumber, paymentId, squareEventId, amountCents, details.name, details.email, details.address).run();
  } catch (error) {
    if (/Insufficient inventory|Checkout cart missing/i.test(getErrorMessage(error))) {
      await env.DB.prepare("UPDATE orders SET payment_status = 'Payment Review', notes = ?2, square_payment_id = ?3 WHERE order_number = ?1 AND payment_status NOT IN ('Paid', 'Refunded', 'Partially Refunded')")
        .bind(order.orderNumber, "Payment completed in Square; settlement needs inventory/cart reconciliation. Do not fulfill until resolved.", paymentId).run();
    }
    throw error;
  }
  // Settlement updates D1 inventory; scheduled sync retries provider failures.
  await syncSquareInventory(env, { force: true, limit: 100 });
}

// The settlement trigger creates a durable job in the same transaction as payment
// and stock updates. Freeze its email once; the shared processor retries safely.
async function queueOrderEmails(env: Env) {
  const pending = await env.DB.prepare(`SELECT d.id, o.order_number AS orderNumber,
    o.customer_name AS name, o.customer_email AS email, o.shipping_address AS address,
    o.subtotal, o.shipping, o.tax, o.total, o.square_payment_id AS paymentId, s.cart_json AS cartJson
    FROM order_email_deliveries d JOIN orders o ON o.order_number = d.submission_id
    JOIN checkout_sessions s ON s.session_id = o.order_number
    WHERE d.message_json = '' ORDER BY o.created_at LIMIT 100`).all<{
      id: string; orderNumber: string; name: string; email: string; address: string;
      subtotal: number; shipping: number; tax: number; total: number; paymentId: string; cartJson: string;
    }>();
  for (const row of pending.results || []) {
    const recipient = env.ORDER_NOTIFICATION_EMAIL || env.MAIL_FROM_EMAIL;
    if (!isValidEmail(recipient)) throw new Error("Configure ORDER_NOTIFICATION_EMAIL before delivering paid-order notifications.");
    const items = JSON.parse(row.cartJson) as CartLineItem[];
    const details: string[][] = [
      ["Order", row.orderNumber], ["Payment", "Paid through Square · " + row.paymentId],
      ["Customer", row.name], ["Contact email", row.email], ["Ship to", row.address],
      ...items.map(item => ["Book", item.title + " — " + (item.format || item.sku) + " · Quantity: " + item.quantity + " · $" + item.lineTotal.toFixed(2)]),
      ["Subtotal", "$" + row.subtotal.toFixed(2)], ["Shipping", "$" + row.shipping.toFixed(2)],
      ["Sales tax", "$" + row.tax.toFixed(2)], ["Total paid", "$" + row.total.toFixed(2)],
    ];
    const message = { to: recipient, subject: "Paid JPP order " + row.orderNumber,
      text: details.map(([label, value]) => label + ": " + value).join("\n\n"),
      html: buildEmailHtml({ eyebrow: "PAID BOOK ORDER", heading: "New JPP order", intro: "Payment confirmed. Prepare this order for shipping.",
        details, buttonLabel: "Review orders", buttonUrl: new URL("/admin/#orders", firstUrlValue(env.SITE_URL)).toString(),
        siteUrl: firstUrlValue(env.SITE_URL), footer: "Verify the order in the admin workspace before fulfillment." }),
      replyTo: isValidEmail(row.email) ? row.email : recipient, fromName: "Jackrabbit Punkin Publishing LLC",
      fromEmail: env.MAIL_FROM_EMAIL, idempotencyKey: row.id };
    await env.DB.prepare("UPDATE order_email_deliveries SET message_json = ?2 WHERE id = ?1 AND message_json = ''")
      .bind(row.id, JSON.stringify(message)).run();
  }
}

async function recordPaidSponsorFromSquarePayment(
  env: Env,
  squareEventId: string,
  payment: Record<string, JsonValue>,
): Promise<void> {
  const squareOrderId = text(payment.order_id, 200);
  const squarePaymentId = text(payment.id, 200);
  if (!squareOrderId) return;

  let pending = await env.DB.prepare(
    "SELECT id AS id, sponsor_id AS sponsorId, status, amount_cents AS amountCents FROM sponsor_payments WHERE square_order_id = ?1",
  )
    .bind(squareOrderId)
    .first<{ id: string; sponsorId: string; status: string; amountCents: number }>();
  if (!pending) {
    const squareOrder = await retrieveSquareObject(env, "orders/" + encodeURIComponent(squareOrderId), "order");
    const reference = text(squareOrder.reference_id, 200);
    if (!/^SP-[A-F0-9-]{10}$/.test(reference)) return;
    pending = await env.DB.prepare("UPDATE sponsor_payments SET square_order_id = ?2 WHERE sponsor_id = ?1 AND square_order_id = '' AND status = 'pending' RETURNING id, sponsor_id AS sponsorId, status, amount_cents AS amountCents")
      .bind(reference, squareOrderId).first<{ id: string; sponsorId: string; status: string; amountCents: number }>();
  }
  if (!pending || ["refunded", "partially_refunded"].includes(pending.status)) return;

  const paymentTimestamp = text(payment.created_at, 80) || new Date().toISOString();
  if (pending.status === "paid") {
    await sendSponsorCertificateIfEligible(env, pending.sponsorId, paymentTimestamp);
    return;
  }

  const amountMoney = (payment.amount_money as Record<string, JsonValue> | undefined) || {};
  const amountCents = Number(amountMoney.amount || 0);

  if (!squarePaymentId || amountMoney.currency !== "USD" || !Number.isSafeInteger(amountCents) || amountCents !== pending.amountCents) {
    throw new Error("Square sponsorship amount does not match checkout.");
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE sponsor_payments SET square_payment_id = ?2, square_event_id = ?3, status = 'paid', updated_at = datetime('now') WHERE id = ?1 AND status = 'pending'")
      .bind(pending.id, squarePaymentId, squareEventId),
    env.DB.prepare("UPDATE sponsors SET recognition_status = 'Pending Review', paid_at = datetime('now'), updated_at = datetime('now') WHERE id = ?1 AND recognition_status = 'Awaiting Payment' AND EXISTS (SELECT 1 FROM sponsor_payments WHERE id = ?2 AND status = 'paid')")
      .bind(pending.sponsorId, pending.id),
  ]);

  await sendSponsorCertificateIfEligible(env, pending.sponsorId, paymentTimestamp);
}

async function recordRefundFromSquareEvent(env: Env, refund: Record<string, JsonValue>): Promise<void> {
  if (text(refund.status, 40) !== "COMPLETED") return;
  const refundId = text(refund.id, 200);
  const paymentId = text(refund.payment_id, 200);
  const amount = (refund.amount_money || {}) as Record<string, JsonValue>;
  const amountCents = Number(amount.amount || 0);
  if (!refundId || !paymentId || amount.currency !== "USD" || !Number.isSafeInteger(amountCents) || amountCents <= 0) throw new Error("Square refund payload is incomplete.");
  let known = await env.DB.prepare("SELECT order_number AS id FROM orders WHERE square_payment_id = ?1 UNION ALL SELECT id FROM sponsor_payments WHERE square_payment_id = ?1 LIMIT 1").bind(paymentId).first();
  if (!known) {
    // Refund notifications can arrive before their completed-payment notification.
    const payment = await retrieveSquareObject(env, "payments/" + encodeURIComponent(paymentId), "payment");
    if (text(payment.status, 40) === "COMPLETED") {
      await recordPaidOrderFromSquarePayment(env, "refund-reconcile:" + refundId, payment);
      await recordPaidSponsorFromSquarePayment(env, "refund-reconcile:" + refundId, payment);
    }
    known = await env.DB.prepare("SELECT order_number AS id FROM orders WHERE square_payment_id = ?1 UNION ALL SELECT id FROM sponsor_payments WHERE square_payment_id = ?1 LIMIT 1").bind(paymentId).first();
  }
  if (!known) return; // Square also emits events for transactions outside this site.
  await env.DB.prepare("INSERT INTO square_refunds (refund_id, payment_id, amount_cents) VALUES (?1, ?2, ?3) ON CONFLICT(refund_id) DO NOTHING").bind(refundId, paymentId, amountCents).run();
}

/**
 * Read-only status check used by the storefront's success page. The Square
 * webhook (handleSquareWebhook) is the sole source of truth for marking an
 * order paid and decrementing inventory; this endpoint never writes.
 */
async function handleConfirmCheckout(request: Request, env: Env): Promise<Response> {
  const payload = await parseBody(request);
  const orderNumber = text(payload.orderNumber || payload.sessionId, 200);
  if (!orderNumber) throw new HttpError(400, "An order number is required.");
  const order = await env.DB.prepare("SELECT payment_status AS paymentStatus FROM orders WHERE order_number = ?1")
    .bind(orderNumber)
    .first<{ paymentStatus: string }>();
  if (!order) return json(request, env, { ok: true, paid: false, pending: true });
  return json(request, env, { ok: true, paid: order.paymentStatus === "Paid", duplicate: order.paymentStatus === "Paid" });
}

async function handleAdminApi(
  request: Request,
  env: Env,
  _ctx: Parameters<AppHandler["fetch"]>[2],
  url: URL,
): Promise<Response> {
  const admin = await authorizeAdmin(request, env);
  const path = url.pathname.replace(/^\/api\/admin\/?/, "");

  if (request.method === "GET" && path === "me") {
    return json(request, env, { ok: true, viewer: await getAdminProfile(env, admin) });
  }
  if (request.method === "PUT" && path === "me") {
    const updated = await updateAdminProfile(env, admin, await parseBody(request));
    const response = json(request, env, { ok: true, viewer: updated });
    return issueAdminSessionCookie(response, env, updated, text(admin.token.sub, 200));
  }
  if (request.method === "POST" && path === "me/avatar") {
    return json(request, env, { ok: true, viewer: await uploadAdminAvatar(request, env, admin) });
  }

  if (request.method === "GET" && path === "bootstrap") {
    return json(request, env, { ok: true, ...(await buildAdminBootstrap(env, admin)) });
  }
  if (request.method === "GET" && path === "activity") {
    requireRole(admin, "developer");
    return json(request, env, {
      ok: true,
      activities: await listActivity(
        env,
        text(url.searchParams.get("filter"), 40).toLowerCase(),
        clampInt(url.searchParams.get("limit"), 1, 200, 50),
      ),
    });
  }
  if (request.method === "POST" && path === "mail/sync") {
    requireRole(admin, "manager");
    return json(request, env, { ok: true, ...(await syncNamecheapInbox(env)) });
  }
  if (request.method === "GET" && path === "mail/items") {
    return json(request, env, { ok: true, ...(await listMailboxItems(env, admin, url.searchParams)) });
  }
  if (request.method === "GET" && path === "mail/failed") {
    return json(request, env, { ok: true, ...(await listStandaloneMailboxEmail(env, admin, url.searchParams)) });
  }
  if (request.method === "GET" && path === "mail/sent") {
    return json(request, env, { ok: true, ...(await listStandaloneMailboxEmail(env, admin, url.searchParams, true)) });
  }
  if (request.method === "GET" && path === "mail/item") {
    const itemKey = text(url.searchParams.get("key"), 240);
    return json(request, env, { ok: true, item: await getMailboxItem(env, admin, itemKey) });
  }
  if (request.method === "PATCH" && path === "mail/item/state") {
    requireRole(admin, "manager");
    return json(request, env, { ok: true, ...(await updateMailboxState(env, admin, await parseBody(request))) });
  }
  if (request.method === "GET" && path === "mail/item/draft") {
    const itemKey = await resolveMailboxDraftKey(env, url.searchParams.get("key"), admin.email);
    const draft = await env.DB.prepare("SELECT body, updated_at AS updatedAt FROM mailbox_drafts WHERE admin_email = ?1 AND item_key = ?2")
      .bind(admin.email, itemKey).first<Record<string, unknown>>();
    return json(request, env, { ok: true, draft: draft ? { body: text(draft.body, 20000), updatedAt: draft.updatedAt } : null });
  }
  if (request.method === "PUT" && path === "mail/item/draft") {
    requireRole(admin, "manager");
    const body = await parseBody(request);
    const itemKey = await resolveMailboxDraftKey(env, body.itemKey, admin.email);
    const draftBody = typeof body.body === "string" ? body.body.slice(0, 20000) : "";
    await env.DB.prepare(
      "INSERT INTO mailbox_drafts (admin_email, item_key, body, updated_at) VALUES (?1, ?2, ?3, datetime('now')) ON CONFLICT(admin_email, item_key) DO UPDATE SET body = excluded.body, updated_at = datetime('now')",
    ).bind(admin.email, itemKey, draftBody).run();
    return json(request, env, { ok: true, saved: true });
  }
  if (request.method === "DELETE" && path === "mail/item/draft") {
    requireRole(admin, "manager");
    const itemKey = await resolveMailboxDraftKey(env, url.searchParams.get("key"), admin.email);
    await env.DB.prepare("DELETE FROM mailbox_drafts WHERE admin_email = ?1 AND item_key = ?2").bind(admin.email, itemKey).run();
    return json(request, env, { ok: true, deleted: true });
  }
  if (request.method === "POST" && path === "mail/send") {
    requireRole(admin, "manager");
    return await sendMailboxEmail(request, env, admin, await parseBody(request));
  }
  if (request.method === "GET" && path === "submissions/items") {
    return json(request, env, { ok: true, ...(await listSubmissionRecords(env, admin, url.searchParams)) });
  }
  if (request.method === "GET" && path === "submissions/item") {
    return json(request, env, { ok: true, item: await getSubmissionRecord(env, admin, url.searchParams.get("key")) });
  }
  if (request.method === "PATCH" && path === "submissions/item/state") {
    requireRole(admin, "manager");
    const body = await parseBody(request);
    const item = await getSubmissionRecord(env, admin, body.itemKey);
    return json(request, env, { ok: true, ...(await updateCorrespondenceState(env, admin, item.itemKey, body.action, "submission")) });
  }
  if (request.method === "GET" && path === "submissions") {
    return json(request, env, {
      ok: true,
      rows: await listSubmissions(env, text(url.searchParams.get("formType"), 40), clampInt(url.searchParams.get("limit"), 1, 200, 50)),
    });
  }
  if (request.method === "GET" && path === "books") {
    const [books, inventory] = await Promise.all([listAllStoreBooks(env), getInventorySummary(env)]);
    const notificationLists = await env.DB.prepare(`SELECT title, COUNT(DISTINCT lower(trim(email))) AS subscribers FROM form_submissions
      WHERE form_type = 'bookNotification' AND consent = 1 AND status != 'Unsubscribed'
        AND NOT EXISTS (SELECT 1 FROM newsletter_subscribers ns WHERE lower(ns.email) = lower(trim(form_submissions.email)) AND ns.status = 'unsubscribed') GROUP BY title ORDER BY title`).all<{title: string; subscribers: number}>();
    const notifications = await env.DB.prepare(`SELECT b.title, d.status, COUNT(*) AS count, MAX(d.last_error) AS lastError
      FROM book_notification_email_deliveries d JOIN books b ON b.id = d.book_id GROUP BY b.title,d.status ORDER BY b.title,d.status`).all();
    const syncByBook = new Map(inventory.map((row) => [row.bookId, row]));
    return json(request, env, { ok: true, books: books.map((book) => ({ ...book, squareInventory: syncByBook.get(book.bookId) || null })), notificationLists: notificationLists.results || [], notifications: notifications.results || [] });
  }
  if (request.method === "POST" && path === "books") {
    requireRole(admin, "manager");
    let book = await saveBook(env, admin, await parseBody(request));
    scheduleBookNotifications(env, _ctx);
    let squareCatalogSync: {
      configured: boolean;
      synced: boolean;
      created?: boolean;
      failed?: boolean;
      error?: string;
      itemId?: string;
      variationId?: string;
      message?: string;
    } = { configured: false, synced: false, message: "Square catalog access is not configured." };

    const squareToken = String(env.SQUARE_ACCESS_TOKEN || "").trim();
    if (squareToken && !squareToken.startsWith("replace-")) {
      try {
        const catalogSync = await upsertSquareBookCatalog(env, book);
        if (catalogSync.configured) {
          const duplicateLink = await env.DB.prepare(
            "SELECT id AS bookId FROM books WHERE square_catalog_variation_id = ?1 AND id != ?2 LIMIT 1",
          ).bind(catalogSync.variationId, book.bookId).first<{ bookId: string }>();
          if (duplicateLink) throw new HttpError(409, "This Square variation is already linked to another bookstore book.");
          await env.DB.prepare(
            "UPDATE books SET square_catalog_item_id = ?2, square_catalog_variation_id = ?3, updated_at = datetime('now') WHERE id = ?1",
          ).bind(book.bookId, catalogSync.itemId, catalogSync.variationId).run();
          const refreshedBook = await getStoreBookById(env, book.bookId);
          if (!refreshedBook) throw new Error("Book could not be reloaded after linking its Square catalog item.");
          book = refreshedBook;
          squareCatalogSync = {
            configured: true,
            synced: true,
            created: catalogSync.created,
            itemId: catalogSync.itemId,
            variationId: catalogSync.variationId,
            message: catalogSync.created ? "Square catalog item created and linked." : "Square catalog item updated and linked.",
          };
          await writeAuditLog(
            env,
            admin,
            "square_catalog_item_synced",
            "book",
            book.bookId,
            (catalogSync.created ? "Created" : "Updated") + " Square item " + catalogSync.itemId + " and variation " + catalogSync.variationId + ".",
          );
        }
      } catch (error) {
        squareCatalogSync = {
          configured: true,
          synced: false,
          failed: true,
          error: getErrorMessage(error).slice(0, 500),
          message: "Book saved locally, but Square catalog update failed. Save again to retry.",
        };
      }
    }
    const squareSync = await syncSquareInventory(env, { bookId: book.bookId, force: true, limit: 1 });
    return json(request, env, { ok: true, book, squareCatalogSync, squareSync });
  }
  if (request.method === "POST" && path === "inventory/adjust") {
    requireRole(admin, "manager");
    const book = await adjustInventory(env, admin, await parseBody(request));
    scheduleBookNotifications(env, _ctx);
    const squareSync = await syncSquareInventory(env, { bookId: book.bookId, force: true, limit: 1 });
    return json(request, env, { ok: true, book, squareSync });
  }
  if (request.method === "POST" && path === "inventory/sync-square") {
    requireRole(admin, "manager");
    const squareSync = await syncSquareInventory(env, { force: true, limit: 100 });
    await writeAuditLog(env, admin, "square_inventory_sync", "inventory", "all", "Square physical inventory counts synchronized from bookstore stock.");
    return json(request, env, { ok: squareSync.configured && squareSync.failed === 0, ...squareSync }, squareSync.configured ? 200 : 503);
  }
  if (request.method === "GET" && path === "inventory/square-catalog") {
    try {
      const catalog = await listSquareCatalog(env, text(url.searchParams.get("cursor"), 2000));
      return json(request, env, { ok: true, ...catalog });
    } catch (error) {
      throw new HttpError(502, "Square catalog could not be loaded: " + getErrorMessage(error).slice(0, 300));
    }
  }
  if (request.method === "POST" && path === "inventory/square-count") {
    requireRole(admin, "manager");
    const body = await parseBody(request);
    const variationId = text(body.variationId, 200);
    const quantity = Number(body.quantity);
    if (!variationId || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 1000000) {
      throw new HttpError(400, "Choose a Square variation and enter a whole-number count from 0 to 1,000,000.");
    }
    const linked = await env.DB.prepare("SELECT id AS bookId FROM books WHERE square_catalog_variation_id = ?1 ORDER BY id LIMIT 2")
      .bind(variationId).all<{ bookId: string }>();
    if ((linked.results || []).length > 1) throw new HttpError(409, "More than one bookstore book is linked to this Square variation. Resolve the duplicate mapping first.");
    const linkedBook = linked.results?.[0];
    if (linkedBook) {
      const book = await getStoreBookById(env, linkedBook.bookId);
      if (!book) throw new HttpError(404, "The linked bookstore book could not be found.");
      const nextStatus = book.status === "Published" || book.status === "Out of Stock"
        ? (quantity > 0 ? "Published" : "Out of Stock")
        : book.status;
      await env.DB.prepare("UPDATE books SET stock = ?2, status = ?3, updated_at = datetime('now') WHERE id = ?1")
        .bind(book.bookId, quantity, nextStatus).run();
      if (quantity !== book.stock) {
        await env.DB.prepare("INSERT INTO inventory_events (id, created_at, book_id, sku, title, change_qty, previous_qty, new_qty, reason, order_number, admin_email, notes) VALUES (?1, datetime('now'), ?2, ?3, ?4, ?5, ?6, ?7, 'Square catalog admin adjustment', '', ?8, ?9)")
          .bind(crypto.randomUUID(), book.bookId, book.sku, book.title, quantity - book.stock, book.stock, quantity, admin.email, text(body.notes, 1000)).run();
      }
      const squareSync = await syncSquareInventory(env, { bookId: book.bookId, force: true, limit: 1 });
      scheduleBookNotifications(env, _ctx);
      return json(request, env, { ok: true, linkedBook: true, quantity, squareSync });
    }
    try {
      await setSquareVariationCount(env, variationId, quantity);
      return json(request, env, { ok: true, linkedBook: false, quantity });
    } catch (error) {
      throw new HttpError(502, "Square inventory could not be updated: " + getErrorMessage(error).slice(0, 300));
    }
  }
  if (request.method === "GET" && path === "inventory/square-catalog") {
    try {
      const catalog = await listSquareCatalog(env, text(url.searchParams.get("cursor"), 2000));
      return json(request, env, { ok: true, ...catalog });
    } catch (error) {
      throw new HttpError(502, "Square catalog could not be loaded: " + getErrorMessage(error).slice(0, 300));
    }
  }
  if (request.method === "POST" && path === "inventory/square-count") {
    requireRole(admin, "manager");
    const body = await parseBody(request);
    const variationId = text(body.variationId, 200);
    const quantity = Number(body.quantity);
    if (!variationId || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 1000000) {
      throw new HttpError(400, "Choose a Square variation and enter a whole-number count from 0 to 1,000,000.");
    }
    const linked = await env.DB.prepare("SELECT id AS bookId FROM books WHERE square_catalog_variation_id = ?1 ORDER BY id LIMIT 2")
      .bind(variationId).all<{ bookId: string }>();
    if ((linked.results || []).length > 1) throw new HttpError(409, "More than one bookstore book is linked to this Square variation. Resolve the duplicate mapping first.");
    const linkedBook = linked.results?.[0];
    if (linkedBook) {
      const book = await getStoreBookById(env, linkedBook.bookId);
      if (!book) throw new HttpError(404, "The linked bookstore book could not be found.");
      const nextStatus = !book.preorder && book.status !== "Draft" && book.status !== "Archived"
        ? (quantity > 0 ? "Published" : "Out of Stock")
        : book.status;
      await env.DB.prepare("UPDATE books SET stock = ?2, status = ?3, updated_at = datetime('now') WHERE id = ?1")
        .bind(book.bookId, quantity, nextStatus).run();
      if (quantity !== book.stock) {
        await env.DB.prepare("INSERT INTO inventory_events (id, created_at, book_id, sku, title, change_qty, previous_qty, new_qty, reason, order_number, admin_email, notes) VALUES (?1, datetime('now'), ?2, ?3, ?4, ?5, ?6, ?7, 'Square catalog admin adjustment', '', ?8, ?9)")
          .bind(crypto.randomUUID(), book.bookId, book.sku, book.title, quantity - book.stock, book.stock, quantity, admin.email, text(body.notes, 1000)).run();
      }
      const squareSync = await syncSquareInventory(env, { bookId: book.bookId, force: true, limit: 1 });
      await writeAuditLog(env, admin, "square_inventory_count_adjusted", "book", book.bookId, "Set linked Square catalog stock to " + quantity + ".");
      scheduleBookNotifications(env, _ctx);
      return json(request, env, { ok: true, linkedBook: true, quantity, squareSync });
    }
    try {
      await setSquareVariationCount(env, variationId, quantity);
      await writeAuditLog(env, admin, "square_inventory_count_adjusted", "square_variation", variationId, "Set Square catalog physical count to " + quantity + ".");
      return json(request, env, { ok: true, linkedBook: false, quantity });
    } catch (error) {
      throw new HttpError(502, "Square inventory could not be updated: " + getErrorMessage(error).slice(0, 300));
    }
  }
  if (request.method === "GET" && path === "inventory") {
    return json(request, env, { ok: true, rows: await getInventorySummary(env) });
  }
  if (request.method === "GET" && path === "orders") {
    const limit = clampInt(url.searchParams.get("limit"), 1, 100, 100);
    const offset = clampInt(url.searchParams.get("offset"), 0, 1000000, 0);
    const orders = await listOrders(env, limit, offset);
    const total = await countQuery(env, "SELECT COUNT(*) AS count FROM orders");
    return json(request, env, { ok: true, orders, total, offset, hasMore: offset + orders.length < total });
  }
  if (request.method === "POST" && path.startsWith("orders/") && path.endsWith("/fulfillment")) {
    requireRole(admin, "manager");
    const orderNumber = decodeURIComponent(path.slice("orders/".length, -"/fulfillment".length));
    return json(request, env, { ok: true, order: await updateFulfillment(env, orderNumber, await parseBody(request)) });
  }
  if (request.method === "GET" && path === "newsletter/state") {
    return json(request, env, { ok: true, ...(await getNewsletterBuilderState(env, admin)) });
  }
  if (request.method === "POST" && path === "newsletter/campaigns") {
    requireRole(admin, "manager");
    const body = await parseBody(request);
    const campaign = await saveNewsletterCampaign(env, body);
    const status = text(body.status, 40).toLowerCase();
    await writeAuditLog(
      env,
      admin,
      status === "scheduled" ? "newsletter_scheduled" : "newsletter_saved",
      "newsletter_campaign",
      campaign.campaignId,
      status === "scheduled" ? "Newsletter scheduled: " + text(campaign.title || campaign.subject, 200) : "Newsletter saved: " + text(campaign.title || campaign.subject, 200),
    );
    return json(request, env, { ok: true, campaign });
  }
  if (request.method === "POST" && path === "newsletter/test") {
    requireRole(admin, "manager");
    const body = await parseBody(request);
    const campaign = await saveNewsletterCampaign(env, body);
    const email = text(body.testEmail, 320).toLowerCase();
    if (!isValidEmail(email)) throw new HttpError(400, "Enter a valid test email address.");
    const unsubscribeUrl = await getUnsubscribeUrl(env, email);
    await sendEmail(env, {
      to: email,
      subject: "[TEST] " + campaign.subject,
      text: buildNewsletterPlainText(campaign, unsubscribeUrl),
      html: buildNewsletterEmailHtml(env, campaign, unsubscribeUrl),
      replyTo: env.ADMIN_NOTIFICATION_EMAIL,
      fromName: campaign.fromName || "Jackrabbit Punkin Publishing LLC",
    });
    await writeAuditLog(env, admin, "newsletter_test_sent", "newsletter_campaign", campaign.campaignId, "Newsletter test sent to " + email + ".");
    return json(request, env, { ok: true, campaignId: campaign.campaignId, message: "Test email sent." });
  }
  if (request.method === "POST" && path === "newsletter/send") {
    requireRole(admin, "manager");
    const body = await parseBody(request);
    const campaign = await saveNewsletterCampaign(env, { ...body, status: "Draft" });
    await queueNewsletterCampaign(env, campaign);
    await writeAuditLog(env, admin, "newsletter_queued", "newsletter_campaign", campaign.campaignId, "Newsletter queued: " + text(campaign.title || campaign.subject, 200));
    return json(request, env, { ok: true, campaignId: campaign.campaignId, message: "Newsletter queued. Delivery progress will update as the Worker processes it." });
  }
  if (request.method === "POST" && path.startsWith("newsletter/campaigns/") && path.endsWith("/cancel")) {
    requireRole(admin, "manager");
    const campaignId = decodeURIComponent(path.slice("newsletter/campaigns/".length, -"/cancel".length));
    const campaign = await env.DB.prepare("SELECT campaign_id AS campaignId, title, subject, status FROM newsletter_campaigns WHERE campaign_id = ?1")
      .bind(campaignId)
      .first<{ campaignId: string; title: string; subject: string; status: string }>();
    if (!campaign) throw new HttpError(404, "Newsletter campaign not found.");
    const cancelled = await env.DB.prepare("UPDATE newsletter_campaigns SET status = 'Cancelled', scheduled_at = '', updated_at = datetime('now') WHERE campaign_id = ?1 AND status IN ('Draft', 'Scheduled', 'Queued') AND send_lock_id = '' RETURNING campaign_id")
      .bind(campaignId)
      .first();
    if (!cancelled) throw new HttpError(409, "Only an unsent draft, schedule or queue can be cancelled.");
    await writeAuditLog(env, admin, "newsletter_cancelled", "newsletter_campaign", campaignId, "Newsletter schedule cancelled: " + text(campaign.title || campaign.subject, 200) + ".");
    return json(request, env, { ok: true, campaignId, message: "Schedule cancelled." });
  }
  if (request.method === "GET" && path === "newsletter/subscribers") {
    const rows = await env.DB.prepare(
      "SELECT email, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, consent, status, source, notes FROM newsletter_subscribers ORDER BY last_seen_at DESC LIMIT 500",
    ).all();
    return json(request, env, { ok: true, subscribers: rows.results || [] });
  }
  if (request.method === "GET" && path === "sponsors") {
    return json(request, env, {
      ok: true,
      ...(await listAdminSponsors(env, {
        status: text(url.searchParams.get("status"), 60),
        package: text(url.searchParams.get("package"), 60),
        messageStatus: text(url.searchParams.get("messageStatus"), 40),
        page: clampInt(url.searchParams.get("page"), 1, 10000, 1),
        pageSize: clampInt(url.searchParams.get("pageSize"), 1, 100, 25),
      })),
    });
  }
  if (request.method === "GET" && path.startsWith("sponsors/")) {
    const sponsorId = decodeURIComponent(path.slice("sponsors/".length));
    const sponsor = await getSponsorById(env, sponsorId);
    if (!sponsor) throw new HttpError(404, "Sponsor not found.");
    return json(request, env, { ok: true, sponsor });
  }
  if (request.method === "POST" && path === "sponsors") {
    requireRole(admin, "manager");
    return json(request, env, { ok: true, sponsor: await saveAdminSponsor(env, admin, await parseBody(request)) });
  }
  if (request.method === "POST" && path.startsWith("sponsors/") && path.endsWith("/message-review")) {
    requireRole(admin, "manager");
    const sponsorId = decodeURIComponent(path.slice("sponsors/".length, -"/message-review".length));
    const body = await parseBody(request);
    const status = text(body.status, 40);
    if (!["Pending Review", "Approved", "Revision Requested"].includes(status)) {
      throw new HttpError(400, "Choose Pending Review, Approved, or Revision Requested.");
    }
    const sponsor = await getSponsorById(env, sponsorId);
    if (!sponsor) throw new HttpError(404, "Sponsor not found.");
    if (!sponsor.sponsorMessage || !sponsor.sponsorMessageAcknowledged) {
      throw new HttpError(400, "This sponsor has no acknowledged message to review.");
    }
    await env.DB.prepare("UPDATE sponsors SET sponsor_message_status = ?2, sponsor_message_reviewed_by = ?3, sponsor_message_reviewed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?1")
      .bind(sponsorId, status, admin.email).run();
    await writeAuditLog(env, admin, "sponsor.message_review", "sponsor", sponsorId, status);
    const updated = await getSponsorById(env, sponsorId);
    if (!updated) throw new Error("Sponsor message status could not be reloaded.");
    return json(request, env, { ok: true, sponsor: updated });
  }
  if (request.method === "POST" && path.startsWith("sponsors/") && path.endsWith("/publish")) {
    requireRole(admin, "manager");
    const sponsorId = decodeURIComponent(path.slice("sponsors/".length, -"/publish".length));
    return json(request, env, { ok: true, sponsor: await setSponsorRecognitionStatus(env, admin, sponsorId, "Published") });
  }
  if (request.method === "POST" && path.startsWith("sponsors/") && path.endsWith("/hide")) {
    requireRole(admin, "manager");
    const sponsorId = decodeURIComponent(path.slice("sponsors/".length, -"/hide".length));
    return json(request, env, { ok: true, sponsor: await setSponsorRecognitionStatus(env, admin, sponsorId, "Hidden") });
  }
  if (request.method === "POST" && path.startsWith("sponsors/") && path.endsWith("/image")) {
    requireRole(admin, "manager");
    const sponsorId = decodeURIComponent(path.slice("sponsors/".length, -"/image".length));
    return json(request, env, { ok: true, ...(await uploadSponsorLogo(request, env, sponsorId)) });
  }
  if (request.method === "DELETE" && path.startsWith("sponsors/") && path.endsWith("/image")) {
    requireRole(admin, "manager");
    const sponsorId = decodeURIComponent(path.slice("sponsors/".length, -"/image".length));
    await removeSponsorLogo(env, sponsorId);
    return json(request, env, { ok: true });
  }
  if (request.method === "DELETE" && path.startsWith("sponsors/")) {
    requireRole(admin, "manager");
    const sponsorId = decodeURIComponent(path.slice("sponsors/".length));
    await deleteSponsor(env, admin, sponsorId);
    return json(request, env, { ok: true });
  }
  if (request.method === "GET" && path === "authors") {
    return json(request, env, { ok: true, authors: await listAdminAuthors(env, text(url.searchParams.get("status"), 60)) });
  }
  if (request.method === "GET" && path.startsWith("authors/")) {
    const authorId = decodeURIComponent(path.slice("authors/".length));
    const author = await getAuthorById(env, authorId);
    if (!author) throw new HttpError(404, "Author not found.");
    return json(request, env, { ok: true, author });
  }
  if (request.method === "POST" && path === "authors") {
    requireRole(admin, "manager");
    return json(request, env, { ok: true, author: await saveAdminAuthor(env, admin, await parseBody(request)) });
  }
  if (request.method === "POST" && path.startsWith("authors/") && path.endsWith("/publish")) {
    requireRole(admin, "manager");
    const authorId = decodeURIComponent(path.slice("authors/".length, -"/publish".length));
    return json(request, env, { ok: true, author: await setAuthorStatus(env, admin, authorId, "Published") });
  }
  if (request.method === "POST" && path.startsWith("authors/") && path.endsWith("/hide")) {
    requireRole(admin, "manager");
    const authorId = decodeURIComponent(path.slice("authors/".length, -"/hide".length));
    return json(request, env, { ok: true, author: await setAuthorStatus(env, admin, authorId, "Draft") });
  }
  if (request.method === "POST" && path.startsWith("authors/") && path.endsWith("/portrait")) {
    requireRole(admin, "manager");
    const authorId = decodeURIComponent(path.slice("authors/".length, -"/portrait".length));
    return json(request, env, { ok: true, ...(await uploadAuthorPortrait(request, env, authorId)) });
  }
  if (request.method === "DELETE" && path.startsWith("authors/") && path.endsWith("/portrait")) {
    requireRole(admin, "manager");
    const authorId = decodeURIComponent(path.slice("authors/".length, -"/portrait".length));
    await removeAuthorPortrait(env, authorId);
    return json(request, env, { ok: true });
  }
  if (request.method === "DELETE" && path.startsWith("authors/")) {
    requireRole(admin, "manager");
    const authorId = decodeURIComponent(path.slice("authors/".length));
    await deleteAuthor(env, authorId);
    return json(request, env, { ok: true });
  }
  if (request.method === "GET" && path === "analytics/summary") {
    requireRole(admin, "developer");
    return json(request, env, {
      ok: true,
      ...(await getAnalyticsSummary(env, clampInt(url.searchParams.get("days"), 1, 90, 30))),
    });
  }
  if (request.method === "GET" && path === "resources/summary") {
    requireRole(admin, "manager");
    const registrations = await env.DB.prepare("SELECT email, first_name AS firstName, last_name AS lastName, organization, audience, selected_resource AS selectedResource, marketing_opt_in AS marketingOptIn, created_at AS createdAt FROM resource_registrations ORDER BY created_at DESC LIMIT 100").all<Record<string, unknown>>();
    const views = await env.DB.prepare("SELECT resource_slug AS slug, COUNT(*) AS count FROM resource_view_sessions WHERE viewed_at != '' GROUP BY resource_slug").all<Record<string, unknown>>();
    const downloads = await env.DB.prepare("SELECT resource_slug AS slug, COUNT(*) AS count FROM resource_downloads GROUP BY resource_slug").all<Record<string, unknown>>();
    const viewCounts = new Map((views.results || []).map((row) => [String(row.slug), Number(row.count)]));
    const downloadCounts = new Map((downloads.results || []).map((row) => [String(row.slug), Number(row.count)]));
    return json(request, env, {
      ok: true,
      totalRegistrations: await countQuery(env, "SELECT COUNT(*) AS count FROM resource_registrations"),
      totalViews: await countQuery(env, "SELECT COUNT(*) AS count FROM resource_view_sessions WHERE viewed_at != ''"),
      totalDownloads: await countQuery(env, "SELECT COUNT(*) AS count FROM resource_downloads"),
      guides: RESOURCE_CATALOG.map((resource) => ({ slug: resource.slug, title: resource.title, views: viewCounts.get(resource.slug) || 0, downloads: downloadCounts.get(resource.slug) || 0 })),
      registrations: registrations.results || [],
    });
  }
  if (request.method === "GET" && path === "resources/registrations.csv") {
    requireRole(admin, "manager");
    const columns = ["email", "first_name", "last_name", "organization", "audience", "selected_resource", "marketing_opt_in", "created_at"];
    const cell = (value: unknown) => {
      const plain = String(value ?? "");
      const safe = /^[=+\-@\t\r]/.test(plain) ? "'" + plain : plain;
      return '"' + safe.replace(/"/g, '""') + '"';
    };
    const lines = [columns.join(",")];
    let cursorDate = "9999-12-31";
    let cursorId = "";
    while (true) {
      const batch = await env.DB.prepare(
        "SELECT customer_id, email, first_name, last_name, organization, audience, selected_resource, marketing_opt_in, created_at FROM resource_registrations WHERE created_at < ?1 OR (created_at = ?1 AND customer_id < ?2) ORDER BY created_at DESC, customer_id DESC LIMIT 500",
      ).bind(cursorDate, cursorId).all<Record<string, unknown>>();
      const rows = batch.results || [];
      lines.push(...rows.map((record) => columns.map((column) => cell(record[column])).join(",")));
      if (rows.length < 500) break;
      const last = rows[rows.length - 1];
      cursorDate = String(last.created_at);
      cursorId = String(last.customer_id);
    }
    const csv = lines.join("\r\n") + "\r\n";
    return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="jpp-resource-registrations.csv"', "Cache-Control": "private, no-store" } });
  }
  if (request.method === "GET" && path === "admins") {
    requireRole(admin, "developer");
    return json(request, env, { ok: true, admins: await listAdmins(env) });
  }
  if (request.method === "POST" && path === "admins") {
    requireRole(admin, "owner");
    return json(request, env, { ok: true, invitation: await createAdminInvitation(env, admin, await parseBody(request)) });
  }
  if (request.method === "PUT" && path.startsWith("admins/")) {
    requireRole(admin, "owner");
    const email = decodeURIComponent(path.slice("admins/".length)).toLowerCase();
    const body = await parseBody(request);
    if (email === admin.email.toLowerCase() && text(body.role, 40) !== admin.role) throw new HttpError(400, "You cannot change your own role.");
    const role = text(body.role, 40) as AdminRole;
    if (!ADMIN_ROLE_ORDER.includes(role)) throw new HttpError(400, "Select a valid admin role.");
    const target = await env.DB.prepare("SELECT role FROM admins WHERE lower(email) = ?1").bind(email).first<{ role: string }>();
    if (!target) throw new HttpError(404, "Admin not found.");
    try {
      await env.DB.prepare("UPDATE admins SET role = ?1, full_name = ?2, display_name = ?2, updated_at = datetime('now') WHERE lower(email) = ?3")
        .bind(role, text(body.firstName, 100) + " " + text(body.lastName, 100), email).run();
    } catch (error) {
      if (getErrorMessage(error).includes("The last owner cannot be demoted")) throw new HttpError(409, "The last owner cannot be demoted.");
      throw error;
    }
    await writeAuditLog(env, admin, "admin_saved", "admin", email, "Admin access saved with role " + role + ".");
    return json(request, env, { ok: true });
  }
  if (request.method === "PUT" && path.startsWith("admin-invitations/")) {
    requireRole(admin, "owner");
    return json(request, env, { ok: true, invitation: await updateAdminInvitation(env, admin, decodeURIComponent(path.slice("admin-invitations/".length)), await parseBody(request)) });
  }
  if (request.method === "DELETE" && path.startsWith("admin-invitations/")) {
    requireRole(admin, "owner");
    const invitationId = decodeURIComponent(path.slice("admin-invitations/".length));
    const result = await env.DB.prepare("UPDATE admin_invitations SET status = 'Revoked', token_hash = '', updated_at = datetime('now') WHERE id = ?1 AND status = 'Pending'").bind(invitationId).run();
    if (!result.meta?.changes) throw new HttpError(404, "Pending invitation not found.");
    await writeAuditLog(env, admin, "admin_invitation_revoked", "admin_invitation", invitationId, "Pending admin invitation revoked.");
    return json(request, env, { ok: true });
  }
  if (request.method === "DELETE" && path.startsWith("admins/")) {
    requireRole(admin, "owner");
    const targetEmail = decodeURIComponent(path.slice("admins/".length)).toLowerCase();
    if (targetEmail === admin.email.toLowerCase()) throw new HttpError(400, "You cannot remove your own admin access.");
    const target = await env.DB.prepare("SELECT role FROM admins WHERE lower(email) = ?1").bind(targetEmail).first<{ role: string }>();
    if (!target) throw new HttpError(404, "Admin not found.");
    if (target.role === "owner") {
      const owners = await env.DB.prepare("SELECT COUNT(*) AS total FROM admins WHERE role = 'owner'").first<{ total: number }>();
      if (Number(owners?.total || 0) <= 1) throw new HttpError(409, "The last owner cannot be removed.");
    }
    try {
      await env.DB.prepare("DELETE FROM admins WHERE lower(email) = ?1").bind(targetEmail).run();
    } catch (error) {
      if (getErrorMessage(error).includes("The last owner cannot be removed")) throw new HttpError(409, "The last owner cannot be removed.");
      throw error;
    }
    await writeAuditLog(env, admin, "admin_removed", "admin", targetEmail, "Admin access removed.");
    return json(request, env, { ok: true });
  }
  if (request.method === "POST" && path.startsWith("books/") && path.endsWith("/image")) {
    requireRole(admin, "manager");
    const bookId = decodeURIComponent(path.slice("books/".length, -"/image".length));
    return json(request, env, { ok: true, ...(await uploadBookImage(request, env, bookId)) });
  }
  if (request.method === "DELETE" && path.startsWith("books/") && path.endsWith("/image")) {
    requireRole(admin, "manager");
    const bookId = decodeURIComponent(path.slice("books/".length, -"/image".length));
    await removeBookImage(env, bookId);
    return json(request, env, { ok: true });
  }
  if (request.method === "DELETE" && path.startsWith("books/")) {
    requireRole(admin, "manager");
    const bookId = decodeURIComponent(path.slice("books/".length));
    const result = await deleteBook(env, bookId);
    await writeAuditLog(env, admin, result.action === "archived" ? "book_archived" : "book_deleted", "book", bookId, result.message);
    return json(request, env, { ok: true, ...result });
  }
  return json(request, env, { ok: false, error: "Admin route not found." }, 404);
}

type MailboxSourceKey = { sourceType: "outbound" | "email"; id: string; itemKey: string };

function parseMailboxSourceKey(value: unknown): MailboxSourceKey {
  const itemKey = text(value, 240);
  const splitAt = itemKey.indexOf(":");
  const sourceType = itemKey.slice(0, splitAt);
  const id = itemKey.slice(splitAt + 1);
  if (splitAt < 1 || !id || !["outbound", "email"].includes(sourceType) || !/^[a-zA-Z0-9_-]{1,180}$/.test(id)) {
    throw new HttpError(400, "Choose a valid mailbox item.");
  }
  return { sourceType: sourceType as MailboxSourceKey["sourceType"], id, itemKey };
}

async function resolveMailboxDraftKey(env: Env, value: unknown, adminEmail: string): Promise<string> {
  const itemKey = text(value, 240);
  if (/^draft:[a-f0-9-]{36}$/i.test(itemKey)) return itemKey;
  return (await assertMailboxItemExists(env, itemKey, adminEmail)).itemKey;
}

async function assertMailboxItemExists(env: Env, value: unknown, adminEmail = ""): Promise<MailboxSourceKey> {
  const key = parseMailboxSourceKey(value);
  let row: Record<string, unknown> | null;
  if (key.sourceType === "email") row = await env.DB.prepare("SELECT uid AS id FROM mailbox_external_messages WHERE uid = ?1").bind(key.id).first();
  else row = await env.DB.prepare("SELECT id FROM mailbox_outbound WHERE id = ?1 AND admin_email = ?2").bind(key.id, adminEmail).first();
  if (!row) throw new HttpError(404, "Mailbox item not found.");
  return key;
}

// Mail sources are deliberately limited to messages received from the mail server
// and real outbound attempts. Business records never participate in these queries.
const mailboxSourceSql =
  "WITH source_items AS (" +
  " SELECT 'email' AS sourceType, 'email:' || e.uid AS itemKey, e.uid AS id, e.received_at AS createdAt, " +
  " e.from_name AS name, e.from_email AS email, e.subject, e.preview, e.body, 'Received' AS status, '' AS idempotencyKey, '' AS error, 'inbox' AS defaultFolder, 0 AS defaultRead " +
  " FROM mailbox_external_messages e UNION ALL " +
  " SELECT 'outbound', 'outbound:' || o.id, o.id, o.created_at, o.recipient, o.recipient, o.subject, " +
  " COALESCE(NULLIF(o.error, ''), substr(o.body, 1, 220)), o.body, o.status, o.idempotency_key, o.error, " +
  " CASE o.status WHEN 'Accepted' THEN 'sent' WHEN 'Failed' THEN 'failed' ELSE 'outbox' END, 1 " +
  " FROM mailbox_outbound o WHERE o.admin_email = ?1" +
  "), mailbox_items AS (" +
  " SELECT s.*, CASE WHEN m.folder IN ('archive', 'trash') THEN m.folder ELSE s.defaultFolder END AS folder, " +
  " COALESCE(m.is_read, s.defaultRead) AS isRead, COALESCE(m.starred, 0) AS starred " +
  " FROM source_items s LEFT JOIN mailbox_state m ON m.item_key = s.itemKey AND m.admin_email = ?1" +
  ")";

async function listMailboxItems(env: Env, admin: AuthenticatedAdmin, search: URLSearchParams) {
  const folder = text(search.get("folder"), 20).toLowerCase() || "inbox";
  const type = text(search.get("type"), 20).toLowerCase() || "all";
  const term = text(search.get("search"), 120).toLowerCase();
  const page = clampInt(search.get("page"), 1, 5000, 1);
  const pageSize = clampInt(search.get("pageSize"), 1, 50, 30);
  if (!["inbox", "sent", "failed", "outbox", "starred", "archive", "trash", "all"].includes(folder)) throw new HttpError(400, "Choose a valid mailbox folder.");
  // Accept the previous email/all filters for bookmarked clients, but never
  // expose purchases or form records through the mailbox API.
  if (!["all", "email"].includes(type)) throw new HttpError(400, "The mailbox contains email messages only.");
  const filters: string[] = [];
  const bindings: unknown[] = [admin.email];
  const bind = (value: unknown) => { bindings.push(value); return "?" + bindings.length; };
  if (folder === "starred") filters.push("starred = 1 AND folder != 'trash'");
  else if (folder !== "all") filters.push("folder = " + bind(folder));
  if (term) {
    const pattern = bind("%" + term + "%");
    filters.push("(lower(name) LIKE " + pattern + " OR lower(email) LIKE " + pattern + " OR lower(subject) LIKE " + pattern + " OR lower(preview) LIKE " + pattern + " OR lower(body) LIKE " + pattern + ")");
  }
  const whereSql = filters.length ? " WHERE " + filters.join(" AND ") : "";
  const countRow = await env.DB.prepare(mailboxSourceSql + " SELECT COUNT(*) AS count FROM mailbox_items" + whereSql).bind(...bindings).first<{ count: number }>();
  const limitBind = bind(pageSize);
  const offsetBind = bind((page - 1) * pageSize);
  const pageRows = await env.DB.prepare(
    mailboxSourceSql + " SELECT sourceType, itemKey, id, createdAt, name, email, subject, substr(preview, 1, 220) AS preview, substr(body, 1, 6000) AS body, status, idempotencyKey, error, folder, isRead, starred FROM mailbox_items" + whereSql + " ORDER BY datetime(createdAt) DESC, itemKey DESC LIMIT " + limitBind + " OFFSET " + offsetBind,
  ).bind(...bindings).all<Record<string, unknown>>();
  const counts = await env.DB.prepare(
    mailboxSourceSql + " SELECT SUM(CASE WHEN folder = 'inbox' AND isRead = 0 THEN 1 ELSE 0 END) AS unread, " +
    ["inbox", "sent", "failed", "outbox", "archive", "trash"].map((name) => "SUM(CASE WHEN folder = '" + name + "' THEN 1 ELSE 0 END) AS " + name).join(", ") + " FROM mailbox_items",
  ).bind(admin.email).first<Record<string, unknown>>();
  return {
    items: (pageRows.results || []).map((row) => {
      const body = row.sourceType === "email" ? cleanLegacyEmailText(text(row.body, 6000)) : text(row.body, 6000);
      return { ...row, body: body.slice(0, 1200), preview: row.error ? text(row.error, 220) : body.replace(/\s+/g, " ").slice(0, 220), isRead: Number(row.isRead) === 1, starred: Number(row.starred) === 1 };
    }),
    page, pageSize, total: Number(countRow?.count || 0),
    counts: Object.fromEntries(["inbox", "unread", "sent", "failed", "outbox", "archive", "trash"].map((name) => [name, Number(counts?.[name] || 0)])),
  };
}

// Preserve the existing sent/failed routes, including replies linked to legacy
// business records: the outbound message itself is real mail.
async function listStandaloneMailboxEmail(env: Env, admin: AuthenticatedAdmin, search: URLSearchParams, sent = false) {
  const params = new URLSearchParams(search);
  params.set("folder", sent ? "sent" : "failed");
  return listMailboxItems(env, admin, params);
}

async function getMailboxItem(env: Env, admin: AuthenticatedAdmin, value: unknown) {
  const key = await assertMailboxItemExists(env, value, admin.email);
  let item: Record<string, unknown> | null = null;
  if (key.sourceType === "email") {
    const found = await env.DB.prepare(
      "SELECT uid AS id, message_id AS messageId, from_name AS name, from_email AS email, to_email AS toEmail, subject, body, body_html AS bodyHtml, preview, received_at AS createdAt FROM mailbox_external_messages WHERE uid = ?1",
    ).bind(key.id).first<Record<string, unknown>>();
    if (found) item = { ...found, body: cleanLegacyEmailText(text(found.body, 60000)), itemKey: key.itemKey, sourceType: "email", status: "Received", formTypeLabel: "Email message" };
  } else {
    const found = await env.DB.prepare(
      "SELECT id, recipient, subject, body, status, idempotency_key AS idempotencyKey, created_at AS createdAt, error FROM mailbox_outbound WHERE id = ?1 AND admin_email = ?2",
    ).bind(key.id, admin.email).first<Record<string, unknown>>();
    if (found) item = {
      itemKey: key.itemKey, sourceType: "outbound", id: key.id, name: found.recipient, email: found.recipient,
      recipient: found.recipient, subject: found.subject, body: found.body, status: found.status,
      idempotencyKey: found.idempotencyKey, createdAt: found.createdAt, error: found.error,
    };
  }
  if (!item) throw new HttpError(404, "Mailbox item not found.");
  const savedState = await env.DB.prepare("SELECT folder, is_read AS isRead, starred FROM mailbox_state WHERE admin_email = ?1 AND item_key = ?2")
    .bind(admin.email, key.itemKey).first<Record<string, unknown>>();
  const draft = await env.DB.prepare("SELECT body, updated_at AS updatedAt FROM mailbox_drafts WHERE admin_email = ?1 AND item_key = ?2")
    .bind(admin.email, key.itemKey).first<Record<string, unknown>>();
  const outboundRows = key.sourceType === "outbound"
    ? [{ recipient: item.email, subject: item.subject, body: item.body, status: item.status, idempotencyKey: item.idempotencyKey, createdAt: item.createdAt, error: item.error }]
    : (await env.DB.prepare(
      "SELECT recipient, subject, body, status, idempotency_key AS idempotencyKey, created_at AS createdAt, error FROM mailbox_outbound WHERE admin_email = ?1 AND item_key = ?2 ORDER BY datetime(created_at) ASC LIMIT 50",
    ).bind(admin.email, key.itemKey).all<Record<string, unknown>>()).results || [];
  return {
    ...item,
    folder: savedState?.folder === "archive" || savedState?.folder === "trash" ? savedState.folder : key.sourceType === "email" ? "inbox" : item.status === "Accepted" ? "sent" : item.status === "Failed" ? "failed" : "outbox",
    isRead: Number(savedState?.isRead ?? (key.sourceType === "outbound" ? 1 : 0)) === 1,
    starred: Number(savedState?.starred || 0) === 1,
    draft: draft ? { body: text(draft.body, 20000), updatedAt: draft.updatedAt } : null,
    outbound: outboundRows,
  };
}

async function updateMailboxState(env: Env, admin: AuthenticatedAdmin, body: Record<string, string>) {
  const key = await assertMailboxItemExists(env, body.itemKey, admin.email);
  return updateCorrespondenceState(env, admin, key.itemKey, body.action, "mailbox");
}

async function updateCorrespondenceState(env: Env, admin: AuthenticatedAdmin, itemKey: string, requestedAction: unknown, scope: "mailbox" | "submission") {
  const current = await env.DB.prepare("SELECT folder, is_read AS isRead, starred FROM mailbox_state WHERE admin_email = ?1 AND item_key = ?2")
    .bind(admin.email, itemKey).first<Record<string, unknown>>();
  let folder = text(current?.folder, 20) || "inbox";
  let isRead = Number(current?.isRead ?? (itemKey.startsWith("outbound:") ? 1 : 0)) === 1;
  let starred = Number(current?.starred || 0) === 1;
  const action = text(requestedAction, 20).toLowerCase();
  if (action === "archive") folder = "archive";
  else if (action === "trash") folder = "trash";
  else if (action === "restore") folder = "inbox";
  else if (action === "read") isRead = true;
  else if (action === "unread") isRead = false;
  else if (action === "star") starred = true;
  else if (action === "unstar") starred = false;
  else throw new HttpError(400, "Choose a valid mailbox action.");
  await env.DB.prepare(
    "INSERT INTO mailbox_state (admin_email, item_key, folder, is_read, starred, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, datetime('now')) " +
    "ON CONFLICT(admin_email, item_key) DO UPDATE SET folder = excluded.folder, is_read = excluded.is_read, starred = excluded.starred, updated_at = datetime('now')",
  ).bind(admin.email, itemKey, folder, isRead ? 1 : 0, starred ? 1 : 0).run();
  if (action !== "read" && action !== "unread") await writeAuditLog(env, admin, scope + "_" + action, scope === "mailbox" ? "mail_item" : "submission", itemKey, "View state changed to " + folder + ".");
  return { itemKey, folder, isRead, starred };
}

async function sendMailboxEmail(request: Request, env: Env, admin: AuthenticatedAdmin, body: Record<string, string>) {
  const to = text(body.to, 320).toLowerCase();
  const subject = text(body.subject, 240);
  const content = typeof body.body === "string" ? body.body.slice(0, 20000) : "";
  const requestedItemKey = text(body.itemKey, 240);
  const draftKey = /^draft:[a-f0-9-]{36}$/i.test(requestedItemKey) ? requestedItemKey : "";
  const itemKey = draftKey ? "" : requestedItemKey ? (await assertMailboxItemExists(env, requestedItemKey, admin.email)).itemKey : "";
  const idempotencyKey = text(body.idempotencyKey, 120);
  if (!isValidEmail(to)) throw new HttpError(400, "Enter a valid recipient email address.");
  if (!subject || !content.trim()) throw new HttpError(400, "Subject and message are required.");
  if (!/^[a-zA-Z0-9_-]{8,120}$/.test(idempotencyKey)) throw new HttpError(400, "A valid send idempotency key is required.");
  const prior = await env.DB.prepare(
    "SELECT id, status, error, recipient, subject, body, created_at AS createdAt FROM mailbox_outbound WHERE idempotency_key = ?1 AND admin_email = ?2",
  ).bind(idempotencyKey, admin.email).first<Record<string, unknown>>();
  if (prior && (prior.recipient !== to || prior.subject !== subject || prior.body !== content)) {
    throw new HttpError(409, "This send key belongs to different message content. Start a new message.");
  }
  if (prior && ["Accepted", "Sending"].includes(text(prior.status, 40))) {
    if (draftKey && text(prior.status, 40) === "Accepted") await env.DB.prepare("DELETE FROM mailbox_drafts WHERE admin_email = ?1 AND item_key = ?2").bind(admin.email, draftKey).run();
    return json(request, env, { ok: true, status: prior.status, message: prior.status === "Accepted" ? "Accepted by email service." : "This message is already being processed." });
  }
  const outboundId = text(prior?.id, 120) || "MAIL-" + crypto.randomUUID();
  if (prior) {
    if (Date.now() - Date.parse(String(prior.createdAt) + 'Z') >= 23 * 3600000) {
      throw new HttpError(409, "The retry window has expired. Verify delivery with the provider before composing another message.");
    }
    const claimed = await env.DB.prepare("UPDATE mailbox_outbound SET status = 'Sending', error = '', updated_at = datetime('now') WHERE id = ?1 AND status = 'Failed' RETURNING id")
      .bind(outboundId).first();
    if (!claimed) return json(request, env, { ok: true, status: "Sending", message: "This message is already being processed." });
  } else {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO mailbox_outbound (id, item_key, recipient, subject, body, admin_email, status, idempotency_key, created_at, updated_at, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'Sending', ?7, datetime('now'), datetime('now'), '')",
    ).bind(outboundId, itemKey, to, subject, content, admin.email, idempotencyKey).run();
    const record = await env.DB.prepare("SELECT id, status FROM mailbox_outbound WHERE idempotency_key = ?1 AND admin_email = ?2")
      .bind(idempotencyKey, admin.email).first<Record<string, unknown>>();
    if (text(record?.status, 40) !== "Sending") {
      return json(request, env, { ok: true, status: text(record?.status, 40), message: "This message is already being processed." });
    }
    if (text(record?.id, 120) !== outboundId) return json(request, env, { ok: true, status: "Sending", message: "This message is already being processed." });
  }
  let providerAccepted = false;
  try {
    const siteUrl = firstUrlValue(env.SITE_URL);
    const outgoingHtml = buildEmailHtml({
        eyebrow: "JACKRABBIT PUNKIN PUBLISHING",
        heading: subject,
        intro: "A message from the Jackrabbit Punkin Publishing team.",
        paragraphs: [content],
        buttonLabel: "Visit our website",
        buttonUrl: siteUrl,
        siteUrl,
        footer: "This message was sent by Jackrabbit Punkin Publishing LLC.",
      });
    if (env.NAMECHEAP_EMAIL_ADDRESS && env.NAMECHEAP_EMAIL_PASSWORD) {
      await sendNamecheapEmail(env, {
        to, subject, text: content, html: outgoingHtml,
        replyTo: env.NAMECHEAP_EMAIL_ADDRESS,
        fromName: "Jackrabbit Punkin Publishing LLC",
        idempotencyKey,
      });
    } else {
      await sendEmail(env, {
        to, subject, text: content, html: outgoingHtml,
        replyTo: env.ADMIN_NOTIFICATION_EMAIL,
        fromName: "Jackrabbit Punkin Publishing LLC",
        idempotencyKey,
      });
    }
    providerAccepted = true;
    await env.DB.prepare("UPDATE mailbox_outbound SET status = 'Accepted', error = '', updated_at = datetime('now') WHERE id = ?1")
      .bind(outboundId).run();
    if (itemKey || draftKey) await env.DB.prepare("DELETE FROM mailbox_drafts WHERE admin_email = ?1 AND item_key = ?2").bind(admin.email, draftKey || itemKey).run();
    await writeAuditLog(env, admin, "mail_sent", "mail_item", itemKey || outboundId, "Email accepted by provider for " + to + ".");
    return json(request, env, { ok: true, status: "Accepted", message: "Accepted by email service." });
  } catch (error) {
    if (providerAccepted || error instanceof MailDeliveryUncertainError) {
      const message = "Delivery confirmation needs review. Check the sent mailbox/provider before sending again.";
      await env.DB.prepare("UPDATE mailbox_outbound SET error = ?2, updated_at = datetime('now') WHERE id = ?1 AND status = 'Sending'").bind(outboundId, message).run();
      return json(request, env, { ok: true, status: "Sending", message, outboundId });
    }
    const detail = getErrorMessage(error).slice(0, 2000);
    await env.DB.prepare("UPDATE mailbox_outbound SET status = 'Failed', error = ?2, updated_at = datetime('now') WHERE id = ?1")
      .bind(outboundId, detail).run();
    return json(request, env, { ok: false, error: detail, status: "Failed", outboundId }, 502);
  }
}

async function getAdminProfile(env: Env, admin: AuthenticatedAdmin): Promise<AuthenticatedAdmin> {
  const row = await env.DB.prepare(
    "SELECT email, role, display_name AS displayName, full_name AS name, avatar_key AS avatarKey, avatar_url AS avatarUrl FROM admins WHERE lower(email) = ?1",
  ).bind(admin.email).first<Record<string, unknown>>();
  if (!row) throw new HttpError(404, "Admin profile not found.");
  return {
    email: text(row.email, 320).toLowerCase(),
    role: text(row.role, 40) as AdminRole,
    displayName: text(row.displayName, 200),
    name: text(row.name, 200) || text(row.displayName, 200),
    avatarKey: text(row.avatarKey, 300),
    avatarUrl: text(row.avatarUrl, 1000),
    token: admin.token,
  };
}

async function updateAdminProfile(
  env: Env,
  admin: AuthenticatedAdmin,
  body: Record<string, string>,
): Promise<AuthenticatedAdmin> {
  const current = await getAdminProfile(env, admin);
  const email = text(body.email, 320).toLowerCase() || current.email;
  if (!isValidEmail(email)) throw new HttpError(400, "Enter a valid email address.");
  if (email !== current.email) {
    throw new HttpError(400, "Your sign-in email cannot be changed here. Ask an owner to add the new address as an admin.");
  }
  const displayName = typeof body.displayName === "string" ? text(body.displayName, 200) : current.displayName;
  const name = typeof body.name === "string" ? text(body.name, 200) : current.name;
  await env.DB.prepare(
    "UPDATE admins SET email = ?1, display_name = ?2, full_name = ?3, updated_at = datetime('now') WHERE lower(email) = ?4",
  ).bind(email, displayName, name, current.email).run();
  return getAdminProfile(env, { ...current, email });
}

async function uploadAdminAvatar(request: Request, env: Env, admin: AuthenticatedAdmin): Promise<AuthenticatedAdmin> {
  if (!env.BOOK_ASSETS) throw new HttpError(503, "Image storage is not configured.");
  const formData = await request.formData();
  const file = formData.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "Choose an image file.");
  const mimeType = file.type.toLowerCase();
  if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType)) {
    throw new HttpError(400, "Use a PNG, JPG, JPEG, or WebP image.");
  }
  if (file.size > 2 * 1024 * 1024) throw new HttpError(400, "Avatar must be 2 MB or smaller.");
  const extension = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  const avatarKey = `admin-avatars/${crypto.randomUUID()}.${extension}`;
  await env.BOOK_ASSETS.put(avatarKey, await file.arrayBuffer(), { httpMetadata: { contentType: mimeType } });
  const current = await getAdminProfile(env, admin);
  if (current.avatarKey) await env.BOOK_ASSETS.delete(current.avatarKey);
  const avatarUrl = firstUrlValue(env.PUBLIC_API_URL).replace(/\/$/, "") + "/media/admin-avatars/" + encodeURIComponent(avatarKey);
  await env.DB.prepare("UPDATE admins SET avatar_key = ?1, avatar_url = ?2, updated_at = datetime('now') WHERE lower(email) = ?3")
    .bind(avatarKey, avatarUrl, current.email).run();
  return getAdminProfile(env, current);
}

async function serveAdminAvatar(request: Request, url: URL, env: Env): Promise<Response> {
  await authorizeAdmin(request, env);
  if (!env.BOOK_ASSETS) return new Response("Not found", { status: 404 });
  const key = decodeURIComponent(url.pathname.slice("/media/admin-avatars/".length));
  if (!key.startsWith("admin-avatars/")) return new Response("Not found", { status: 404 });
  const object = await env.BOOK_ASSETS.get(key);
  if (!object || !object.body) return new Response("Not found", { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("Cache-Control", "private, max-age=3600");
  return new Response(object.body, { headers });
}

async function authorizeAdmin(request: Request, env: Env): Promise<AuthenticatedAdmin> {
  // Access remains the default whenever it is configured. The isolated sandbox
  // can opt into the Google session flow used by its login page.
  if (adminAuthMode(env) === "access") {
    if (!hasCloudflareAccessConfig(env)) throw new HttpError(503, "Cloudflare Access configuration is incomplete.");
    // Access only injects its assertion on paths covered by the edge application.
    // Uncovered session/API paths can still validate the application cookie with
    // the same signature, issuer, audience and expiration checks. Never trust email headers.
    const accessJwt = request.headers.get("Cf-Access-Jwt-Assertion") || readCookie(request, "CF_Authorization");
    if (!accessJwt) {
      throw new HttpError(401, "Cloudflare Access did not present a verified identity for this request.");
    }
    const identity = await verifyCloudflareAccessJwt(accessJwt, env);
    return resolveDatabaseAdminIdentity(env, {
      email: identity.email,
      role: "manager",
      displayName: identity.email,
      name: identity.email,
      avatarUrl: "",
      token: { provider: "cloudflare-access", sub: identity.sub },
    });
  }
  return resolveDatabaseAdminIdentity(env, await requireAdminSession(request, env));
}

async function ensureBootstrapAdmins(env: Env) {
  if (await env.DB.prepare("SELECT id FROM admin_bootstrap_state WHERE id = 1").first()) return;
  const owners = splitEmails(env.ADMIN_BOOTSTRAP_EMAILS);
  const developers = splitEmails(env.ADMIN_DEVELOPER_EMAILS || "").filter(email => !owners.includes(email));
  if (!owners.length) throw new HttpError(503, "At least one bootstrap owner is required.");
  let names: Record<string, string> = {};
  if (env.ADMIN_BOOTSTRAP_NAMES) {
    try { names = JSON.parse(env.ADMIN_BOOTSTRAP_NAMES); }
    catch { throw new HttpError(503, "Admin names configuration is invalid."); }
    if (!names || typeof names !== "object" || Array.isArray(names)) throw new HttpError(503, "Admin names configuration is invalid.");
  }
  // Every insert checks the marker inside the same transaction. Overlapping
  // initial logins cannot reseed after another request completes bootstrap.
  const statements = [...owners.map(email => ({email, role: "owner"})), ...developers.map(email => ({email, role: "developer"}))].map(({email, role}) => {
    const name = typeof names[email] === "string" ? text(names[email], 200) : "";
    return env.DB.prepare(`INSERT INTO admins (email, role, display_name, full_name, created_at, updated_at)
      SELECT ?1, ?2, ?3, ?3, datetime('now'), datetime('now')
      WHERE NOT EXISTS (SELECT 1 FROM admin_bootstrap_state WHERE id = 1)
      ON CONFLICT(email) DO NOTHING`).bind(email, role, name);
  });
  statements.push(env.DB.prepare("INSERT INTO admin_bootstrap_state (id) VALUES (1) ON CONFLICT(id) DO NOTHING"));
  await env.DB.batch(statements);
}

function requireRole(admin: AuthenticatedAdmin, required: AdminRole) {
  if (ADMIN_ROLE_ORDER.indexOf(admin.role) < ADMIN_ROLE_ORDER.indexOf(required)) {
    throw new HttpError(403, "This account does not have permission for that action.");
  }
}

async function buildAdminBootstrap(env: Env, admin: AuthenticatedAdmin) {
  const submissions = await countQuery(env, "SELECT COUNT(*) AS count FROM form_submissions");
  const subscribers = await countQuery(env, "SELECT COUNT(*) AS count FROM newsletter_subscribers WHERE status = 'active' AND consent = 1");
  const orders = await countQuery(env, "SELECT COUNT(*) AS count FROM orders");
  const books = await countQuery(env, "SELECT COUNT(*) AS count FROM books");
  const campaigns = await countQuery(env, "SELECT COUNT(*) AS count FROM newsletter_campaigns");
  const lowStock = await countQuery(env, "SELECT COUNT(*) AS count FROM books WHERE status = 'Published' AND stock <= low_stock_threshold");
  const revenue = await env.DB.prepare("SELECT COALESCE(SUM(total), 0) AS total FROM orders WHERE lower(payment_status) = 'paid'").first<{ total: number }>();
  const latestCampaigns = await env.DB.prepare(
    "SELECT campaign_id AS campaignId, title, subject, status, updated_at AS updatedAt FROM newsletter_campaigns ORDER BY updated_at DESC LIMIT 10",
  ).all();
  const formCountRows = await env.DB.prepare(
    "SELECT form_type AS formType, COUNT(*) AS count FROM form_submissions GROUP BY form_type",
  ).all<{ formType: string; count: number }>();
  const formCounts: Record<string, number> = {};
  for (const row of formCountRows.results || []) {
    formCounts[String(row.formType || "")] = Number(row.count || 0);
  }
  return {
    viewer: { email: admin.email, role: admin.role, displayName: admin.displayName, name: admin.name, avatarUrl: admin.avatarUrl },
    metrics: { submissions, subscribers, orders, books, campaigns, lowStock, revenue: money(Number(revenue?.total || 0)) },
    formCounts,
    endpoints: { publicApiUrl: firstUrlValue(env.PUBLIC_API_URL), adminUrl: firstUrlValue(env.PUBLIC_ADMIN_URL) },
  };
}

async function listActivity(env: Env, filter: string, limit: number) {
  const filters: Record<string, string> = {
    auth: "action IN ('admin_login', 'admin_logout')",
    newsletter: "action LIKE 'newsletter_%'",
    newsletter_saved: "action = 'newsletter_saved'",
    newsletter_sent: "action IN ('newsletter_sent', 'newsletter_test_sent')",
    newsletter_scheduled: "action = 'newsletter_scheduled'",
  };
  const where = filters[filter] ? " WHERE " + filters[filter] : "";
  const rows = await env.DB.prepare(
    "SELECT id, created_at AS createdAt, admin_email AS adminEmail, action, entity_type AS entityType, entity_id AS entityId, detail FROM audit_log" +
      where +
      " ORDER BY datetime(created_at) DESC LIMIT ?1",
  )
    .bind(limit)
    .all();
  return rows.results || [];
}

const submissionSelect = "SELECT f.id, f.name, f.email, f.phone, f.subject, f.message, f.title, f.organization, f.location, f.audience, f.details, f.notes, f.status, f.form_type AS formType, f.created_at AS createdAt, f.event_type AS eventType, f.event_date AS eventDate, f.group_name AS groupName, f.group_size AS groupSize, f.preferred_format AS preferredFormat, f.preferred_speaker AS preferredSpeaker, f.speaking_budget AS speakingBudget, f.request_text AS requestText, f.page_url AS pageUrl, (SELECT COUNT(*) FROM submission_email_deliveries d WHERE d.submission_id = f.id) AS emailDeliveries, (SELECT COUNT(*) FROM submission_email_deliveries d WHERE d.submission_id = f.id AND d.status IN ('Pending', 'Sending')) AS emailPending, (SELECT COUNT(*) FROM submission_email_deliveries d WHERE d.submission_id = f.id AND d.status = 'Failed') AS emailFailed, 'submission:' || f.id AS itemKey, COALESCE(m.folder, 'inbox') AS folder, COALESCE(m.is_read, 0) AS isRead, COALESCE(m.starred, 0) AS starred FROM form_submissions f LEFT JOIN mailbox_state m ON m.item_key = 'submission:' || f.id AND m.admin_email = ?1";

function formatSubmissionRecord(row: Record<string, unknown>) {
  return { ...row, itemKey: text(row.itemKey, 240), sourceType: "submission", formTypeLabel: row.formType,
    subject: text(row.subject, 240) || (row.formType === "speaking" ? "Speaking request" : row.formType === "bookClub" ? "Book club request" : row.formType === "bookNotification" ? "Book notification" : row.formType === "newsletter" ? "Newsletter signup" : "Website contact"),
    body: text(row.message, 16000) || text(row.requestText, 16000) || text(row.details, 16000) || text(row.notes, 4000),
    isRead: Number(row.isRead) === 1, starred: Number(row.starred) === 1 };
}

async function getSubmissionRecord(env: Env, admin: AuthenticatedAdmin, value: unknown) {
  const key = text(value, 240);
  if (!/^submission:[a-zA-Z0-9_-]{1,180}$/.test(key)) throw new HttpError(400, "Choose a valid website submission.");
  const row = await env.DB.prepare(submissionSelect + " WHERE f.id = ?2").bind(admin.email, key.slice(11)).first<Record<string, unknown>>();
  if (!row) throw new HttpError(404, "Website submission not found.");
  return formatSubmissionRecord(row);
}

async function listSubmissionRecords(env: Env, admin: AuthenticatedAdmin, search: URLSearchParams) {
  const folder = text(search.get("folder"), 20) || "inbox";
  const formType = text(search.get("formType"), 40);
  const term = text(search.get("search"), 120).toLowerCase();
  const page = clampInt(search.get("page"), 1, 5000, 1);
  const pageSize = clampInt(search.get("pageSize"), 1, 50, 30);
  if (!["inbox", "starred", "archive", "trash", "all"].includes(folder)) throw new HttpError(400, "Choose a valid submissions folder.");
  const filters: string[] = [], bindings: unknown[] = [admin.email];
  const bind = (value: unknown) => { bindings.push(value); return "?" + bindings.length; };
  if (folder === "starred") filters.push("starred = 1 AND folder != 'trash'");
  else if (folder !== "all") filters.push("folder = " + bind(folder));
  if (formType) filters.push("formType = " + bind(formType));
  if (term) { const pattern = bind("%" + term + "%"); filters.push("(lower(name) LIKE " + pattern + " OR lower(email) LIKE " + pattern + " OR lower(subject) LIKE " + pattern + " OR lower(message) LIKE " + pattern + " OR lower(requestText) LIKE " + pattern + " OR lower(details) LIKE " + pattern + " OR lower(title) LIKE " + pattern + " OR lower(organization) LIKE " + pattern + ")"); }
  const source = "WITH records AS (" + submissionSelect + ")";
  const where = filters.length ? " WHERE " + filters.join(" AND ") : "";
  const total = await env.DB.prepare(source + " SELECT COUNT(*) AS count FROM records" + where).bind(...bindings).first<{ count: number }>();
  const limit = bind(pageSize), offset = bind((page - 1) * pageSize);
  const rows = await env.DB.prepare(source + " SELECT * FROM records" + where + " ORDER BY datetime(createdAt) DESC, id DESC LIMIT " + limit + " OFFSET " + offset).bind(...bindings).all<Record<string, unknown>>();
  return { items: (rows.results || []).map(formatSubmissionRecord), page, pageSize, total: Number(total?.count || 0) };
}

async function listSubmissions(env: Env, formType: string, limit: number) {
  const select =
    "SELECT id, form_type AS formType, created_at AS createdAt, name, email, phone, subject, message, title, organization, event_type AS eventType, event_date AS eventDate, location, audience, details, request_text AS requestText, notes, preferred_speaker AS preferredSpeaker, speaking_budget AS speakingBudget, group_name AS groupName, status, page_url AS pageUrl FROM form_submissions";
  const rows = formType
    ? await env.DB.prepare(select + " WHERE form_type = ?1 ORDER BY created_at DESC LIMIT ?2").bind(formType, limit).all<Record<string, unknown>>()
    : await env.DB.prepare(select + " ORDER BY created_at DESC LIMIT ?1").bind(limit).all<Record<string, unknown>>();
  return (rows.results || []).map((row) => ({
    ...row,
    summary:
      row.formType === "contact"
        ? row.subject
        : row.formType === "bookNotification"
          ? row.title
          : row.formType === "speaking"
            ? [row.preferredSpeaker, row.organization, row.speakingBudget].filter(Boolean).join(" - ")
            : row.formType === "bookClub"
              ? [row.groupName, row.title].filter(Boolean).join(" - ")
              : "Newsletter signup",
  }));
}

async function listPublishedStoreBooks(env: Env): Promise<BookRecord[]> {
  const rows = await env.DB.prepare(
    `SELECT
      id AS bookId,
      sku,
      isbn,
      title,
      notification_title AS notificationTitle,
      subtitle,
      author,
      synopsis,
      short_description AS shortDescription,
      format,
      category,
      price,
      compare_price AS comparePrice,
      stock,
      low_stock_threshold AS lowStockThreshold,
      image_key AS imageKey,
      image_url AS imageUrl,
      featured,
      coming_soon AS comingSoon,
      preorder,
      status,
      publication_date AS publicationDate,
      square_catalog_item_id AS squareCatalogItemId,
      square_catalog_variation_id AS squareCatalogVariationId,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM books
    WHERE status IN ('Published', 'Coming Soon', 'Out of Stock')
    ORDER BY featured DESC, datetime(updated_at) DESC`,
  ).all<Record<string, unknown>>();
  return (rows.results || []).map(mapBookRecord);
}

async function listAllStoreBooks(env: Env): Promise<BookRecord[]> {
  const rows = await env.DB.prepare(
    `SELECT
      id AS bookId,
      sku,
      isbn,
      title,
      notification_title AS notificationTitle,
      subtitle,
      author,
      synopsis,
      short_description AS shortDescription,
      format,
      category,
      price,
      compare_price AS comparePrice,
      stock,
      low_stock_threshold AS lowStockThreshold,
      image_key AS imageKey,
      image_url AS imageUrl,
      featured,
      coming_soon AS comingSoon,
      preorder,
      status,
      publication_date AS publicationDate,
      square_catalog_item_id AS squareCatalogItemId,
      square_catalog_variation_id AS squareCatalogVariationId,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM books
    ORDER BY featured DESC, datetime(updated_at) DESC`,
  ).all<Record<string, unknown>>();
  return (rows.results || []).map(mapBookRecord);
}

async function getStoreBookById(env: Env, bookId: string): Promise<BookRecord | null> {
  const row = await env.DB.prepare(
    `SELECT
      id AS bookId,
      sku,
      isbn,
      title,
      notification_title AS notificationTitle,
      subtitle,
      author,
      synopsis,
      short_description AS shortDescription,
      format,
      category,
      price,
      compare_price AS comparePrice,
      stock,
      low_stock_threshold AS lowStockThreshold,
      image_key AS imageKey,
      image_url AS imageUrl,
      featured,
      coming_soon AS comingSoon,
      preorder,
      status,
      publication_date AS publicationDate,
      square_catalog_item_id AS squareCatalogItemId,
      square_catalog_variation_id AS squareCatalogVariationId,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM books WHERE id = ?1`,
  )
    .bind(text(bookId, 120))
    .first<Record<string, unknown>>();
  return row ? mapBookRecord(row) : null;
}

function storeBookPrice(format: string, storedPrice: number): number {
  return STORE_BOOK_PRICES[format as keyof typeof STORE_BOOK_PRICES] ?? money(storedPrice);
}

function normalizeBookImageUrl(value: unknown): string {
  const imageUrl = text(value, 1000);
  if (!imageUrl) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(imageUrl) || imageUrl.startsWith("//")) return imageUrl;

  let path = imageUrl;
  while (path.startsWith("/")) path = path.slice(1);
  const rootRelativeUrl = "/" + path;
  // Older sandbox review records used this path before the asset was organized
  // under assets/books. Keep those already-seeded catalog entries visible.
  return rootRelativeUrl === "/assets/bookFeature.png"
    ? "/assets/books/bookFeature.png"
    : rootRelativeUrl;
}
function mapBookRecord(row: Record<string, unknown>): BookRecord {
  return {
    bookId: text(row.bookId, 120),
    sku: text(row.sku, 120),
    isbn: text(row.isbn, 80),
    title: text(row.title, 300),
    notificationTitle: text(row.notificationTitle, 300),
    subtitle: text(row.subtitle, 300),
    author: text(row.author, 200),
    synopsis: text(row.synopsis, 12000),
    shortDescription: text(row.shortDescription, 1000),
    format: text(row.format, 100),
    category: text(row.category, 150),
    price: storeBookPrice(text(row.format, 100), Number(row.price || 0)),
    comparePrice: Number(row.comparePrice || 0),
    stock: Number(row.stock || 0),
    lowStockThreshold: Number(row.lowStockThreshold || 5),
    imageKey: text(row.imageKey, 300),
    imageUrl: normalizeBookImageUrl(row.imageUrl),
    featured: Boolean(Number(row.featured || 0)),
    comingSoon: Boolean(Number(row.comingSoon || 0)),
    preorder: Boolean(Number(row.preorder || 0)),
    status: text(row.status, 40) || "Draft",
    publicationDate: text(row.publicationDate, 50),
    squareCatalogItemId: text(row.squareCatalogItemId, 200),
    squareCatalogVariationId: text(row.squareCatalogVariationId, 200),
    createdAt: text(row.createdAt, 50),
    updatedAt: text(row.updatedAt, 50),
  };
}

function isPublicBookStatus(status: string) {
  return ["Published", "Coming Soon", "Out of Stock"].includes(status);
}

async function saveBook(env: Env, admin: AuthenticatedAdmin, body: Record<string, string>): Promise<BookRecord> {
  const existing = body.bookId ? await getStoreBookById(env, body.bookId) : null;
  const bookId = existing?.bookId || createBookId();
  const sku = text(body.sku, 100).toUpperCase();
  const title = text(body.title, 300);
  if (!sku) throw new HttpError(400, "SKU is required.");
  if (!title) throw new HttpError(400, "Book title is required.");
  const duplicate = await env.DB.prepare("SELECT id FROM books WHERE upper(sku) = ?1 AND id != ?2").bind(sku, bookId).first();
  if (duplicate) throw new HttpError(400, "That SKU is already in use.");
  const stock = Math.max(0, Math.floor(Number(body.stock || existing?.stock || 0)));
  const format = text(body.format, 100);
  const price = storeBookPrice(format, Number(body.price || 0));
  const notificationTitle = typeof body.notificationTitle === "string" ? text(body.notificationTitle, 300) : existing?.notificationTitle || "";
  const preorder = toBoolean(body.preorder);
  const statusInput = text(body.status, 40) || "Draft";
  const status = statusInput === "Published" && stock <= 0 && !preorder ? "Out of Stock" : statusInput;

  await env.DB.prepare(
    `INSERT INTO books (
      id, sku, isbn, title, subtitle, author, synopsis, short_description, notification_title, notification_key,
      format, category, price, compare_price, stock, low_stock_threshold,
      image_key, image_url, featured, coming_soon, preorder, status,
      publication_date, square_catalog_item_id, square_catalog_variation_id, created_at, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?24, ?25, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, COALESCE((SELECT created_at FROM books WHERE id = ?1), datetime('now')), datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      sku = excluded.sku,
      isbn = excluded.isbn,
      title = excluded.title,
      notification_title = excluded.notification_title,
      notification_key = excluded.notification_key,
      subtitle = excluded.subtitle,
      author = excluded.author,
      synopsis = excluded.synopsis,
      short_description = excluded.short_description,
      format = excluded.format,
      category = excluded.category,
      price = excluded.price,
      compare_price = excluded.compare_price,
      stock = excluded.stock,
      low_stock_threshold = excluded.low_stock_threshold,
      featured = excluded.featured,
      coming_soon = excluded.coming_soon,
      preorder = excluded.preorder,
      status = excluded.status,
      publication_date = excluded.publication_date,
      square_catalog_item_id = excluded.square_catalog_item_id,
      square_catalog_variation_id = excluded.square_catalog_variation_id,
      updated_at = datetime('now')`,
  )
    .bind(bookId, sku, text(body.isbn, 80), title, text(body.subtitle, 300), text(body.author, 200), text(body.synopsis, 12000), text(body.shortDescription, 1000), format, text(body.category, 150), price, money(Number(body.comparePrice || 0)), stock, Math.max(0, Math.floor(Number(body.lowStockThreshold || 5))), existing?.imageKey || "", existing?.imageUrl || "", toBoolean(body.featured) ? 1 : 0, toBoolean(body.comingSoon) ? 1 : 0, preorder ? 1 : 0, status, text(body.publicationDate, 50), text(body.squareCatalogItemId, 200), text(body.squareCatalogVariationId, 200), notificationTitle, bookNotificationKey(notificationTitle || title))
    .run();

  if (existing && existing.stock !== stock) {
    await env.DB.prepare(
      "INSERT INTO inventory_events (id, created_at, book_id, sku, title, change_qty, previous_qty, new_qty, reason, order_number, admin_email, notes) VALUES (?1, datetime('now'), ?2, ?3, ?4, ?5, ?6, ?7, 'Admin adjustment', '', ?8, '')",
    )
      .bind(crypto.randomUUID(), bookId, sku, title, stock - existing.stock, existing.stock, stock, admin.email)
      .run();
  }

  const saved = await getStoreBookById(env, bookId);
  if (!saved) throw new Error("Book could not be reloaded after saving.");
  return saved;
}

async function uploadBookImage(request: Request, env: Env, bookId: string) {
  const book = await getStoreBookById(env, bookId);
  if (!book) throw new HttpError(404, "Book not found.");
  const formData = await request.formData();
  const file = formData.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "Choose an image file.");
  const mimeType = file.type.toLowerCase();
  if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType)) throw new HttpError(400, "Use a PNG, JPG, JPEG, or WebP image.");
  if (file.size > 6 * 1024 * 1024) throw new HttpError(400, "Image must be 6 MB or smaller.");
  const extension = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  const imageKey = `books/${bookId}/${crypto.randomUUID()}.${extension}`;
  await env.BOOK_ASSETS.put(imageKey, await file.arrayBuffer(), { httpMetadata: { contentType: mimeType } });
  const imageUrl = buildPublicBookImageUrl(env, imageKey);
  if (book.imageKey) await env.BOOK_ASSETS.delete(book.imageKey);
  await env.DB.prepare("UPDATE books SET image_key = ?2, image_url = ?3, updated_at = datetime('now') WHERE id = ?1")
    .bind(bookId, imageKey, imageUrl)
    .run();
  return { imageKey, imageUrl };
}

async function removeBookImage(env: Env, bookId: string) {
  const book = await getStoreBookById(env, bookId);
  if (!book) throw new HttpError(404, "Book not found.");
  if (book.imageKey) await env.BOOK_ASSETS.delete(book.imageKey);
  await env.DB.prepare("UPDATE books SET image_key = '', image_url = '', updated_at = datetime('now') WHERE id = ?1")
    .bind(bookId)
    .run();
}

async function deleteBook(env: Env, bookId: string): Promise<{ action: "archived" | "deleted"; message: string }> {
  const book = await getStoreBookById(env, bookId);
  if (!book) throw new HttpError(404, "Book not found.");

  const [orderReferences, inventoryReferences, notificationReferences] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS count FROM order_items WHERE book_id = ?1").bind(bookId).first<{ count: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM inventory_events WHERE book_id = ?1").bind(bookId).first<{ count: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM book_notification_email_deliveries WHERE book_id = ?1").bind(bookId).first<{ count: number }>(),
  ]);
  const hasHistory = Number(orderReferences?.count || 0) > 0 || Number(inventoryReferences?.count || 0) > 0 || Number(notificationReferences?.count || 0) > 0;

  if (hasHistory) {
    await env.DB.prepare(
      "UPDATE books SET status = 'Archived', featured = 0, coming_soon = 0, preorder = 0, updated_at = datetime('now') WHERE id = ?1",
    ).bind(bookId).run();
    return {
      action: "archived",
      message: "This book has order, inventory or notification history, so it was archived instead of permanently deleted.",
    };
  }

  if (book.imageKey) await env.BOOK_ASSETS.delete(book.imageKey);
  await env.DB.prepare("DELETE FROM books WHERE id = ?1").bind(bookId).run();
  return { action: "deleted", message: "Book permanently deleted." };
}

function publicImageKey(url: URL, route: string, prefix: string): string {
  let key: string;
  try { key = decodeURIComponent(url.pathname.slice(route.length)); } catch { return ""; }
  if (!key.startsWith(prefix) || !/^[a-z]+\/[^/\\.]+\/[^/\\]+\.(?:png|jpe?g|webp|svg)$/i.test(key) || key.includes("..")) return "";
  return key;
}

async function serveBookImage(url: URL, env: Env): Promise<Response> {
  const key = publicImageKey(url, "/media/books/", "books/");
  if (!key) return new Response("Not found", { status: 404 });
  const object = await env.BOOK_ASSETS.get(key);
  if (!object || !object.body) return new Response("Not found", { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("X-Content-Type-Options", "nosniff");
  if (key.toLowerCase().endsWith(".svg")) headers.set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
  headers.set("Cache-Control", "public, max-age=86400");
  if (object.httpEtag) headers.set("ETag", object.httpEtag);
  return new Response(object.body, { headers });
}

async function serveSponsorLogo(url: URL, env: Env): Promise<Response> {
  const key = publicImageKey(url, "/media/sponsors/", "sponsors/");
  if (!key) return new Response("Not found", { status: 404 });
  const object = await env.BOOK_ASSETS.get(key);
  if (!object || !object.body) return new Response("Not found", { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("X-Content-Type-Options", "nosniff");
  if (key.toLowerCase().endsWith(".svg")) headers.set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
  headers.set("Cache-Control", "public, max-age=86400");
  if (object.httpEtag) headers.set("ETag", object.httpEtag);
  return new Response(object.body, { headers });
}

function buildPublicSponsorLogoUrl(env: Env, logoKey: string) {
  const base = firstUrlValue(env.PUBLIC_API_URL).replace(/\/$/, "");
  return `${base}/media/sponsors/${encodeURIComponent(logoKey)}`;
}

async function writeAuditLog(
  env: Env,
  admin: AuthenticatedAdmin,
  action: string,
  entityType: string,
  entityId: string,
  detail: string,
): Promise<void> {
  try {
    await env.DB.prepare(
      "INSERT INTO audit_log (id, created_at, admin_email, action, entity_type, entity_id, detail) VALUES (?1, datetime('now'), ?2, ?3, ?4, ?5, ?6)",
    )
      .bind(crypto.randomUUID(), admin.email, action, entityType, entityId, text(detail, 2000))
      .run();
  } catch (error) {
    console.error(JSON.stringify({ type: "activity_log_write_failed", action, error: getErrorMessage(error) }));
  }
}

function mapSponsorRecord(row: Record<string, unknown>): SponsorRecord {
  return {
    id: text(row.id, 60),
    package: text(row.package, 60),
    booksSponsored: Number(row.booksSponsored || 0),
    amountPaidCents: Number(row.amountPaidCents || 0),
    payerName: text(row.payerName, 200),
    payerEmail: text(row.payerEmail, 320),
    displayName: text(row.displayName, 200),
    entityType: text(row.entityType, 40) || "individual",
    anonymous: Boolean(Number(row.anonymous || 0)),
    publishPermission: Boolean(Number(row.publishPermission || 0)),
    logoKey: text(row.logoKey, 300),
    logoUrl: text(row.logoUrl, 1000),
    logoAlt: text(row.logoAlt, 300),
    websiteUrl: text(row.websiteUrl, 1000),
    sponsorMessage: String(row.sponsorMessage || ""),
    sponsorMessageStatus: text(row.sponsorMessageStatus, 40),
    sponsorMessageAcknowledged: Boolean(Number(row.sponsorMessageAcknowledged || 0)),
    sponsorMessageReviewedBy: text(row.sponsorMessageReviewedBy, 320),
    sponsorMessageReviewedAt: text(row.sponsorMessageReviewedAt, 50),
    recognitionStatus: text(row.recognitionStatus, 40) || "Awaiting Payment",
    adminNotes: text(row.adminNotes, 4000),
    displayOrder: Number(row.displayOrder || 0),
    approvedBy: text(row.approvedBy, 320),
    paidAt: text(row.paidAt, 50),
    approvedAt: text(row.approvedAt, 50),
    publishedAt: text(row.publishedAt, 50),
    createdAt: text(row.createdAt, 50),
    updatedAt: text(row.updatedAt, 50),
  };
}

const SPONSOR_SELECT = `SELECT
  id, package, books_sponsored AS booksSponsored, amount_paid_cents AS amountPaidCents,
  payer_name AS payerName, payer_email AS payerEmail, display_name AS displayName,
  entity_type AS entityType, anonymous, publish_permission AS publishPermission,
  logo_key AS logoKey, logo_url AS logoUrl, logo_alt AS logoAlt, website_url AS websiteUrl,
  sponsor_message AS sponsorMessage, sponsor_message_status AS sponsorMessageStatus,
  sponsor_message_acknowledged AS sponsorMessageAcknowledged,
  sponsor_message_reviewed_by AS sponsorMessageReviewedBy, sponsor_message_reviewed_at AS sponsorMessageReviewedAt,
  recognition_status AS recognitionStatus, admin_notes AS adminNotes, display_order AS displayOrder,
  approved_by AS approvedBy, paid_at AS paidAt, approved_at AS approvedAt, published_at AS publishedAt,
  created_at AS createdAt, updated_at AS updatedAt
FROM sponsors`;

async function getSponsorById(env: Env, sponsorId: string): Promise<SponsorRecord | null> {
  const row = await env.DB.prepare(`${SPONSOR_SELECT} WHERE id = ?1`)
    .bind(text(sponsorId, 60))
    .first<Record<string, unknown>>();
  return row ? mapSponsorRecord(row) : null;
}

async function listAdminSponsors(
  env: Env,
  filters: { status: string; package: string; messageStatus: string; page: number; pageSize: number },
): Promise<{ sponsors: SponsorRecord[]; total: number; page: number; pageSize: number }> {
  const conditions: string[] = [];
  const bindings: unknown[] = [];
  if (filters.status) {
    conditions.push(`recognition_status = ?${bindings.length + 1}`);
    bindings.push(filters.status);
  }
  if (filters.package) {
    conditions.push(`package = ?${bindings.length + 1}`);
    bindings.push(filters.package);
  }
  if (filters.messageStatus === "No Message") {
    conditions.push("sponsor_message = ''");
  } else if (filters.messageStatus) {
    conditions.push(`sponsor_message_status = ?${bindings.length + 1}`);
    bindings.push(filters.messageStatus);
  }
  if (!filters.status) conditions.push("recognition_status != 'Deleted'");
  const whereClause = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS count FROM sponsors${whereClause}`)
    .bind(...bindings)
    .first<{ count: number }>();
  const offset = (filters.page - 1) * filters.pageSize;
  const rows = await env.DB.prepare(
    `${SPONSOR_SELECT}${whereClause} ORDER BY datetime(created_at) DESC LIMIT ?${bindings.length + 1} OFFSET ?${bindings.length + 2}`,
  )
    .bind(...bindings, filters.pageSize, offset)
    .all<Record<string, unknown>>();
  return {
    sponsors: (rows.results || []).map(mapSponsorRecord),
    total: Number(totalRow?.count || 0),
    page: filters.page,
    pageSize: filters.pageSize,
  };
}

async function saveAdminSponsor(
  env: Env,
  admin: AuthenticatedAdmin,
  body: Record<string, string>,
): Promise<SponsorRecord> {
  const existing = body.sponsorId ? await getSponsorById(env, body.sponsorId) : null;
  const sponsorId = existing?.id || "SP-" + crypto.randomUUID().slice(0, 10).toUpperCase();
  const payerEmail = text(body.payerEmail, 320).toLowerCase();
  if (payerEmail && !isValidEmail(payerEmail)) throw new HttpError(400, "Enter a valid sponsor email address.");

  await env.DB.prepare(
    `INSERT INTO sponsors (
      id, package, books_sponsored, amount_paid_cents, payer_name, payer_email, display_name,
      entity_type, anonymous, publish_permission, website_url, recognition_status, admin_notes,
      display_order, approved_by, paid_at, approved_at, created_at, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17,
      COALESCE((SELECT created_at FROM sponsors WHERE id = ?1), datetime('now')), datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      package = excluded.package,
      books_sponsored = excluded.books_sponsored,
      amount_paid_cents = excluded.amount_paid_cents,
      payer_name = excluded.payer_name,
      payer_email = excluded.payer_email,
      display_name = excluded.display_name,
      entity_type = excluded.entity_type,
      anonymous = excluded.anonymous,
      publish_permission = excluded.publish_permission,
      website_url = excluded.website_url,
      recognition_status = excluded.recognition_status,
      admin_notes = excluded.admin_notes,
      display_order = excluded.display_order,
      updated_at = datetime('now')`,
  )
    .bind(
      sponsorId,
      text(body.package, 60) || existing?.package || "pagePal",
      Math.max(0, Math.floor(Number(body.booksSponsored || existing?.booksSponsored || 0))),
      Math.max(0, Math.floor(Number(body.amountPaidCents || existing?.amountPaidCents || 0))),
      text(body.payerName, 200) || existing?.payerName || "",
      payerEmail || existing?.payerEmail || "",
      text(body.displayName, 200) || existing?.displayName || "",
      text(body.entityType, 40) || existing?.entityType || "individual",
      toBoolean(body.anonymous ?? String(existing?.anonymous ?? "")) ? 1 : 0,
      toBoolean(body.publishPermission ?? String(existing?.publishPermission ?? "")) ? 1 : 0,
      safeUrl(body.websiteUrl) || existing?.websiteUrl || "",
      text(body.recognitionStatus, 40) || existing?.recognitionStatus || "Awaiting Payment",
      text(body.adminNotes, 4000),
      Math.max(0, Math.floor(Number(body.displayOrder || existing?.displayOrder || 0))),
      existing?.approvedBy || "",
      existing?.paidAt || "",
      existing?.approvedAt || "",
    )
    .run();

  await writeAuditLog(env, admin, existing ? "sponsor.update" : "sponsor.create", "sponsor", sponsorId, JSON.stringify(body));
  const saved = await getSponsorById(env, sponsorId);
  if (!saved) throw new Error("Sponsor could not be reloaded after saving.");
  return saved;
}

async function setSponsorRecognitionStatus(
  env: Env,
  admin: AuthenticatedAdmin,
  sponsorId: string,
  status: "Published" | "Hidden",
): Promise<SponsorRecord> {
  const sponsor = await getSponsorById(env, sponsorId);
  if (!sponsor) throw new HttpError(404, "Sponsor not found.");
  if (status === "Published") {
    if (!sponsor.publishPermission) throw new HttpError(400, "This sponsor has not granted permission to publish their recognition.");
    if (!sponsor.anonymous && !sponsor.displayName) throw new HttpError(400, "Add a display name before publishing.");
  }
  await env.DB.prepare(
    `UPDATE sponsors SET recognition_status = ?2, approved_by = ?3, approved_at = datetime('now'), published_at = CASE WHEN ?2 = 'Published' THEN datetime('now') ELSE published_at END, updated_at = datetime('now') WHERE id = ?1`,
  )
    .bind(sponsorId, status, admin.email)
    .run();
  await writeAuditLog(env, admin, status === "Published" ? "sponsor.publish" : "sponsor.hide", "sponsor", sponsorId, "");
  const updated = await getSponsorById(env, sponsorId);
  if (!updated) throw new Error("Sponsor could not be reloaded after updating.");
  return updated;
}

async function uploadSponsorLogo(request: Request, env: Env, sponsorId: string) {
  const sponsor = await getSponsorById(env, sponsorId);
  if (!sponsor) throw new HttpError(404, "Sponsor not found.");
  const formData = await request.formData();
  const file = formData.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "Choose an image file.");
  const mimeType = file.type.toLowerCase();
  if (!["image/png", "image/jpeg", "image/webp", "image/svg+xml"].includes(mimeType)) {
    throw new HttpError(400, "Use a PNG, JPG, JPEG, SVG, or WebP image.");
  }
  if (file.size > 3 * 1024 * 1024) throw new HttpError(400, "Logo must be 3 MB or smaller.");
  const extension = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : mimeType === "image/svg+xml" ? "svg" : "jpg";
  const logoKey = `sponsors/${sponsorId}/${crypto.randomUUID()}.${extension}`;
  await env.BOOK_ASSETS.put(logoKey, await file.arrayBuffer(), { httpMetadata: { contentType: mimeType } });
  const logoUrl = buildPublicSponsorLogoUrl(env, logoKey);
  if (sponsor.logoKey) await env.BOOK_ASSETS.delete(sponsor.logoKey);
  await env.DB.prepare("UPDATE sponsors SET logo_key = ?2, logo_url = ?3, logo_alt = ?4, updated_at = datetime('now') WHERE id = ?1")
    .bind(sponsorId, logoKey, logoUrl, text(formData.get("alt"), 300) || sponsor.displayName)
    .run();
  return { logoKey, logoUrl };
}

async function removeSponsorLogo(env: Env, sponsorId: string) {
  const sponsor = await getSponsorById(env, sponsorId);
  if (!sponsor) throw new HttpError(404, "Sponsor not found.");
  if (sponsor.logoKey) await env.BOOK_ASSETS.delete(sponsor.logoKey);
  await env.DB.prepare("UPDATE sponsors SET logo_key = '', logo_url = '', logo_alt = '', updated_at = datetime('now') WHERE id = ?1")
    .bind(sponsorId)
    .run();
}

async function deleteSponsor(env: Env, admin: AuthenticatedAdmin, sponsorId: string) {
  const sponsor = await getSponsorById(env, sponsorId);
  if (!sponsor) throw new HttpError(404, "Sponsor not found.");
  const payments = await env.DB.prepare("SELECT COUNT(*) AS count FROM sponsor_payments WHERE sponsor_id = ?1")
    .bind(sponsorId)
    .first<{ count: number }>();
  const hasPaymentHistory = Number(payments?.count || 0) > 0;

  if (sponsor.logoKey) await env.BOOK_ASSETS.delete(sponsor.logoKey);
  if (hasPaymentHistory) {
    // Preserve payment and audit history while removing the sponsor from all recognition listings.
    await env.DB.prepare(
      "UPDATE sponsors SET recognition_status = 'Deleted', logo_key = '', logo_url = '', logo_alt = '', updated_at = datetime('now') WHERE id = ?1",
    )
      .bind(sponsorId)
      .run();
  } else {
    await env.DB.prepare("DELETE FROM sponsors WHERE id = ?1").bind(sponsorId).run();
  }
  await writeAuditLog(env, admin, "sponsor.delete", "sponsor", sponsorId, hasPaymentHistory ? "soft-delete: payment history preserved" : "hard-delete");
}

async function serveAuthorPortrait(url: URL, env: Env) {
  const key = publicImageKey(url, "/media/authors/", "authors/");
  if (!key) return new Response("Not found", { status: 404 });
  const object = await env.BOOK_ASSETS.get(key);
  if (!object || !object.body) return new Response("Not found", { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("X-Content-Type-Options", "nosniff");
  if (key.toLowerCase().endsWith(".svg")) headers.set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
  headers.set("Cache-Control", "public, max-age=86400");
  if (object.httpEtag) headers.set("ETag", object.httpEtag);
  return new Response(object.body, { headers });
}

function buildPublicAuthorPortraitUrl(env: Env, portraitKey: string) {
  const base = firstUrlValue(env.PUBLIC_API_URL).replace(/\/$/, "");
  return `${base}/media/authors/${encodeURIComponent(portraitKey)}`;
}

function mapAuthorRecord(row: Record<string, unknown>): AuthorRecord {
  return {
    id: text(row.id, 60),
    name: text(row.name, 200),
    title: text(row.title, 200),
    shortIntro: text(row.shortIntro, 500),
    biography: text(row.biography, 12000),
    portraitKey: text(row.portraitKey, 300),
    portraitUrl: text(row.portraitUrl, 1000),
    portraitAlt: text(row.portraitAlt, 300),
    portraitFocalX: Number(row.portraitFocalX ?? 50),
    portraitFocalY: Number(row.portraitFocalY ?? 50),
    bookImageKey: text(row.bookImageKey, 300),
    bookImageUrl: text(row.bookImageUrl, 1000),
    bookImageAlt: text(row.bookImageAlt, 300),
    websiteUrl: text(row.websiteUrl, 1000),
    socialLinks: text(row.socialLinks, 2000) || "{}",
    relatedBookIds: text(row.relatedBookIds, 2000) || "[]",
    ctaLabel: text(row.ctaLabel, 100),
    ctaUrl: text(row.ctaUrl, 1000),
    status: text(row.status, 40) || "Draft",
    startAt: text(row.startAt, 50),
    endAt: text(row.endAt, 50),
    displayOrder: Number(row.displayOrder || 0),
    createdAt: text(row.createdAt, 50),
    updatedAt: text(row.updatedAt, 50),
  };
}

const AUTHOR_SELECT = `SELECT
  id, name, title, short_intro AS shortIntro, biography, portrait_key AS portraitKey,
  portrait_url AS portraitUrl, portrait_alt AS portraitAlt, portrait_focal_x AS portraitFocalX,
  portrait_focal_y AS portraitFocalY, book_image_key AS bookImageKey, book_image_url AS bookImageUrl,
  book_image_alt AS bookImageAlt, website_url AS websiteUrl, social_links AS socialLinks,
  related_book_ids AS relatedBookIds, cta_label AS ctaLabel, cta_url AS ctaUrl, status,
  start_at AS startAt, end_at AS endAt, display_order AS displayOrder,
  created_at AS createdAt, updated_at AS updatedAt
FROM authors`;

async function getAuthorById(env: Env, authorId: string): Promise<AuthorRecord | null> {
  const row = await env.DB.prepare(`${AUTHOR_SELECT} WHERE id = ?1`)
    .bind(text(authorId, 60))
    .first<Record<string, unknown>>();
  return row ? mapAuthorRecord(row) : null;
}

async function listAdminAuthors(env: Env, status: string): Promise<AuthorRecord[]> {
  const rows = status
    ? await env.DB.prepare(`${AUTHOR_SELECT} WHERE status = ?1 ORDER BY display_order ASC, datetime(created_at) DESC`).bind(status).all<Record<string, unknown>>()
    : await env.DB.prepare(`${AUTHOR_SELECT} ORDER BY display_order ASC, datetime(created_at) DESC`).all<Record<string, unknown>>();
  return (rows.results || []).map(mapAuthorRecord);
}

async function saveAdminAuthor(
  env: Env,
  admin: AuthenticatedAdmin,
  body: Record<string, string>,
): Promise<AuthorRecord> {
  const existing = body.authorId ? await getAuthorById(env, body.authorId) : null;
  const authorId = existing?.id || "AU-" + crypto.randomUUID().slice(0, 10).toUpperCase();
  const name = text(body.name, 200);
  if (!name) throw new HttpError(400, "Author name is required.");

  let socialLinks: Record<string, string> = {};
  if (typeof body.socialLinks === "string") {
    try {
      const parsed = JSON.parse(body.socialLinks || "{}") as unknown;
      if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
        throw new Error("object required");
      }
      for (const key of ["facebook", "instagram", "linkedin", "tiktok", "youtube"]) {
        const value = safeUrl(String((parsed as Record<string, unknown>)[key] || ""));
        if (value) socialLinks[key] = value;
      }
    } catch {
      throw new HttpError(400, "Social links must be valid JSON.");
    }
  } else if (existing?.socialLinks) {
    try {
      const parsed = JSON.parse(existing.socialLinks);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) socialLinks = parsed as Record<string, string>;
    } catch {}
  }

  await env.DB.prepare(
    `INSERT INTO authors (
      id, name, title, short_intro, biography, website_url, social_links, related_book_ids,
      cta_label, cta_url, status, start_at, end_at, display_order,
      portrait_focal_x, portrait_focal_y, created_at, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '[]', '', '', ?8, ?9, ?10, 0, ?11, ?12,
      COALESCE((SELECT created_at FROM authors WHERE id = ?1), datetime('now')), datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      title = excluded.title,
      short_intro = excluded.short_intro,
      biography = excluded.biography,
      website_url = excluded.website_url,
      social_links = excluded.social_links,
      related_book_ids = '[]',
      cta_label = '',
      cta_url = '',
      start_at = excluded.start_at,
      end_at = excluded.end_at,
      display_order = 0,
      portrait_focal_x = excluded.portrait_focal_x,
      portrait_focal_y = excluded.portrait_focal_y,
      updated_at = datetime('now')`,
  )
    .bind(
      authorId,
      name,
      text(body.title, 200),
      text(body.biography, 12000).slice(0, 500),
      text(body.biography, 12000),
      typeof body.websiteUrl === "string" ? safeUrl(body.websiteUrl) : existing?.websiteUrl || "",
      JSON.stringify(socialLinks),
      existing?.status || "Draft",
      typeof body.startAt === "string" ? text(body.startAt, 50) : existing?.startAt || "",
      typeof body.endAt === "string" ? text(body.endAt, 50) : existing?.endAt || "",
      Math.min(100, Math.max(0, Number(existing?.portraitFocalX ?? 50))),
      Math.min(100, Math.max(0, Number(existing?.portraitFocalY ?? 50))),
    )
    .run();

  await writeAuditLog(env, admin, existing ? "author.update" : "author.create", "author", authorId, JSON.stringify(body));
  const saved = await getAuthorById(env, authorId);
  if (!saved) throw new Error("Author could not be reloaded after saving.");
  return saved;
}

async function setAuthorStatus(
  env: Env,
  admin: AuthenticatedAdmin,
  authorId: string,
  status: "Published" | "Draft",
): Promise<AuthorRecord> {
  const author = await getAuthorById(env, authorId);
  if (!author) throw new HttpError(404, "Author not found.");
  if (status === "Published") {
    if (!author.name) throw new HttpError(400, "Add an author name before publishing.");
    // Only one author may be Published at a time (enforced by a partial unique
    // index too); demote any currently-published author first so publishing a
    // new one is a smooth swap instead of a constraint-violation error.
    await env.DB.prepare("UPDATE authors SET status = 'Draft', updated_at = datetime('now') WHERE status = 'Published' AND id != ?1")
      .bind(authorId)
      .run();
  }
  await env.DB.prepare("UPDATE authors SET status = ?2, updated_at = datetime('now') WHERE id = ?1")
    .bind(authorId, status)
    .run();
  await writeAuditLog(env, admin, status === "Published" ? "author.publish" : "author.hide", "author", authorId, "");
  const updated = await getAuthorById(env, authorId);
  if (!updated) throw new Error("Author could not be reloaded after updating.");
  return updated;
}

async function uploadAuthorPortrait(request: Request, env: Env, authorId: string) {
  const author = await getAuthorById(env, authorId);
  if (!author) throw new HttpError(404, "Author not found.");
  const formData = await request.formData();
  const file = formData.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "Choose an image file.");
  const mimeType = file.type.toLowerCase();
  if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType)) {
    throw new HttpError(400, "Use a PNG, JPG, JPEG, or WebP image.");
  }
  if (file.size > 5 * 1024 * 1024) throw new HttpError(400, "Portrait must be 5 MB or smaller.");
  const extension = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  const portraitKey = `authors/${authorId}/${crypto.randomUUID()}.${extension}`;
  await env.BOOK_ASSETS.put(portraitKey, await file.arrayBuffer(), { httpMetadata: { contentType: mimeType } });
  const portraitUrl = buildPublicAuthorPortraitUrl(env, portraitKey);
  if (author.portraitKey) await env.BOOK_ASSETS.delete(author.portraitKey);
  await env.DB.prepare("UPDATE authors SET portrait_key = ?2, portrait_url = ?3, portrait_alt = ?4, updated_at = datetime('now') WHERE id = ?1")
    .bind(authorId, portraitKey, portraitUrl, text(formData.get("alt"), 300) || author.name)
    .run();
  return { portraitKey, portraitUrl };
}

async function uploadAuthorBookImage(request: Request, env: Env, authorId: string) {
  const author = await getAuthorById(env, authorId);
  if (!author) throw new HttpError(404, "Author not found.");
  const formData = await request.formData();
  const file = formData.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "Choose an image file.");
  const mimeType = file.type.toLowerCase();
  if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType)) {
    throw new HttpError(400, "Use a PNG, JPG, JPEG, or WebP image.");
  }
  if (file.size > 5 * 1024 * 1024) throw new HttpError(400, "Book image must be 5 MB or smaller.");
  const extension = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  const bookImageKey = `authors/${authorId}/book-${crypto.randomUUID()}.${extension}`;
  await env.BOOK_ASSETS.put(bookImageKey, await file.arrayBuffer(), { httpMetadata: { contentType: mimeType } });
  const bookImageUrl = buildPublicAuthorPortraitUrl(env, bookImageKey);
  if (author.bookImageKey) await env.BOOK_ASSETS.delete(author.bookImageKey);
  await env.DB.prepare("UPDATE authors SET book_image_key = ?2, book_image_url = ?3, book_image_alt = ?4, updated_at = datetime('now') WHERE id = ?1")
    .bind(authorId, bookImageKey, bookImageUrl, text(formData.get("alt"), 300) || (author.name + " book cover"))
    .run();
  return { bookImageKey, bookImageUrl };
}


async function removeAuthorPortrait(env: Env, authorId: string) {
  const author = await getAuthorById(env, authorId);
  if (!author) throw new HttpError(404, "Author not found.");
  if (author.portraitKey) await env.BOOK_ASSETS.delete(author.portraitKey);
  await env.DB.prepare("UPDATE authors SET portrait_key = '', portrait_url = '', portrait_alt = '', updated_at = datetime('now') WHERE id = ?1")
    .bind(authorId)
    .run();
}

async function deleteAuthor(env: Env, authorId: string) {
  const author = await getAuthorById(env, authorId);
  if (!author) throw new HttpError(404, "Author not found.");
  if (author.portraitKey) await env.BOOK_ASSETS.delete(author.portraitKey);
  if (author.bookImageKey) await env.BOOK_ASSETS.delete(author.bookImageKey);
  await env.DB.prepare("DELETE FROM authors WHERE id = ?1").bind(authorId).run();
}

async function getPublicFeaturedAuthor(env: Env): Promise<Record<string, unknown> | null> {
  const now = new Date().toISOString();
  const row = await env.DB.prepare(
    `${AUTHOR_SELECT} WHERE status = 'Published'
       AND (start_at = '' OR start_at <= ?1)
       AND (end_at = '' OR end_at >= ?1)
     LIMIT 1`,
  )
    .bind(now)
    .first<Record<string, unknown>>();
  if (!row) return null;
  const author = mapAuthorRecord(row);
  let relatedBooks: Array<{ bookId: string; title: string; imageUrl: string }> = [];
  try {
    const ids = (JSON.parse(author.relatedBookIds || "[]") as unknown[]).map((id) => String(id || "")).filter(Boolean);
    if (ids.length) {
      const books = await listAllStoreBooks(env);
      relatedBooks = ids
        .map((id) => books.find((book) => book.bookId === id && isPublicBookStatus(book.status)))
        .filter((book): book is BookRecord => Boolean(book))
        .map((book) => ({ bookId: book.bookId, title: book.title, imageUrl: book.imageUrl }));
    }
  } catch {
    relatedBooks = [];
  }
  return {
    id: author.id,
    name: author.name,
    title: author.title,
    shortIntro: author.shortIntro,
    biography: author.biography,
    bookImageUrl: author.bookImageUrl,
    bookImageAlt: author.bookImageAlt || (author.name + " book cover"),
    portraitUrl: author.portraitUrl,
    portraitAlt: author.portraitAlt || author.name,
    portraitFocalX: author.portraitFocalX,
    portraitFocalY: author.portraitFocalY,
    websiteUrl: author.websiteUrl,
    socialLinks: (() => {
      try {
        return JSON.parse(author.socialLinks || "[]");
      } catch {
        return {};
      }
    })(),
    ctaLabel: author.ctaLabel,
    ctaUrl: author.ctaUrl,
    relatedBooks,
  };
}

/**
 * Public, redacted sponsor recognition feed for read-it-forward.html. Only
 * Published sponsors are ever returned. Page Pal / Chapter Champion /
 * Bookshelf Builder sponsors are grouped into simple named lists (with
 * anonymous sponsors consolidated into a single count); Literacy Trailblazer
 * sponsors are returned individually since they may show a logo.
 */
async function listPublicSponsors(env: Env, params: URLSearchParams) {
  const lowerPage = clampInt(params.get("lowerPage"), 1, 1000, 1);
  const lowerPageSize = clampInt(params.get("lowerPageSize"), 1, 50, 50);
  const page = clampInt(params.get("page"), 1, 1000, 1);
  const pageSize = clampInt(params.get("pageSize"), 1, 21, 21);

  const namedGroups: Record<string, { names: string[]; anonymousCount: number }> = {
    pagePal: { names: [], anonymousCount: 0 },
    chapterChampion: { names: [], anonymousCount: 0 },
    bookshelfBuilder: { names: [], anonymousCount: 0 },
  };
  const groupRows = await env.DB.prepare(
    SPONSOR_SELECT + " WHERE recognition_status = 'Published' AND package IN ('pagePal','chapterChampion','bookshelfBuilder') ORDER BY display_order ASC, datetime(created_at) ASC",
  ).all<Record<string, unknown>>();
  for (const row of groupRows.results || []) {
    const sponsor = mapSponsorRecord(row);
    const group = namedGroups[sponsor.package];
    if (!group) continue;
    if (sponsor.anonymous || !sponsor.displayName) group.anonymousCount += 1;
    else group.names.push(sponsor.displayName);
  }

  const lowerTotalRow = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM sponsors WHERE recognition_status = 'Published' AND package IN ('pagePal','chapterChampion','bookshelfBuilder')",
  ).first<{ count: number }>();
  const lowerRows = await env.DB.prepare(
    SPONSOR_SELECT + " WHERE recognition_status = 'Published' AND package IN ('pagePal','chapterChampion','bookshelfBuilder') ORDER BY CASE WHEN paid_at != '' THEN datetime(paid_at) ELSE datetime(created_at) END DESC, datetime(created_at) DESC, id DESC LIMIT ?1 OFFSET ?2",
  )
    .bind(lowerPageSize, (lowerPage - 1) * lowerPageSize)
    .all<Record<string, unknown>>();

  const totalRow = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM sponsors WHERE recognition_status = 'Published' AND package = 'literacyTrailblazer'",
  ).first<{ count: number }>();
  const trailblazerRows = await env.DB.prepare(
    SPONSOR_SELECT + " WHERE recognition_status = 'Published' AND package = 'literacyTrailblazer' ORDER BY CASE WHEN paid_at != '' THEN datetime(paid_at) ELSE datetime(created_at) END DESC, datetime(created_at) DESC, id DESC LIMIT ?1 OFFSET ?2",
  )
    .bind(pageSize, (page - 1) * pageSize)
    .all<Record<string, unknown>>();

  const packageLabel = (packageKey: SponsorPackageKey | string) =>
    SPONSOR_PACKAGES[packageKey as SponsorPackageKey]?.label || packageKey;

  return {
    // Kept for compatibility with older clients.
    groups: Object.entries(namedGroups).map(([packageKey, group]) => ({
      package: packageKey,
      label: packageLabel(packageKey),
      names: group.names,
      anonymousCount: group.anonymousCount,
    })),
    lowerSponsors: (lowerRows.results || []).map((row) => {
      const sponsor = mapSponsorRecord(row);
      return {
        id: sponsor.id,
        package: sponsor.package,
        packageLabel: packageLabel(sponsor.package),
        displayName: sponsor.anonymous ? "" : sponsor.displayName,
        anonymous: sponsor.anonymous,
        booksSponsored: sponsor.booksSponsored,
        sponsorMessage: sponsor.sponsorMessageStatus === "Approved" ? sponsor.sponsorMessage : "",
      };
    }),
    lowerTotal: Number(lowerTotalRow?.count || 0),
    lowerPage,
    lowerPageSize,
    trailblazers: (trailblazerRows.results || []).map((row) => {
      const sponsor = mapSponsorRecord(row);
      return {
        id: sponsor.id,
        displayName: sponsor.anonymous ? "" : sponsor.displayName,
        anonymous: sponsor.anonymous,
        booksSponsored: sponsor.booksSponsored,
        sponsorMessage: sponsor.sponsorMessageStatus === "Approved" ? sponsor.sponsorMessage : "",
        logoUrl: sponsor.anonymous ? "" : sponsor.logoUrl,
        logoAlt: sponsor.anonymous ? "" : sponsor.logoAlt,
        websiteUrl: sponsor.anonymous ? "" : sponsor.websiteUrl,
      };
    }),
    trailblazerTotal: Number(totalRow?.count || 0),
    total: Number(totalRow?.count || 0),
    page,
    pageSize,
  };
}
async function getInventorySummary(env: Env) {
  const rows = await env.DB.prepare("SELECT b.id AS bookId,b.sku,b.title,b.stock,b.low_stock_threshold AS lowStockThreshold,b.status,b.square_catalog_variation_id AS squareCatalogVariationId,CASE WHEN b.status='Published' AND b.stock<=b.low_stock_threshold THEN 1 ELSE 0 END AS lowStock,m.synced_stock AS squareSyncedStock,m.sync_status AS squareSyncStatus,m.last_synced_at AS squareLastSyncedAt,m.last_error AS squareSyncError FROM books b LEFT JOIN square_inventory_sync m ON m.book_id=b.id ORDER BY b.title COLLATE NOCASE").all<Record<string,unknown>>();
  return (rows.results||[]).map(row=>({bookId:text(row.bookId,120),sku:text(row.sku,120),title:text(row.title,300),stock:Number(row.stock||0),lowStockThreshold:Number(row.lowStockThreshold||0),status:text(row.status,40),lowStock:Boolean(Number(row.lowStock||0)),squareCatalogVariationId:text(row.squareCatalogVariationId,200),squareSyncedStock:row.squareSyncedStock==null?null:Number(row.squareSyncedStock),squareSyncStatus:text(row.squareSyncStatus,20)||"pending",squareLastSyncedAt:text(row.squareLastSyncedAt,50),squareSyncError:text(row.squareSyncError,400)}));
}

async function adjustInventory(env: Env, admin: AuthenticatedAdmin, body: Record<string, string>): Promise<BookRecord> {
  const bookId = text(body.bookId, 120);
  const book = await getStoreBookById(env, bookId);
  if (!book) throw new HttpError(404, "Book not found.");
  const delta = Math.trunc(Number(body.change || 0));
  if (!delta) throw new HttpError(400, "Enter an inventory adjustment other than zero.");
  const next = book.stock + delta;
  if (next < 0) throw new HttpError(400, "Inventory cannot be reduced below zero.");
  const nextStatus = !book.preorder && book.status !== "Draft" && book.status !== "Archived" ? (next > 0 ? "Published" : "Out of Stock") : book.status;
  await env.DB.prepare("UPDATE books SET stock = ?2, status = ?3, updated_at = datetime('now') WHERE id = ?1")
    .bind(bookId, next, nextStatus)
    .run();
  await env.DB.prepare(
    "INSERT INTO inventory_events (id, created_at, book_id, sku, title, change_qty, previous_qty, new_qty, reason, order_number, admin_email, notes) VALUES (?1, datetime('now'), ?2, ?3, ?4, ?5, ?6, ?7, ?8, '', ?9, ?10)",
  )
    .bind(crypto.randomUUID(), bookId, book.sku, book.title, delta, book.stock, next, text(body.reason, 200) || "Admin adjustment", admin.email, text(body.notes, 1000))
    .run();
  const updated = await getStoreBookById(env, bookId);
  if (!updated) throw new Error("Book could not be reloaded after adjusting inventory.");
  return updated;
}

async function listOrders(env: Env, limit: number, offset = 0) {
  const rows = await env.DB.prepare(
    "SELECT order_number AS orderNumber, square_order_id AS squareOrderId, square_payment_id AS squarePaymentId, created_at AS date, customer_name AS customer, customer_email AS email, subtotal, shipping, tax, total, payment_status AS paymentStatus, fulfillment_status AS fulfillmentStatus, tracking_number AS trackingNumber, shipping_address AS shippingAddress, notes FROM orders ORDER BY datetime(created_at) DESC, order_number DESC LIMIT ?1 OFFSET ?2",
  ).bind(limit, offset).all<Record<string, unknown>>();
  const orders = rows.results || [];
  if (!orders.length) return orders;

  const orderNumbers = orders.map((order) => text(order.orderNumber, 120));
  const placeholders = orderNumbers.map((_, index) => `?${index + 1}`).join(",");
  const itemRows = await env.DB.prepare(
    `SELECT order_number AS orderNumber, book_id AS bookId, sku, title, format, quantity, unit_price AS unitPrice, line_total AS lineTotal FROM order_items WHERE order_number IN (${placeholders})`,
  )
    .bind(...orderNumbers)
    .all<Record<string, unknown>>();

  const itemsByOrder = new Map<string, Record<string, unknown>[]>();
  for (const item of itemRows.results || []) {
    const key = text(item.orderNumber, 120);
    if (!itemsByOrder.has(key)) itemsByOrder.set(key, []);
    itemsByOrder.get(key)!.push(item);
  }
  return orders.map((order) => ({ ...order, items: itemsByOrder.get(text(order.orderNumber, 120)) || [] }));
}

export const FULFILLMENT_STATUSES = ["Unfulfilled", "Processing", "Shipped", "Fulfilled", "Cancelled"] as const;

async function updateFulfillment(env: Env, orderNumber: string, body: Record<string, string>) {
  const key = text(orderNumber, 120);
  const requested = text(body.fulfillmentStatus, 80) || "Unfulfilled";
  const status = FULFILLMENT_STATUSES.find((value) => value.toLowerCase() === requested.toLowerCase());
  if (!status) throw new HttpError(400, "Choose a valid fulfillment status: " + FULFILLMENT_STATUSES.join(", ") + ".");
  const existing = await env.DB.prepare("SELECT notes, payment_status AS paymentStatus FROM orders WHERE order_number = ?1").bind(key).first<{ notes: string | null; paymentStatus: string }>();
  if (!existing) throw new HttpError(404, "Order not found.");
  if (["Processing", "Shipped", "Fulfilled"].includes(status) && existing.paymentStatus !== "Paid") throw new HttpError(409, "Only settled paid orders can be fulfilled.");
  // Notes are only replaced when the client sends them, so a status save never wipes existing notes.
  const notes = typeof body.notes === "string" ? text(body.notes, 4000) : text(existing.notes, 4000);
  await env.DB.prepare("UPDATE orders SET fulfillment_status = ?2, tracking_number = ?3, notes = ?4 WHERE order_number = ?1")
    .bind(key, status, text(body.trackingNumber, 200), notes)
    .run();
  return await env.DB.prepare(
    "SELECT order_number AS orderNumber, square_order_id AS squareOrderId, square_payment_id AS squarePaymentId, created_at AS date, customer_name AS customer, customer_email AS email, subtotal, shipping, tax, total, payment_status AS paymentStatus, fulfillment_status AS fulfillmentStatus, tracking_number AS trackingNumber, shipping_address AS shippingAddress, notes FROM orders WHERE order_number = ?1",
  ).bind(key).first();
}
async function getNewsletterBuilderState(env: Env, admin: AuthenticatedAdmin) {
  const books = (await listAllStoreBooks(env)).filter((book) => book.status !== "Archived").map((book) => ({ bookId: book.bookId, title: book.title, author: book.author, shortDescription: book.shortDescription || book.synopsis, imageUrl: book.imageUrl, status: book.status }));
  const bookBuzzTargets = await env.DB.prepare(
    "SELECT title, COUNT(*) AS signups FROM form_submissions WHERE form_type = 'bookNotification' AND title != '' AND status != 'Unsubscribed' GROUP BY title ORDER BY signups DESC, title ASC",
  ).all<{ title: string; signups: number }>();
  const campaigns = await env.DB.prepare(
    "SELECT campaign_id AS campaignId, created_at AS createdAt, updated_at AS updatedAt, status, title, subject, preview_text AS previewText, audience, target_type AS targetType, target_value AS targetValue, from_name AS fromName, hero_message AS heroMessage, hero_cta_label AS heroCtaLabel, hero_cta_url AS heroCtaUrl, featured_book_id AS featuredBookId, featured_book_title AS featuredBookTitle, featured_book_description AS featuredBookDescription, featured_book_image_url AS featuredBookImageUrl, featured_cta_label AS featuredCtaLabel, featured_cta_url AS featuredCtaUrl, quick1_title AS quick1Title, quick1_text AS quick1Text, quick1_url AS quick1Url, quick2_title AS quick2Title, quick2_text AS quick2Text, quick2_url AS quick2Url, closing_note AS closingNote, send_date AS sendDate, send_time AS sendTime, time_zone AS timeZone, scheduled_at AS scheduledAt, sent_at AS sentAt, recipients, sent, failed, last_error AS lastError FROM newsletter_campaigns ORDER BY updated_at DESC LIMIT 30",
  ).all();
  return {
    subscriberCount: await countQuery(env, "SELECT COUNT(*) AS count FROM newsletter_subscribers WHERE status = 'active' AND consent = 1"),
    adminEmail: admin.email,
    siteUrl: firstUrlValue(env.SITE_URL),
    books,
    bookBuzzTargets: bookBuzzTargets.results || [],
    campaigns: campaigns.results || [],
    defaults: { ...NEWSLETTER_DEFAULTS, fromName: "Jackrabbit Punkin Publishing LLC", heroCtaUrl: firstUrlValue(env.SITE_URL), quick1Url: firstUrlValue(env.SITE_URL), quick2Url: firstUrlValue(env.SITE_URL) },
  };
}

async function saveNewsletterCampaign(env: Env, body: Record<string, string>): Promise<NewsletterCampaignRecord> {
  const campaignId = text(body.campaignId, 120) || "NL-" + crypto.randomUUID().slice(0, 8).toUpperCase();
  const normalized = normalizeNewsletterPayload(body);
  const saved = await env.DB.prepare(
    `INSERT INTO newsletter_campaigns (
      campaign_id, created_at, updated_at, status, title, subject, preview_text,
      audience, target_type, target_value, from_name, hero_message, hero_cta_label, hero_cta_url,
      featured_book_id, featured_book_title, featured_book_description, featured_book_image_url,
      featured_cta_label, featured_cta_url, quick1_title, quick1_text, quick1_url,
      quick2_title, quick2_text, quick2_url, closing_note, send_date, send_time,
      time_zone, scheduled_at, sent_at, recipients, sent, failed, last_error
    ) VALUES (?1, COALESCE((SELECT created_at FROM newsletter_campaigns WHERE campaign_id = ?1), datetime('now')), datetime('now'), ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, COALESCE((SELECT sent_at FROM newsletter_campaigns WHERE campaign_id = ?1), ''), COALESCE((SELECT recipients FROM newsletter_campaigns WHERE campaign_id = ?1), 0), COALESCE((SELECT sent FROM newsletter_campaigns WHERE campaign_id = ?1), 0), COALESCE((SELECT failed FROM newsletter_campaigns WHERE campaign_id = ?1), 0), '')
    ON CONFLICT(campaign_id) DO UPDATE SET
      updated_at = datetime('now'),
      status = excluded.status,
      title = excluded.title,
      subject = excluded.subject,
      preview_text = excluded.preview_text,
      audience = excluded.audience,
      target_type = excluded.target_type,
      target_value = excluded.target_value,
      from_name = excluded.from_name,
      hero_message = excluded.hero_message,
      hero_cta_label = excluded.hero_cta_label,
      hero_cta_url = excluded.hero_cta_url,
      featured_book_id = excluded.featured_book_id,
      featured_book_title = excluded.featured_book_title,
      featured_book_description = excluded.featured_book_description,
      featured_book_image_url = excluded.featured_book_image_url,
      featured_cta_label = excluded.featured_cta_label,
      featured_cta_url = excluded.featured_cta_url,
      quick1_title = excluded.quick1_title,
      quick1_text = excluded.quick1_text,
      quick1_url = excluded.quick1_url,
      quick2_title = excluded.quick2_title,
      quick2_text = excluded.quick2_text,
      quick2_url = excluded.quick2_url,
      closing_note = excluded.closing_note,
      send_date = excluded.send_date,
      send_time = excluded.send_time,
      time_zone = excluded.time_zone,
      scheduled_at = excluded.scheduled_at,
      last_error = ''
    WHERE newsletter_campaigns.delivery_snapshot = '' AND newsletter_campaigns.status IN ('Draft', 'Scheduled', 'Cancelled')`,
  )
    .bind(campaignId, normalized.status, normalized.title, normalized.subject, normalized.previewText, normalized.audience, normalized.targetType, normalized.targetValue, normalized.fromName, normalized.heroMessage, normalized.heroCtaLabel, normalized.heroCtaUrl, normalized.featuredBookId, normalized.featuredBookTitle, normalized.featuredBookDescription, normalized.featuredBookImageUrl, normalized.featuredCtaLabel, normalized.featuredCtaUrl, normalized.quick1Title, normalized.quick1Text, normalized.quick1Url, normalized.quick2Title, normalized.quick2Text, normalized.quick2Url, normalized.closingNote, normalized.sendDate, normalized.sendTime, normalized.timeZone, normalized.scheduledAt)
    .run();
  if (!saved.meta?.changes) throw new HttpError(409, "This campaign has already entered delivery. Duplicate it to send different content.");
  const campaign = await env.DB.prepare(
    "SELECT campaign_id AS campaignId, created_at AS createdAt, updated_at AS updatedAt, status, title, subject, preview_text AS previewText, audience, target_type AS targetType, target_value AS targetValue, from_name AS fromName, hero_message AS heroMessage, hero_cta_label AS heroCtaLabel, hero_cta_url AS heroCtaUrl, featured_book_id AS featuredBookId, featured_book_title AS featuredBookTitle, featured_book_description AS featuredBookDescription, featured_book_image_url AS featuredBookImageUrl, featured_cta_label AS featuredCtaLabel, featured_cta_url AS featuredCtaUrl, quick1_title AS quick1Title, quick1_text AS quick1Text, quick1_url AS quick1Url, quick2_title AS quick2Title, quick2_text AS quick2Text, quick2_url AS quick2Url, closing_note AS closingNote, send_date AS sendDate, send_time AS sendTime, time_zone AS timeZone, scheduled_at AS scheduledAt, sent_at AS sentAt, recipients, sent, failed, last_error AS lastError FROM newsletter_campaigns WHERE campaign_id = ?1",
  ).bind(campaignId).first<NewsletterCampaignRecord>();
  if (!campaign) throw new Error("Campaign could not be reloaded after saving.");
  return campaign;
}

function newsletterSchedule(sendDate: string, sendTime: string, timeZone: string): string {
  if (!sendDate && !sendTime) return "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sendDate) || !/^\d{2}:\d{2}$/.test(sendTime)) throw new HttpError(400, "Enter a valid newsletter date and time.");
  const desired = Date.parse(sendDate + "T" + sendTime + ":00Z");
  if (!Number.isFinite(desired)) throw new HttpError(400, "Enter a valid newsletter date and time.");
  let formatter: Intl.DateTimeFormat;
  try { formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }); }
  catch { throw new HttpError(400, "Choose a valid newsletter time zone."); }
  const localParts = (instant: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map((part) => [part.type, part.value]));
    return parts.year + "-" + parts.month + "-" + parts.day + "T" + parts.hour + ":" + parts.minute;
  };
  let instant = desired;
  for (let attempt = 0; attempt < 4; attempt++) instant += desired - Date.parse(localParts(instant) + ":00Z");
  if (localParts(instant) !== sendDate + "T" + sendTime) throw new HttpError(400, "That local time does not exist in this time zone. Choose another time.");
  return new Date(instant).toISOString();
}

function normalizeNewsletterPayload(body: Record<string, string>) {
  const subject = text(body.subject, 180);
  if (!subject) throw new HttpError(400, "Email subject is required.");
  const sendDate = text(body.sendDate, 20);
  const sendTime = text(body.sendTime, 20);
  const timeZone = text(body.timeZone, 80) || NEWSLETTER_DEFAULTS.timeZone;
  const scheduledAt = newsletterSchedule(sendDate, sendTime, timeZone);
  if (text(body.status, 40) === "Scheduled" && !scheduledAt) throw new HttpError(400, "A scheduled newsletter needs a date and time.");
  return {
    status: text(body.status, 40) === "Scheduled" || (!body.status && sendDate && sendTime) ? "Scheduled" : "Draft",
    title: text(body.title, 180) || NEWSLETTER_DEFAULTS.title,
    subject,
    previewText: text(body.previewText, 240),
    audience: text(body.audience, 120) || NEWSLETTER_DEFAULTS.audience,
    targetType: text(body.targetType, 40) === "book_interest" ? "book_interest" : "all",
    targetValue: text(body.targetValue, 240),
    fromName: text(body.fromName, 120) || "Jackrabbit Punkin Publishing LLC",
    heroMessage: text(body.heroMessage, 3000),
    heroCtaLabel: text(body.heroCtaLabel, 100),
    heroCtaUrl: safeUrl(body.heroCtaUrl),
    featuredBookId: text(body.featuredBookId, 120),
    featuredBookTitle: text(body.featuredBookTitle, 240),
    featuredBookDescription: text(body.featuredBookDescription, 3000),
    featuredBookImageUrl: safeUrl(body.featuredBookImageUrl),
    featuredCtaLabel: text(body.featuredCtaLabel, 100),
    featuredCtaUrl: safeUrl(body.featuredCtaUrl),
    quick1Title: text(body.quick1Title, 180),
    quick1Text: text(body.quick1Text, 1500),
    quick1Url: safeUrl(body.quick1Url),
    quick2Title: text(body.quick2Title, 180),
    quick2Text: text(body.quick2Text, 1500),
    quick2Url: safeUrl(body.quick2Url),
    closingNote: text(body.closingNote, 2000),
    sendDate,
    sendTime,
    timeZone,
    scheduledAt,
  };
}

async function listAdmins(env: Env): Promise<AdminUser[]> {
  await env.DB.prepare("UPDATE admin_invitations SET status = 'Expired', token_hash = '', updated_at = datetime('now') WHERE status = 'Pending' AND julianday(expires_at) <= julianday('now')").run();
  const rows = await env.DB.prepare(
    "SELECT email, role, display_name AS displayName, full_name AS name, avatar_url AS avatarUrl, created_at AS createdAt, updated_at AS updatedAt FROM admins ORDER BY email ASC",
  ).all<AdminUser>();
  const active = (rows.results || []).map((row) => ({ ...row, status: "Active" }));
  const invites = await env.DB.prepare(
    "SELECT id AS invitationId, email, first_name AS firstName, last_name AS lastName, role, expires_at AS expiresAt, created_at AS createdAt, updated_at AS updatedAt FROM admin_invitations WHERE status = 'Pending' ORDER BY email ASC",
  ).all<{ invitationId: string; email: string; firstName: string; lastName: string; role: AdminRole; expiresAt: string; createdAt: string; updatedAt: string }>();
  return active.concat((invites.results || []).map((invite) => ({
    ...invite, name: [invite.firstName, invite.lastName].filter(Boolean).join(" "),
    displayName: [invite.firstName, invite.lastName].filter(Boolean).join(" "),
    avatarUrl: "", status: "Pending",
  }))).sort((a, b) => a.email.localeCompare(b.email));
}

async function createAdminInvitation(env: Env, actor: AuthenticatedAdmin, body: Record<string, unknown>) {
  const email = text(body.email, 320).toLowerCase();
  const firstName = text(body.firstName, 100);
  const lastName = text(body.lastName, 100);
  const role = text(body.role, 40) as AdminRole;
  if (!isValidEmail(email)) throw new HttpError(400, "Enter a valid email address.");
  if (!firstName || !lastName) throw new HttpError(400, "Enter the administrator's first and last name.");
  if (!ADMIN_ROLE_ORDER.includes(role)) throw new HttpError(400, "Select a valid admin role.");
  await env.DB.prepare("UPDATE admin_invitations SET status = 'Expired', token_hash = '', updated_at = datetime('now') WHERE status = 'Pending' AND julianday(expires_at) <= julianday('now')").run();
  await env.DB.prepare("UPDATE admin_invitations SET status = 'Expired', token_hash = '', updated_at = datetime('now') WHERE status = 'Pending' AND julianday(expires_at) <= julianday('now')").run();
  const existing = await env.DB.prepare("SELECT email FROM admins WHERE lower(email) = ?1").bind(email).first();
  if (existing) throw new HttpError(409, "This email already has admin access.");
  const pending = await env.DB.prepare("SELECT id FROM admin_invitations WHERE lower(email) = ?1 AND status = 'Pending' AND julianday(expires_at) > julianday('now')").bind(email).first();
  if (pending) throw new HttpError(409, "A pending invitation already exists for this email.");
  const id = crypto.randomUUID();
  const token = randomInvitationToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const inviteUrl = new URL("/admin/invite.html", firstUrlValue(env.SITE_URL) || "https://jackrabbitpunkinpublishing.com");
  inviteUrl.searchParams.set("token", token);
  await env.DB.prepare(
    "INSERT INTO admin_invitations (id, email, first_name, last_name, role, token_hash, status, expires_at, invited_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'Pending', ?7, ?8, datetime('now'), datetime('now'))",
  ).bind(id, email, firstName, lastName, role, await hashInvitationToken(token), expiresAt, actor.email).run();
  try {
    await sendAdminInvitationEmail(env, { email, firstName, role, inviteUrl: inviteUrl.toString(), expiresAt, id });
  } catch (error) {
    await env.DB.prepare("DELETE FROM admin_invitations WHERE id = ?1 AND status = 'Pending'").bind(id).run();
    throw new HttpError(502, "The invitation was not saved because the email could not be sent. " + getErrorMessage(error));
  }
  await writeAuditLog(env, actor, "admin_invited", "admin_invitation", email, "Admin invitation sent with role " + role + ".");
  return { id, email, firstName, lastName, role, status: "Pending", expiresAt };
}

async function updateAdminInvitation(env: Env, actor: AuthenticatedAdmin, id: string, body: Record<string, unknown>) {
  const current = await env.DB.prepare("SELECT id FROM admin_invitations WHERE id = ?1 AND status = 'Pending'").bind(id).first<{ id: string }>();
  if (!current) throw new HttpError(404, "Pending invitation not found.");
  const email = text(body.email, 320).toLowerCase();
  const firstName = text(body.firstName, 100);
  const lastName = text(body.lastName, 100);
  const role = text(body.role, 40) as AdminRole;
  if (!isValidEmail(email) || !firstName || !lastName) throw new HttpError(400, "Enter a valid email address and first and last name.");
  if (!ADMIN_ROLE_ORDER.includes(role)) throw new HttpError(400, "Select a valid admin role.");
  const existing = await env.DB.prepare("SELECT email FROM admins WHERE lower(email) = ?1").bind(email).first();
  if (existing) throw new HttpError(409, "This email already has admin access.");
  const duplicate = await env.DB.prepare("SELECT id FROM admin_invitations WHERE lower(email) = ?1 AND id != ?2 AND status = 'Pending' AND julianday(expires_at) > julianday('now')").bind(email, id).first();
  if (duplicate) throw new HttpError(409, "A pending invitation already exists for this email.");
  const token = randomInvitationToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const inviteUrl = new URL("/admin/invite.html", firstUrlValue(env.SITE_URL) || "https://jackrabbitpunkinpublishing.com");
  inviteUrl.searchParams.set("token", token);
  try {
    await sendAdminInvitationEmail(env, { email, firstName, role, inviteUrl: inviteUrl.toString(), expiresAt, id });
  } catch (error) {
    throw new HttpError(502, "The invitation email could not be sent. " + getErrorMessage(error));
  }
  const saved = await env.DB.prepare("UPDATE admin_invitations SET email = ?1, first_name = ?2, last_name = ?3, role = ?4, token_hash = ?5, expires_at = ?6, updated_at = datetime('now') WHERE id = ?7 AND status = 'Pending'")
    .bind(email, firstName, lastName, role, await hashInvitationToken(token), expiresAt, id).run();
  if (!saved.meta?.changes) throw new HttpError(409, "Invitation changed while it was being edited. Please reload.");
  await writeAuditLog(env, actor, "admin_invitation_updated", "admin_invitation", email, "Admin invitation updated and resent.");
  return { id, email, firstName, lastName, role, status: "Pending", expiresAt };
}

async function acceptAdminInvitation(request: Request, env: Env, body: Record<string, unknown>) {
  const token = text(body.token, 200);
  if (!token || !env.DB) throw new HttpError(400, "This invitation link is invalid or expired.");
  await enforcePublicRateLimit(request, env, "admin-invitation-accept", 10, 600);
  const tokenHash = await hashInvitationToken(token);
  const invite = await env.DB.prepare(
    "SELECT id, email, first_name AS firstName, last_name AS lastName, role FROM admin_invitations WHERE token_hash = ?1 AND status = 'Pending' AND julianday(expires_at) > julianday('now')",
  ).bind(tokenHash).first<{ id: string; email: string; firstName: string; lastName: string; role: AdminRole }>();
  if (!invite) throw new HttpError(410, "This invitation link is invalid, expired, or already used.");
  const existing = await env.DB.prepare("SELECT email FROM admins WHERE lower(email) = ?1").bind(invite.email).first();
  if (existing) throw new HttpError(409, "This email already has admin access.");
  const consumed = await env.DB.prepare(
    "UPDATE admin_invitations SET status = 'Accepted', token_hash = '', accepted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?1 AND status = 'Pending' AND token_hash = ?2 AND julianday(expires_at) > julianday('now')",
  ).bind(invite.id, tokenHash).run();
  if (!consumed.meta?.changes) throw new HttpError(410, "This invitation link has already been used or expired.");
  try {
    await env.DB.prepare(
      "INSERT INTO admins (email, role, display_name, full_name, created_at, updated_at) VALUES (?1, ?2, ?3, ?3, datetime('now'), datetime('now')) ON CONFLICT(email) DO NOTHING",
    ).bind(invite.email, invite.role, [invite.firstName, invite.lastName].join(" ")).run();
  } catch (error) {
    await env.DB.prepare("UPDATE admin_invitations SET status = 'Pending', accepted_at = NULL WHERE id = ?1 AND status = 'Accepted'").bind(invite.id).run();
    throw error;
  }
  return json(request, env, { ok: true, email: invite.email });
}

function randomInvitationToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

async function hashInvitationToken(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

async function sendAdminInvitationEmail(
  env: Env,
  invite: { email: string; firstName: string; role: AdminRole; inviteUrl: string; expiresAt: string; id: string },
) {
  const name = invite.firstName.replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[character] || character));
  const expiry = new Date(invite.expiresAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";
  await sendEmail(env, {
    to: invite.email,
    subject: "Your Jackrabbit Punkin Publishing admin invitation",
    text: "Hi " + invite.firstName + ",\n\nYou have been invited as a " + invite.role + ". Accept your invitation within 7 days: " + invite.inviteUrl + "\n\nThis single-use link can only be used once.",
    html: "<p>Hi " + name + ",</p><p>You have been invited to the Jackrabbit Punkin Publishing admin workspace as a <strong>" + invite.role + "</strong>.</p><p><a href=\"" + invite.inviteUrl + "\">Accept invitation</a></p><p>This single-use link expires in 7 days (by " + expiry + ").</p>",
    replyTo: env.ADMIN_NOTIFICATION_EMAIL || env.MAIL_FROM_EMAIL,
    fromName: "Jackrabbit Punkin Publishing",
    fromEmail: env.MAIL_FROM_EMAIL,
    idempotencyKey: "admin-invitation:" + invite.id + ":" + invite.email + ":" + invite.expiresAt,
  });
}

async function saveAdmin(env: Env, actor: AuthenticatedAdmin, body: Record<string, string>): Promise<AdminUser> {
  const email = text(body.email, 320).toLowerCase();
  const role = text(body.role, 40) as AdminRole;
  if (!isValidEmail(email)) throw new HttpError(400, "Enter a valid email address.");
  if (!ADMIN_ROLE_ORDER.includes(role)) throw new HttpError(400, "Select a valid admin role.");
  try {
    await env.DB.prepare(
      `INSERT INTO admins (email, role, display_name, full_name, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, datetime('now'), datetime('now'))
     ON CONFLICT(email) DO UPDATE SET role = excluded.role, display_name = excluded.display_name, full_name = excluded.full_name, updated_at = datetime('now')`,
    )
      .bind(email, role, text(body.displayName, 200), text(body.name, 200) || text(body.displayName, 200))
      .run();
  } catch (error) {
    if (getErrorMessage(error).includes("The last owner cannot be demoted")) throw new HttpError(409, "The last owner cannot be demoted.");
    throw error;
  }
  const admin = await env.DB.prepare(
    "SELECT email, role, display_name AS displayName, full_name AS name, avatar_url AS avatarUrl, created_at AS createdAt, updated_at AS updatedAt FROM admins WHERE email = ?1",
  ).bind(email).first<AdminUser>();
  if (!admin) throw new Error("Admin could not be reloaded after saving.");
  await writeAuditLog(env, actor, "admin_saved", "admin", email, "Admin access saved with role " + role + ".");
  return admin;
}

async function buildSubmissionEmails(env: Env, formType: FormType, record: ReturnType<typeof normalizeFormRecord>) {
  const messages: Array<Parameters<typeof sendEmail>[1]> = [];
  const submitterEmail = record.email.toLowerCase();
  if (formType !== "bookNotification") {
    const adminMessage = buildAdminMessage(formType, record, firstUrlValue(env.SITE_URL));
    const recipients = formType === "contact"
      ? [...new Set(String(env.CONTACT_NOTIFICATION_EMAILS || env.ADMIN_NOTIFICATION_EMAIL)
          .split(",").map(email => email.trim().toLowerCase()).filter(Boolean))]
      : [env.ADMIN_NOTIFICATION_EMAIL];
    if (formType === "contact" && (!recipients.length || recipients.some(email => !isValidEmail(email)))) {
      throw new HttpError(503, "Contact notification recipients are not configured correctly.");
    }
    // Each recipient gets its own frozen outbox job and independent delivery retry.
    for (const to of recipients) {
      messages.push({ to, subject: adminMessage.subject, html: adminMessage.html, text: adminMessage.text, replyTo: isValidEmail(submitterEmail) ? submitterEmail : env.ADMIN_NOTIFICATION_EMAIL, fromName: "Jackrabbit Punkin Publishing Website" });
    }
  }
  if (isValidEmail(submitterEmail)) {
    const userMessage = buildUserMessage(formType, record, firstUrlValue(env.SITE_URL), await getUnsubscribeUrl(env, submitterEmail));
    messages.push({ to: submitterEmail, subject: userMessage.subject, html: userMessage.html, text: userMessage.text, replyTo: env.ADMIN_NOTIFICATION_EMAIL, fromName: "Jackrabbit Punkin Publishing LLC" });
  }
  return messages;
}

function pdfLatin1ToBytes(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length);
  for (let index = 0; index < value.length; index += 1) {
    bytes[index] = value.charCodeAt(index) & 0xff;
  }
  return bytes;
}

function pdfBytesToLatin1(bytes: Uint8Array): string {
  let value = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    for (const byte of chunk) value += String.fromCharCode(byte);
  }
  return value;
}

function pdfString(value: string): string {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/([\\()])/g, "\\$1");
}

function getPdfObject(source: string, objectNumber: number): string {
  const expression = new RegExp(
    `[\\r\\n]${objectNumber} 0 obj[\\r\\n]([\\s\\S]*?)[\\r\\n]endobj`,
  );
  const match = source.match(expression);
  if (!match) throw new Error("Certificate PDF object " + objectNumber + " was not found.");
  return match[1];
}

function buildCertificateAppearance(
  width: number,
  height: number,
  fontSize: number,
  value: string,
  alignment: "left" | "center" = "left",
): string {
  const escaped = pdfString(value);
  const estimatedTextWidth = Math.min(width - 6, value.length * fontSize * 0.52);
  const textX = alignment === "center"
    ? Math.max(3, Math.round((width - estimatedTextWidth) / 2))
    : 3;
  const stream = `q\nBT\n/TiIt ${fontSize} Tf\n0.121569 0.235294 0.533333 rg\n${textX} ${Math.max(4, Math.round((height - fontSize) / 2))} Td\n(${escaped}) Tj\nET\nQ\n`;
  return `<< /BBox [0 0 ${width} ${height}] /FormType 1 /Length ${stream.length} /Matrix [1 0 0 1 0 0] /Resources << /Font << /TiIt 13 0 R >> /ProcSet [/PDF /Text] >> /Subtype /Form /Type /XObject >>\nstream\n${stream}endstream`;
}

function fillSponsorCertificate(template: ArrayBuffer, recipient: string, date: string): Uint8Array {
  const original = pdfBytesToLatin1(new Uint8Array(template));
  const startXrefMatches = [...original.matchAll(/startxref[\r\n]+(\d+)/g)];
  const originalStartXref = startXrefMatches.at(-1)?.[1];
  if (!originalStartXref) throw new Error("Certificate PDF xref pointer was not found.");

  const updatedObjects = new Map<number, string>();
  updatedObjects.set(9, getPdfObject(original, 9).replace(">>/Fields[", ">>/NeedAppearances true/Fields["));
  for (const [objectNumber, value] of [[11, recipient], [15, date]] as const) {
    updatedObjects.set(
      objectNumber,
      getPdfObject(original, objectNumber)
        .replace("/V()", `/V(${pdfString(value)})`)
        .replace("/Ff 0", "/Ff 1"),
    );
  }
  const recipientFontSize = Math.min(23, Math.max(10, Math.floor(340 / Math.max(1, recipient.length * 0.52))));
  updatedObjects.set(12, buildCertificateAppearance(360, 32, recipientFontSize, recipient, "center"));
  updatedObjects.set(16, buildCertificateAppearance(150, 16, 10, date));

  let source = original;
  const objectOffsets = new Map<number, number>();
  for (const objectNumber of [9, 11, 12, 15, 16]) {
    objectOffsets.set(objectNumber, source.length);
    source += `${objectNumber} 0 obj\n${updatedObjects.get(objectNumber)}\nendobj\n`;
  }

  const xrefOffset = source.length;
  const xref = [
    "xref\n",
    "9 1\n",
    String(objectOffsets.get(9)).padStart(10, "0") + " 00000 n \n",
    "11 2\n",
    String(objectOffsets.get(11)).padStart(10, "0") + " 00000 n \n",
    String(objectOffsets.get(12)).padStart(10, "0") + " 00000 n \n",
    "15 2\n",
    String(objectOffsets.get(15)).padStart(10, "0") + " 00000 n \n",
    String(objectOffsets.get(16)).padStart(10, "0") + " 00000 n \n",
  ].join("");
  const sizeMatches = [...original.matchAll(/\/Size(\d+)/g)];
  const pdfSize = sizeMatches.at(-1)?.[1] || "62";
  const trailer = `trailer\n<</Size ${pdfSize}/Root 8 0 R/Prev ${originalStartXref}>>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return pdfLatin1ToBytes(source + xref + trailer);
}

function formatSponsorCertificateDate(value: string): string {
  const date = new Date(value);
  const validDate = Number.isFinite(date.getTime()) ? date : new Date();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: SPONSOR_CERTIFICATE_TIME_ZONE,
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(validDate);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.month} ${values.day}, ${values.year} at ${values.hour}:${values.minute} ${values.dayPeriod}`;
}

function pdfBytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    for (const byte of chunk) binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

async function sendSponsorCertificateIfEligible(
  env: Env,
  sponsorId: string,
  paymentTimestamp: string,
): Promise<void> {
  const sponsor = await env.DB.prepare(
    "SELECT package, payer_name AS payerName, payer_email AS payerEmail, mailing_address AS mailingAddress, certificate_status AS certificateStatus, admin_notes AS adminNotes FROM sponsors WHERE id = ?1",
  )
    .bind(sponsorId)
    .first<{ package: string; payerName: string; payerEmail: string; mailingAddress: string; certificateStatus: string; adminNotes: string }>();
  if (!sponsor || !SPONSOR_CERTIFICATE_PACKAGES.has(sponsor.package as SponsorPackageKey)) return;
  // QA sponsor payments are settled in Square Sandbox but must never trigger certificate emails.
  if (sponsor.adminNotes?.startsWith("[TEST DATA ")) return;
  if (sponsor.certificateStatus === "sent") return;

  const lockId = crypto.randomUUID();
  const claimed = await env.DB.prepare(`UPDATE sponsors SET certificate_status = 'sending', certificate_error = '',
    certificate_first_attempt_at = CASE WHEN certificate_first_attempt_at = '' THEN datetime('now') ELSE certificate_first_attempt_at END,
    certificate_lock_id = ?2, certificate_lock_until = datetime('now', '+3 minutes'), updated_at = datetime('now')
    WHERE id = ?1 AND certificate_status != 'sent'
      AND (certificate_lock_until = '' OR datetime(certificate_lock_until) <= datetime('now'))
      AND (certificate_first_attempt_at != '' OR certificate_status NOT IN ('sending', 'error'))
      AND (certificate_first_attempt_at = '' OR datetime(certificate_first_attempt_at) > datetime('now', '-23 hours'))
    RETURNING id`).bind(sponsorId, lockId).first();
  if (!claimed) throw new Error("Certificate delivery is in progress or requires provider review before another send.");

  try {
    if (!isValidEmail(sponsor.payerEmail)) {
      throw new Error("The paid sponsor does not have a valid certificate email address.");
    }
    if (!text(sponsor.mailingAddress, 1200)) {
      throw new Error("The paid Literacy Trailblazer does not have a mailing address for the certificate.");
    }
    if (!isValidEmail(env.ADMIN_NOTIFICATION_EMAIL)) {
      throw new Error("The admin notification email is not configured for certificate preparation.");
    }
    const assetUrl = new URL(SPONSOR_CERTIFICATE_ASSET_PATH, firstUrlValue(env.SITE_URL)).toString();
    const templateResponse = await env.ASSETS.fetch(new Request(assetUrl));
    if (!templateResponse.ok) {
      throw new Error("Certificate template could not be loaded from static assets.");
    }
    const certificateRecipient = text(sponsor.payerName, 100) || "Read It Forward Sponsor";
    const certificateDate = formatSponsorCertificateDate(paymentTimestamp);
    const certificate = fillSponsorCertificate(
      await templateResponse.arrayBuffer(),
      certificateRecipient,
      certificateDate,
    );
    const safeName = escapeHtml(certificateRecipient);
    const safeAddress = escapeHtml(text(sponsor.mailingAddress, 1200)).replace(/\n/g, "<br>");
    await sendEmail(env, {
      to: env.ADMIN_NOTIFICATION_EMAIL,
      subject: "Prepare Literacy Trailblazer Certificate | " + certificateRecipient,
      text: [
        "A Literacy Trailblazer sponsorship has been paid.",
        "Prepare, sign, and mail the attached JPP Certificate of Appreciation within 3–4 business days.",
        "Recipient: " + certificateRecipient,
        "Mailing address:",
        text(sponsor.mailingAddress, 1200),
        "Payment date: " + certificateDate,
      ].join("\n"),
      html: `<p>A <strong>Literacy Trailblazer</strong> sponsorship has been paid.</p><p>Please prepare, sign, and mail the attached JPP Certificate of Appreciation within 3–4 business days.</p><p><strong>Recipient:</strong> ${safeName}<br><strong>Mailing address:</strong><br>${safeAddress}<br><strong>Payment date:</strong> ${certificateDate}</p>`,
      replyTo: sponsor.payerEmail,
      fromName: "Jackrabbit Punkin Publishing LLC",
      idempotencyKey: "sponsor-certificate-admin-" + sponsorId,
      attachments: [{
        filename: "JPP_Certificate_of_Appreciation_v1.pdf",
        content: pdfBytesToBase64(certificate),
      }],
    });
    await sendEmail(env, {
      to: sponsor.payerEmail,
      subject: "Your JPP Certificate of Appreciation is being prepared",
      text: [
        "Thank you for supporting JPP's Read It Forward Program.",
        "Your personalized Literacy Trailblazer Certificate of Appreciation is being prepared, signed, and will be mailed within 3–4 business days after your sponsorship is confirmed.",
        "Recipient: " + certificateRecipient,
        "Payment date: " + certificateDate,
      ].join("\n"),
      html: `<p>Thank you for supporting JPP's <strong>Read It Forward Program</strong>.</p><p>Your personalized Literacy Trailblazer Certificate of Appreciation is being prepared, signed, and will be mailed within 3–4 business days after your sponsorship is confirmed.</p><p><strong>Recipient:</strong> ${safeName}<br><strong>Payment date:</strong> ${certificateDate}</p>`,
      replyTo: env.ADMIN_NOTIFICATION_EMAIL,
      fromName: "Jackrabbit Punkin Publishing LLC",
      idempotencyKey: "sponsor-certificate-confirmation-" + sponsorId,
    });
    await env.DB.prepare(
      "UPDATE sponsors SET certificate_status = 'sent', certificate_sent_at = datetime('now'), certificate_error = '', updated_at = datetime('now') WHERE id = ?1 AND certificate_lock_id = ?2",
    )
      .bind(sponsorId, lockId)
      .run();
  } catch (error) {
    await env.DB.prepare(
      "UPDATE sponsors SET certificate_status = 'error', certificate_error = ?2, updated_at = datetime('now') WHERE id = ?1 AND certificate_lock_id = ?3",
    )
      .bind(sponsorId, getErrorMessage(error).slice(0, 500), lockId)
      .run();
    throw error;
  } finally {
    await env.DB.prepare("UPDATE sponsors SET certificate_lock_id = '', certificate_lock_until = '' WHERE id = ?1 AND certificate_lock_id = ?2").bind(sponsorId, lockId).run();
  }
}
type CustomerResource = (typeof RESOURCE_CATALOG)[number];

function customerSessionSecret(env: Env): string {
  return text(env.CUSTOMER_SESSION_SECRET || env.ADMIN_SESSION_SECRET, 300);
}


function customerAccountFromRow(row: Record<string, unknown>): CustomerAccount {
  return {
    id: text(row.id, 120),
    email: text(row.email, 320).toLowerCase(),
    displayName: text(row.displayName, 200),
    shippingAddress: text(row.shippingAddress, 2000),
    createdAt: text(row.createdAt, 80),
    updatedAt: text(row.updatedAt, 80),
    lastLoginAt: text(row.lastLoginAt, 80),
  };
}

function authenticatedCustomer(account: CustomerAccount, tokenSubject = account.id): AuthenticatedCustomer {
  return { ...account, tokenSubject };
}

async function findCustomerById(env: Env, id: string) {
  return env.DB.prepare(
    "SELECT id, email, display_name AS displayName, shipping_address AS shippingAddress, created_at AS createdAt, updated_at AS updatedAt, last_login_at AS lastLoginAt, password_salt AS passwordSalt, password_hash AS passwordHash, session_version AS sessionVersion, reset_token_hash AS resetTokenHash, reset_expires_at AS resetExpiresAt FROM customer_accounts WHERE id = ?1",
  ).bind(id).first<Record<string, unknown>>();
}

async function findCustomerByEmail(env: Env, email: string) {
  return env.DB.prepare(
    "SELECT id, email, display_name AS displayName, shipping_address AS shippingAddress, created_at AS createdAt, updated_at AS updatedAt, last_login_at AS lastLoginAt, password_salt AS passwordSalt, password_hash AS passwordHash, session_version AS sessionVersion, reset_token_hash AS resetTokenHash, reset_expires_at AS resetExpiresAt FROM customer_accounts WHERE lower(email) = ?1",
  ).bind(email.toLowerCase()).first<Record<string, unknown>>();
}

async function issueCustomerSessionCookie(response: Response, env: Env, user: AuthenticatedCustomer, expectedSessionVersion?: number) {
  const row = await findCustomerById(env, user.id);
  if (!row || (expectedSessionVersion !== undefined && row.sessionVersion !== expectedSessionVersion)) throw new HttpError(401, "Please sign in again.");
  const payload = base64UrlEncode(JSON.stringify({ sub: user.id, email: user.email, version: row.sessionVersion, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + CUSTOMER_SESSION_TTL_SECONDS }));
  return signValue(payload, customerSessionSecret(env)).then((signature) => {
    const headers = new Headers(response.headers);
    headers.append("Set-Cookie", CUSTOMER_SESSION_COOKIE + "=" + payload + "." + signature + "; Max-Age=" + CUSTOMER_SESSION_TTL_SECONDS + "; Path=/; HttpOnly; Secure; SameSite=Lax");
    return new Response(response.body, { status: response.status, headers });
  });
}

function clearCustomerSessionCookie(response: Response) {
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", CUSTOMER_SESSION_COOKIE + "=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax");
  return new Response(response.body, { status: response.status, headers });
}

async function getOptionalCustomerSession(request: Request, env: Env): Promise<AuthenticatedCustomer | null> {
  const cookie = readCookie(request, CUSTOMER_SESSION_COOKIE);
  if (!cookie) return null;
  const [payload, signature] = cookie.split(".");
  if (!payload || !signature) return null;
  if (!constantTimeEqual(signature, await signValue(payload, customerSessionSecret(env)))) return null;
  let claims: Record<string, unknown>;
  try { claims = JSON.parse(decodeBase64Url(payload)) as Record<string, unknown>; } catch { return null; }
  if (Number(claims.exp || 0) <= Math.floor(Date.now() / 1000)) return null;
  const id = text(claims.sub, 120);
  if (!id) return null;
  const row = await findCustomerById(env, id);
  return row && claims.version === row.sessionVersion ? authenticatedCustomer(customerAccountFromRow(row), id) : null;
}

async function requireCustomerSession(request: Request, env: Env): Promise<AuthenticatedCustomer> {
  const user = await getOptionalCustomerSession(request, env);
  if (!user) throw new HttpError(401, "Please sign in to continue.");
  return user;
}

function customerPassword(value: unknown): string {
  const password = text(value, 200);
  if (password.length < 8) throw new HttpError(400, "Password must be at least 8 characters.");
  return password;
}

function normalizeCustomerEmail(value: unknown): string {
  const email = text(value, 320).toLowerCase();
  if (!isValidEmail(email)) throw new HttpError(400, "Enter a valid email address.");
  return email;
}

function customerResourceBySlug(slug: string): CustomerResource | null {
  return RESOURCE_CATALOG.find((resource) => resource.slug === slug) || null;
}

async function requireResourceRegistration(request: Request, env: Env) {
  const customer = await requireCustomerSession(request, env);
  const registration = await env.DB.prepare("SELECT selected_resource AS selectedResource FROM resource_registrations WHERE customer_id = ?1")
    .bind(customer.id).first<{ selectedResource: string }>();
  if (!registration) throw new HttpError(403, "Register free to unlock the Resource Library.");
  return { customer, registration };
}

async function buildCustomerResourceList(env: Env) {
  return Promise.all(RESOURCE_CATALOG.map(async (resource) => {
    const available = Boolean(await env.BOOK_ASSETS.head("resource-guides/" + resource.slug + ".pdf"));
    return {
      slug: resource.slug,
      title: resource.title,
      description: resource.description,
      available,
      viewUrl: available ? "/api/customer/resources/" + resource.slug + "/view" : "",
      downloadUrl: available ? "/api/customer/resources/" + resource.slug + "/download" : "",
    };
  }));
}

async function handleCustomerApi(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/^\/api\/customer\/?/, "");

  if (request.method === "GET" && path === "auth/session") {
    const user = await getOptionalCustomerSession(request, env);
    return json(request, env, { ok: true, authenticated: Boolean(user), user: user || null });
  }

  if (request.method === "POST" && path === "auth/signup") {
    await enforcePublicRateLimit(request, env, "customer-signup", 5, 3600);
    const body = await parseBody(request);
    const email = normalizeCustomerEmail(body.email);
    const password = customerPassword(body.password);
    const displayName = text(body.displayName, 200);
    const shippingAddress = text(body.shippingAddress, 2000);
    if (await findCustomerByEmail(env, email)) throw new HttpError(409, "An account already exists for that email.");
    const passwordData = await deriveCustomerPassword(password);
    const id = crypto.randomUUID();
    try {
      await env.DB.prepare("INSERT INTO customer_accounts (id, email, password_salt, password_hash, display_name, shipping_address) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
        .bind(id, email, passwordData.salt, passwordData.hash, displayName, shippingAddress).run();
    } catch (error) {
      if (/unique|constraint/i.test(getErrorMessage(error))) throw new HttpError(409, "An account already exists for that email.");
      throw error;
    }
    const account = await findCustomerById(env, id);
    if (!account) throw new HttpError(500, "The account could not be created.");
    const user = authenticatedCustomer(customerAccountFromRow(account));
    return issueCustomerSessionCookie(json(request, env, { ok: true, user }), env, user);
  }

  if (request.method === "POST" && path === "auth/login") {
    await enforcePublicRateLimit(request, env, "customer-login-ip", 20, 600);
    const body = await parseBody(request);
    const email = normalizeCustomerEmail(body.email);
    await enforcePublicRateLimit(request, env, "customer-login-email", 10, 600, email);
    const turnstileToken = text(body["cf-turnstile-response"], 2000);
    const loginHostname = new URL(request.url).hostname.toLowerCase();
    if (!(await verifyTurnstile(env, turnstileToken, request.headers.get("CF-Connecting-IP"), {
      action: "customer_login",
      hostname: loginHostname,
    }))) {
      throw new HttpError(400, "Security verification failed. Please try again.");
    }
    const password = text(body.password, 200);
    const account = await findCustomerByEmail(env, email);
    if (!account || !(await verifyCustomerPassword(password, text(account.passwordSalt, 200), text(account.passwordHash, 300)))) {
      throw new HttpError(401, "The email or password is incorrect.");
    }
    if (needsPasswordUpgrade(text(account.passwordHash, 300))) {
      const upgraded = await deriveCustomerPassword(password);
      const upgrade = await env.DB.prepare("UPDATE customer_accounts SET password_salt = ?1, password_hash = ?2 WHERE id = ?3 AND password_hash = ?4")
        .bind(upgraded.salt, upgraded.hash, account.id, account.passwordHash).run();
      if (!upgrade.meta?.changes) throw new HttpError(409, "Your credentials changed. Please sign in again.");
    }
    await env.DB.prepare("UPDATE customer_accounts SET last_login_at = datetime('now'), updated_at = datetime('now') WHERE id = ?1").bind(account.id).run();
    const refreshed = await findCustomerById(env, text(account.id, 120));
    const user = authenticatedCustomer(customerAccountFromRow(refreshed || account));
    return issueCustomerSessionCookie(json(request, env, { ok: true, user }), env, user, Number(account.sessionVersion));
  }

  if (request.method === "POST" && path === "auth/logout") {
    return clearCustomerSessionCookie(json(request, env, { ok: true }));
  }

  if (request.method === "POST" && path === "auth/forgot-password") {
    await enforcePublicRateLimit(request, env, "password-reset-ip", 10, 3600);
    const body = await parseBody(request);
    const email = normalizeCustomerEmail(body.email);
    await enforcePublicRateLimit(request, env, "password-reset-email", 1, 60, email);
    const account = await findCustomerByEmail(env, email);
    if (account) {
      const token = base64UrlFromBytes(crypto.getRandomValues(new Uint8Array(32)));
      const tokenHash = await signValue(token, customerSessionSecret(env));
      await env.DB.prepare("UPDATE customer_accounts SET reset_token_hash = ?1, reset_expires_at = datetime('now', '+1 hour'), updated_at = datetime('now') WHERE id = ?2").bind(tokenHash, account.id).run();
      const origin = (() => { try { return new URL(firstUrlValue(env.SITE_URL) || request.url).origin; } catch { return new URL(request.url).origin; } })();
      const resetUrl = new URL("/account", origin);
      resetUrl.searchParams.set("reset", token);
      resetUrl.searchParams.set("email", email);
      try {
        await sendEmail(env, {
          to: email,
          subject: "Reset your JPP reader account password",
          text: "Use this link within one hour to choose a new password: " + resetUrl.toString(),
          html: buildEmailHtml({ eyebrow: "READER ACCOUNT", heading: "Reset your password", intro: "Use this link within one hour to choose a new password.", buttonLabel: "Reset password", buttonUrl: resetUrl.toString(), siteUrl: origin, footer: "If you did not request a password reset, you can ignore this email." }),
          replyTo: env.ADMIN_NOTIFICATION_EMAIL,
          fromName: "Jackrabbit Punkin Publishing",
          idempotencyKey: "customer-password-reset-" + tokenHash.slice(0, 40),
        });
      } catch (error) {
        console.warn(JSON.stringify({ type: "customer_password_reset_email_failed", error: getErrorMessage(error) }));
      }
    }
    return json(request, env, { ok: true, message: "If an account exists for that email, a password reset link is on its way." });
  }

  if (request.method === "POST" && path === "auth/reset-password") {
    await enforcePublicRateLimit(request, env, "password-reset-submit", 10, 3600);
    const body = await parseBody(request);
    const email = normalizeCustomerEmail(body.email);
    const token = text(body.token, 500);
    const password = customerPassword(body.password);
    const account = await env.DB.prepare(
      "SELECT id, email, display_name AS displayName, shipping_address AS shippingAddress, created_at AS createdAt, updated_at AS updatedAt, last_login_at AS lastLoginAt, password_salt AS passwordSalt, password_hash AS passwordHash, session_version AS sessionVersion, reset_token_hash AS resetTokenHash, reset_expires_at AS resetExpiresAt FROM customer_accounts WHERE lower(email) = ?1 AND reset_expires_at > datetime('now')",
    ).bind(email).first<Record<string, unknown>>();
    if (!account || !token) throw new HttpError(400, "That password reset link is invalid or expired.");
    const tokenHash = await signValue(token, customerSessionSecret(env));
    if (!constantTimeEqual(tokenHash, text(account.resetTokenHash, 300))) throw new HttpError(400, "That password reset link is invalid or expired.");
    const passwordData = await deriveCustomerPassword(password);
    const changed = await env.DB.prepare("UPDATE customer_accounts SET password_salt = ?1, password_hash = ?2, reset_token_hash = '', reset_expires_at = '', session_version = session_version + 1, updated_at = datetime('now'), last_login_at = datetime('now') WHERE id = ?3 AND reset_token_hash = ?4 AND reset_expires_at > datetime('now')")
      .bind(passwordData.salt, passwordData.hash, account.id, tokenHash).run();
    if (!changed.meta?.changes) throw new HttpError(400, "That password reset link is invalid or expired.");
    const refreshed = await findCustomerById(env, text(account.id, 120));
    const user = authenticatedCustomer(customerAccountFromRow(refreshed || account));
    return issueCustomerSessionCookie(json(request, env, { ok: true, user }), env, user, Number(account.sessionVersion) + 1);
  }

  if (request.method === "GET" && path === "profile") {
    const user = await requireCustomerSession(request, env);
    return json(request, env, { ok: true, user });
  }

  if (request.method === "PUT" && path === "profile") {
    const user = await requireCustomerSession(request, env);
    const body = await parseBody(request);
    const email = normalizeCustomerEmail(body.email);
    const displayName = text(body.displayName, 200);
    const shippingAddress = text(body.shippingAddress, 2000);
    const current = await findCustomerById(env, user.id);
    if (!current) throw new HttpError(404, "Account not found.");
    if (email !== user.email) {
      const existing = await findCustomerByEmail(env, email);
      if (existing && text(existing.id, 120) !== user.id) throw new HttpError(409, "That email is already in use.");
    }
    const newPassword = text(body.newPassword, 200);
    let passwordData = { salt: text(current.passwordSalt, 200), hash: text(current.passwordHash, 300) };
    if (newPassword) {
      await enforcePublicRateLimit(request, env, "password-change", 10, 3600, user.id);
      const currentPassword = text(body.currentPassword, 200);
      if (!currentPassword || !(await verifyCustomerPassword(currentPassword, passwordData.salt, passwordData.hash))) {
        throw new HttpError(400, "Enter your current password to set a new password.");
      }
      passwordData = await deriveCustomerPassword(customerPassword(newPassword));
    }
    const changed = await env.DB.prepare("UPDATE customer_accounts SET email = ?1, display_name = ?2, shipping_address = ?3, password_salt = ?4, password_hash = ?5, session_version = session_version + ?6, reset_token_hash = CASE WHEN ?6 = 1 THEN '' ELSE reset_token_hash END, reset_expires_at = CASE WHEN ?6 = 1 THEN '' ELSE reset_expires_at END, updated_at = datetime('now') WHERE id = ?7 AND password_hash = ?8 AND session_version = ?9")
      .bind(email, displayName, shippingAddress, passwordData.salt, passwordData.hash, newPassword ? 1 : 0, user.id, current.passwordHash, current.sessionVersion).run();
    if (!changed.meta?.changes) throw new HttpError(409, "Your account changed. Please refresh and try again.");
    const refreshed = await findCustomerById(env, user.id);
    const updatedUser = authenticatedCustomer(customerAccountFromRow(refreshed || current));
    return issueCustomerSessionCookie(json(request, env, { ok: true, user: updatedUser }), env, updatedUser, Number(current.sessionVersion) + (newPassword ? 1 : 0));
  }

  if (request.method === "GET" && path === "purchases") {
    const user = await requireCustomerSession(request, env);
    const orders = await env.DB.prepare("SELECT order_number AS orderNumber, created_at AS createdAt, customer_email AS customerEmail, subtotal, shipping, tax, total, payment_status AS paymentStatus, fulfillment_status AS fulfillmentStatus, tracking_number AS trackingNumber, shipping_address AS shippingAddress FROM orders WHERE customer_id = ?1 ORDER BY created_at DESC LIMIT 100")
      .bind(user.id).all<Record<string, unknown>>();
    const purchases = [];
    for (const order of orders.results || []) {
      const items = await env.DB.prepare("SELECT book_id AS bookId, sku, title, format, quantity, unit_price AS unitPrice, line_total AS lineTotal FROM order_items WHERE order_number = ?1 ORDER BY id ASC")
        .bind(order.orderNumber).all<Record<string, unknown>>();
      purchases.push({ ...order, items: items.results || [] });
    }
    return json(request, env, { ok: true, purchases });
  }

  if (request.method === "POST" && path === "resources/register") {
    const customer = await requireCustomerSession(request, env);
    const body = await parseBody(request);
    const firstName = text(body.firstName, 100);
    const lastName = text(body.lastName, 100);
    const organization = text(body.organization, 200);
    const audience = text(body.audience, 80);
    const resource = customerResourceBySlug(text(body.selectedResource, 100));
    const marketingOptIn = toBoolean(body.marketingOptIn);
    if (!firstName || !lastName || !resource || normalizeCustomerEmail(body.email) !== customer.email) {
      throw new HttpError(400, "Enter your name, account email, and selected resource.");
    }
    if (audience && !["Reader", "Educator or Parent", "Community or Literacy Partner", "Military or Veteran Family", "Author or Aspiring Publisher", "Other"].includes(audience)) {
      throw new HttpError(400, "Choose a valid audience.");
    }
    const result = await env.DB.prepare(
      "INSERT OR IGNORE INTO resource_registrations (customer_id, email, first_name, last_name, organization, audience, selected_resource, marketing_opt_in) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    ).bind(customer.id, customer.email, firstName, lastName, organization, audience, resource.slug, marketingOptIn ? 1 : 0).run();
    if (result.meta?.changes) {
      if (marketingOptIn) {
        await env.DB.prepare(
          "INSERT INTO newsletter_subscribers (email, first_seen_at, last_seen_at, consent, status, source, notes) VALUES (?1, datetime('now'), datetime('now'), 1, 'active', 'resource_library', '') ON CONFLICT(email) DO UPDATE SET consent = 1, status = 'active', last_seen_at = datetime('now') WHERE newsletter_subscribers.status != 'Unsubscribed'",
        ).bind(customer.email).run();
      }
      const libraryUrl = new URL("/resources?library=1", firstUrlValue(env.SITE_URL) || request.url).toString();
      try {
        await sendEmail(env, {
          to: customer.email,
          subject: "Your JPP Resource Library is ready",
          text: "Thank you for registering. Your free guides are waiting for you in the JPP Resource Library. Bookmark this link to return anytime: " + libraryUrl + ". Stories That Inspire. Books That Endure.",
          html: "<p>Thank you for registering. Your free guides are waiting for you in the JPP Resource Library. Bookmark this link to return anytime: <a href=\"" + escapeHtml(libraryUrl) + "\">Resource Library</a>. Stories That Inspire. Books That Endure.</p>",
          replyTo: env.ADMIN_NOTIFICATION_EMAIL,
          fromName: "Jackrabbit Punkin Publishing",
          idempotencyKey: "resource-library-" + customer.id,
        });
      } catch (error) {
        console.warn(JSON.stringify({ type: "resource_confirmation_email_failed", error: getErrorMessage(error) }));
      }
      try {
        await sendEmail(env, {
          to: env.ADMIN_NOTIFICATION_EMAIL,
          subject: "[Website] New Resource Library registration",
          text: firstName + " " + lastName + " (" + customer.email + ") registered for " + resource.title + ". Marketing opt-in: " + (marketingOptIn ? "Yes" : "No") + ".",
          html: "<p>New Resource Library registration: " + escapeHtml(firstName + " " + lastName + " (" + customer.email + ")") + "</p><p>Selected: " + escapeHtml(resource.title) + "</p>",
          replyTo: customer.email,
          fromName: "Jackrabbit Punkin Publishing",
          idempotencyKey: "resource-admin-registration-" + customer.id,
        });
      } catch (error) {
        console.warn(JSON.stringify({ type: "resource_admin_notice_failed", error: getErrorMessage(error) }));
      }
    }
    return json(request, env, { ok: true });
  }

  if (request.method === "GET" && path === "resources") {
    const { registration } = await requireResourceRegistration(request, env);
    return json(request, env, { ok: true, selectedResource: registration.selectedResource, resources: await buildCustomerResourceList(env) });
  }

  if (request.method === "POST" && path === "resources/view/start") {
    requireTrustedMutationOrigin(request, env);
    const { customer } = await requireResourceRegistration(request, env);
    await enforcePublicRateLimit(request, env, "resource-view-start", 90, 600, customer.id);
    const body = await parseBody(request);
    const resource = customerResourceBySlug(text(body.slug, 100));
    if (!resource) throw new HttpError(404, "Resource not found.");
    if (!(await env.BOOK_ASSETS.head("resource-guides/" + resource.slug + ".pdf"))) throw new HttpError(404, "This guide is not available yet.");
    await env.DB.prepare("DELETE FROM resource_view_sessions WHERE customer_id = ?1 AND viewed_at = '' AND started_at <= datetime('now', '-1 day')").bind(customer.id).run();
    const viewId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO resource_view_sessions (view_id, customer_id, resource_slug) VALUES (?1, ?2, ?3)").bind(viewId, customer.id, resource.slug).run();
    return json(request, env, { ok: true, viewId });
  }

  if (request.method === "POST" && path === "resources/view/complete") {
    requireTrustedMutationOrigin(request, env);
    const { customer } = await requireResourceRegistration(request, env);
    await enforcePublicRateLimit(request, env, "resource-view-complete", 90, 600, customer.id);
    const body = await parseBody(request);
    const viewId = text(body.viewId, 80);
    if (!/^[0-9a-f-]{36}$/i.test(viewId)) throw new HttpError(400, "Invalid resource view.");
    const completed = await env.DB.prepare(
      "UPDATE resource_view_sessions SET viewed_at = datetime('now') WHERE view_id = ?1 AND customer_id = ?2 AND viewed_at = '' AND started_at <= datetime('now', '-10 seconds') RETURNING view_id",
    ).bind(viewId, customer.id).first<{ viewId: string }>();
    if (completed) return json(request, env, { ok: true, counted: true });
    const existing = await env.DB.prepare("SELECT viewed_at AS viewedAt FROM resource_view_sessions WHERE view_id = ?1 AND customer_id = ?2").bind(viewId, customer.id).first<{ viewedAt: string }>();
    if (!existing) throw new HttpError(404, "Resource view not found.");
    return json(request, env, { ok: true, counted: Boolean(existing.viewedAt) });
  }

  const viewMatch = path.match(/^resources\/([^/]+)\/view$/);
  if (request.method === "GET" && viewMatch) {
    await requireResourceRegistration(request, env);
    const resource = customerResourceBySlug(viewMatch[1]);
    if (!resource) throw new HttpError(404, "Resource not found.");
    const object = await env.BOOK_ASSETS.get("resource-guides/" + resource.slug + ".pdf");
    if (!object?.body) throw new HttpError(404, "This guide is not available yet.");
    return new Response(object.body, { headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="' + resource.slug + '.pdf"',
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "frame-ancestors 'self'",
      "X-Frame-Options": "SAMEORIGIN",
      "X-Content-Type-Options": "nosniff",
    } });
  }

  const downloadMatch = path.match(/^resources\/([^/]+)\/download$/);
  if (request.method === "GET" && downloadMatch) {
    const { customer } = await requireResourceRegistration(request, env);
    const resource = customerResourceBySlug(downloadMatch[1]);
    if (!resource) throw new HttpError(404, "Resource not found.");
    const object = await env.BOOK_ASSETS.get("resource-guides/" + resource.slug + ".pdf");
    if (!object?.body) throw new HttpError(404, "This guide is not available yet.");
    await env.DB.prepare("INSERT INTO resource_downloads (customer_id, resource_slug) VALUES (?1, ?2)").bind(customer.id, resource.slug).run();
    return new Response(object.body, { headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="' + resource.slug + '.pdf"',
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    } });
  }

  return json(request, env, { ok: false, error: "Not found." }, 404);
}

class EmailDeliveryError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfter = 0, readonly concurrent = false) { super(message); }
}

async function sendEmail(
  env: Env,
  message: {
    to: string;
    subject: string;
    text: string;
    html: string;
    replyTo: string;
    fromName: string;
    fromEmail?: string;
    attachments?: Array<{ filename: string; content: string }>;
    idempotencyKey?: string;
  },
) {
  const headers = new Headers({
    Authorization: "Bearer " + env.RESEND_API_KEY,
    "Content-Type": "application/json",
  });
  if (message.idempotencyKey) headers.set("Idempotency-Key", message.idempotencyKey);
  const body: Record<string, unknown> = {
    from: message.fromName + " <" + (message.fromEmail || env.MAIL_FROM_EMAIL) + ">",
    to: [message.to],
    reply_to: message.replyTo,
    subject: message.subject,
    html: message.html,
    text: message.text,
  };
  if (message.attachments?.length) body.attachments = message.attachments;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new EmailDeliveryError(describeResendFailure(response.status, detail, message.fromEmail || env.MAIL_FROM_EMAIL), response.status, Number(response.headers.get("Retry-After")) || 0, response.status === 409 && detail.includes("concurrent_idempotent_requests"));
  }
}

export function describeResendFailure(status: number, body: string, fromEmail: string): string {
  const detail = body.slice(0, 500);
  if ((status === 403 || status === 422) && /domain.*(not verified|unverified)|not verified|verify.*domain/i.test(detail)) {
    const domain = fromEmail.split("@")[1] || "the sending domain";
    return "Email delivery blocked: Resend has not verified " + domain + " (status " + status + "). Verify the domain in Resend or set MAIL_FROM_EMAIL to an address on a verified domain. " + detail;
  }
  if (status === 401) return "Email delivery failed: Resend rejected the API key (status 401). Check the RESEND_API_KEY secret.";
  if (status === 429) return "Email delivery throttled by Resend (status 429). Retry shortly.";
  return "Resend send failed (" + status + "): " + detail;
}

function buildAdminMessage(formType: FormType, record: ReturnType<typeof normalizeFormRecord>, siteUrl: string) {
  const subjectMap: Record<FormType, string> = {
    contact: "[Website] New Contact Inquiry - " + record.subject,
    newsletter: "[Website] New Newsletter Subscriber",
    speaking: "[Website] New Speaking Request - " + record.organization,
    bookClub: "[Website] New Book Club Request - " + record.groupName,
    bookNotification: "[Website] New Book Notification - " + record.title,
  };
  const details = [
    ["Name", record.name],
    ["Email", record.email],
    ["Phone", record.phone],
    ["Subject", record.subject],
    ["Message", record.message],
    ["Organization", record.organization],
    ["Event type", record.eventType],
    ["Preferred date", record.eventDate],
    ["Location", record.location],
    ["Audience", record.audience],
    ["Event details", record.details],
    ["Preferred speaker", record.preferredSpeaker],
    ["Speaking budget", record.speakingBudget],
    ["Book club / group", record.groupName],
    ["Group size", record.groupSize],
    ["Preferred format", record.preferredFormat],
    ["Request", record.requestText],
    ["Notes", record.notes],
    ["Book title", record.title],
    ["Marketing consent", record.consent ? "Yes" : "No"],
    ["Submitted from", record.pageUrl],
    ["Browser / device", record.userAgent],
  ].filter((entry) => entry[1]);
  return {
    subject: subjectMap[formType],
    text: ["NEW WEBSITE SUBMISSION", "", FORM_ROUTES[formType].summaryLabel, "A new submission was received from the Jackrabbit Punkin Publishing website.", "", ...details.map(([label, value]) => `${label}: ${value}`), "", "Website: " + siteUrl].join("\n"),
    html: buildEmailHtml({ eyebrow: "NEW WEBSITE SUBMISSION", heading: FORM_ROUTES[formType].summaryLabel, intro: "A new submission was received from the Jackrabbit Punkin Publishing website.", details, buttonLabel: "Open website", buttonUrl: siteUrl, siteUrl, footer: "This administrative notification was generated automatically by the website." }),
  };
}

function buildUserMessage(formType: FormType, record: ReturnType<typeof normalizeFormRecord>, siteUrl: string, unsubscribeUrl: string) {
  const copies: Record<FormType, { subject: string; heading: string; paragraphs: string[]; footer: string }> = {
    contact: { subject: "We received your message | Jackrabbit Punkin Publishing", heading: "Your message is on its way", paragraphs: ["Thank you for contacting Jackrabbit Punkin Publishing LLC. Your message has been received, and a member of JPP will respond as soon as possible."], footer: "You received this confirmation because you submitted the contact form on our website." },
    newsletter: { subject: "Welcome to Jackrabbit Punkin Publishing", heading: "You're on the list", paragraphs: ["Thank you for joining our community. We'll share new releases, author news, events, and Read It Forward updates with you."], footer: "You received this confirmation because you subscribed on our website." },
    speaking: { subject: "Speaking request received | Jackrabbit Punkin Publishing", heading: "Thank you for the invitation", paragraphs: ["We received your speaking request and appreciate your interest.", "Our team will review the event details and follow up about fit, availability, and format."], footer: "You received this confirmation because you submitted a speaking request on our website." },
    bookClub: { subject: "Book club request received | Jackrabbit Punkin Publishing", heading: "We received your book club request", paragraphs: ["Thank you for inviting Jackrabbit Punkin Publishing to connect with your reading community.", "Our team will review your request and follow up using the contact information you provided."], footer: "You received this confirmation because you submitted a book club request on our website." },
    bookNotification: { subject: "Book update requested | Jackrabbit Punkin Publishing", heading: "We'll keep you posted", paragraphs: [`You're on the notification list for \"${record.title}.\"`, "We'll email you when this title is published and available to order."], footer: "You received this confirmation because you requested a book notification on our website." },
  };
  const copy = copies[formType];
  const firstName = getFirstName(record.name);
  return {
    subject: copy.subject,
    text: [copy.heading, "", "Hi " + firstName + ",", "", copy.paragraphs.join("\n\n"), "", "Visit our website: " + siteUrl, "", "Stories That Inspire. Books That Endure.", "Jackrabbit Punkin Publishing LLC", "", copy.footer, formType === "newsletter" && unsubscribeUrl ? "\nUnsubscribe: " + unsubscribeUrl : ""].join("\n"),
    html: buildEmailHtml({ eyebrow: "THANK YOU", heading: copy.heading, intro: "Hi " + firstName + ",", paragraphs: copy.paragraphs, buttonLabel: "Visit our website", buttonUrl: siteUrl, siteUrl, footer: copy.footer, unsubscribeUrl: formType === "newsletter" ? unsubscribeUrl : "" }),
  };
}

function buildEmailHtml(options: { eyebrow: string; heading: string; intro: string; paragraphs?: string[]; details?: string[][]; buttonLabel: string; buttonUrl: string; siteUrl: string; footer: string; unsubscribeUrl?: string }) {
  const paragraphs = (options.paragraphs || []).map((paragraph) => '<p style="margin:0 0 18px;color:#26354a;font-size:16px;line-height:1.65;">' + escapeHtml(paragraph) + "</p>").join("");
  const details = (options.details || []).map(([label, value], index) => "<tr>" + '<td style="' + (index ? "border-top:1px solid #e7dfd0;" : "") + 'padding:12px 14px;width:32%;color:#542476;font-size:12px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;vertical-align:top;">' + escapeHtml(label) + "</td>" + '<td style="' + (index ? "border-top:1px solid #e7dfd0;" : "") + 'padding:12px 14px;color:#26354a;font-size:15px;line-height:1.55;white-space:pre-wrap;word-break:break-word;">' + linkValue(value) + "</td></tr>").join("");
  const content = paragraphs || (details ? '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e7dfd0;border-radius:8px;border-collapse:separate;overflow:hidden;">' + details + "</table>" : "");
  const unsubscribe = options.unsubscribeUrl ? '<br><br><a href="' + escapeHtml(options.unsubscribeUrl) + '" style="color:#542476;text-decoration:underline;">Unsubscribe from these emails</a>' : "";
  const logoUrl = options.siteUrl.replace(/\/$/, "") + "/assets/icons/jrppLogo2.png";
  return '<!doctype html><html><body style="margin:0;padding:0;background:#fbf8f1;font-family:Arial,Helvetica,sans-serif;">' + '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#fbf8f1;"><tr><td align="center" style="padding:28px 12px;">' + '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;border:1px solid #e7dfd0;border-radius:12px;overflow:hidden;box-shadow:0 8px 24px rgba(10,22,40,.08);">' + '<tr><td style="background:#0a1628;padding:28px 32px;">' + '<table role="presentation" cellspacing="0" cellpadding="0"><tr>' + '<td style="width:52px;"><img src="' + escapeHtml(logoUrl) + '" width="52" height="52" alt="Jackrabbit Punkin Publishing" style="display:block;border-radius:50%;border:2px solid #d4ad55;" /></td>' + '<td style="padding-left:16px;color:#ffffff;"><div style="font-family:Georgia,serif;font-size:21px;font-weight:700;line-height:1.2;">Jackrabbit Punkin Publishing</div><div style="margin-top:5px;color:#d4ad55;font-size:12px;letter-spacing:.6px;">Stories That Inspire. Books That Endure.</div></td>' + '</tr></table></td></tr><tr><td style="height:5px;background:#d4ad55;font-size:0;line-height:0;">&nbsp;</td></tr><tr><td style="padding:36px 32px 32px;">' + '<div style="margin-bottom:10px;color:#542476;font-size:12px;font-weight:700;letter-spacing:1.6px;">' + escapeHtml(options.eyebrow) + '</div><h1 style="margin:0 0 18px;color:#0a1628;font-family:Georgia,serif;font-size:30px;line-height:1.2;">' + escapeHtml(options.heading) + '</h1><p style="margin:0 0 20px;color:#26354a;font-size:16px;line-height:1.65;">' + escapeHtml(options.intro) + '</p>' + content + '<table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:26px;"><tr><td style="border-radius:999px;background:#542476;"><a href="' + escapeHtml(options.buttonUrl) + '" style="display:inline-block;padding:13px 22px;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;">' + escapeHtml(options.buttonLabel) + '</a></td></tr></table></td></tr><tr><td style="background:#f4efe5;padding:22px 32px;color:#687386;font-size:12px;line-height:1.55;">' + escapeHtml(options.footer) + '<br><span style="color:#0a1628;font-weight:700;">Jackrabbit Punkin Publishing LLC</span>' + unsubscribe + "</td></tr></table></td></tr></table></body></html>";
}

async function getUnsubscribeUrl(env: Env, email: string) {
  const normalized = text(email, 320).toLowerCase();
  if (!isValidEmail(normalized)) return "";
  const encodedEmail = base64UrlEncode(normalized);
  const signature = await signValue(encodedEmail, env.UNSUBSCRIBE_SECRET);
  return `${firstUrlValue(env.PUBLIC_API_URL).replace(/\/$/, "")}/api/unsubscribe?e=${encodeURIComponent(encodedEmail)}&sig=${encodeURIComponent(signature)}`;
}

function buildNewsletterPlainText(campaign: NewsletterCampaignRecord, unsubscribeUrl: string) {
  const lines = [campaign.title, campaign.subject, "", campaign.heroMessage, ""];
  if (campaign.heroCtaLabel && campaign.heroCtaUrl) lines.push(campaign.heroCtaLabel + ": " + campaign.heroCtaUrl, "");
  if (campaign.featuredBookTitle) {
    lines.push("FEATURED TITLE", campaign.featuredBookTitle, campaign.featuredBookDescription || "");
    if (campaign.featuredCtaUrl) lines.push(campaign.featuredCtaUrl);
    lines.push("");
  }
  if (campaign.quick1Title || campaign.quick1Text) lines.push(campaign.quick1Title, campaign.quick1Text, campaign.quick1Url || "", "");
  if (campaign.quick2Title || campaign.quick2Text) lines.push(campaign.quick2Title, campaign.quick2Text, campaign.quick2Url || "", "");
  lines.push(campaign.closingNote, "", "Jackrabbit Punkin Publishing LLC", unsubscribeUrl ? "Unsubscribe: " + unsubscribeUrl : "");
  return lines.filter((line, index, array) => line !== "" || array[index - 1] !== "").join("\n");
}

function buildNewsletterEmailHtml(env: Env, campaign: NewsletterCampaignRecord, unsubscribeUrl: string) {
  const preview = campaign.previewText ? '<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">' + escapeHtml(campaign.previewText) + "</div>" : "";
  const logoUrl = firstUrlValue(env.SITE_URL).replace(/\/$/, "") + "/assets/icons/jrppLogo2.png";
  const heroButton = campaign.heroCtaLabel && campaign.heroCtaUrl ? '<table role="presentation" cellspacing="0" cellpadding="0" style="margin:20px auto 0;"><tr><td style="border-radius:999px;background:#542476;"><a href="' + escapeHtml(campaign.heroCtaUrl) + '" style="display:inline-block;padding:12px 20px;color:#fff;text-decoration:none;font-size:14px;font-weight:700;">' + escapeHtml(campaign.heroCtaLabel) + "</a></td></tr></table>" : "";
  return '<!doctype html><html><body style="margin:0;padding:0;background:#f3f0e9;font-family:Arial,Helvetica,sans-serif;">' + preview + '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f0e9;"><tr><td align="center" style="padding:28px 12px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:650px;background:#fff;border:1px solid #e2dccf;border-radius:12px;overflow:hidden;"><tr><td style="background:#0a1628;padding:20px 28px;border-bottom:5px solid #d4ad55;"><table role="presentation" cellspacing="0" cellpadding="0"><tr><td style="width:44px;"><img src="' + escapeHtml(logoUrl) + '" width="44" height="44" alt="Jackrabbit Punkin Publishing" style="display:block;border-radius:50%;border:2px solid #d4ad55;" /></td><td style="padding-left:14px;"><div style="color:#fff;font-family:Georgia,serif;font-size:20px;font-weight:700;">Jackrabbit Punkin Publishing</div><div style="margin-top:4px;color:#d4ad55;font-size:11px;letter-spacing:.5px;">Stories That Inspire. Books That Endure.</div></td></tr></table></td></tr><tr><td align="center" style="padding:34px 34px 29px;background:#fbf8f1;"><div style="color:#542476;font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;">' + escapeHtml(campaign.title) + '</div><h1 style="margin:10px 0 13px;color:#0a1628;font-family:Georgia,serif;font-size:31px;line-height:1.18;">' + escapeHtml(campaign.subject) + '</h1><p style="margin:0;color:#485365;font-size:16px;line-height:1.65;">' + escapeHtml(campaign.heroMessage) + '</p>' + heroButton + '</td></tr><tr><td style="padding:24px 34px;background:#f4efe5;border-top:1px solid #e7dfcf;"><p style="margin:0 0 9px;color:#4e596c;font-size:15px;line-height:1.65;">' + escapeHtml(campaign.closingNote) + '</p><div style="color:#0a1628;font-family:Georgia,serif;font-weight:700;">- Jackrabbit Punkin Publishing LLC</div></td></tr><tr><td align="center" style="padding:18px 26px;background:#0a1628;color:#bfc5cf;font-size:11px;line-height:1.65;"><span style="color:#d4ad55;font-weight:700;">Jackrabbit Punkin Publishing LLC</span><br>Stories That Inspire. Books That Endure.<br><a href="' + escapeHtml(firstUrlValue(env.SITE_URL)) + '" style="color:#fff;">Visit website</a> &nbsp;|&nbsp; <a href="' + escapeHtml(unsubscribeUrl) + '" style="color:#fff;">Unsubscribe</a></td></tr></table></td></tr></table></body></html>';
}

function renderUnsubscribePage(success: boolean, message: string) {
  const title = success ? "You're unsubscribed" : "We need a little help";
  const eyebrow = success ? "PREFERENCES UPDATED" : "UNSUBSCRIBE REQUEST";
  const html = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escapeHtml(title) + '</title></head><body style="margin:0;background:#fbf8f1;font-family:Arial,Helvetica,sans-serif;color:#26354a;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:40px 16px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background:#fff;border:1px solid #e7dfd0;border-radius:12px;overflow:hidden;box-shadow:0 8px 24px rgba(10,22,40,.08);"><tr><td style="background:#0a1628;padding:28px 32px;color:#fff;font-family:Georgia,serif;font-size:22px;font-weight:700;">Jackrabbit Punkin Publishing</td></tr><tr><td style="height:5px;background:#d4ad55;font-size:0;">&nbsp;</td></tr><tr><td style="padding:42px 32px;"><div style="color:#542476;font-size:12px;font-weight:700;letter-spacing:1.5px;">' + eyebrow + '</div><h1 style="margin:10px 0 18px;color:#0a1628;font-family:Georgia,serif;font-size:32px;">' + escapeHtml(title) + '</h1><p style="margin:0 0 26px;font-size:16px;line-height:1.65;">' + escapeHtml(message) + '</p><a href="/" style="display:inline-block;padding:13px 22px;border-radius:999px;background:#542476;color:#fff;text-decoration:none;font-weight:700;">Return to our website</a></td></tr><tr><td style="background:#f4efe5;padding:20px 32px;color:#687386;font-size:12px;">Stories That Inspire. Books That Endure.</td></tr></table></td></tr></table></body></html>';
  return new Response(html, { headers: { "Content-Type": "text/html;charset=UTF-8" } });
}

async function runScheduledTasks(env: Env, scheduledTime = Date.now()) {
  await queueOrderEmails(env);
  await processSubmissionEmails(env, '', 'orders');
  await runBookNotifications(env);
  await expireSquareCheckouts(env, payment => recordPaidOrderFromSquarePayment(env, "expiry-reconcile:" + text(payment.id, 200), payment));
  await sendDueCampaigns(env);
  await processSubmissionEmails(env);
  await processNewsletterQueue(env);
  await syncSquareInventory(env, { limit: 100 });
  if (Math.floor(scheduledTime / 60000) % 15 === 0) {
    await rollupAnalyticsEvents(env);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM public_rate_limits WHERE window_start < ?1").bind(Math.floor(Date.now() / 1000) - 86400),
      env.DB.prepare("DELETE FROM checkout_reservations WHERE datetime(expires_at) <= datetime('now')"),
    ]);
  }
}

const ANALYTICS_EVENT_TYPES = new Set([
  "page_view",
  "form_submit",
  "sponsor_checkout_start",
  "store_checkout_start",
  "book_interest",
  "newsletter_signup",
]);

function categorizeDevice(userAgent: string) {
  const ua = userAgent.toLowerCase();
  if (/bot|crawler|spider|slurp|bingpreview/.test(ua)) return "bot";
  if (/ipad|tablet/.test(ua)) return "tablet";
  if (/mobi|iphone|android/.test(ua)) return "mobile";
  return "desktop";
}

function categorizeReferrer(referrer: string, siteUrls: string) {
  if (!referrer) return "direct";
  try {
    const referrerHost = new URL(referrer).hostname.replace(/^www\./, "");
    const siteHosts = splitUrlList(siteUrls).map((value) => {
      try {
        return new URL(value).hostname.replace(/^www\./, "");
      } catch {
        return "";
      }
    });
    if (siteHosts.includes(referrerHost)) return "internal";
    if (/google|bing|duckduckgo|yahoo/.test(referrerHost)) return "search";
    if (/facebook|instagram|twitter|x\.com|tiktok|pinterest|linkedin/.test(referrerHost)) return "social";
    return "other";
  } catch {
    return "other";
  }
}

async function hashVisitorId(request: Request, env: Env) {
  const ip = request.headers.get("cf-connecting-ip") || "";
  const userAgent = request.headers.get("user-agent") || "";
  const day = new Date().toISOString().slice(0, 10);
  return (await signValue(`${ip}|${userAgent}|${day}`, env.UNSUBSCRIBE_SECRET)).slice(0, 24);
}

async function handleAnalyticsEvent(request: Request, env: Env): Promise<Response> {
  if (!env.DB) return json(request, env, { ok: false, error: "Not configured." }, 404);
  requireTrustedMutationOrigin(request, env);
  await enforcePublicRateLimit(request, env, "analytics", 120, 60);
  const body = await parseBody(request);
  const eventType = text(body.eventType, 40);
  if (!ANALYTICS_EVENT_TYPES.has(eventType)) {
    return json(request, env, { ok: false, error: "Unknown event type." }, 400);
  }
  const pagePath = text(body.pagePath, 300).split(/[?#]/)[0];
  const bookId = text(body.bookId, 40);
  let meta = "{}";
  if (body.meta) {
    try {
      const supplied = JSON.parse(body.meta);
      const safe: Record<string, string | number> = {};
      for (const key of ["formType", "itemCount", "packageKey"]) {
        if (typeof supplied?.[key] === "number" && Number.isFinite(supplied[key])) safe[key] = supplied[key];
        else if (typeof supplied?.[key] === "string") safe[key] = supplied[key].replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 60);
      }
      meta = JSON.stringify(safe);
    } catch {
      meta = "{}";
    }
  }
  const referrerCategory = categorizeReferrer(request.headers.get("referer") || "", env.SITE_URL);
  const deviceCategory = categorizeDevice(request.headers.get("user-agent") || "");
  const visitorHash = await hashVisitorId(request, env);

  await env.DB.prepare(
    "INSERT INTO analytics_events (id, event_type, page_path, referrer_category, device_category, book_id, meta_json, visitor_hash) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
  )
    .bind(crypto.randomUUID(), eventType, pagePath, referrerCategory, deviceCategory, bookId, meta, visitorHash)
    .run();

  return json(request, env, { ok: true });
}

async function rollupAnalyticsEvents(env: Env) {
  const today = new Date().toISOString().slice(0, 10);
  const pendingDays = await env.DB.prepare(
    "SELECT DISTINCT substr(created_at, 1, 10) AS day FROM analytics_events WHERE substr(created_at, 1, 10) < ?1 ORDER BY day ASC LIMIT 14",
  )
    .bind(today)
    .all<{ day: string }>();

  for (const row of pendingDays.results || []) {
    const day = row.day;
    const eventCounts = await env.DB.prepare(
      "SELECT event_type AS eventType, page_path AS pagePath, COUNT(*) AS count FROM analytics_events WHERE substr(created_at, 1, 10) = ?1 GROUP BY event_type, page_path",
    )
      .bind(day)
      .all<{ eventType: string; pagePath: string; count: number }>();

    const statements = (eventCounts.results || []).map((entry) =>
      env.DB.prepare(
        "INSERT INTO analytics_daily (day, metric, dimension, count) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(day, metric, dimension) DO UPDATE SET count = excluded.count",
      ).bind(day, entry.eventType, entry.pagePath || "", entry.count),
    );
    statements.push(env.DB.prepare("DELETE FROM analytics_events WHERE substr(created_at, 1, 10) = ?1").bind(day));
    if (statements.length) await env.DB.batch(statements);
  }
}

async function getAnalyticsSummary(env: Env, days: number) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const dailyRows = (
    await env.DB.prepare("SELECT day, metric, dimension, count FROM analytics_daily WHERE day >= ?1").bind(since).all<{
      day: string;
      metric: string;
      dimension: string;
      count: number;
    }>()
  ).results || [];

  const rawRows = (
    await env.DB.prepare(
      "SELECT substr(created_at, 1, 10) AS day, event_type AS metric, page_path AS dimension, COUNT(*) AS count FROM analytics_events WHERE substr(created_at, 1, 10) >= ?1 GROUP BY day, event_type, page_path",
    )
      .bind(since)
      .all<{ day: string; metric: string; dimension: string; count: number }>()
  ).results || [];

  const combined = [...dailyRows, ...rawRows];

  const dailyPageViews = new Map<string, number>();
  const topPages = new Map<string, number>();
  const eventBreakdown = new Map<string, number>();

  for (const entry of combined) {
    eventBreakdown.set(entry.metric, (eventBreakdown.get(entry.metric) || 0) + entry.count);
    if (entry.metric === "page_view") {
      dailyPageViews.set(entry.day, (dailyPageViews.get(entry.day) || 0) + entry.count);
      if (entry.dimension) topPages.set(entry.dimension, (topPages.get(entry.dimension) || 0) + entry.count);
    }
  }

  const dailyTrend = Array.from(dailyPageViews.entries())
    .map(([day, count]) => ({ day, count }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const topPagesList = Array.from(topPages.entries())
    .map(([pagePath, count]) => ({ pagePath, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
  const eventBreakdownList = Array.from(eventBreakdown.entries())
    .map(([eventType, count]) => ({ eventType, count }))
    .sort((a, b) => b.count - a.count);
  const totalPageViews = dailyTrend.reduce((sum, entry) => sum + entry.count, 0);
  const totalEvents = eventBreakdownList.reduce((sum, entry) => sum + entry.count, 0);

  const sponsorAnalytics = await getSponsorAnalytics(env, since);
  const bookRevenueRow = await env.DB.prepare(
    "SELECT COALESCE(SUM(total), 0) AS total FROM orders WHERE lower(payment_status) = 'paid' AND substr(created_at, 1, 10) >= ?1",
  ).bind(since).first<{ total: number }>();

  return {
    totalPageViews,
    totalEvents,
    dailyTrend,
    topPages: topPagesList,
    eventBreakdown: eventBreakdownList,
    bookRevenue: money(Number(bookRevenueRow?.total || 0)),
    ...sponsorAnalytics,
  };
}

// Sponsor package performance, sourced entirely from webhook-reconciled payment data
// (sponsor_payments.status is only ever set to 'paid' by recordPaidSponsorFromSquarePayment()
// in the Square webhook handler) rather than client-side tracking events.
async function getSponsorAnalytics(env: Env, since: string) {
  const rows = await env.DB.prepare(
    `SELECT s.package AS package, COUNT(*) AS sponsorCount, SUM(sp.amount_cents) AS totalCents
     FROM sponsor_payments sp
     JOIN sponsors s ON s.id = sp.sponsor_id
     WHERE sp.status = 'paid' AND substr(sp.updated_at, 1, 10) >= ?1
     GROUP BY s.package
     ORDER BY totalCents DESC`,
  )
    .bind(since)
    .all<{ package: string; sponsorCount: number; totalCents: number }>();

  const sponsorBreakdown = (rows.results || []).map((row) => ({
    package: row.package,
    label: SPONSOR_PACKAGES[row.package as SponsorPackageKey]?.label || row.package,
    sponsorCount: Number(row.sponsorCount || 0),
    totalRevenue: money(Number(row.totalCents || 0) / 100),
  }));
  const totalSponsors = sponsorBreakdown.reduce((sum, entry) => sum + entry.sponsorCount, 0);
  const totalSponsorRevenue = money(sponsorBreakdown.reduce((sum, entry) => sum + entry.totalRevenue, 0));
  return { sponsorBreakdown, totalSponsors, totalSponsorRevenue };
}

async function sendDueCampaigns(env: Env) {
  const rows = await env.DB.prepare(
    "SELECT campaign_id AS campaignId, created_at AS createdAt, updated_at AS updatedAt, status, title, subject, preview_text AS previewText, audience, target_type AS targetType, target_value AS targetValue, from_name AS fromName, hero_message AS heroMessage, hero_cta_label AS heroCtaLabel, hero_cta_url AS heroCtaUrl, featured_book_id AS featuredBookId, featured_book_title AS featuredBookTitle, featured_book_description AS featuredBookDescription, featured_book_image_url AS featuredBookImageUrl, featured_cta_label AS featuredCtaLabel, featured_cta_url AS featuredCtaUrl, quick1_title AS quick1Title, quick1_text AS quick1Text, quick1_url AS quick1Url, quick2_title AS quick2Title, quick2_text AS quick2Text, quick2_url AS quick2Url, closing_note AS closingNote, send_date AS sendDate, send_time AS sendTime, time_zone AS timeZone, scheduled_at AS scheduledAt, sent_at AS sentAt, recipients, sent, failed, last_error AS lastError FROM newsletter_campaigns WHERE status = 'Scheduled' AND scheduled_at != '' AND sent_at = '' AND datetime(scheduled_at) <= datetime('now') ORDER BY datetime(scheduled_at) ASC LIMIT 5",
  ).all<NewsletterCampaignRecord>();
  for (const campaign of rows.results || []) {
    try { await queueNewsletterCampaign(env, campaign); }
    catch (error) {
      await env.DB.prepare("UPDATE newsletter_campaigns SET last_error = ?2, updated_at = datetime('now') WHERE campaign_id = ?1")
        .bind(campaign.campaignId, getErrorMessage(error).slice(0, 1000)).run();
    }
  }
}

async function queueNewsletterCampaign(env: Env, campaign: NewsletterCampaignRecord) {
  const recipients = await getNewsletterCampaignRecipients(env, campaign);
  const deliveries = await Promise.all(recipients.map(async (email) => ({ email, unsubscribeUrl: await getUnsubscribeUrl(env, email) })));
  const snapshot = JSON.stringify({ campaign, siteUrl: env.SITE_URL, fromEmail: env.MAIL_FROM_EMAIL, replyTo: env.ADMIN_NOTIFICATION_EMAIL });
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE newsletter_campaigns SET status = 'Queued', delivery_snapshot = ?2, recipients = ?3, sent = 0, failed = 0, last_error = '', updated_at = datetime('now') WHERE campaign_id = ?1 AND delivery_snapshot = '' AND status IN ('Draft', 'Scheduled')")
      .bind(campaign.campaignId, snapshot, recipients.length),
    env.DB.prepare("INSERT OR IGNORE INTO newsletter_deliveries (campaign_id, email, unsubscribe_url) SELECT ?1, json_extract(value, '$.email'), json_extract(value, '$.unsubscribeUrl') FROM json_each(?2) WHERE EXISTS (SELECT 1 FROM newsletter_campaigns WHERE campaign_id = ?1 AND delivery_snapshot = ?3 AND status = 'Queued')")
      .bind(campaign.campaignId, JSON.stringify(deliveries), snapshot),
  ]);
  if (!results[0].meta?.changes) throw new HttpError(409, "This campaign is already queued or sent. Duplicate it to send again.");
}

// A renewable campaign claim serializes overlapping cron invocations. Each
// recipient has durable progress and a stable payload/key across provider retries.
async function processNewsletterQueue(env: Env) {
  const lockId = crypto.randomUUID();
  const claimed = await env.DB.prepare(`UPDATE newsletter_campaigns SET status = 'Sending', send_lock_id = ?1,
    send_lock_until = datetime('now', '+3 minutes') WHERE campaign_id = (
      SELECT c.campaign_id FROM newsletter_campaigns c WHERE c.status IN ('Queued', 'Sending') AND c.delivery_snapshot != ''
        AND (c.send_lock_until = '' OR datetime(c.send_lock_until) <= datetime('now'))
        AND (EXISTS (SELECT 1 FROM newsletter_deliveries d WHERE d.campaign_id = c.campaign_id AND d.status = 'Pending' AND datetime(d.next_attempt_at) <= datetime('now'))
          OR NOT EXISTS (SELECT 1 FROM newsletter_deliveries d WHERE d.campaign_id = c.campaign_id AND d.status = 'Pending'))
      ORDER BY c.updated_at LIMIT 1) RETURNING campaign_id AS campaignId, delivery_snapshot AS snapshot`)
    .bind(lockId).first<{ campaignId: string; snapshot: string }>();
  if (!claimed) return;
  const started = Date.now();
  try {
    const frozen = JSON.parse(claimed.snapshot) as { campaign: NewsletterCampaignRecord; siteUrl: string; fromEmail: string; replyTo: string };
    const rows = await env.DB.prepare("SELECT email, unsubscribe_url AS unsubscribeUrl, attempts, first_attempt_at AS firstAttemptAt FROM newsletter_deliveries WHERE campaign_id = ?1 AND status = 'Pending' AND datetime(next_attempt_at) <= datetime('now') ORDER BY email LIMIT 20")
      .bind(claimed.campaignId).all<{ email: string; unsubscribeUrl: string; attempts: number; firstAttemptAt: string }>();
    for (const row of rows.results || []) {
      if (Date.now() - started > 25000) break;
      const unsubscribed = await env.DB.prepare("SELECT email FROM newsletter_subscribers WHERE email = ?1 AND (status != 'active' OR consent != 1)").bind(row.email).first();
      const interested = frozen.campaign.targetType !== "book_interest" || await env.DB.prepare("SELECT id FROM form_submissions WHERE form_type = 'bookNotification' AND lower(email) = ?1 AND title = ?2 AND status != 'Unsubscribed' LIMIT 1").bind(row.email, frozen.campaign.targetValue).first();
      if (unsubscribed || !interested) {
        await env.DB.prepare("UPDATE newsletter_deliveries SET status = 'Skipped', updated_at = datetime('now') WHERE campaign_id = ?1 AND email = ?2").bind(claimed.campaignId, row.email).run();
        continue;
      }
      // Resend keys expire after 24 hours. Stop before that boundary instead of
      // risking a duplicate when the outcome of an earlier attempt was uncertain.
      if (row.attempts >= 6 || (row.firstAttemptAt && Date.now() - Date.parse(row.firstAttemptAt + 'Z') >= 23 * 3600000)) {
        await env.DB.prepare("UPDATE newsletter_deliveries SET status = 'Failed', last_error = 'Retry window exhausted; verify provider delivery before any manual resend.', updated_at = datetime('now') WHERE campaign_id = ?1 AND email = ?2").bind(claimed.campaignId, row.email).run();
        continue;
      }
      await env.DB.prepare("UPDATE newsletter_deliveries SET attempts = attempts + 1, first_attempt_at = CASE WHEN first_attempt_at = '' THEN datetime('now') ELSE first_attempt_at END, updated_at = datetime('now') WHERE campaign_id = ?1 AND email = ?2").bind(claimed.campaignId, row.email).run();
      try {
        await sendEmail(env, {
          to: row.email, subject: frozen.campaign.subject,
          text: buildNewsletterPlainText(frozen.campaign, row.unsubscribeUrl),
          html: buildNewsletterEmailHtml({ ...env, SITE_URL: frozen.siteUrl }, frozen.campaign, row.unsubscribeUrl),
          replyTo: frozen.replyTo, fromName: frozen.campaign.fromName, fromEmail: frozen.fromEmail,
          idempotencyKey: await newsletterIdempotencyKey(claimed.campaignId, row.email),
        });
        await env.DB.prepare("UPDATE newsletter_deliveries SET status = 'Sent', last_error = '', updated_at = datetime('now') WHERE campaign_id = ?1 AND email = ?2").bind(claimed.campaignId, row.email).run();
      } catch (error) {
        const transient = !(error instanceof EmailDeliveryError) || error.status === 429 || error.status >= 500 || error.concurrent;
        const delay = Math.max(60 * 2 ** row.attempts, error instanceof EmailDeliveryError ? error.retryAfter : 0);
        await env.DB.prepare("UPDATE newsletter_deliveries SET status = ?3, next_attempt_at = datetime('now', ?4), last_error = ?5, updated_at = datetime('now') WHERE campaign_id = ?1 AND email = ?2")
          .bind(claimed.campaignId, row.email, transient && row.attempts + 1 < 6 ? "Pending" : "Failed", '+' + Math.min(delay, 3600) + ' seconds', getErrorMessage(error).slice(0, 1000)).run();
      }
      // Keep below Resend's shared account limit; never burst 20 requests at once.
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    await env.DB.prepare(`UPDATE newsletter_campaigns SET
      sent = (SELECT COUNT(*) FROM newsletter_deliveries WHERE campaign_id = ?1 AND status = 'Sent'),
      failed = (SELECT COUNT(*) FROM newsletter_deliveries WHERE campaign_id = ?1 AND status = 'Failed'),
      last_error = COALESCE((SELECT last_error FROM newsletter_deliveries WHERE campaign_id = ?1 AND last_error != '' ORDER BY updated_at DESC LIMIT 1), ''),
      status = CASE WHEN EXISTS (SELECT 1 FROM newsletter_deliveries WHERE campaign_id = ?1 AND status = 'Pending') THEN 'Sending'
        WHEN EXISTS (SELECT 1 FROM newsletter_deliveries WHERE campaign_id = ?1 AND status = 'Failed') THEN 'Sent with Errors' ELSE 'Sent' END,
      sent_at = CASE WHEN EXISTS (SELECT 1 FROM newsletter_deliveries WHERE campaign_id = ?1 AND status = 'Pending') THEN '' ELSE datetime('now') END,
      updated_at = datetime('now') WHERE campaign_id = ?1 AND send_lock_id = ?2`).bind(claimed.campaignId, lockId).run();
  } finally {
    await env.DB.prepare("UPDATE newsletter_campaigns SET send_lock_id = '', send_lock_until = '' WHERE campaign_id = ?1 AND send_lock_id = ?2").bind(claimed.campaignId, lockId).run();
  }
}

async function newsletterIdempotencyKey(campaignId: string, email: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(campaignId + ":" + email));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return "nl-" + hex.slice(0, 48);
}

async function getNewsletterCampaignRecipients(env: Env, campaign: NewsletterCampaignRecord): Promise<string[]> {
  if (campaign.targetType === "book_interest" && campaign.targetValue) {
    const rows = await env.DB.prepare(
      `SELECT DISTINCT lower(fs.email) AS email
       FROM form_submissions fs
       LEFT JOIN newsletter_subscribers ns ON ns.email = lower(fs.email)
       WHERE fs.form_type = 'bookNotification'
         AND fs.title = ?1
         AND fs.status != 'Unsubscribed'
         AND (ns.email IS NULL OR ns.status != 'unsubscribed')
       ORDER BY email ASC`,
    )
      .bind(campaign.targetValue)
      .all<{ email: string }>();
    return (rows.results || []).map((row) => text(row.email, 320).toLowerCase()).filter(isValidEmail);
  }
  const rows = await env.DB.prepare(
    "SELECT email FROM newsletter_subscribers WHERE status = 'active' AND consent = 1 ORDER BY last_seen_at DESC",
  ).all<{ email: string }>();
  return (rows.results || []).map((row) => text(row.email, 320).toLowerCase()).filter(isValidEmail);
}

async function countQuery(env: Env, query: string) {
  const row = await env.DB.prepare(query).first<{ count: number }>();
  return Number(row?.count || 0);
}
